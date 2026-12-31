import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  CLOSE, EXTENSION, MAX_BYTES, MCP_VERSION, META, McpError, NAMED, SUBPROTOCOL, VERSION,
  checkSocketUrl, isNotification, isResponse, notification, request,
} from "./protocol.js";

/** Closed by the server for these, the client does not come back: it was told to stop, or it broke a rule. */
const FINAL = new Set([CLOSE.normal, CLOSE.binary, CLOSE.policy, CLOSE.tooBig]);

/**
 * An MCP client that uses the MDSP socket when the server offers one, and Streamable HTTP when it does not or
 * while the socket is down. Every request is the same either way: its own _meta, its own id, its own answer.
 *
 *   const client = new Client("https://example.com/mcp", { token });
 *   await client.connect();                                   // "websocket" or "http"
 *   await client.request("tools/list");
 *   await client.request("tools/call", { name, arguments: {} }, { onProgress, signal });
 *   const sub = client.listen({ toolsListChanged: true }, (notice) => ...);
 *
 * Events: "open", "close" (code, reason), "problem" (error).
 */
export class Client extends EventEmitter {
  constructor(endpoint, {
    token = null, clientInfo = { name: "mdsp", version: "0.0.1" }, capabilities = {}, version = MCP_VERSION,
    socket = true, reconnect = true, backoffMs = 500, timeoutMs = 60_000, maxBytes = MAX_BYTES,
  } = {}) {
    super();
    Object.assign(this, { endpoint, token, clientInfo, capabilities, version, useSocket: socket, reconnect, backoffMs, timeoutMs, maxBytes });
    this.ws = null;
    this.transport = null;
    this.nextId = 1;
    this.pending = new Map(); // request id -> the call waiting for its answer on the socket
    this.tokens = new Map(); // progress token -> the same call
    this.subs = new Set();
    this.closed = false;
  }

  get live() { return this.ws?.readyState === WebSocket.OPEN; }

  /** Discovers the server, then upgrades when it offers MDSP. Resolves to "websocket" or "http". */
  async connect() {
    this.closed = false;
    this.discovered = await this.request("server/discover", {}, { transport: "http" }).catch((e) => { this.emit("problem", e); return null; });
    const offer = this.discovered?.capabilities?.extensions?.[EXTENSION];
    if (this.useSocket && offer?.version === VERSION) {
      try {
        this.url = checkSocketUrl(this.endpoint, offer.url ?? this.endpoint);
        await this.#open();
      } catch (e) { this.emit("problem", e); }
    }
    this.transport = this.live ? "websocket" : "http";
    return this.transport;
  }

  /**
   * One MCP request. The required _meta is added for you. Options: signal (cancels it), onProgress (asks for
   * progress), onNotification (anything else the server says about it), timeoutMs, transport ("http" forces it).
   */
  request(method, params = {}, options = {}) {
    const id = this.nextId++;
    const meta = { [META.version]: this.version, [META.client]: this.clientInfo, [META.capabilities]: this.capabilities, ...params._meta };
    if (options.onProgress) meta.progressToken = `p-${id}`;
    const message = request(id, method, { ...params, _meta: meta });
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    return options.transport !== "http" && this.live ? this.#overSocket(message, options) : this.#overHttp(message, options);
  }

  /** subscriptions/listen. On a socket, it is sent again after every reconnect. Events: "acknowledged", "notification", "ended". */
  listen(notifications, onNotification = () => {}) {
    const sub = new Subscription(this, notifications, onNotification);
    this.subs.add(sub);
    sub.start();
    return sub;
  }

  close() {
    this.closed = true;
    for (const sub of [...this.subs]) sub.close();
    this.ws?.close(CLOSE.normal);
  }

  async #token() { return typeof this.token === "function" ? this.token() : this.token; }

