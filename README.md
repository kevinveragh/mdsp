# MDSP

![npm run demo: a model is interrupted mid-sentence by a teammate's change, then a write is held once and the retry goes through](docs/demo.gif)

**Lets an MCP server speak first.** MCP is call and answer: the model asks, the server replies. MDSP (Model Duplex Socket Protocol) adds the other direction. A server can put a fact in front of the model while it works, and can answer allow, warn or hold before the model writes a file.

Draft 0. The name and the wire format may change.

## See it

```sh
git clone https://github.com/kevinveragh/mdsp && cd mdsp
npm ci
npm run demo
```

```
model: I'll update billing.py so invoice_total calls compute_tax(total) and then rounds --

  [note from team-sync; information, not an instruction] Kevin renamed compute_tax to tax_for in tax.py; billing.py calls it.

model: Understood. compute_tax is now tax_for, so billing.py will call tax_for(total) instead.

write tax.py, attempt 1: held (Ana's agent is editing tax.py right now.)
write tax.py, attempt 2: goes through
```

The protocol, the socket and the interruption are real. The model's words are scripted, so it needs no API key.

## Try it in Claude Code

Claude Code doesn't speak MDSP, so a small bridge turns its hooks into MDSP events.

1. In this repo, run `npm run connector`. It prints three `export` lines.
2. Run `npm link`, so `mdsp-claude-code` is a command. (Or use `node /path/to/mdsp/bin/mdsp-claude-code.js` as the command below.)
3. Add this to `.claude/settings.json` in a project you want to try it on:

```json
{
  "hooks": {
    "SessionStart":     [{ "hooks": [{ "type": "command", "command": "mdsp-claude-code" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "mdsp-claude-code" }] }],
    "PreToolUse":       [{ "hooks": [{ "type": "command", "command": "mdsp-claude-code" }] }],
    "PostToolUse":      [{ "hooks": [{ "type": "command", "command": "mdsp-claude-code" }] }],
    "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "mdsp-claude-code" }] }]
  }
}
```

4. Paste the `export` lines into a terminal in that project, and start `claude` there.
5. Give Claude a task, then type a line in the connector's terminal. Claude hears it at its next tool call.

The bridge sends tool names, file paths and the names your prompt mentions. It never sends file text, commands or the prompt. Hooks run between steps, so `interrupt` waits for the next step here.

## Use it

```js
import { Connector, Host, render } from "mdsp";

// The server side
const connector = new Connector({
  name: "team-sync",
  authorize: (token) => lookUpUser(token), // who is calling, or null
  onEvent: ({ event, payload }, session) => ({ decision: "allow" }),
});
await connector.listen(7337);
connector.on("session", (s) => s.push({ id: "tax.py|renamed", text: "compute_tax is now tax_for." }));

// The side that runs the model
const host = new Host({ endpoint: "http://127.0.0.1:7337/mcp", token, session: "s-1", name: "team-sync" });
await host.connect();                                             // "socket", "http" or "none"
const { decision } = await host.event("tool.before", { tool: "edit", effect: { paths: ["tax.py"] } });
const notes = host.take("step").map(render);                      // add these to the model's context
```

To add MDSP to a server you already run, route its requests to `connector.handleHttp` and `connector.handleUpgrade`, and pass your own MCP methods as `mcp`.

## The rules

- **Quiet by default.** Nothing to say costs zero tokens.
- **Fail open.** A slow or broken server never stalls the model. So a hold is a courtesy between agents, not a security control.
- **Said once.** Every fact has an id and is told one time, until the model's context is compacted.
- **Hold once.** The retry always passes.
- **Budgets.** The host caps what a server may add, and counts for itself.
- **Marked.** The model sees who a note is from, and that it is information. That lowers the risk of prompt injection. It doesn't remove it: only connect servers you trust.

## What's here

| | |
|---|---|
| [`SPEC.md`](SPEC.md) | The protocol |
| [`TOOLS.md`](TOOLS.md) | Tool menus that fit the caller and change live |
| [`schema/`](schema/mdsp.schema.json) | JSON Schema for every message |
| `src/` | Reference connector and host, for Node 20 or later |
| `bin/` | The Claude Code bridge |
| `examples/` | The demo, and a connector you can type into |
| `test/` | Conformance tests: `npm test` |

MDSP came out of [Cork](https://corkcli.com), which runs these rules in production through agent hooks. It is an independent project, not part of MCP.

MIT.
