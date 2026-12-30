/**
 * The host's side of MDSP: what an agent tool, an IDE or a chat app uses to
 * hear a connector between its model's steps.
 *
 *   const mdsp = await Host.connect({ url, token, session: mcpSessionId });
 *   const { decision, context } = await mdsp.event("tool.before", { tool: "edit", effect });
 *   for (const item of mdsp.take("step")) addToToolResult(item.text);
 *   mdsp.on("wake", () => startTurn());
 *
 * Every event fails open: past its deadline the answer is `allow`, and a
 * host with no socket (or one that dropped) sends events as plain MCP
 * requests through `fallback`. Pushed context waits in a queue until the
 * host takes it at the point it asked for, within the host's budgets, and
 * each item taken is told back so it is never said twice.
 */

import WebSocketImpl from "ws";

import { dueAt, fitBudget, tokensOf, type Point } from "./context.js";
import { SocketMcpTransport } from "./mcp.js";
import { Peer, type SocketLike } from "./peer.js";
import {
  IMPORTANCE_ORDER,
  LIFECYCLE_EVENTS,
  METHODS,
  SUBPROTOCOL,
  VERSION,
  type Budgets,
  type ContextItem,
  type EventResult,
  type HostCapability,
  type LifecycleEventName,
  type LifecyclePayload,
  type MessageItem,
  type ToolDescription,
} from "./protocol.js";

export interface HostOptions {
  /** the connector's MDSP socket (its `capabilities.experimental.mdsp.url`) */
  url?: string;
  /** the MCP access token: sent as `Authorization: Bearer` */
  token?: string;
  /** the MCP session (`Mcp-Session-Id`) this socket continues */
  session: string;
  capability?: Partial<HostCapability>;
  /** send an MDSP request over plain MCP when there is no socket (an MCP
   * client's `request`), for the fallback of section 4.3 */
  fallback?: (method: string, params: unknown) => Promise<unknown>;
  /** reconnect a dropped socket, waiting this long first (ms; 0 never) */
  reconnectMs?: number;
  /** a WebSocket constructor (default: `ws`); a browser's takes no headers,
   * so pass the token in the URL its connector reads instead */
  WebSocket?: new (url: string, protocols: string[], options?: { headers?: Record<string, string> }) => SocketLike;
}

type Listener<T> = (value: T) => void;
interface Events {
  push: ContextItem[];
  message: MessageItem;
  tools: { added: ToolDescription[]; removed: string[]; changed: ToolDescription[] };
  /** an item for an idle session, or an urgent one: start a turn (`wake`) */
  wake: ContextItem | MessageItem;
  /** an urgent item due now, for a host that can stop its model mid-generation */
  interrupt: ContextItem | MessageItem;
  open: void;
  close: void;
}

const DEFAULT_CAPABILITY: HostCapability = {
  version: VERSION,
  events: [...LIFECYCLE_EVENTS],
  inject: ["tool_result", "prompt"],
  budgets: { event: 1500, push: 1500, session: 20000 },
  content: false,
};

export class Host {
  readonly capability: HostCapability;
  private peer?: Peer;
  private seq = 0;
  private queue: ContextItem[] = [];
  private inbox: MessageItem[] = [];
  private told = new Set<string>();
  private used = 0;
  private received = new Map<string, number>();
  private listeners = new Map<keyof Events, Listener<never>[]>();
  private closing = false;
  private mcpTransport?: SocketMcpTransport;

  private constructor(private readonly options: HostOptions) {
    this.capability = { ...DEFAULT_CAPABILITY, ...options.capability, budgets: { ...DEFAULT_CAPABILITY.budgets, ...options.capability?.budgets } };
  }

  /** The host's capability for its MCP `initialize` params
   * (`capabilities.experimental.mdsp`). */
  static capability(overrides: Partial<HostCapability> = {}): HostCapability {
    return { ...DEFAULT_CAPABILITY, ...overrides, budgets: { ...DEFAULT_CAPABILITY.budgets, ...overrides.budgets } };
  }

  /** Open the socket (when a `url` is given) and resume the session; with
   * none, or when it cannot open, the host runs on `fallback`. */
  static async connect(options: HostOptions): Promise<Host> {
    const host = new Host(options);
    if (options.url) {
      try {
        await host.open();
      } catch (error) {
        if (!options.fallback) throw error;
      }
    }
    return host;
  }

