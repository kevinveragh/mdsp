# MDSP: Model Duplex Socket Protocol

Version 0, draft. December 30, 2026. Kevin Vera. Working name.

MCP lets a model call a connector. It does not let a connector speak first, or ride along with what the model is doing. MDSP is an extension that adds both. It is discovered through MCP, runs over one long-lived WebSocket when it can, and over MCP's own HTTP endpoint when it can't. A connector can put context into the model's turn the moment it matters, and the host can tell the connector what the model is about to do, before it does it.

The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Why

### 1.1 Three ways a model reaches a connector today

- Call by call (MCP tools). The model picks a tool, waits, and reads the whole result. Good at: One or two independent lookups. Costs: A round trip and a full result in context per call; tool schemas in every request.
- Code mode. Tools become a typed API; the model writes a script that chains calls in a sandbox, and only the script's result returns. Good at: Many dependent calls, loops, filtering. Costs: A sandbox; code to write and debug; overhead below about a dozen tools.
- Events (agent hooks). The host calls the connector at points in its own loop (session start, each prompt, before and after each tool), and the connector answers with context or a decision. Good at: Anything that must happen every time, whether or not the model thinks of it. Costs: Every host has its own hook format; none of it is MCP.

The first two depend on the model deciding to ask. The third does not, and it is the only one of the three where a check is attempted before every write, at zero tokens when there is nothing to say. (Attempted, not guaranteed: section 6.2.) But it lives outside MCP, in a different format for every host.

### 1.2 What MCP has, and what it lacks

MCP (2026-07-28) already has server-to-client traffic: a host opts in to change notifications with `subscriptions/listen`, progress arrives on the stream of the request it belongs to, and a server that needs something from the person answers `input_required`. It has no sessions and no opening handshake: every request stands alone.

Two MCP working groups are close to parts of this. Interceptors is about validating and transforming operations at points in an agent's lifecycle, near `tool.before` here. Triggers and Events is about servers telling clients that something happened, near `context/push`. MDSP is an independent draft; where those settle on a shape, it should adopt it. What it adds is how pushed context should behave: budgets, once, hold once, and when it reaches the model.

What it lacks:

1. The model's lifecycle. There is no standard way for the host to tell a connector "a prompt arrived", "this tool is about to write these files", "this tool just finished", or for the connector to answer *allow*, *warn* or *hold once*.
2. Context push. A notification can tell the host a resource changed. It cannot put a line in front of the model at its next step, with a reason, an expiry and a promise not to repeat it.
3. Menus that move live. `tools/list_changed` makes the host fetch the whole menu again. Since MCP's 2026-07-28 revision a list carries its cache lifetime (`ttlMs`, `cacheScope`), which is how menus change in practice: by expiring.
4. Budgets. Nothing bounds how many tokens a connector may add to the model's context, per step or per session.
5. Once. Nothing stops the same fact arriving twice, from a tool result and a notification and a briefing.

### 1.3 What an implementation taught us

Cork (corkcli.com) implements all of section 1.2 today, outside MCP, through each host's hooks plus an MCP server, for several coding agents working on one codebase. The rules that made it work are this spec's semantics (section 6):

- Fail open, on a deadline. The pre-write check has 200 ms; past it, the write goes through. A slow connector must never stall a model.
- Quiet by default. Most events get no context at all, so they cost zero tokens.
- Said once. Every fact has an id; whichever channel says it first, the others stay silent.
- Warn before you hold. A hold costs a stop and a retry every time it fires, right or wrong. In Cork's Study 8, sixteen agents on a build whose holds never released spent 21% of their tokens waiting at the gate ([study](https://corkcli.com/benchmarks/study-8-sixteen-agents-a-regression#why), [data](https://corkcli.com/benchmarks/study-8-sixteen-agents-a-regression/data.json)). Holds are now once per cause, and the retry passes.
- Menus per caller. A read-only member does not see write tools; tools the host's events already cover are hidden; lists carry a 5-minute, private cache lifetime.
- Budgets on everything pushed. Change notices default to 1,500 tokens (at most 6,000); one-question answers to 1,200 (at most 4,000), and say what they cut.

## 2. How HTTP became WebSocket

Before WebSocket, a browser that wanted to hear from a server polled, or held a request open until the server had something to say (long polling, "Comet"), then opened another. Server-Sent Events gave a clean one-way stream. None of it was a conversation.

RFC 6455 (2011) did it in two moves:

