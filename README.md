# mdsp

**Model Duplex Socket Protocol.** MCP on one long-lived WebSocket, both ways.

MCP lets a model call a connector. It does not let a connector speak first, or ride along with what the model is doing. MDSP is to MCP what WebSocket was to HTTP: the same handshake starts it, then one connection carries messages both ways at any time. A connector can warn before a tool runs, put context into the model's turn the moment it matters, change the model's tool menu live, and hold a conversation with it: call on it, wait for its answer, wake it when it is idle, interrupt it when something is urgent.

```
npm install mdsp
```

- [`SPEC.md`](SPEC.md): the protocol, draft 0.
- [`DYNAMIC-TOOLS.md`](DYNAMIC-TOOLS.md): tool menus that fit the caller and change while they work.

## What it adds to MCP

| | Method | Direction |
|---|---|---|
| Where the model is in its loop: session start, a prompt, before and after each tool, turn end. The connector answers `allow`, `warn` (with context), or `hold` once. | `lifecycle/event` | host → connector |
| Context put in front of the model, at the point it asks for: `now`, the next tool result, the next prompt, or when idle | `context/push` | connector → host |
| What reached the model, so nothing is said twice | `context/told`, `context/dropped` | host → connector |
| The tool menu's change itself | `tools/changed` | connector → host |
| How many tokens the connector may add | `budget/update` | host → connector |
| A person or another model talking to this one, and its answer | `message/push`, `message/reply` | both |
| Picking up after a dropped connection | `session/resume` | host → connector |

Everything MCP defines (tools, resources, prompts, sampling, elicitation) works unchanged on the socket. MDSP adds methods; it removes none.

The rules that make it safe to put in front of a model (SPEC.md section 6): every event fails open on a deadline, most events cost nothing, every fact is said once, a hold lets its retry through, nothing is pushed past the host's budget, and a connector never needs the socket to be correct (a host without one sends events as plain MCP requests).

## A connector: add MDSP to any MCP server

```ts
import { createServer } from "node:http";
import { Connector } from "mdsp";

const mdsp = new Connector({
  // where the model is; answer nothing (or allow) and it costs the model nothing
  onEvent: (event, session) => {
    if (event.event === "tool.before" && event.payload.effect?.paths?.includes("tax.py")) {
      return {
        decision: "warn",
        context: [{ id: "tax-rename", text: "Ana's agent is renaming compute_tax in tax.py right now." }],
      };
    }
  },
  onReply: (reply, session) => console.log(`${session.id} answered ${reply.id}: ${reply.text}`),
  authenticate: (request) => verifyToken(request.headers.authorization), // your MCP auth
});

const http = createServer(yourMcpHttpHandler);
mdsp.attach(http); // takes GET /mcp/duplex with Sec-WebSocket-Protocol: mdsp.0
http.listen(3000);

// advertise it in MCP's initialize result
const capabilities = { tools: { listChanged: true }, experimental: { mdsp: mdsp.capability("wss://you.example/mcp/duplex") } };

// then, whenever something happens on your side:
mdsp.push(sessionId, [{ id: "deploy-frozen", text: "Deploys are frozen until 5pm.", at: "next_prompt", importance: "high" }]);
mdsp.message(sessionId, { id: "m-1", from: "kim@example.com", text: "Can you take billing next?", at: "idle", reply: "required" });
mdsp.changeTools("*", { added: [exploreTool], removed: ["graph_neighbors"] });
```

With the official MCP SDK, the socket can carry the MCP session itself: pass `mcp` and connect a server to the transport you are handed.

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mdsp = new Connector({
  mcp: async (transport) => {
    const server = new McpServer({ name: "my-server", version: "1.0.0" }, { capabilities: { experimental: { mdsp: mdsp.capability() } } });
    registerTools(server);
    await server.connect(transport);
  },
});
```

**Without the socket** (section 4.3), route MDSP's methods arriving as ordinary MCP requests to the same connector, and an event's answer carries the pushes the host has not been told yet:

```ts
const result = await mdsp.handleRequest(mcpSessionId, "lifecycle/event", params);
mdsp.handleNotification(mcpSessionId, "context/told", params);
```

## A host: hear a connector between your model's steps

```ts
import { Host } from "mdsp";

const mdsp = await Host.connect({
  url: serverCapabilities.experimental.mdsp.url,
  token: mcpAccessToken,
  session: mcpSessionId,
  capability: { wake: true, interrupt: false, budgets: { push: 1500, session: 20000 } },
  fallback: (method, params) => mcpClient.request({ method, params }, AnyResultSchema), // when there is no socket
});

// before a tool runs: never waits past the deadline (allow, timedOut: true)
const { decision, context, reason } = await mdsp.event("tool.before", { tool: "edit", effect: { paths: ["tax.py"], changes: ["compute_tax"] } }, { deadlineMs: 200 });
if (decision === "hold") return blockWith(reason); // the same call again passes

// at each point your loop can inject, take what is due there
for (const item of mdsp.take("step")) appendToToolResult(item.text);   // also "now", "prompt", "idle"
for (const message of mdsp.takeMessages("prompt")) showToModel(message);

mdsp.on("wake", () => startTurn());          // an idle item, or an urgent one
mdsp.on("interrupt", (item) => stopAndInject(item));
mdsp.on("tools", ({ added, removed }) => updateMenu(added, removed));
mdsp.reply(message.id, modelAnswer);
mdsp.budget({ push: 400 });                  // the model's context is filling
```

`mdsp.mcp()` returns an MCP transport over the socket, for an MCP client to `connect()` to.

## How it works

1. The connector advertises `capabilities.experimental.mdsp` in `initialize`, with the socket's `url`.
2. The host opens a WebSocket to it with `Sec-WebSocket-Protocol: mdsp.0`, `Authorization: Bearer <MCP token>` and `Mcp-Session-Id`. The server answers `101 Switching Protocols`.
3. The host sends `session/resume` (its capability, its budgets, the ids it already told); the connector replays the pushes it sent and the host never told.
4. From then on each text frame is one JSON-RPC message: MCP's, and MDSP's methods above. MDSP's own requests use ids `mdsp:<n>`, so they never meet MCP's.
5. WebSocket ping and pong keep it alive. A dropped host reconnects and resumes; meanwhile it falls back to plain MCP requests.

## Develop

```
npm install
npm test        # conformance: handshake, fallback, deadlines, once, holds, resume, budgets, menus, messages, waking, MCP on the socket
npm run demo    # a connector and a host in one process: a warning, a push, a message woken on and answered
npm run build   # dist/
```

Node 18 or later. One dependency: [`ws`](https://github.com/websockets/ws).

## License

MIT, Kevin Vera.
