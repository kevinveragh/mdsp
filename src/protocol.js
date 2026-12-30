export const VERSION = "0";
export const SUBPROTOCOL = "mdsp.0";
export const EXTENSION = "com.corkcli/mdsp";
export const MCP_VERSION = "2026-07-28";
export const EVENTS = ["session.start", "prompt", "tool.before", "tool.after", "turn.end", "subagent.start", "subagent.end", "session.end"];
export const AT = ["interrupt", "next_step", "next_prompt", "idle"];
export const DEFAULT_BUDGETS = { event: 1500, push: 1500, session: 20000 };
export const MAX_BYTES = 1024 * 1024;

/** A rough count, good enough for a cap. Hosts that have a tokenizer should pass their own. */
export const estimateTokens = (text) => Math.ceil(String(text).length / 4);

export const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
export const notification = (method, params) => ({ jsonrpc: "2.0", method, params });
export const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
export const failure = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export const isItem = (i) => !!i && typeof i.id === "string" && i.id !== "" && typeof i.text === "string";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The token may only go to the server it was issued for, and only encrypted unless it stays on this machine. */
export function checkSocketUrl(endpoint, url) {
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
