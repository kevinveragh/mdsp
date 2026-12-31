export const VERSION = "0";
export const SUBPROTOCOL = "mdsp.0";
export const EXTENSION = "com.corkcli/mdsp";
export const MCP_VERSION = "2026-07-28";
export const MAX_BYTES = 4 * 1024 * 1024;

/** The _meta keys MCP reserves, and the one MDSP adds. */
export const META = {
  version: "io.modelcontextprotocol/protocolVersion",
  capabilities: "io.modelcontextprotocol/clientCapabilities",
  client: "io.modelcontextprotocol/clientInfo",
  server: "io.modelcontextprotocol/serverInfo",
  subscription: "io.modelcontextprotocol/subscriptionId",
  request: "com.corkcli/mdsp/requestId",
};

/** JSON-RPC and MCP error codes. */
export const ERROR = {
  parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603,
  headerMismatch: -32020, missingCapability: -32021, unsupportedVersion: -32022,
};

/** WebSocket close codes: RFC 6455's, and MDSP's own in the 4000 range. */
export const CLOSE = {
  normal: 1000, goingAway: 1001, binary: 1003, policy: 1008, tooBig: 1009, internal: 1011,
  unauthorized: 4401,
};

/** Methods whose HTTP request names its target in an Mcp-Name header. */
export const NAMED = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri" };

export class McpError extends Error {
  constructor(code, message, data) {
    super(message);
    Object.assign(this, { code, data });
  }
}

export const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
export const notification = (method, params) => ({ jsonrpc: "2.0", method, params });
export const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
export const failure = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined && { data }) } });

export const isRequest = (m) => !!m && typeof m === "object" && !Array.isArray(m) && typeof m.method === "string" && m.id !== undefined && m.id !== null;
export const isNotification = (m) => !!m && typeof m === "object" && !Array.isArray(m) && typeof m.method === "string" && m.id === undefined;
export const isResponse = (m) => !!m && typeof m === "object" && !Array.isArray(m) && m.method === undefined && ("result" in m || "error" in m);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The token may only go to the server it was issued for, and only encrypted unless it stays on this machine. */
export function checkSocketUrl(endpoint, url = endpoint) {
  const from = new URL(endpoint);
  const to = new URL(url, endpoint);
  if (to.protocol === "http:") to.protocol = "ws:";
  if (to.protocol === "https:") to.protocol = "wss:";
  const secure = from.protocol === "https:";
  if (to.host !== from.host) throw new Error(`socket host ${to.host} is not the MCP host ${from.host}`);
  if (to.protocol !== (secure ? "wss:" : "ws:")) throw new Error("socket and MCP endpoint must both be encrypted, or neither");
  if (!secure && !LOOPBACK.has(to.hostname)) throw new Error("an unencrypted socket is for this machine only");
  return to.href;
}
