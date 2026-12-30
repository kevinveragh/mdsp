/**
 * MCP over the MDSP socket. Section 4.2: once upgraded, the MCP session
 * continues on the socket, one JSON-RPC message a frame. This is an MCP
 * transport (the official SDKs' `Transport` shape: start, send, close,
 * onmessage, onclose, onerror) over an MDSP peer, so an MCP server or
 * client connects to it like any other transport.
 */

import type { JsonRpcMessage } from "./protocol.js";
import type { Peer } from "./peer.js";

/** The MCP SDK's transport shape, structurally (no dependency on the SDK).
 * Messages are typed loosely on purpose: each SDK types them its own way,
 * and this transport carries whatever MCP sends. */
/* eslint-disable @typescript-eslint/no-explicit-any */
export interface McpTransport {
  start(): Promise<void>;
  send(message: any, options?: any): Promise<void>;
  close(): Promise<void>;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: any, extra?: any) => void;
  sessionId?: string;
}

export class SocketMcpTransport implements McpTransport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: any, extra?: any) => void;
  private early: JsonRpcMessage[] = [];
  private started = false;

  constructor(
    private readonly peer: Peer,
    readonly sessionId?: string,
  ) {}

  async start(): Promise<void> {
    this.started = true;
    for (const message of this.early.splice(0)) this.onmessage?.(message);
  }

  async send(message: any): Promise<void> {
    if (!this.peer.open) throw new Error("the MDSP socket is closed");
    this.peer.send(message);
  }

  async close(): Promise<void> {
    this.peer.close();
  }

  /** An MCP message that came over the socket (the peer hands these here);
   * held until `start`, so nothing arrives before the SDK listens. */
  deliver(message: JsonRpcMessage): void {
    if (!this.started) {
      this.early.push(message);
      return;
    }
    this.onmessage?.(message);
  }

  closed(): void {
    this.onclose?.();
  }
}