  async #open() {
    const token = await this.#token();
    const ws = new WebSocket(this.url, SUBPROTOCOL, {
      headers: { "mcp-protocol-version": this.version, ...(token && { authorization: `Bearer ${token}` }) },
      maxPayload: this.maxBytes, handshakeTimeout: 5000,
    });
    try {
      await new Promise((ok, no) => { ws.once("open", ok); ws.once("error", no); });
    } catch (e) {
      ws.terminate();
      throw e;
    }
    if (ws.protocol !== SUBPROTOCOL) {
      ws.terminate();
      throw new Error(`the server chose subprotocol "${ws.protocol}", not ${SUBPROTOCOL}`);
    }
    ws.on("message", (data, binary) => { if (!binary) this.#receive(data); });
    ws.on("close", (code, reason) => this.#closed(ws, code, String(reason)));
    ws.on("error", (e) => this.emit("problem", e));
    this.ws = ws;
    this.transport = "websocket";
    this.emit("open");
    for (const sub of this.subs) sub.start(); // listen again: the server keeps nothing from the last socket
  }

  #send(message) {
    if (!this.live) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  #receive(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (isResponse(m)) return this.pending.get(key(m.id))?.settle(m);
    if (!isNotification(m)) return;
    const p = m.params ?? {};
    if (m.method === "notifications/cancelled") return this.pending.get(key(p.requestId))?.settle({ result: undefined }); // the server ended a subscription
    const owner = this.pending.get(key(p._meta?.[META.request])) ?? this.pending.get(key(p._meta?.[META.subscription])) ?? this.tokens.get(p.progressToken);
    owner?.notify(m);
  }

  #overSocket(message, { signal, onProgress, onNotification, timeoutMs = this.timeoutMs }) {
    return new Promise((resolve, reject) => {
      const k = key(message.id);
      const token = message.params._meta.progressToken;
      const finish = () => {
        this.pending.delete(k);
        this.tokens.delete(token);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const cancel = (reason, error) => {
        finish();
        this.#send(notification("notifications/cancelled", { requestId: message.id, reason }));
        reject(error);
      };
      const abort = () => cancel("cancelled by the client", signal.reason);
      const timer = Number.isFinite(timeoutMs) && setTimeout(() => cancel("timed out", timeoutError(timeoutMs)), timeoutMs);
      const call = {
        notify: (n) => (n.method === "notifications/progress" ? onProgress?.(n.params) : onNotification?.(n)),
        settle: (r) => {
          finish();
          if (r.error) reject(new McpError(r.error.code, r.error.message, r.error.data));
          else resolve(r.result);
        },
        lost: (error) => { finish(); reject(error); },
      };
      this.pending.set(k, call);
      if (token !== undefined) this.tokens.set(token, call);
      signal?.addEventListener("abort", abort, { once: true });
      this.#send(message);
    });
  }

  async #overHttp(message, { signal, onProgress, onNotification, timeoutMs = this.timeoutMs }) {
    const token = await this.#token();
    const field = NAMED[message.method];
    const signals = [signal, Number.isFinite(timeoutMs) && AbortSignal.timeout(timeoutMs)].filter(Boolean);
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": this.version, "mcp-method": message.method,
        ...(field && message.params[field] !== undefined && { "mcp-name": String(message.params[field]) }),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(message),
      signal: signals.length ? AbortSignal.any(signals) : undefined,
    });
    if (res.status === 202) return undefined;
    if ((res.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
      for await (const m of events(res.body)) {
        if (isResponse(m)) return settle(m);
        if (m.method === "notifications/progress") onProgress?.(m.params);
        else onNotification?.(m);
      }
      throw new Error("the stream ended without an answer");
    }
    const text = await res.text();
    let m;
    try { m = JSON.parse(text); } catch { throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status }); }
    return settle(m);
  }

  #closed(ws, code, reason) {
    if (this.ws !== ws) return;
    this.ws = null;
    const lost = Object.assign(new Error(`the socket closed (${code}${reason ? ` ${reason}` : ""}) before the answer: the request may or may not have run`), { name: "ConnectionClosed", code });
    for (const call of [...this.pending.values()]) call.lost(lost);
    this.emit("close", code, reason);
    if (this.closed || !this.reconnect || FINAL.has(code)) {
      if (!this.closed) this.transport = "http";
      return;
    }
    this.#reconnect(code);
  }

  async #reconnect(code) {
    for (let attempt = 0; !this.closed; attempt++) {
      // A restart (1001) brings everyone back at once, so the first try is spread over a moment.
      const wait = code === CLOSE.goingAway && attempt === 0 ? Math.random() * this.backoffMs
        : Math.min(30_000, this.backoffMs * 2 ** attempt) * (0.5 + Math.random() / 2);
      await sleep(wait);
      if (this.closed) return;
      try { return await this.#open(); } catch (e) { this.emit("problem", e); }
    }
  }
}

export class Subscription extends EventEmitter {
  constructor(client, notifications, onNotification) {
    super();
    Object.assign(this, { client, notifications, onNotification });
    this.done = false;
    this.acknowledged = new Promise((ok, no) => {
      this.once("acknowledged", ok);
      this.once("ended", (why, error) => no(error ?? new Error(`ended (${why}) before it was acknowledged`)));
    });
    this.acknowledged.catch(() => {});
  }

  start() {
    if (this.done) return;
    this.controller?.abort();
    const controller = (this.controller = new AbortController());
    this.client.request("subscriptions/listen", { notifications: this.notifications }, {
      signal: controller.signal, timeoutMs: Infinity,
      onNotification: (m) => {
        if (m.method === "notifications/subscriptions/acknowledged") {
          this.honored = m.params.notifications;
          this.emit("acknowledged", this.honored);
          return;
        }
        this.onNotification(m);
        this.emit("notification", m);
      },
    }).then(() => this.#end("server"), (error) => {
      if (controller.signal.aborted || controller !== this.controller) return; // closed by us, or started again
      if (error.name === "ConnectionClosed") return; // listened again when the socket is back
      this.#end("error", error);
    });
  }

  close() {
    if (this.done) return;
    this.controller?.abort();
    this.#end("client");
  }

  #end(why, error) {
    if (this.done) return;
    this.done = true;
    this.client.subs.delete(this);
    this.emit("ended", why, error);
  }
}

const key = (id) => JSON.stringify(id);
const timeoutError = (ms) => Object.assign(new Error(`no answer in ${ms} ms`), { name: "TimeoutError" });

function settle(m) {
  if (m.error) throw new McpError(m.error.code, m.error.message, m.error.data);
  return m.result;
}

/** The JSON messages in an SSE stream. */
async function* events(body) {
  let buffer = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    for (let at; (at = buffer.search(/\r?\n\r?\n/)) >= 0;) {
      const event = buffer.slice(0, at);
      buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, "");
      const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data) continue;
      try { yield JSON.parse(data); } catch { /* not JSON: skip it */ }
    }
  }
}