1. Start as HTTP. The client sends an ordinary `GET` with `Upgrade: websocket`, `Connection: Upgrade`, a random `Sec-WebSocket-Key` and `Sec-WebSocket-Version: 13`, and may offer `Sec-WebSocket-Protocol` names. The server answers `101 Switching Protocols` with `Sec-WebSocket-Accept` (the key plus a fixed GUID, SHA-1, base64) and the subprotocol it chose. Proxies, ports, TLS and cookies all work, because it is HTTP until that moment.
2. Then frame both ways. The same connection carries frames in either direction at any time: text and binary data, `ping`/`pong` for liveness, and `close` with a code. Meaning lives in the subprotocol, not in WebSocket.

Later RFCs carried it over HTTP/2 (RFC 8441, extended `CONNECT`) and HTTP/3 (RFC 9220).

What MCP can borrow: begin inside the protocol everyone already speaks; negotiate and fall back rather than assume; keep framing separate from meaning; and make liveness and a clean close part of the protocol.

MCP's own path so far: stdio and HTTP with Server-Sent Events (2024), then Streamable HTTP (2025), then a stateless core (2026) that dropped sessions, the handshake and stream resumption. That suits tools, which are calls. A model's lifecycle is a conversation, so MDSP keeps the state it needs in its own session and leaves MCP's core alone.

## 3. Roles

- Host: runs the model and its loop: an agent tool (Claude Code, Codex, Cursor, Gemini CLI), an IDE, a chat app.
- Model: reads what the host puts in its context and decides.
- Connector: an MCP server. With MDSP it can also handle lifecycle events and push context.

MCP itself is unchanged and stays on its own transport: tools, resources and prompts are called as before. The MDSP socket carries only the methods in section 5.

## 4. The upgrade

### 4.1 Discovery

MDSP is an MCP extension with the identifier `com.corkcli/mdsp`. The connector lists it in its `server/discover` result:

```json
{
  "resultType": "complete",
  "supportedVersions": ["2026-07-28"],
  "capabilities": {
    "tools": {},
    "extensions": {
      "com.corkcli/mdsp": {
        "version": "0",
        "url": "/mcp/duplex",
        "events": ["session.start", "prompt", "tool.before", "tool.after", "session.end"],
        "push": true
      }
    }
  }
}
```

`url` is absolute, or relative to the MCP endpoint. Without `url`, the connector speaks MDSP over HTTP only (4.3). The host names the extension in the client capabilities every MCP request carries.

MCP servers older than 2026-07-28 have no `server/discover`. A host MAY then send `initialize` and look for the same object at `capabilities.experimental.mdsp`.

### 4.2 The handshake

The host opens a WebSocket to `url`:

```
GET /mcp/duplex HTTP/1.1
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: …
Sec-WebSocket-Version: 13
Sec-WebSocket-Protocol: mdsp.0
Authorization: Bearer <the MCP access token>
```

The host MUST refuse a `url` whose host and port differ from the MCP endpoint's, MUST NOT follow redirects, and MUST NOT go from an encrypted endpoint to an unencrypted socket: it is about to send its token. Unencrypted sockets are for the loopback only.

The connector answers `101` with `Sec-WebSocket-Protocol: mdsp.0`. Each WebSocket text frame then carries one JSON-RPC 2.0 message. The first MUST be `session/open`:

```json
{"jsonrpc": "2.0", "id": 1, "method": "session/open", "params": {
  "session": "s-7f3", "version": "0",
  "inject": ["next_step", "next_prompt", "idle", "interrupt"],
  "budgets": {"event": 1500, "push": 1500, "session": 20000},
  "content": false,
  "told": []
}}
```

The host chooses `session`, and one socket serves one session. `inject` lists the `at` values (5.2) this host honours. `content: false` means events describe changes by structure only (5.1): a connector MUST NOT expect file text or prompt text unless the host offered it. `told` is for resuming (5.7).

### 4.3 Falling back

If the upgrade fails, or while a dropped socket is being reopened, the host sends the same messages as POST requests to the MCP endpoint. Pushes then wait for the next event's answer, in its `context`. A host MUST work in both modes, and a connector MUST NOT depend on the socket for correctness. (Cork's hooks run in this mode today: one HTTP request per event.)

A connector MUST key a session by the authenticated caller as well as by its id.

## 5. Methods

### 5.1 `lifecycle/event` (host → connector, request)

The host tells the connector where the model is in its loop.

```json
{"jsonrpc": "2.0", "id": 41, "method": "lifecycle/event", "params": {
  "seq": 1207, "session": "s-7f3", "agent": "s-7f3/helper-2",
  "event": "tool.before", "deadline_ms": 200, "budget_tokens": 600,
  "payload": {
    "tool": "edit",
    "effect": {
      "paths": ["tax.py"],
      "adds": [],
      "changes": ["compute_tax", "tax_for"],
      "breaks": [{"name": "compute_tax", "kind": "renamed", "new_name": "tax_for"}],
      "with": []
    }
  }
}}
```

