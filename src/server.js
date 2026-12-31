import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import {
  CLOSE, ERROR, EXTENSION, MAX_BYTES, MCP_VERSION, META, McpError, NAMED, SUBPROTOCOL, VERSION,
  failure, isNotification, isRequest, isResponse, notification, result,
} from "./protocol.js";

/** The HTTP status MCP gives each error on Streamable HTTP. Any other error is a 200 carrying it. */
const STATUS = {
  [ERROR.parse]: 400, [ERROR.invalid]: 400, [ERROR.params]: 400, [ERROR.method]: 404,
  [ERROR.headerMismatch]: 400, [ERROR.missingCapability]: 400, [ERROR.unsupportedVersion]: 400,
};
const REASON = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" };

/**
 * One MCP handler behind two doors: Streamable HTTP (a POST per message) and the MDSP socket (one WebSocket that
 * carries MCP's messages both ways). The handler cannot tell which door a request came through except by
 * ctx.transport, and must answer the same either way.
 *
 *   handle(request, ctx) -> the result, or throw an McpError
 *     ctx.principal               who the token says is calling
 *     ctx.signal                  aborts when the client cancels the request or goes away
 *     ctx.notify(method, params)  a notification about this request: progress, a subscription's notices
 */
export class Server {
  constructor({
    handle, authorize = () => "anonymous", path = "/mcp", origins = [], versions = [MCP_VERSION],
    socket = true, maxBytes = MAX_BYTES, pingMs = 30_000, server,
  }) {
    if (typeof handle !== "function") throw new TypeError("handle(request, ctx) is required");
    Object.assign(this, { handle, authorize, path, origins, versions, socket, maxBytes, pingMs });
    this.sockets = new Set();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: maxBytes, handleProtocols: (p) => p.has(SUBPROTOCOL) && SUBPROTOCOL });
    // As with ws's { server }: upgrades at `path` are taken here, any others left to the server's other listeners.
    // Its POSTs stay with your request handler, which passes the ones for `path` to handleHttp.
    server?.on("upgrade", (req, socket, head) => { if (pathOf(req) === this.path) this.handleUpgrade(req, socket, head); });
  }

  /** What server/discover lists under capabilities.extensions["com.corkcli/mdsp"]. Added for you if the handler leaves it out. */
  extension() { return this.socket ? { version: VERSION, maxMessageBytes: this.maxBytes } : undefined; }

  /** A stand-alone server. To serve MCP from a server you already run, call handleHttp and handleUpgrade from it. */
  async listen(port = 0, host = "127.0.0.1") {
    this.server = createServer((req, res) => this.handleHttp(req, res));
    this.server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
    await new Promise((ok, no) => this.server.once("error", no).listen(port, host, ok));
    return `http://${host}:${this.server.address().port}${this.path}`;
  }

  /** Close every socket, for example 1001 before a restart: clients reconnect and listen again. */
  async closeSockets(code = CLOSE.goingAway, reason = "") {
    const closing = [...this.sockets].map((ws) => new Promise((ok) => { ws.once("close", ok); ws.close(code, reason); }));
    await Promise.race([Promise.all(closing), sleep(500)]);
    for (const ws of this.sockets) ws.terminate();
  }

  async close() {
    await this.closeSockets(CLOSE.goingAway, "server closing");
    if (this.server) await new Promise((ok) => { this.server.close(ok); this.server.closeAllConnections(); });
  }

  async handleHttp(req, res) {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { ...(body !== undefined && { "content-type": "application/json" }), ...headers });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      if (pathOf(req) !== this.path) return send(404);
      if (req.method !== "POST") return send(405, undefined, { allow: "POST" });
      if (!this.#originOk(req)) return send(403);
      const who = await this.#authorize(req);
      if (!who) return send(401, undefined, { "www-authenticate": "Bearer" });
      const body = await readBody(req, this.maxBytes);
      if (body === null) return send(413);
      let message;
      try { message = JSON.parse(body); } catch { return send(400, failure(null, ERROR.parse, "not JSON")); }
      if (isNotification(message)) return send(202); // this revision defines no client notifications over HTTP
      if (!isRequest(message)) return send(400, failure(message?.id, ERROR.invalid, "one JSON-RPC request or notification per POST"));
      const bad = this.#checkMeta(message) ?? headerMismatch(req, message);
      if (bad) return send(STATUS[bad.error.code], bad);

      // Closing the response is how an HTTP client cancels.
      const controller = new AbortController();
      res.on("close", () => { if (!res.writableFinished) controller.abort(); });
      let streaming = false;
      const write = (m) => {
        if (!streaming) {
          streaming = true;
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
        }
        res.write(`data: ${JSON.stringify(m)}\n\n`);
      };
      const keepAlive = setInterval(() => { if (streaming) res.write(": keep-alive\n\n"); }, this.pingMs);
      const answer = await this.#run(message, who, "http", controller.signal, write).finally(() => clearInterval(keepAlive));
      if (controller.signal.aborted) return;
      if (streaming) { write(answer); res.end(); }
      else send(answer.error ? STATUS[answer.error.code] ?? 200 : 200, answer);
    } catch (error) {
      this.problem(error);
      if (!res.headersSent) send(500, failure(null, ERROR.internal, "internal error"));
      else res.end();
    }
  }

  async handleUpgrade(req, socket, head) {
    const refuse = (status, body) => {
      const text = body ? JSON.stringify(body) : "";
      socket.end([
        `HTTP/1.1 ${status} ${REASON[status]}`, "Connection: close",
        ...(status === 401 ? ["WWW-Authenticate: Bearer"] : []),
        ...(text ? ["Content-Type: application/json"] : []), `Content-Length: ${Buffer.byteLength(text)}`, "", text,
      ].join("\r\n"));
    };
    socket.on("error", () => {});
    if (!this.socket || pathOf(req) !== this.path) return refuse(404);
    if (!this.#originOk(req)) return refuse(403);
    const who = await this.#authorize(req);
    if (!who) return refuse(401);
    const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    if (!offered.includes(SUBPROTOCOL)) return refuse(400, failure(null, ERROR.invalid, `offer Sec-WebSocket-Protocol: ${SUBPROTOCOL}`));
    const version = req.headers["mcp-protocol-version"];
    if (version && this.versions && !this.versions.includes(version)) {
      return refuse(400, failure(null, ERROR.unsupportedVersion, "Unsupported protocol version", { supported: this.versions, requested: version }));
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.#serve(ws, who));
  }

  /** Something went wrong on the server's side. Replace to log it. */
  problem(error) { console.error("mdsp:", error); }

  #serve(ws, who) {
    const inflight = new Map(); // request id -> its AbortController
    const send = (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    let alive = true;
    ws.on("pong", () => { alive = true; });
    const pinger = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, this.pingMs);
    const expiry = who.expiresAt && setTimeout(() => ws.close(CLOSE.unauthorized, "credentials expired"), Math.max(0, who.expiresAt - Date.now()));
    this.sockets.add(ws);
    ws.on("error", () => {});
    ws.on("close", () => {
      clearInterval(pinger);
      clearTimeout(expiry);
      this.sockets.delete(ws);
      for (const c of inflight.values()) c.abort();
      inflight.clear();
    });

    ws.on("message", (data, binary) => {
      if (binary) return ws.close(CLOSE.binary, "text frames only");
      let m;
      try { m = JSON.parse(data); } catch { return send(failure(null, ERROR.parse, "not JSON")); }
      if (isResponse(m)) return this.versions ? ws.close(CLOSE.policy, "clients do not send responses") : undefined; // initialize-era servers may ask
      if (isNotification(m)) {
        if (m.method !== "notifications/cancelled") return;
        const k = key(m.params?.requestId);
        inflight.get(k)?.abort();
        inflight.delete(k); // no longer in flight for the client: its id may come again
        return;
      }
      if (!isRequest(m)) return send(failure(m?.id, ERROR.invalid, "one JSON-RPC request or notification per frame"));
      const k = key(m.id);
      if (inflight.has(k)) return ws.close(CLOSE.policy, `request id ${k} is already in flight`);
      const bad = this.#checkMeta(m);
      if (bad) return send(bad);
      const controller = new AbortController();
      inflight.set(k, controller);
      // A socket has no stream per request, so each notification names the request it belongs to.
      const stamp = (n) => send({ ...n, params: { ...n.params, _meta: { ...n.params?._meta, [META.request]: m.id } } });
      this.#run(m, who, "websocket", controller.signal, stamp).then((answer) => {
        if (inflight.get(k) === controller) inflight.delete(k);
        if (!controller.signal.aborted) send(answer);
      });
    });
  }

  async #run(message, who, transport, signal, emit) {
    let done = false;
    const ctx = {
      principal: who.principal, transport, signal,
      notify: (method, params = {}) => {
        if (done || signal.aborted) return false;
        emit(notification(method, params));
        return true;
      },
    };
    try {
      return result(message.id, this.#withExtension(message.method, (await this.handle(message, ctx)) ?? {}));
    } catch (error) {
      if (error instanceof McpError) return failure(message.id, error.code, error.message, error.data);
      this.problem(error);
      return failure(message.id, ERROR.internal, "internal error");
    } finally {
      done = true;
    }
  }

  #withExtension(method, value) {
    const offer = this.extension();
    if (!offer) return value;
    if (method === "server/discover" && !value.capabilities?.extensions?.[EXTENSION]) {
      return { ...value, capabilities: { ...value.capabilities, extensions: { ...value.capabilities?.extensions, [EXTENSION]: offer } } };
    }
    if (method === "initialize" && !value.capabilities?.experimental?.[EXTENSION]) { // MCP 2025-11-25 and earlier
      return { ...value, capabilities: { ...value.capabilities, experimental: { ...value.capabilities?.experimental, [EXTENSION]: offer } } };
    }
    return value;
  }

  #checkMeta(m) {
    if (!this.versions) return undefined; // the handler checks its own (an initialize-era server)
    const meta = m.params?._meta;
    const version = meta?.[META.version];
    if (typeof version !== "string" || typeof meta?.[META.capabilities] !== "object" || meta[META.capabilities] === null) {
      return failure(m.id, ERROR.params, `every request carries _meta "${META.version}" and "${META.capabilities}"`);
    }
    if (!this.versions.includes(version)) {
      return failure(m.id, ERROR.unsupportedVersion, "Unsupported protocol version", { supported: this.versions, requested: version });
    }
    return undefined;
  }

  #originOk(req) { return !req.headers.origin || this.origins.includes(req.headers.origin); }

  async #authorize(req) {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? null;
    try {
      const who = await this.authorize(token, req);
      if (!who) return null;
      return typeof who === "object" ? (who.principal ? who : null) : { principal: who };
    } catch { return null; }
  }
}

const key = (id) => JSON.stringify(id); // 1 and "1" are different ids
const pathOf = (req) => new URL(req.url, "http://x").pathname;

async function readBody(req, max) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > max) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Streamable HTTP repeats parts of the body in headers, so proxies can route without parsing it. They must agree. */
function headerMismatch(req, m) {
  const h = req.headers;
  const version = m.params._meta[META.version];
  const field = NAMED[m.method];
  const wrong = h["mcp-protocol-version"] !== version ? `MCP-Protocol-Version header ${h["mcp-protocol-version"]} does not match ${version}`
    : h["mcp-method"] !== m.method ? `Mcp-Method header ${h["mcp-method"]} does not match ${m.method}`
    : field && h["mcp-name"] !== String(m.params[field]) ? `Mcp-Name header ${h["mcp-name"]} does not match ${m.params[field]}`
    : null;
  return wrong && failure(m.id, ERROR.headerMismatch, `Header mismatch: ${wrong}`);
}
