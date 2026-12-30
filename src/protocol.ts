/**
 * MDSP, the Model Duplex Socket Protocol: the wire shapes (SPEC.md).
 *
 * MDSP is to MCP what WebSocket was to HTTP. It starts inside MCP's own
 * `initialize`, upgrades to one long-lived WebSocket, and then carries MCP's
 * JSON-RPC messages both ways at any time, plus the methods below: the
 * model's lifecycle (so a connector can warn before a tool runs), context a
 * connector pushes in front of the model, the menu changing live, budgets,
 * and messages between a model and people or agents elsewhere.
 */

/** The WebSocket subprotocol this draft speaks (`Sec-WebSocket-Protocol`). */
export const SUBPROTOCOL = "mdsp.0";
/** The protocol version in the `initialize` capability. */
export const VERSION = "0";

/** Where the model is in its loop (section 5.1). */
export type LifecycleEventName =
  | "session.start"
  | "prompt"
  | "tool.before"
  | "tool.after"
  | "turn.end"
  | "subagent.start"
  | "subagent.end"
  | "session.end";

export const LIFECYCLE_EVENTS: readonly LifecycleEventName[] = [
  "session.start",
  "prompt",
  "tool.before",
  "tool.after",
  "turn.end",
  "subagent.start",
  "subagent.end",
  "session.end",
];

/** A change described by structure: paths and names, never file text
 * unless the host offered `content`. */
export interface Effect {
  paths?: string[];
  adds?: string[];
  changes?: string[];
  breaks?: { name: string; kind: "renamed" | "removed" | "signature"; new_name?: string; signature?: string }[];
  /** other paths the same tool call writes */
  with?: string[];
}

export interface LifecyclePayload {
  cwd?: string;
  repo?: string;
  /** prompt: the words it uses, and the names and paths it mentions */
  words?: string[];
  refs?: string[];
  /** prompt text, only when the host offered `content` */
  text?: string;
  tool?: string;
  ok?: boolean;
  effect?: Effect;
  tools?: number;
  agent?: string;
  [key: string]: unknown;
}

export interface LifecycleEvent {
  /** the host's own counter, rising; what `session/resume` names */
  seq: number;
  session: string;
  /** a helper agent of the session (`session/helper-2`), when it is one */
  agent?: string;
  event: LifecycleEventName;
  /** past it the host goes on as if the answer were `allow` (section 6.2) */
  deadline_ms: number;
  /** what this answer may add to the model's context, in tokens */
  budget_tokens?: number;
  payload: LifecyclePayload;
}

/** How much an item matters: what a budget drops last, and what may wake or
 * interrupt a model whose host supports it. */
export type Importance = "low" | "normal" | "high" | "urgent";
export const IMPORTANCE_ORDER: Record<Importance, number> = { low: 0, normal: 1, high: 2, urgent: 3 };

/** When context should reach the model (section 5.2). */
export type At = "now" | "next_step" | "next_prompt" | "idle";

/** One thing for the model to know, with an id so it is said once. */
export interface ContextItem {
  id: string;
  text: string;
  tokens?: number;
  source?: string;
  at?: At;
  importance?: Importance;
  /** milliseconds from when it was pushed until it is no longer worth saying */
  expires_ms?: number;
  /** the path or name it is about */
  anchor?: string;
}

export type Decision = "allow" | "warn" | "hold";

/** A connector's answer to a lifecycle event. */
export interface EventResult {
  decision?: Decision;
  /** for a hold: why, said to the model */
  reason?: string;
  /** for a hold: the retry of the same call passes (section 6.4) */
  once?: boolean;
  context?: ContextItem[];
  usage?: { tokens: number; cut?: string[] };
}

/** A person's or another agent's message to the model (section 5.6). */
export interface MessageItem {
  id: string;
  from: string;
  text: string;
  at?: At;
  importance?: Importance;
  /** whether an answer is wanted, which comes back as `message/reply` */
  reply?: "required" | "optional" | "none";
  /** a conversation it belongs to, so a thread stays together */
  thread?: string;
}

export interface ToolDescription {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface Budgets {
  /** per lifecycle answer */
  event?: number;
  /** per push */
  push?: number;
  /** across the whole session */
  session?: number;
}

/** What a connector advertises in its `initialize` result, under
 * `capabilities.experimental.mdsp` (section 4.1). */
export interface ConnectorCapability {
  version: string;
  /** the socket to upgrade to; absent means the MCP endpoint itself */
  url?: string;
  events: LifecycleEventName[];
  push: boolean;
  messages?: boolean;
}

/** What a host offers in its `initialize` params (section 4.1). */
export interface HostCapability {
  version: string;
  events: LifecycleEventName[];
  /** where the host can put pushed context */
  inject: ("tool_result" | "prompt" | "system")[];
  budgets?: Budgets;
  /** whether events may carry prompt and file text */
  content?: boolean;
  /** whether the host can stop a model mid-generation for an urgent item */
  interrupt?: boolean;
  /** whether the host can start a turn in an idle session (`at: "idle"`) */
  wake?: boolean;
}

/** The method names MDSP adds; everything MCP defines works unchanged. */
export const METHODS = {
  event: "lifecycle/event",
  push: "context/push",
  told: "context/told",
  dropped: "context/dropped",
  toolsChanged: "tools/changed",
  budget: "budget/update",
  message: "message/push",
  reply: "message/reply",
  resume: "session/resume",
} as const;

export type MdspMethod = (typeof METHODS)[keyof typeof METHODS];
export const MDSP_METHODS: readonly string[] = Object.values(METHODS);

/** Is this JSON-RPC method one of MDSP's (else it is MCP's, passed through). */
export function isMdspMethod(method: unknown): method is MdspMethod {
  return typeof method === "string" && MDSP_METHODS.includes(method);
}

/** A rough token count for text, when an item does not say its own: four
 * characters a token, the usual rule for English and code. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export type JsonRpcId = string | number;
export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}
export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export function isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return "method" in message && "id" in message && message.id !== undefined && message.id !== null;
}
export function isNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return "method" in message && !("id" in message && message.id !== undefined && message.id !== null);
}
export function isResponse(message: JsonRpcMessage): message is JsonRpcResponse {
  return !("method" in message) && "id" in message;
}