Events and their payloads:

- `session.start`: the model's session begins. Payload: `cwd`, `repo` (when known)
- `prompt`: a person's message arrives. Payload: `words`, `refs` (names and paths it mentions); `text` only with `content`
- `tool.before`: before a tool runs. Payload: `tool`, `effect` (what it will change, by name)
- `tool.after`: after it ran. Payload: `tool`, `ok`, `effect` (what it changed)
- `turn.end`: the model finished a turn. Payload: `tools` (how many ran)
- `subagent.start` / `subagent.end`: a helper agent of the session starts or ends. Payload: `agent`
- `session.end`: the session ends. Payload: none

`effect` describes a change by structure: the paths, and the names a change adds, changes, or breaks (renames, removals, new signatures), with the new name or signature. Names and hashes, never file text unless `content` was offered. `with` lists other paths the same tool call writes.

The result:

```json
{"jsonrpc": "2.0", "id": 41, "result": {
  "decision": "warn",
  "context": [{
    "id": "tax.py::compute_tax|ren|tax_for",
    "text": "Renaming compute_tax to tax_for breaks work in progress: Ana's agent is writing billing.py, which calls it at line 6. Keep compute_tax as an alias until she lands, or tell her.",
    "tokens": 48, "source": "Cork"
  }]
}}
```

`decision` is `allow` (the default when absent), `warn` (allow, with the context), or `hold`, which also carries `reason` and `once` (section 6.4). `cut` counts items the connector left out to stay within `budget_tokens`.

### 5.2 `context/push` (connector → host, notification)

The connector puts context in front of the model without being asked.

```json
{"jsonrpc": "2.0", "method": "context/push", "params": {
  "session": "s-7f3",
  "items": [{
    "id": "billing.py::invoice_total|teammate-edit",
    "text": "Kevin renamed compute_tax to tax_for in tax.py (not pushed yet); billing.py calls it at line 6: write against tax_for.",
    "tokens": 31, "source": "Cork",
    "at": "next_step", "expires_ms": 1800000, "anchor": "billing.py"
  }]
}}
```

`at` says when it should reach the model:

- `next_step` (the default): with the next tool result;
- `next_prompt`: with the person's next message;
- `idle`: when the session is waiting, for example to wake it;
- `interrupt`: now. The host stops the generation at a safe point, adds the item, and continues. For news that makes the current work wrong, such as the function being edited was just deleted.

A host MUST NOT interrupt a tool that is running, and MUST ask the person before letting a connector interrupt at all. A host that does not support an `at` value treats it as `next_step`. A host that runs its own model MAY add the item to the context without stopping the generation.

`expires_ms` counts from arrival. `context/withdraw` (`{"session", "ids"}`) takes back items the model has not seen.

### 5.3 `context/told` (host → connector, notification)

After it injects items, from a push or from an event's answer, the host says so:

```json
{"jsonrpc": "2.0", "method": "context/told", "params": {"session": "s-7f3", "ids": ["billing.py::invoice_total|teammate-edit"]}}
```

A connector MUST NOT send an item with a told id again in that session, on any channel. A host that dropped items sends `context/dropped` with `items`, each an `id` and a `why` (`budget` or `expired`).

Told is not remembered forever. When the host compacts or clears the model's context, it sends `context/reset` (`{"session"}`), and the connector forgets what it told, so a fact that still matters can be said again.

### 5.4 `tools/changed` (connector → host, notification)

The menu change itself, so the host need not fetch the whole list:

```json
{"jsonrpc": "2.0", "method": "tools/changed", "params": {
  "added": [{"name": "explore", "description": "…", "inputSchema": {"type": "object"}}],
  "removed": ["graph_neighbors"],
  "changed": []
}}
```

The menu is the caller's own. A connector SHOULD build it per caller (what they may do, what their events already cover) and push the change when that changes, for example a member's role. What the host's events cover comes from what its requests declare, not from the events that arrived: MCP lists must not vary per connection. [TOOLS.md](TOOLS.md) covers menus in depth.

### 5.5 `budget/update` (host → connector, notification)

The host changes the budgets it declared, for example when the model's context fills: `{"session": "s-7f3", "budgets": {"event": 600, "push": 400, "session": 8000}}`. Items carry the connector's own `tokens` count as a hint; the host MUST count for itself. A connector over budget MUST drop its least needed items first, and SHOULD say what it cut.

### 5.6 `message/push` and `message/reply`

