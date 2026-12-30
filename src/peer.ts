/**
 * One end of an MDSP socket: JSON-RPC 2.0, one message a text frame
 * (section 4.2). MDSP's own methods are answered here; every other message
 * is MCP's and goes to `onMcp` untouched, so an MCP session runs on the same
 * socket. MDSP's requests take ids of their own (`mdsp:<n>`), so the answers
 * never meet MCP's.
 */

import {
  isMdspMethod,
  isNotification,
  isRequest,
  isResponse,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./protocol.js";

/** What MDSP needs of a socket: the browser's WebSocket and `ws` both fit. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code?: number; reason?: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

const OPEN = 1;
const OWN_ID = "mdsp:";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface PeerHandlers {
  /** an MDSP request: its result, or throw an `RpcError` */
  request(method: string, params: unknown): unknown | Promise<unknown>;
  /** an MDSP notification */
  notification(method: string, params: unknown): void;
  /** anything MCP's: requests, notifications and answers, as they came */
  mcp?(message: JsonRpcMessage): void;
  closed?(code: number | undefined): void;
}

export class Peer {
  private next = 0;
  private waiting = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();

  constructor(
    readonly socket: SocketLike,
    private readonly handlers: PeerHandlers,
  ) {
    socket.addEventListener("message", (event) => this.received(event.data));
    socket.addEventListener("close", (event) => {
      for (const [, wait] of this.waiting) {
        if (wait.timer) clearTimeout(wait.timer);
        wait.reject(new Error("the MDSP socket closed"));
      }
      this.waiting.clear();
      this.handlers.closed?.(event.code);
    });
    socket.addEventListener("error", () => {
      // a socket error is followed by its close, which settles everything
    });
  }

  get open(): boolean {
    return this.socket.readyState === OPEN;
  }

  /** Send a JSON-RPC message as it is (MCP's go out this way). */
  send(message: JsonRpcMessage): void {
    if (this.open) this.socket.send(JSON.stringify(message));
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  /** An MDSP request; rejects past `timeoutMs`, or when the socket closes. */
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.open) return Promise.reject(new Error("the MDSP socket is not open"));
    const id = `${OWN_ID}${++this.next}`;
    return new Promise((resolve, reject) => {
      const wait: { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> } = { resolve, reject };
      if (timeoutMs !== undefined) {
        wait.timer = setTimeout(() => {
          this.waiting.delete(id);
          reject(new Error(`no answer to ${method} within ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.waiting.set(id, wait);
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  close(code = 1000, reason = ""): void {
    try {
      this.socket.close(code, reason);
    } catch {
      // already closing
    }
  }

  private received(data: unknown): void {
    const text = typeof data === "string" ? data : data instanceof Buffer ? data.toString("utf8") : String(data);
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(text) as JsonRpcMessage;
    } catch {
      this.send({ jsonrpc: "2.0", id: null as unknown as JsonRpcId, error: { code: -32700, message: "not JSON" } });
      return;
    }
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return;
    if (isResponse(message)) {
      const id = String(message.id);
      const wait = id.startsWith(OWN_ID) ? this.waiting.get(id) : undefined;
      if (!wait) {
        this.handlers.mcp?.(message);
        return;
      }
      this.waiting.delete(id);
      if (wait.timer) clearTimeout(wait.timer);
      if (message.error) wait.reject(new RpcError(message.error.code, message.error.message, message.error.data));
      else wait.resolve(message.result);
      return;
    }
    if (!isMdspMethod(message.method)) {
      this.handlers.mcp?.(message);
      return;
    }
    if (isRequest(message)) {
      const { id, method, params } = message;
      Promise.resolve()
        .then(() => this.handlers.request(method, params))
        .then(
          (result) => this.send({ jsonrpc: "2.0", id, result: result ?? {} }),
          (error: unknown) => {
            const rpc = error instanceof RpcError ? error : new RpcError(-32603, error instanceof Error ? error.message : String(error));
            this.send({ jsonrpc: "2.0", id, error: { code: rpc.code, message: rpc.message, ...(rpc.data === undefined ? {} : { data: rpc.data }) } });
          },
        );
      return;
    }
    if (isNotification(message)) this.handlers.notification(message.method, message.params);
  }
}
