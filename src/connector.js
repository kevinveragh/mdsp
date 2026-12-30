import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { WebSocketServer, WebSocket } from "ws";
import {
  AT, DEFAULT_BUDGETS, EVENTS, EXTENSION, MAX_BYTES, MCP_VERSION, SUBPROTOCOL, VERSION,
  estimateTokens, failure, isItem, notification, result,
} from "./protocol.js";

/** Which waiting pushes may ride the answer to an event, when there is no socket. */
const RIDES = {
  "session.start": AT,
  prompt: AT,
  "tool.before": ["interrupt", "next_step"],
  "tool.after": ["interrupt", "next_step"],
};

/** One model session, as the connector sees it. */
export class Session {
  constructor(connector, principal, id) {
    Object.assign(this, { connector, principal, id });
    this.socket = null;
    this.waiting = new Map(); // item id -> item, until told, dropped or expired
    this.told = new Set();
    this.budgets = { ...DEFAULT_BUDGETS };
    this.inject = ["next_step"];
    this.touched = Date.now();
  }

  get live() { return this.socket?.readyState === WebSocket.OPEN; }

  /** Put a fact in front of the model. Returns false when it was already told. */
  push(item) {
    if (!isItem(item)) throw new TypeError("a push needs an id and a text");
    if (this.told.has(item.id)) return false;
    const { ttl_ms = 30 * 60_000, ...rest } = item;
    const full = { at: "next_step", ...rest, tokens: estimateTokens(item.text) };
    if (!AT.includes(full.at)) throw new TypeError(`unknown "at": ${full.at}`);
    this.waiting.set(item.id, { item: full, until: Date.now() + ttl_ms });
    this.#deliver([full.id]);
    return true;
  }

  /** Withdraw a push the model has not seen yet. */
  withdraw(id) {
    if (this.waiting.delete(id)) this.send(notification("context/withdraw", { session: this.id, ids: [id] }));
  }

  toolsChanged(change) { this.send(notification("tools/changed", { added: [], removed: [], changed: [], ...change })); }
  message(m) { this.send(notification("message/push", { session: this.id, at: "next_step", ...m })); }

  send(frame) {
    if (!this.live) return false;
    this.connector.emit("frame", "out", frame);
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  replay() { this.#deliver([...this.waiting.keys()]); }

  pending(at) {
    const out = [];
    for (const [id, { item, until }] of this.waiting) {
      if (until <= Date.now()) this.waiting.delete(id);
      else if (!at || at.includes(item.at)) out.push({ ...item, expires_ms: until - Date.now() });
    }
    return out;
  }

  #deliver(ids) {
    const items = this.pending().filter((i) => ids.includes(i.id));
    if (items.length) this.send(notification("context/push", { session: this.id, items }));
  }
}

/**
 * The connector side. It answers discovery and MDSP methods on an MCP endpoint
 * and takes the socket upgrade. Your own MCP methods go through `mcp`.
 *
 * Events: "session" (session), "event" (event, session), "reply" (reply, session), "frame" (direction, frame).
 */
export class Connector extends EventEmitter {
  constructor({
    name, version = "0.0.0", authorize, onEvent = () => ({}), mcp = () => undefined,
    path = "/mcp", socketPath = "/mcp/duplex", origins = [], idleMs = 30 * 60_000,
  }) {
    super();
    if (typeof authorize !== "function") throw new TypeError("authorize(token) is required: return who the caller is, or null");
    Object.assign(this, { name, version, authorize, onEvent, mcp, path, socketPath, origins, idleMs });
    this.sessions = new Map();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES, handleProtocols: (p) => p.has(SUBPROTOCOL) && SUBPROTOCOL });
    this.sweeper = setInterval(() => this.#sweep(), 60_000);
    this.sweeper.unref();
  }

  capability() { return { version: VERSION, url: this.socketPath, events: EVENTS, push: true }; }

  /** Stand-alone server. To add MDSP to a server you already run, use `handleHttp` and `handleUpgrade`. */
  async listen(port = 0, host = "127.0.0.1") {
    this.server = createServer((req, res) => this.handleHttp(req, res));
    this.server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
    await new Promise((ok, no) => this.server.once("error", no).listen(port, host, ok));
    return `http://${host}:${this.server.address().port}${this.path}`;
  }

  async close() {
    clearInterval(this.sweeper);
    for (const ws of this.wss.clients) ws.terminate();
    if (this.server) await new Promise((ok) => { this.server.close(ok); this.server.closeAllConnections(); });
  }