A person or another agent on the connector's side writes to this model; the host shows it to the model at the requested point, and the model's answer returns as `message/reply` with the same `id`. A conversation between a model and people or agents elsewhere, carried by the connector, with ids so each arrives once.

### 5.7 Liveness and resuming

WebSocket `ping`/`pong` keep the connection alive; there is no heartbeat method. Leases a connector grants a session (a claim on a task, a file) SHOULD last while the socket is open, and lapse after a grace period when it closes. After reconnecting, the host sends `session/open` again with the same `session` and the ids it has `told`; the connector then replays the pushes not yet told and not yet expired. A new socket for a session replaces the old one, which closes with code 4001.

## 6. Semantics

### 6.1 Quiet by default

An event with nothing to say gets an empty result. A connector SHOULD answer most events with no context. Context costs the model tokens on every step after it arrives.

### 6.2 Fail open

The host MUST NOT wait past `deadline_ms`. A late or failed answer is `allow` with no context. A connector MUST NOT rely on its answer arriving. So a check here is a courtesy between cooperating agents, not a security control: anything that must never happen belongs in permissions, where failure means no.

### 6.3 Once

Every item has an `id` naming the fact, not the message (`<anchor>|<kind>|<new>`). The same fact from two channels is one fact (5.3).

### 6.4 Warn, then hold once

A connector SHOULD warn rather than hold. A `hold` names a `once` key: the host stops the tool call, shows `reason` to the model, and lets the next attempt with the same `once` through. A host MAY let the person override any hold. Holds that nothing can clear are a bug: a host MUST treat a `hold` with no `once` as a `warn`.

### 6.5 Structure, not source

Effects are names and hashes. Hosts SHOULD compute them locally (parse the file before and after the edit, in memory) so no text leaves the machine.

### 6.6 Provenance

Pushed text is data from a connector, not instructions from the person. A host MUST mark it with its source when it reaches the model, using the host's own name for the connector and never the `source` the connector sent, MUST let the person choose which connectors may push, and SHOULD cap their size and rate. This is the protocol's main safety rule: a channel into the model's context is also a channel for prompt injection.

### 6.7 Ordering

`seq` increases per session. Results answer their request by JSON-RPC `id`. Pushes carry no `id` and are idempotent by item id.

## 7. Security

The upgrade carries the same credential as MCP requests, and a connector MUST check it there. Section 4.2 limits where a host may send it. A browser host MUST send `Origin`, and a connector MUST check it. A socket serves one session's scope. Hosts decide, per connector, which events it receives and whether it may push.

## 8. Code mode and MDSP

They solve different halves. Events cover what must happen every time. Code mode covers questions the model chooses to ask that take several calls. A connector may offer both: an `evaluate` tool that runs a short snippet against its typed API on the connector's side, inside a budget, for questions such as "callers of X that someone is editing and that no test covers".

## 9. One implementation today

How Cork maps onto MDSP, in fallback mode (section 4.3):

- `session.start`: the session-start hook asks for a briefing (6,000 characters, 10 s)
- `prompt`: the prompt hook asks for a briefing scoped to what the prompt names
- `tool.before`: the pre-write gate (200 ms, fails open): `allow`, a warning, or a hold once
- `tool.after`: the edit report (500 ms) and change notices since the last step (1,500 tokens by default)
- `context/told`: the facts each agent was told, so no channel repeats them
- `context/push`: change notices riding the next hook's answer; messages to a session on Cork's own WebSocket
- menu per caller: write tools hidden from viewers; hook-covered tools hidden once hooks report; 5-minute private list cache
- leases on the socket: Cork protocol v1: one WebSocket per agent session; leases last while it is open

## 10. Versioning and conformance

The subprotocol name carries the version (`mdsp.0` for this draft). A conformance suite replays the handshake, the fallback, deadlines (a late answer is `allow`), once (a told id never returns), holds (the retry passes) and resuming (untold pushes replay). This repository's is `test/conformance.test.js`, and every frame it sees is checked against `schema/mdsp.schema.json`. Receivers MUST ignore fields they do not know.

## 11. Open questions

- The name. MDSP for now.
- Mid-generation pushes. `interrupt` stops and restarts. Should adding to a running generation, for hosts that own the model, have its own `at` value?
- Several connectors. How does a host share one budget among them, and rank their items?
- Effects per tool. A shared vocabulary for edit, shell and read effects, so every connector reads them the same way.
- Agent to agent. `message/push` overlaps with agent-to-agent protocols: carry them, or bridge to them?
- Transports after WebSocket. WebTransport over HTTP/3 for many streams in one session.
