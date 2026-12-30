/**
 * The connector's side of MDSP: what an MCP server adds to speak it.
 *
 *   const mdsp = new Connector({ onEvent: (event, session) => ({ decision: "allow" }) });
 *   mdsp.attach(httpServer);                 // upgrades GET /mcp/duplex
 *   capabilities.experimental = { mdsp: mdsp.capability("wss://you.example/mcp/duplex") };
 *   mdsp.push(sessionId, [{ id: "x", text: "…", at: "next_step" }]);
 *
 * It answers lifecycle events (holding a cause once, then letting its
 * retry through), sends context and messages said once, replays what was
 * sent and not told when a host reconnects, and keeps the same session
 * whether the host is on the socket or falling back to plain MCP requests
 * (section 4.3), where pushes ride the next event's answer.
 */

import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer, type WebSocket } from "ws";

import { fitBudget, Ledger } from "./context.js";
import { SocketMcpTransport } from "./mcp.js";
import { Peer, RpcError, type SocketLike } from "./peer.js";
import {
  LIFECYCLE_EVENTS,
  METHODS,
  SUBPROTOCOL,
  VERSION,
  type Budgets,
  type ConnectorCapability,
  type ContextItem,
  type EventResult,
  type HostCapability,
  type LifecycleEvent,
  type LifecycleEventName,
  type MessageItem,
  type ToolDescription,
} from "./protocol.js";

/** One host session, on the socket or not. */
export class Session {
  /** what the host offered (its budgets above all), once it said */
  host?: HostCapability;
  budgets: Budgets = {};
  /** tokens added to this session's context so far */
  used = 0;
  readonly context = new Ledger<ContextItem>();
  readonly messages = new Ledger<MessageItem>();
  /** the causes held once already: their retries pass (section 6.4) */
  readonly held = new Set<string>();
  /** the highest event `seq` answered */
  lastSeq = 0;
  peer?: Peer;
  /** the MCP session on the socket, when the connector carries one */
  mcp?: SocketMcpTransport;
  /** whatever `authenticate` said of the caller */
  user?: unknown;

  constructor(readonly id: string) {}

  get connected(): boolean {
    return !!this.peer?.open;
  }
}

export interface ConnectorOptions {
  /** the lifecycle events it wants (default: all of them) */
  events?: LifecycleEventName[];
  /** answer an event; nothing (or `allow`) costs the model nothing */
  onEvent?: (event: LifecycleEvent, session: Session) => EventResult | void | Promise<EventResult | void>;
  /** a model's answer to a message pushed with `reply` */
  onReply?: (reply: { id: string; text: string; thread?: string }, session: Session) => void;
  /** a host's socket opened (first or again) */
  onSession?: (session: Session) => void;
  onClose?: (session: Session) => void;
  /** who is asking, from the upgrade request (its `Authorization` header,
   * above all); throw or return false to refuse with 401 */
  authenticate?: (request: IncomingMessage) => unknown | Promise<unknown>;
  /** give the socket's MCP session a server: called once per socket with a
   * transport to `server.connect(transport)` to */
  mcp?: (transport: SocketMcpTransport, session: Session) => void | Promise<void>;
  /** ping the socket this often (ms); a host that stops answering is closed */
  pingMs?: number;
  /** a hold whose cause repeats is let through (default true) */
  holdOnce?: boolean;
}

/** What makes two calls the same cause for a hold: the event, the tool and
 * what it changes. */
export function causeOf(event: LifecycleEvent): string {
  const { tool, effect } = event.payload;
  return JSON.stringify([event.event, tool ?? "", effect?.paths ?? [], effect?.changes ?? [], effect?.breaks ?? []]);
}

export class Connector {
  private readonly sessions = new Map<string, Session>();
  private wss?: WebSocketServer;

  constructor(private readonly options: ConnectorOptions = {}) {}

  /** The capability for the MCP `initialize` result
   * (`capabilities.experimental.mdsp`), with the socket's address. */
  capability(url?: string): ConnectorCapability {
    return {
      version: VERSION,
      ...(url ? { url } : {}),
      events: this.options.events ?? [...LIFECYCLE_EVENTS],
      push: true,
      messages: true,
    };
  }

  session(id: string): Session {
    let session = this.sessions.get(id);
    if (!session) {
      session = new Session(id);
      this.sessions.set(id, session);
    }
    return session;
  }

