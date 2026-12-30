# MDSP: Model Duplex Socket Protocol

**Draft 0 · December 23, 2026 · Kevin Vera** · working name

MCP lets a model call a connector. It does not let a connector speak first,
or ride along with what the model is doing. MDSP is to MCP what WebSocket was
to HTTP: the same handshake starts it, and then one long-lived connection
carries messages both ways. A connector can put context into the model's turn
the moment it matters, and the host can tell the connector what the model is
about to do, before it does it.

The key words MUST, SHOULD and MAY are used as in RFC 2119.

---

## 1. Why

### 1.1 Three ways a model reaches a connector today

| | How it works | Good at | Costs |
|---|---|---|---|
| **Call by call** (MCP tools) | The model picks a tool, waits, and reads the whole result. | One or two independent lookups. | A round trip and a full result in context per call; tool schemas in every request. |
| **Code mode** | Tools become a typed API; the model writes a script that chains calls in a sandbox, and only the script's result returns. | Many dependent calls, loops, filtering. | A sandbox; code to write and debug; overhead below about a dozen tools. |
| **Events** (agent hooks) | The host calls the connector at points in its own loop (session start, each prompt, before and after each tool), and the connector answers with context or a decision. | Anything that must happen every time, whether or not the model thinks of it. | Every host has its own hook format; none of it is MCP. |

The first two depend on the model deciding to ask. The third does not, and
it is the only one of the three that can promise a check happened before
every write, at zero tokens when there is nothing to say. But it lives
outside MCP, in a different format for every host.

### 1.2 What MCP has, and what it lacks

MCP already has server-to-client traffic: notifications
(`notifications/tools/list_changed`, `notifications/resources/updated`,
progress, logging), and requests a server sends the host (`sampling`, to ask
for a completion; `elicitation`, to ask the user). Its Streamable HTTP
transport lets a server answer with a stream and open one of its own.

What it lacks:

1. **The model's lifecycle.** There is no standard way for the host to tell a
   connector "a prompt arrived", "this tool is about to write these files",
   "this tool just finished", or for the connector to answer *allow*,
   *warn* or *hold once*.
2. **Context push.** A notification can tell the host a resource changed. It
   cannot put a line in front of the model at its next step, with a reason,
   an expiry and a promise not to repeat it.
3. **Menus that move live.** `tools/list_changed` makes the host fetch the
   whole menu again. Since MCP's 2026-07-28 revision a list carries its cache
   lifetime (`ttlMs`, `cacheScope`), which is how menus change in practice:
   by expiring.
4. **Budgets.** Nothing bounds how many tokens a connector may add to the
   model's context, per step or per session.
5. **Once.** Nothing stops the same fact arriving twice, from a tool result
   and a notification and a briefing.

### 1.3 What an implementation taught us

Cork (corkcli.com) implements all of section 1.2 today, outside MCP, through
each host's hooks plus an MCP server, for several coding agents working on
one codebase. The rules that made it work are this spec's semantics
(section 6):

- **Fail open, on a deadline.** The pre-write check has 200 ms; past it, the
  write goes through. A slow connector must never stall a model.
- **Quiet by default.** Most events get no context at all, so they cost zero
  tokens.
- **Said once.** Every fact has an id; whichever channel says it first, the
  others stay silent.
- **Warn before you hold.** A hold costs a stop and a retry every time it
  fires, right or wrong. Measured at 16 agents, waiting at a gate took 21% of
  the agents' tokens. Holds are once per cause, and the retry passes.
- **Menus per caller.** A read-only member does not see write tools; tools
  the host's events already cover are hidden; lists carry a 5-minute,
  private cache lifetime.
- **Budgets on everything pushed.** Change notices default to 1,500 tokens
  (at most 6,000); one-question answers to 1,200 (at most 4,000), and say
  what they cut.

---

## 2. How HTTP became WebSocket

Before WebSocket, a browser that wanted to hear from a server polled, or held
a request open until the server had something to say (long polling, "Comet"),
then opened another. Server-Sent Events gave a clean one-way stream. None of
it was a conversation.

RFC 6455 (2011) did it in two moves:

1. **Start as HTTP.** The client sends an ordinary `GET` with
   `Upgrade: websocket`, `Connection: Upgrade`, a random
   `Sec-WebSocket-Key` and `Sec-WebSocket-Version: 13`, and may offer
   `Sec-WebSocket-Protocol` names. The server answers
   `101 Switching Protocols` with `Sec-WebSocket-Accept` (the key plus a fixed
   GUID, SHA-1, base64) and the subprotocol it chose. Proxies, ports, TLS and
   cookies all work, because it is HTTP until that moment.
