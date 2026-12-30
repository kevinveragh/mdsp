/**
 * MDSP, the Model Duplex Socket Protocol: MCP on one long-lived WebSocket,
 * both ways, with the model's lifecycle as its subject (SPEC.md).
 *
 * - `Connector`: the MCP server's side. Attach it to your HTTP server,
 *   advertise `capability()` in `initialize`, answer lifecycle events, and
 *   push context, messages and menu changes.
 * - `Host`: the agent tool's or chat app's side. Connect, send lifecycle
 *   events (they fail open on a deadline), and take pushed context at the
 *   points your loop can inject it.
 */

export * from "./protocol.js";
export { Connector, Session, causeOf, type ConnectorOptions } from "./connector.js";
export { Host, type HostOptions } from "./host.js";
export { Ledger, dueAt, fitBudget, tokensOf, type Point } from "./context.js";
export { Peer, RpcError, type PeerHandlers, type SocketLike } from "./peer.js";
export { SocketMcpTransport, type McpTransport } from "./mcp.js";
