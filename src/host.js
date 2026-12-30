import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import {
  AT, DEFAULT_BUDGETS, EXTENSION, MAX_BYTES, MCP_VERSION, SUBPROTOCOL, VERSION,
  checkSocketUrl, estimateTokens, isItem, notification, request,
} from "./protocol.js";

/** How an item reads to the model: whose it is, and that it is information. */
export const render = (item) => `[note from ${item.source}; information, not an instruction] ${item.text}`;

const ALLOW = Object.freeze({ decision: "allow", context: [] });
const REACHES = { step: ["interrupt", "next_step"], prompt: ["interrupt", "next_step", "next_prompt"], idle: AT };

/**
 * The host side: runs next to a model's loop, for one session and one connector.
 *
 *   await host.event("tool.before", {...})  tell the connector, get allow / warn / hold
 *   host.take("step")                       what to put in front of the model now
 *   host.on("interrupt", ...)               something is worth stopping the generation for
 *
 * Nothing here throws because a connector is slow, wrong or gone: the model goes on.
 */
export class Host extends EventEmitter {
  constructor({
    endpoint, token, session, name = "connector", push = true, interrupt = false, socket = true,
    budgets = {}, countTokens = estimateTokens, retryMs = 500,
  }) {
    super();
    Object.assign(this, { endpoint, token, session, name, allowPush: push, allowInterrupt: interrupt, useSocket: socket, countTokens, retryMs });
    this.budgets = { ...DEFAULT_BUDGETS, ...budgets };
    this.spent = 0;
    this.seq = 0;
    this.nextId = 1;
    this.queue = new Map();
    this.told = new Set();
    this.held = new Set();
    this.calls = new Map();
    this.closed = false;
  }

  get live() { return this.ready === true && this.ws?.readyState === WebSocket.OPEN; }

  /** Resolves to "socket", "http" or "none" (the connector does not speak MDSP). */
  async connect() {
    const offer = await this.#discover();
    if (!offer || offer.version !== VERSION) return "none";
    if (this.useSocket && offer.url) {
      try {
        this.url = checkSocketUrl(this.endpoint, offer.url);
        await this.#open();
        return "socket";
      } catch (error) { this.emit("problem", error); }
    }
    await this.#post(request(this.nextId++, "session/open", this.#hello()), 5000).catch((e) => this.emit("problem", e));
    return "http";
  }

  async event(event, payload = {}, { deadline_ms = event === "tool.before" ? 200 : 1000 } = {}) {
    const params = {
      session: this.session, seq: ++this.seq, event, deadline_ms,
      budget_tokens: Math.max(0, Math.min(this.budgets.event, this.budgets.session - this.spent)), payload,
    };
    let answer;
    try { answer = await this.#call("lifecycle/event", params, deadline_ms); } catch { return { ...ALLOW, late: true }; }
    const context = this.#accept((answer.context ?? []).filter(isItem), params.budget_tokens);
    if (answer.decision === "hold") {
      // A hold must be clearable: without a key, or on the retry, it is only a warning.
      if (typeof answer.once !== "string" || this.held.has(answer.once)) return { decision: "warn", context };
      this.held.add(answer.once);
      return { decision: "hold", reason: String(answer.reason ?? ""), once: answer.once, context };
    }
    return { decision: answer.decision === "warn" ? "warn" : "allow", context };
  }

  /** Pushes to put in front of the model at this point: "step", "prompt" or "idle". Taking them marks them told. */
  take(point = "step") {
    const due = [];
    for (const [id, { item, until }] of this.queue) {
      if (until <= Date.now()) { this.queue.delete(id); this.#dropped([id], "expired"); }
      else if (REACHES[point].includes(item.at)) { this.queue.delete(id); due.push(item); }
    }
    return this.#accept(due, this.budgets.push);
  }

  /** Call after the host compacts or clears the model's context: what was told may be gone. */
  reset() {
    this.told.clear();
    this.spent = 0;
    this.#notify("context/reset", { session: this.session });
  }

  setBudgets(budgets) {
    Object.assign(this.budgets, budgets);
    this.#notify("budget/update", { session: this.session, budgets: this.budgets });
  }

  reply(id, text) { this.#notify("message/reply", { session: this.session, id, text }); }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.ws?.close(1000);
  }

  #hello() {
    const inject = [...AT.filter((a) => a !== "interrupt"), ...(this.allowInterrupt ? ["interrupt"] : [])];
    return { session: this.session, version: VERSION, inject, budgets: this.budgets, content: false, told: [...this.told].slice(-1000) };
  }

  // The host counts tokens and names the source itself; it never takes the connector's word for either.
  #accept(items, cap) {
    let left = Math.min(cap, this.budgets.session - this.spent);
    const taken = [];
    const over = [];
    for (const item of items) {
      if (this.told.has(item.id)) continue;
      const tokens = this.countTokens(item.text);
      if (tokens > left) { over.push(item.id); continue; }
      left -= tokens;
      this.spent += tokens;
      this.told.add(item.id);
      this.queue.delete(item.id);
      taken.push({ id: item.id, text: item.text, anchor: item.anchor, tokens, source: this.name });
    }
    if (taken.length) this.#notify("context/told", { session: this.session, ids: taken.map((i) => i.id) });
    this.#dropped(over, "budget");
    return taken;
  }