2. **Then frame both ways.** The same connection carries frames in either
   direction at any time: text and binary data, `ping`/`pong` for liveness,
   and `close` with a code. Meaning lives in the subprotocol, not in
   WebSocket.

Later RFCs carried it over HTTP/2 (RFC 8441, extended `CONNECT`) and HTTP/3
(RFC 9220).

**What MCP can borrow:** begin inside the protocol everyone already speaks;
negotiate and fall back rather than assume; keep framing separate from
meaning; and make liveness and a clean close part of the protocol.

MCP's own path so far: stdio and HTTP with Server-Sent Events (2024), then
Streamable HTTP (2025), one endpoint with optional streams, session ids and
resumption. MDSP takes WebSocket's last step: one connection, both
directions, any time, with the model's lifecycle as its subject.

---

## 3. Roles

- **Host:** runs the model and its loop: an agent tool (Claude Code, Codex,
  Cursor, Gemini CLI), an IDE, a chat app.
- **Model:** reads what the host puts in its context and decides.
- **Connector:** an MCP server. With MDSP it can also handle lifecycle
  events and push context.

Everything MCP defines (tools, resources, prompts, sampling, elicitation)
works unchanged over an MDSP connection. MDSP adds methods; it removes none.

---

## 4. The upgrade

### 4.1 Discovery

The connector advertises MDSP in MCP's `initialize` result:

```json
{
  "capabilities": {
    "tools": {"listChanged": true},
    "experimental": {
      "mdsp": {
        "version": "0",
        "url": "wss://connector.example/mcp/duplex",
        "events": ["session.start", "prompt", "tool.before", "tool.after", "session.end"],
        "push": true
      }
    }
  }
}
```

The host says what it offers in `initialize` params:

```json
{
  "capabilities": {
    "experimental": {
      "mdsp": {
        "version": "0",
        "events": ["session.start", "prompt", "tool.before", "tool.after", "turn.end", "session.end"],
        "inject": ["tool_result", "prompt", "system"],
        "budgets": {"event": 1500, "push": 1500, "session": 20000},
        "content": false,
        "wake": true,
        "interrupt": false
      }
    }
  }
}
```

`content: false` means events describe changes by structure only (section
5.1). A connector MUST NOT expect file text or prompt text unless the host
offered it. `wake: true` means the host can start a turn in an idle session
(an `idle` item, or an `urgent` one); `interrupt: true` that it can stop its
model mid-generation for an `urgent` item due `now` (section 5.2).

### 4.2 The handshake

The host opens a WebSocket to `url`:

```
GET /mcp/duplex HTTP/1.1
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: …
Sec-WebSocket-Version: 13
Sec-WebSocket-Protocol: mdsp.0, mcp
Authorization: Bearer <the MCP access token>
Mcp-Session-Id: <the session from initialize>
```

```
HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: …
Sec-WebSocket-Protocol: mdsp.0
```

From then on, the MCP session continues on the socket. Each WebSocket text
frame carries one JSON-RPC 2.0 message, exactly as MCP defines them. A
connector MAY instead accept the upgrade on its MCP endpoint itself.

### 4.3 Falling back

If the upgrade fails, the host stays on Streamable HTTP and sends lifecycle
events as ordinary requests (section 5.1). Pushes then wait for the next
event's answer. A host MUST work in both modes, and a connector MUST NOT
depend on the socket for correctness. (Cork's hooks run in this mode today:
one HTTP request per event.)

---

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

| Event | When | Payload |
|---|---|---|
| `session.start` | the model's session begins | `cwd`, `repo` (when known) |
| `prompt` | a person's message arrives | `words`, `refs` (names and paths it mentions); `text` only with `content` |
| `tool.before` | before a tool runs | `tool`, `effect` (what it will change, by name) |
| `tool.after` | after it ran | `tool`, `ok`, `effect` (what it changed) |
| `turn.end` | the model finished a turn | `tools` (how many ran) |
| `subagent.start` / `subagent.end` | a helper agent of the session starts or ends | `agent` |
| `session.end` | the session ends | none |