  allSessions(): Session[] {
    return [...this.sessions.values()];
  }

  /** Take the MDSP upgrade on an HTTP server: `GET <path>` with
   * `Sec-WebSocket-Protocol: mdsp.0` and the MCP session in
   * `Mcp-Session-Id`. Other upgrades are left alone. */
  attach(server: Server, path = "/mcp/duplex"): this {
    this.wss ??= new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
    });
    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== path) return;
      void this.upgrade(request, socket, head);
    });
    return this;
  }

  /** The upgrade itself, for a server that routes upgrades on its own. */
  async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.wss ??= new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has(SUBPROTOCOL) ? SUBPROTOCOL : false) });
    const offered = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    if (!offered.includes(SUBPROTOCOL)) {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nMDSP needs Sec-WebSocket-Protocol: mdsp.0\n");
      return;
    }
    const sessionId = String(request.headers["mcp-session-id"] ?? "").trim();
    if (!sessionId) {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nMDSP needs the MCP session in Mcp-Session-Id\n");
      return;
    }
    let user: unknown = true;
    if (this.options.authenticate) {
      try {
        user = await this.options.authenticate(request);
      } catch {
        user = false;
      }
      if (!user) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n\r\nnot signed in\n");
        return;
      }
    }
    this.wss.handleUpgrade(request, socket, head, (ws: WebSocket) => this.accept(ws as unknown as SocketLike, sessionId, user));
  }

  /** A socket already upgraded (by any WebSocket library) for one session. */
  accept(socket: SocketLike, sessionId: string, user?: unknown): Session {
    const session = this.session(sessionId);
    session.user = user;
    session.peer?.close(4000, "replaced by a newer socket for this session");
    const peer = new Peer(socket, {
      request: (method, params) => this.request(session, method, params),
      notification: (method, params) => this.notification(session, method, params),
      mcp: (message) => {
        if (session.mcp) session.mcp.deliver(message);
        else if ("method" in message && "id" in message) {
          peer.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "this MDSP socket carries no MCP session" } });
        }
      },
      closed: () => {
        if (session.peer === peer) session.peer = undefined;
        session.mcp?.closed();
        this.options.onClose?.(session);
      },
    });
    session.peer = peer;
    // a new socket is a new MCP connection: its own transport, its own server
    session.mcp = undefined;
    if (this.options.mcp) {
      session.mcp = new SocketMcpTransport(peer, sessionId);
      void this.options.mcp(session.mcp, session);
    }
    this.keepAlive(socket);
    this.options.onSession?.(session);
    return session;
  }

  /**
   * MDSP requests that came over plain MCP (section 4.3: a host with no
   * socket sends lifecycle events as ordinary requests). Register this on
   * the MCP server for the MDSP methods; an event's answer then carries the
   * session's pushes not yet told.
   */
  async handleRequest(sessionId: string, method: string, params: unknown): Promise<unknown> {
    return this.request(this.session(sessionId), method, params, true);
  }

  /** MDSP notifications that came over plain MCP. */
  handleNotification(sessionId: string, method: string, params: unknown): void {
    this.notification(this.session(sessionId), method, params);
  }

  /**
   * Put context in front of the model (`context/push`). Items told before
   * in this session are left out; the rest go now on the socket, or ride the
   * next event's answer when the host has none. Returns the items sent.
   */
  push(sessionId: string, items: ContextItem[]): ContextItem[] {
    const session = this.session(sessionId);
    const { kept } = fitBudget(items.filter((item) => !session.context.wasTold(item.id)), session.budgets.push);
    const fresh = session.context.send(kept);
    if (fresh.length && session.connected) session.peer!.notify(METHODS.push, { session: sessionId, items: fresh });
    return fresh;
  }

  /** A person's or another agent's message to the model (`message/push`). */
  message(sessionId: string, message: MessageItem): boolean {
    const session = this.session(sessionId);
    const [fresh] = session.messages.send([message]);
    if (fresh && session.connected) session.peer!.notify(METHODS.message, { session: sessionId, ...fresh });
    return !!fresh;
  }

  /** The menu's change itself (`tools/changed`), to one session or, with
   * `"*"`, to every connected one. */
  changeTools(sessionId: string | "*", change: { added?: ToolDescription[]; removed?: string[]; changed?: ToolDescription[] }): void {
    const params = { added: change.added ?? [], removed: change.removed ?? [], changed: change.changed ?? [] };
    const targets = sessionId === "*" ? this.allSessions() : [this.session(sessionId)];
    for (const session of targets) if (session.connected) session.peer!.notify(METHODS.toolsChanged, params);
  }

  /** Stop taking upgrades and close every socket. */
  close(): void {
    for (const session of this.sessions.values()) session.peer?.close(1001, "the connector is going away");
    this.wss?.close();
  }

  private async request(session: Session, method: string, params: unknown, fallback = false): Promise<unknown> {
    switch (method) {
      case METHODS.event:
        return this.event(session, params as LifecycleEvent, fallback);
      case METHODS.resume: {
        // the host (re)connected: what it offers, what it already told, and
        // the pushes to send again
        const { capability, told, last_seq } = (params ?? {}) as { capability?: HostCapability; told?: string[]; last_seq?: number };
        if (capability) {
          session.host = capability;
          session.budgets = { ...capability.budgets };
        }
        session.context.markTold(told ?? []);
        session.messages.markTold(told ?? []);
        const items = session.context.replay();
        const messages = session.messages.replay();
        return { resumed: true, last_seq: Math.max(session.lastSeq, last_seq ?? 0), items, messages };
      }
      default:
        throw new RpcError(-32601, `${method} is not a request`);
    }
  }

  private notification(session: Session, method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case METHODS.told:
        session.context.markTold((p.ids as string[]) ?? []);
        session.messages.markTold((p.ids as string[]) ?? []);
        return;
      case METHODS.dropped:
        session.context.markDropped((p.ids as string[]) ?? []);
        session.messages.markDropped((p.ids as string[]) ?? []);
        return;
      case METHODS.budget:
        session.budgets = { ...session.budgets, ...(p as Budgets) };
        return;
      case METHODS.reply:
        this.options.onReply?.({ id: String(p.id ?? ""), text: String(p.text ?? ""), ...(p.thread ? { thread: String(p.thread) } : {}) }, session);
        return;
      default:
    }
  }

  private async event(session: Session, event: LifecycleEvent, fallback: boolean): Promise<EventResult> {
    if (!event || typeof event !== "object" || !LIFECYCLE_EVENTS.includes(event.event)) {
      throw new RpcError(-32602, "not a lifecycle event");
    }
    session.lastSeq = Math.max(session.lastSeq, event.seq ?? 0);
    const wanted = this.options.events ?? LIFECYCLE_EVENTS;
    let answer: EventResult = {};
    if (wanted.includes(event.event) && this.options.onEvent) {
      answer = (await this.options.onEvent(event, session)) ?? {};
    }
    // held once: the same cause again passes, so a hold never walls a model in
    if (answer.decision === "hold" && this.options.holdOnce !== false) {
      const cause = causeOf(event);
      if (session.held.has(cause)) answer = { ...answer, decision: "warn", reason: undefined, once: undefined };
      else {
        session.held.add(cause);
        answer = { ...answer, once: true };
      }
    }
    // said once, then within the event's budget and the session's
    const fresh = (answer.context ?? []).filter((item) => !session.context.wasTold(item.id));
    const pending = fallback ? session.context.untold().filter((item) => !fresh.some((f) => f.id === item.id)) : [];
    const budget = Math.min(event.budget_tokens ?? Infinity, session.budgets.event ?? Infinity, remaining(session));
    const { kept, cut, tokens } = fitBudget([...fresh, ...pending], Number.isFinite(budget) ? budget : undefined);
    session.context.send(kept);
    session.used += tokens;
    const result: EventResult = { decision: answer.decision ?? "allow" };
    if (answer.reason && result.decision === "hold") result.reason = answer.reason;
    if (answer.once && result.decision === "hold") result.once = true;
    if (kept.length) result.context = kept;
    result.usage = { tokens, ...(cut.length ? { cut } : {}) };
    return result;
  }

  private keepAlive(socket: SocketLike): void {
    const ms = this.options.pingMs ?? 30_000;
    const ws = socket as unknown as WebSocket;
    if (ms <= 0 || typeof ws.ping !== "function") return;
    let alive = true;
    ws.on("pong", () => {
      alive = true;
    });
    const timer = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        // closing
      }
    }, ms);
    timer.unref?.();
    ws.on("close", () => clearInterval(timer));
  }
}

function remaining(session: Session): number {
  return session.budgets.session === undefined ? Infinity : Math.max(0, session.budgets.session - session.used);
}