  async #who(req) {
    if (req.headers.origin && !this.origins.includes(req.headers.origin)) return { status: 403 };
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? null;
    try {
      const principal = await this.authorize(token);
      return principal ? { principal: String(principal) } : { status: 401 };
    } catch { return { status: 401 }; }
  }

  async handleHttp(req, res) {
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", ...(status === 401 && { "www-authenticate": "Bearer" }) });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      if (new URL(req.url, "http://x").pathname !== this.path) return reply(404);
      if (req.method !== "POST") return reply(405);
      const { principal, status } = await this.#who(req);
      if (!principal) return reply(status);
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        if ((size += c.length) > MAX_BYTES) return reply(413);
        chunks.push(c);
      }
      let frame;
      try { frame = JSON.parse(Buffer.concat(chunks)); } catch { return reply(400, failure(null, -32700, "not JSON")); }
      const answer = await this.handle(frame, principal, null);
      return answer ? reply(200, answer) : reply(202);
    } catch (error) {
      this.emit("problem", error);
      if (!res.headersSent) reply(500, failure(null, -32603, "internal error"));
    }
  }

  async handleUpgrade(req, socket, head) {
    const refuse = (status) => socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\n\r\n`);
    socket.on("error", () => {});
    if (new URL(req.url, "http://x").pathname !== this.socketPath) return refuse(404);
    if (!(req.headers["sec-websocket-protocol"] ?? "").split(/,\s*/).includes(SUBPROTOCOL)) return refuse(400);
    const { principal, status } = await this.#who(req);
    if (!principal) return refuse(status);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      let queue = Promise.resolve(); // frames are handled in order
      ws.on("error", () => {});
      ws.on("message", (data, binary) => {
        if (binary) return;
        queue = queue.then(async () => {
          let frame;
          try { frame = JSON.parse(data); } catch { return ws.send(JSON.stringify(failure(null, -32700, "not JSON"))); }
          const answer = await this.handle(frame, principal, ws);
          if (answer && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(answer));
          if (answer?.result && frame.method === "session/open") ws.session.replay();
        }).catch((e) => this.emit("problem", e));
      });
      ws.on("close", () => { if (ws.session?.socket === ws) ws.session.socket = null; });
    });
  }

  /** One JSON-RPC message in, its answer (or undefined for a notification) out. */
  async handle(frame, principal, ws) {
    if (!frame || typeof frame !== "object" || typeof frame.method !== "string") return failure(frame?.id, -32600, "not a JSON-RPC message");
    this.emit("frame", "in", frame);
    const isRequest = frame.id !== undefined;
    const answer = await this.#dispatch(frame, principal, ws).catch((e) => {
      this.emit("problem", e);
      return failure(frame.id, -32603, "internal error");
    });
    if (!isRequest) return undefined;
    const out = answer ?? failure(frame.id, -32601, `unknown method ${frame.method}`);
    this.emit("frame", "out", out);
    return out;
  }

  async #dispatch(frame, principal, ws) {
    const { id, method, params: p = {} } = frame;
    const serverInfo = { name: this.name, version: this.version };
    if (method === "server/discover") {
      return result(id, {
        resultType: "complete", supportedVersions: [MCP_VERSION],
        capabilities: { tools: {}, extensions: { [EXTENSION]: this.capability() } },
        _meta: { "io.modelcontextprotocol/serverInfo": serverInfo }, ttlMs: 300_000, cacheScope: "private",
      });
    }
    if (method === "initialize") { // MCP 2025-11-25 and earlier
      return result(id, { protocolVersion: "2025-11-25", serverInfo, capabilities: { tools: {}, experimental: { mdsp: this.capability() } } });
    }
    if (!/^(session|lifecycle|context|budget|message)\//.test(method)) {
      const value = await this.mcp(frame, principal);
      return value === undefined ? undefined : result(id, value);
    }

    if (typeof p.session !== "string" || !p.session) return failure(id, -32602, "session is required");
    if (ws?.session && ws.session.id !== p.session) return failure(id, -32602, "this socket belongs to another session");
    if (ws && !ws.session && method !== "session/open") return failure(id, -32600, "send session/open first");
    const session = this.#session(principal, p.session);
    const ids = Array.isArray(p.ids) ? p.ids : [];

    switch (method) {
      case "session/open":
        if (p.version !== VERSION) return failure(id, -32602, `this connector speaks MDSP version ${VERSION}`);
        Object.assign(session.budgets, p.budgets);
        if (Array.isArray(p.inject)) session.inject = p.inject;
        for (const t of p.told ?? []) this.#told(session, t);
        if (ws) {
          if (session.socket && session.socket !== ws) session.socket.close(4001, "superseded");
          session.socket = ws;
          ws.session = session;
        }
        return result(id, { version: VERSION, session: session.id });
      case "lifecycle/event": return result(id, await this.#event(p, session));
      case "context/told": ids.forEach((t) => this.#told(session, t)); return result(id, {});
      case "context/dropped": (p.items ?? []).forEach((i) => session.waiting.delete(i.id)); return result(id, {});
      case "context/reset": session.told.clear(); return result(id, {});
      case "budget/update": Object.assign(session.budgets, p.budgets); return result(id, {});
      case "message/reply": this.emit("reply", p, session); return result(id, {});
    }
  }

  async #event(p, session) {
    this.emit("event", p, session);
    const answer = (await this.onEvent(p, session)) ?? {};
    const own = (answer.context ?? []).filter(isItem);
    const riding = session.live ? [] : session.pending(RIDES[p.event] ?? []);
    const seen = new Set(session.told);
    let left = Math.min(p.budget_tokens ?? Infinity, session.budgets.event);
    let cut = 0;
    const context = [];
    for (const item of [...own, ...riding]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const tokens = estimateTokens(item.text);
      if (tokens > left) { cut++; continue; }
      left -= tokens;
      context.push({ ...item, tokens });
    }
    if (p.event === "session.end") this.sessions.delete(key(session.principal, session.id));
    return {
      decision: answer.decision ?? "allow",
      ...(answer.decision === "hold" && { reason: answer.reason, once: answer.once }),
      ...(context.length && { context }), ...(cut && { cut }),
    };
  }

  #told(session, id) { session.told.add(id); session.waiting.delete(id); }

  // Keyed by who is calling as well as by session id, so knowing an id is not enough to read a session.
  #session(principal, id) {
    const k = key(principal, id);
    let s = this.sessions.get(k);
    if (!s) {
      this.sessions.set(k, (s = new Session(this, principal, id)));
      this.emit("session", s);
    }
    s.touched = Date.now();
    return s;
  }

  #sweep() {
    for (const [k, s] of this.sessions) if (!s.live && Date.now() - s.touched > this.idleMs) this.sessions.delete(k);
  }
}

const key = (principal, id) => JSON.stringify([principal, id]);