`effect` describes a change by structure: the paths, and the names a change
adds, changes, or breaks (renames, removals, new signatures), with the new
name or signature. Names and hashes, never file text unless `content` was
offered. `with` lists other paths the same tool call writes.

The result:

```json
{"jsonrpc": "2.0", "id": 41, "result": {
  "decision": "warn",
  "context": [{
    "id": "tax.py::compute_tax|ren|tax_for",
    "text": "Renaming compute_tax to tax_for breaks work in progress: Ana's agent is writing billing.py, which calls it at line 6. Keep compute_tax as an alias until she lands, or tell her.",
    "tokens": 48, "source": "Cork"
  }],
  "usage": {"tokens": 48}
}}
```

`decision` is `allow` (the default when absent), `warn` (allow, with the
context), or `hold`, which also carries `reason` and `once` (section 6.4).

### 5.2 `context/push` (connector → host, notification)

The connector puts context in front of the model without being asked.

```json
{"jsonrpc": "2.0", "method": "context/push", "params": {
  "session": "s-7f3",
  "items": [{
    "id": "billing.py::invoice_total|teammate-edit",
    "text": "Kevin renamed compute_tax to tax_for in tax.py (not pushed yet); billing.py calls it at line 6: write against tax_for.",
    "tokens": 31, "source": "Cork",
    "at": "next_step", "importance": "high", "expires_ms": 1800000, "anchor": "billing.py"
  }]
}}
```

`importance` is `low`, `normal` (the default), `high` or `urgent`. A budget
drops the least important items first; an `urgent` item may wake an idle
session or, due `now`, interrupt a model, on hosts that offered `wake` or
`interrupt`.

`at` says when it should reach the model:

- `now`: at the next point the host can inject anything (it interrupts
  nothing mid-generation);
- `next_step`: with the next tool result;
- `next_prompt`: with the person's next message;
- `idle`: only if the session is waiting, for example to wake it.

### 5.3 `context/told` (host → connector, notification)

After it injects items, from a push or from an event's answer, the host
says so:

```json
{"jsonrpc": "2.0", "method": "context/told", "params": {"session": "s-7f3", "ids": ["billing.py::invoice_total|teammate-edit"]}}
```

A connector MUST NOT send an item with a told id again in that session, on
any channel. A host that dropped items (over budget, expired) sends
`context/dropped` with their ids and why.

### 5.4 `tools/changed` (connector → host, notification)

The menu change itself, so the host need not fetch the whole list:

```json
{"jsonrpc": "2.0", "method": "tools/changed", "params": {
  "added": [{"name": "explore", "description": "…", "inputSchema": {"type": "object"}}],
  "removed": ["graph_neighbors"],
  "changed": []
}}
```

The menu is the caller's own. A connector SHOULD build it per caller (what
they may do, what their events already cover) and push the change when that
changes, for example a member's role, or a host whose events began arriving.

### 5.5 `budget/update` (host → connector, notification)

The host changes the budgets it declared, for example when the model's
context fills: `{"event": 600, "push": 400, "session": 8000}`. Every result
and push reports `usage`; a connector over budget MUST drop its least
needed items first, and SHOULD say what it cut.

### 5.6 `message/push` and `message/reply`

A person or another agent on the connector's side writes to this model; the
host shows it to the model at the requested point, and the model's answer
returns as `message/reply`. A conversation between a model and people or
agents elsewhere, carried by the connector, with ids so each arrives once.

```json
{"jsonrpc": "2.0", "method": "message/push", "params": {
  "session": "s-7f3", "id": "m-91", "from": "kim@example.com",
  "text": "Can you take the billing page next?",
  "at": "idle", "importance": "normal", "reply": "required", "thread": "t-12"
}}
```

`reply` says whether an answer is wanted (`required`, `optional` or
`none`); `thread` keeps a conversation together. The answer:

```json
{"jsonrpc": "2.0", "method": "message/reply", "params": {"session": "s-7f3", "id": "m-91", "text": "Yes, after this test run.", "thread": "t-12"}}
```

With `at: "idle"` (or `importance: "urgent"`) a message wakes a waiting
session on a host that offered `wake`: a model can be called on, answer,
and go back to waiting, which is how two models hold a conversation over
MDSP.

### 5.7 Liveness and resuming

WebSocket `ping`/`pong` keep the connection alive; there is no heartbeat
method. Leases a connector grants a session (a claim on a task, a file)
SHOULD last while the socket is open, and lapse after a grace period when it
closes. After reconnecting, the host sends `session/resume` with the last
`seq` it sent and the push ids it last told; the connector replays the pushes
not yet told and not yet expired.