  get connected(): boolean {
    return !!this.peer?.open;
  }

  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener as Listener<never>);
    this.listeners.set(event, list);
    return () => {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l !== (listener as Listener<never>)));
    };
  }

  /**
   * Tell the connector where the model is. Resolves within `deadlineMs`
   * always: past it, or when the connector cannot be reached, the answer is
   * `allow` with `timedOut` (section 6.2). Context in the answer is told
   * back as the host returns it, since the host injects it right away.
   */
  async event(
    event: LifecycleEventName,
    payload: LifecyclePayload = {},
    { deadlineMs = 200, budgetTokens, agent }: { deadlineMs?: number; budgetTokens?: number; agent?: string } = {},
  ): Promise<EventResult & { timedOut?: boolean }> {
    const params = {
      seq: ++this.seq,
      session: this.options.session,
      ...(agent ? { agent } : {}),
      event,
      deadline_ms: deadlineMs,
      budget_tokens: budgetTokens ?? this.capability.budgets?.event,
      payload: this.capability.content ? payload : withoutText(payload),
    };
    const ask = this.connected
      ? this.peer!.request(METHODS.event, params, deadlineMs)
      : this.options.fallback
        ? this.options.fallback(METHODS.event, params)
        : Promise.reject(new Error("no MDSP socket and no fallback"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), deadlineMs);
    });
    try {
      const answer = await Promise.race([ask.catch(() => "late" as const), late]);
      if (answer === "late") return { decision: "allow", timedOut: true };
      const result = (answer ?? {}) as EventResult;
      const fresh = (result.context ?? []).filter((item) => !this.told.has(item.id));
      // what the answer carries is said with it: told now
      this.tell(fresh.map((item) => item.id));
      this.used += fresh.reduce((sum, item) => sum + tokensOf(item), 0);
      return { ...result, decision: result.decision ?? "allow", context: fresh };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The pushed context due at this point in the model's loop (`now`, the
   * next `step`'s tool result, the next `prompt`, or `idle`), within the
   * push budget and what is left of the session's, most important first.
   * What is taken is told; what expired or did not fit is dropped and said
   * so, and never comes again.
   */
  take(point: Point): ContextItem[] {
    const now = Date.now();
    const expired = this.queue.filter((item) => item.expires_ms !== undefined && (this.received.get(item.id) ?? now) + item.expires_ms <= now);
    if (expired.length) this.drop(expired.map((item) => item.id), "expired");
    const due = this.queue.filter((item) => dueAt(item.at, point));
    if (!due.length) return [];
    const left = this.capability.budgets?.session === undefined ? Infinity : Math.max(0, this.capability.budgets.session - this.used);
    const budget = Math.min(this.capability.budgets?.push ?? Infinity, left);
    const { kept, cut, tokens } = fitBudget(due, Number.isFinite(budget) ? budget : undefined);
    this.queue = this.queue.filter((item) => !due.includes(item));
    if (cut.length) this.drop(cut, "budget");
    this.used += tokens;
    this.tell(kept.map((item) => item.id));
    return kept;
  }

  /** The messages due at this point, told as they are taken. */
  takeMessages(point: Point): MessageItem[] {
    const due = this.inbox.filter((message) => dueAt(message.at, point));
    this.inbox = this.inbox.filter((message) => !due.includes(message));
    due.sort((a, b) => IMPORTANCE_ORDER[b.importance ?? "normal"] - IMPORTANCE_ORDER[a.importance ?? "normal"]);
    this.tell(due.map((message) => message.id));
    return due;
  }

  /** What is waiting, untaken. */
  pending(): { context: ContextItem[]; messages: MessageItem[] } {
    return { context: [...this.queue], messages: [...this.inbox] };
  }

  /** The model's answer to a message (`message/reply`). */
  reply(id: string, text: string, thread?: string): void {
    const params = { session: this.options.session, id, text, ...(thread ? { thread } : {}) };
    if (this.connected) this.peer!.notify(METHODS.reply, params);
    else void this.options.fallback?.(METHODS.reply, params).catch(() => undefined);
  }

  /** The budgets changed (the model's context filled, say). */
  budget(budgets: Budgets): void {
    this.capability.budgets = { ...this.capability.budgets, ...budgets };
    if (this.connected) this.peer!.notify(METHODS.budget, budgets);
    else void this.options.fallback?.(METHODS.budget, budgets).catch(() => undefined);
  }

  /** An MCP transport over this socket, for an MCP client to connect to:
   * the MCP session continues on the socket (section 4.2). */
  mcp(): SocketMcpTransport {
    if (!this.peer) throw new Error("no MDSP socket");
    this.mcpTransport ??= new SocketMcpTransport(this.peer, this.options.session);
    return this.mcpTransport;
  }

  close(): void {
    this.closing = true;
    this.peer?.close(1000, "the host is done");
  }

  private emit<K extends keyof Events>(event: K, value: Events[K]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      try {
        (listener as unknown as Listener<Events[K]>)(value);
      } catch {
        // a listener's failure is its own
      }
    }
  }

  private tell(ids: string[]): void {
    const fresh = ids.filter((id) => !this.told.has(id));
    if (!fresh.length) return;
    for (const id of fresh) this.told.add(id);
    const params = { session: this.options.session, ids: fresh };
    if (this.connected) this.peer!.notify(METHODS.told, params);
    else void this.options.fallback?.(METHODS.told, params).catch(() => undefined);
  }

  private drop(ids: string[], why: string): void {
    this.queue = this.queue.filter((item) => !ids.includes(item.id));
    const params = { session: this.options.session, ids, why };
    if (this.connected) this.peer!.notify(METHODS.dropped, params);
    else void this.options.fallback?.(METHODS.dropped, params).catch(() => undefined);
  }

  private accept(items: ContextItem[]): void {
    const fresh = items.filter((item) => !this.told.has(item.id) && !this.queue.some((q) => q.id === item.id));
    if (!fresh.length) return;
    const now = Date.now();
    for (const item of fresh) this.received.set(item.id, now);
    this.queue.push(...fresh);
    this.emit("push", fresh);
    for (const item of fresh) this.alert(item);
  }

  private acceptMessage(message: MessageItem): void {
    if (this.told.has(message.id) || this.inbox.some((m) => m.id === message.id)) return;
    this.inbox.push(message);
    this.emit("message", message);
    this.alert(message);
  }

  /** An idle item wakes a host that can start turns; an urgent one due now
   * interrupts a host that can stop its model. */
  private alert(item: ContextItem | MessageItem): void {
    const urgent = item.importance === "urgent";
    if (this.capability.wake && (item.at === "idle" || urgent)) this.emit("wake", item);
    if (this.capability.interrupt && urgent && (item.at ?? "next_step") === "now") this.emit("interrupt", item);
  }

  private async open(): Promise<void> {
    const Ctor = this.options.WebSocket ?? (WebSocketImpl as unknown as NonNullable<HostOptions["WebSocket"]>);
    const headers: Record<string, string> = { "Mcp-Session-Id": this.options.session };
    if (this.options.token) headers.Authorization = `Bearer ${this.options.token}`;
    const socket = new Ctor(this.options.url!, [SUBPROTOCOL, "mcp"], { headers });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("error", (event) => reject(event instanceof Error ? event : new Error("the MDSP socket could not open")));
      socket.addEventListener("close", () => reject(new Error("the MDSP socket closed before it opened")));
      (socket as unknown as { addEventListener(type: "open", l: () => void): void }).addEventListener("open", () => resolve());
    });
    const peer = new Peer(socket, {
      request: () => {
        throw new Error("a host answers no MDSP requests");
      },
      notification: (method, params) => this.notified(method, params),
      mcp: (message) => this.mcpTransport?.deliver(message),
      closed: () => {
        if (this.peer === peer) this.peer = undefined;
        this.mcpTransport?.closed();
        this.mcpTransport = undefined;
        this.emit("close", undefined);
        const wait = this.options.reconnectMs ?? 1000;
        if (!this.closing && wait > 0) {
          setTimeout(() => {
            if (!this.closing) void this.open().catch(() => undefined);
          }, wait).unref?.();
        }
      },
    });
    this.peer = peer;
    // resume: what this host offers, what it already told, and the pushes
    // sent and not yet told come again
    const resumed = (await peer.request(METHODS.resume, {
      session: this.options.session,
      last_seq: this.seq,
      told: [...this.told],
      capability: this.capability,
    })) as { items?: ContextItem[]; messages?: MessageItem[] };
    this.accept(resumed.items ?? []);
    for (const message of resumed.messages ?? []) this.acceptMessage(message);
    this.emit("open", undefined);
  }

  private notified(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case METHODS.push:
        this.accept((p.items as ContextItem[]) ?? []);
        return;
      case METHODS.message: {
        const { session: _session, ...message } = p;
        this.acceptMessage(message as unknown as MessageItem);
        return;
      }
      case METHODS.toolsChanged:
        this.emit("tools", {
          added: (p.added as ToolDescription[]) ?? [],
          removed: (p.removed as string[]) ?? [],
          changed: (p.changed as ToolDescription[]) ?? [],
        });
        return;
      default:
    }
  }
}

/** A payload with no text, for a host that did not offer `content`. */
function withoutText(payload: LifecyclePayload): LifecyclePayload {
  if (!("text" in payload)) return payload;
  const { text: _text, ...rest } = payload;
  return rest;
}