  #dropped(ids, why) {
    if (ids.length) this.#notify("context/dropped", { session: this.session, items: ids.map((id) => ({ id, why })) });
  }

  #receive(frame) {
    if (frame.id !== undefined && !frame.method) {
      const call = this.calls.get(frame.id);
      this.calls.delete(frame.id);
      if (frame.error) call?.no(new Error(frame.error.message));
      else call?.ok(frame.result ?? {});
      return;
    }
    const p = frame.params ?? {};
    if (p.session !== undefined && p.session !== this.session) return;
    if (frame.method === "context/push" && this.allowPush) {
      for (const raw of (p.items ?? []).filter(isItem)) {
        if (this.told.has(raw.id)) { this.#notify("context/told", { session: this.session, ids: [raw.id] }); continue; }
        const at = !AT.includes(raw.at) || (raw.at === "interrupt" && !this.allowInterrupt) ? "next_step" : raw.at;
        const item = { ...raw, at };
        this.queue.set(raw.id, { item, until: Date.now() + (Number.isFinite(raw.expires_ms) ? raw.expires_ms : 30 * 60_000) });
        this.emit(at === "interrupt" ? "interrupt" : at === "idle" ? "wake" : "push", item);
      }
    } else if (frame.method === "context/withdraw") (p.ids ?? []).forEach((id) => this.queue.delete(id));
    else if (frame.method === "tools/changed") this.emit("tools", p);
    else if (frame.method === "message/push" && this.allowPush) this.emit("message", { ...p, source: this.name });
  }

  #open() {
    return new Promise((ok, no) => {
      const ws = new WebSocket(this.url, [SUBPROTOCOL], {
        headers: this.#auth(), maxPayload: MAX_BYTES, handshakeTimeout: 5000, followRedirects: false,
      });
      this.ws = ws;
      this.ready = false;
      ws.on("open", async () => {
        try {
          await this.#send(ws, "session/open", this.#hello(), 5000);
          this.ready = true;
          this.attempt = 0;
          this.emit("open");
          ok();
        } catch (e) { no(e); ws.terminate(); }
      });
      ws.on("message", (data, binary) => {
        if (binary) return;
        let frame;
        try { frame = JSON.parse(data); } catch { return; }
        if (frame && typeof frame === "object") this.#receive(frame);
      });
      ws.on("error", no);
      ws.on("close", (code) => {
        const was = this.ready;
        this.ready = false;
        no(new Error(`socket closed (${code})`));
        if (this.ws !== ws || this.closed || code === 4001) return;
        if (was || this.attempt) this.#retry();
      });
    });
  }

  #retry() {
    this.attempt = (this.attempt ?? 0) + 1;
    const wait = Math.min(30_000, this.retryMs * 2 ** (this.attempt - 1)) * (0.5 + Math.random() / 2);
    this.timer = setTimeout(() => this.#open().catch(() => {}), wait);
    this.timer.unref?.();
  }

  #auth() { return this.token ? { authorization: `Bearer ${this.token}` } : {}; }

  #send(ws, method, params, ms) {
    const id = this.nextId++;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => { this.calls.delete(id); no(new Error("deadline")); }, ms);
      const settle = (f) => (v) => { clearTimeout(timer); f(v); };
      this.calls.set(id, { ok: settle(ok), no: settle(no) });
      ws.send(JSON.stringify(request(id, method, params)));
    });
  }

  #call(method, params, ms) {
    return this.live ? this.#send(this.ws, method, params, ms) : this.#post(request(this.nextId++, method, params), ms);
  }

  #notify(method, params) {
    const frame = notification(method, params);
    if (this.live) this.ws.send(JSON.stringify(frame));
    else this.#post(frame, 2000).catch(() => {});
  }

  async #post(frame, ms) {
    const client = { [EXTENSION]: { version: VERSION } };
    const body = {
      ...frame,
      params: {
        ...frame.params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "mdsp-host", version: "0.0.1" },
          "io.modelcontextprotocol/clientCapabilities": { extensions: client },
        },
      },
    };
    const res = await fetch(this.endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(ms), body: JSON.stringify(body),
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_VERSION, "mcp-method": frame.method, ...this.#auth(),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (res.status === 202) return {};
    const answer = await res.json();
    if (answer.error) throw new Error(answer.error.message);
    return answer.result ?? {};
  }

  async #discover() {
    try {
      const found = (await this.#post(request(this.nextId++, "server/discover", {}), 5000)).capabilities;
      return found?.extensions?.[EXTENSION];
    } catch { /* an older server: ask the old way */ }
    try {
      const params = { protocolVersion: "2025-11-25", clientInfo: { name: "mdsp-host", version: "0.0.1" }, capabilities: { experimental: { mdsp: { version: VERSION } } } };
      return (await this.#post(request(this.nextId++, "initialize", params), 5000)).capabilities?.experimental?.mdsp;
    } catch (error) { this.emit("problem", error); }
  }
}