```json
{"jsonrpc": "2.0", "id": "mdsp:1", "method": "session/resume", "params": {
  "session": "s-7f3", "last_seq": 1207, "told": ["billing.py::invoice_total|teammate-edit"],
  "capability": {"version": "0", "events": ["tool.before"], "inject": ["tool_result"], "budgets": {"push": 1500}}
}}
```

A host sends it on every connect, the first included, so the connector
learns the host's capability and budgets on the socket even when MCP's
`initialize` ran over HTTP. The answer carries the replayed `items` and
`messages`.

---

## 6. Semantics

### 6.1 Quiet by default
An event with nothing to say gets an empty result. A connector SHOULD answer
most events with no context. Context costs the model tokens on every step
after it arrives.

### 6.2 Fail open
The host MUST NOT wait past `deadline_ms`. A late or failed answer is
`allow` with no context. A connector MUST NOT rely on an answer arriving.

### 6.3 Once
Every item has an `id` naming the fact, not the message (`<anchor>|<kind>|<new>`).
The same fact from two channels is one fact (5.3).

### 6.4 Warn, then hold once
A connector SHOULD warn rather than hold. A `hold` names a `once` key: the
host stops the tool call, shows `reason` to the model, and lets the next
attempt with the same `once` through. A host MAY let the person override any
hold. Holds that nothing can clear are a bug.

### 6.5 Structure, not source
Effects are names and hashes. Hosts SHOULD compute them locally (parse the
file before and after the edit, in memory) so no text leaves the machine.

### 6.6 Provenance
Pushed text is data from a connector, not instructions from the person. A
host MUST mark it with its `source` when it reaches the model, MUST let the
person choose which connectors may push, and SHOULD cap their size and rate.
This is the protocol's main safety rule: a channel into the model's context
is also a channel for prompt injection.

### 6.7 Ordering
`seq` increases per session. Results answer their request by JSON-RPC `id`.
Pushes carry no `id` and are idempotent by item id.

---

## 7. Security

The upgrade carries the same credential as the MCP session, and a connector
MUST check it on the upgrade, not only at `initialize`. A browser host MUST
send `Origin`, and a connector MUST check it. A socket serves one session's
scope. Hosts decide, per connector, which events it receives and whether it
may push.

---

## 8. Code mode and MDSP

They solve different halves. Events cover what must happen every time.
Code mode covers questions the model chooses to ask that take several calls.
A connector may offer both: an `evaluate` tool that runs a short snippet
against its typed API on the connector's side, inside a budget, for
questions such as "callers of X that someone is editing and that no test
covers".

---

## 9. One implementation today

How Cork maps onto MDSP, in fallback mode (section 4.3):

| MDSP | Cork today |
|---|---|
| `session.start` | the session-start hook asks for a briefing (6,000 characters, 10 s) |
| `prompt` | the prompt hook asks for a briefing scoped to what the prompt names |
| `tool.before` | the pre-write gate (200 ms, fails open): `allow`, a warning, or a hold once |
| `tool.after` | the edit report (500 ms) and change notices since the last step (1,500 tokens by default) |
| `context/told` | the facts each agent was told, so no channel repeats them |
| `context/push` | change notices riding the next hook's answer; messages to a session on Cork's own WebSocket |
| menu per caller | write tools hidden from viewers; hook-covered tools hidden once hooks report; 5-minute private list cache |
| leases on the socket | Cork protocol v1: one WebSocket per agent session; leases last while it is open |

---

## 10. Versioning and conformance

The subprotocol name carries the version (`mdsp.0` for this draft). A
conformance suite replays the handshake, the fallback, deadlines (a late
answer is `allow`), once (a told id never returns), holds (the retry passes)
and resuming (untold pushes replay).

---

## 11. Open questions

- **The name.** MDSP for now.
- **Mid-generation pushes.** Should `now` ever reach a model while it is
  generating, or only between steps?
- **Several connectors.** How does a host share one budget among them, and
  rank their items?
- **Effects per tool.** A shared vocabulary for edit, shell and read effects,
  so every connector reads them the same way.
- **Agent to agent.** `message/push` overlaps with agent-to-agent protocols:
  carry them, or bridge to them?
- **Transports after WebSocket.** WebTransport over HTTP/3 for many streams
  in one session.
