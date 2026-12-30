# Dynamic tool menus for MCP

**Draft 0 · December 23, 2026 · Kevin Vera** · a companion to MDSP

A connector's tool menu is usually a constant: the same list for everyone,
for the whole session. It does not have to be, and it should not be. Every
tool on the menu costs tokens in every request a model makes, and a tool the
caller may not use teaches the model to ignore refusals. This spec says how
a connector serves a menu that fits the caller and changes while they work,
using what MCP already has, and what MCP should add so hosts can follow the
changes live.

The key words MUST, SHOULD and MAY are used as in RFC 2119.

---

## 1. What MCP has today

- **`capabilities.tools.listChanged`**: the connector says its menu can
  change.
- **`notifications/tools/list_changed`**: the connector tells the host to
  fetch the menu again. It carries no detail.
- **Cache directives on lists.** Since the 2026-07-28 revision, a list result
  carries `ttlMs` (how long the host may keep it) and `cacheScope`
  (`private` for a menu that depends on who asks). Hosts on that revision
  reject a list without one.
- **Annotations** on each tool: read-only, destructive, idempotent, open
  world.

That is enough to serve a menu per caller and let it expire. It is not enough
to change it the moment something changes, or to tell the model what replaced
a tool that disappeared.

---

## 2. The menu is a function of who asks, and when

A connector SHOULD compute `tools/list` for the caller at the moment they ask,
from these inputs, applied in this order:

1. **Listed or not.** Some tools are implemented and callable but not listed:
   they are for operators, other connectors, or a host that knows them by
   name. Listing them costs every model tokens and answers nothing for most
   callers. (Cork keeps 16 such tools.)
2. **Who the caller is.** An anonymous caller trying the connector out sees
   only the tools that are safe without an account.
3. **What they may do.** A read-only member does not see tools that change
   state. Showing a model a tool it will be refused teaches it to ignore
   refusals.
4. **What the host already covers.** When the host's own events already do a
   tool's job (MDSP's lifecycle events, section 5.1 there: the host reports
   each edit, so the model need not), that tool comes off the menu for that
   caller. Cork hides
   `declare_intent`, `check_collisions`, `report_edit` and `heartbeat` once
   a person's hooks have reported.
5. **What the connector has to offer them.** A tool whose data is empty for
   this caller comes off (Cork lists `skills` only when one of the caller's
   servers shares a skill).
6. **What the connector can fill in.** Where the connector can supply an
   argument itself (the repository the session works in), the schema lists it
   as optional and says so in its description.

An unauthenticated `tools/list`, which a host makes before any sign-in to see
what the connector does, SHOULD get the whole public menu: hiding tools from a
client that is only looking makes the connector look smaller than it is.

**Menus are not security.** Every call MUST be authorized on its own,
whatever the menu showed. A hidden tool called by name is checked like any
other.

---

## 3. Caching

Every list result MUST carry a cache directive:

```json
{"tools": [ … ], "ttlMs": 300000, "cacheScope": "private"}
```

- `cacheScope` MUST be `private` when any input of section 2 depends on the
  caller, which is nearly always.
- `ttlMs` is how stale the connector can stand the menu being. Cork uses five
  minutes: long enough that a session does not refetch on every request,
  short enough that a new tool, or a role change, reaches every session
  within minutes even if no notification arrives.

The TTL is the floor that always works. Notifications (section 4) make it
fast.

---

## 4. Telling the host the menu changed

### 4.1 Today: `notifications/tools/list_changed`

A connector that declared `listChanged` SHOULD send it when an input of
section 2 changes for a connected caller: their role changed, an integration
was connected, the host's events began or stopped arriving, a tool was
deployed or retired. The host then fetches the list again.

### 4.2 Proposed: `notifications/tools/changed`, the change itself

Refetching a whole menu to learn that one tool appeared costs a round trip
and, for a host that re-sends the menu to the model, a full menu of tokens.
The notification SHOULD carry the change:

```json
{"jsonrpc": "2.0", "method": "notifications/tools/changed", "params": {
  "menu": "m-81",
  "after": "m-80",
  "added": [{"name": "explore", "description": "One question about the code, one answer…", "inputSchema": {"type": "object"}}],
  "removed": [{"name": "graph_neighbors", "replaced_by": "explore"}],
  "changed": [{"name": "get_symbol", "description": "…"}]
}}
```

- `menu` names the menu after the change, and `after` the one it applies to.
  A host whose menu is not `after` MUST fetch the list instead of applying the
  change.
- Each list result carries its `menu` too, so the host knows where it stands.
- `changed` carries the whole new definition of each tool whose description,
  schema or annotations changed. A changed description is a changed tool: it
  is what the model reads to decide when to call it.

A host that does not understand `notifications/tools/changed` ignores it and
still gets `list_changed`. A connector SHOULD send both until hosts adopt the
change form.

### 4.3 Proposed: a conditional list

`tools/list` MAY carry `ifNoneMatch: "m-81"`; a connector whose menu for this
caller is still `m-81` answers `{"notModified": true, "menu": "m-81", "ttlMs": …}`
with no tools. A host can then revalidate after the TTL without fetching the
menu again.

---

## 5. Removing a tool

Tools go away: retired, replaced, or hidden for a caller. A removal SHOULD
be graceful:

1. **Say what replaced it.** `removed[].replaced_by` names the tool to use
   instead, so a host can tell the model in one line ("`graph_neighbors` is
   gone: use `explore`").
2. **Deprecate before removing.** A tool on its way out carries an
   annotation the model sees:

   ```json
   {"name": "graph_neighbors", "annotations": {"deprecated": {"since": "2026-12-23", "replacedBy": "explore"}}}
   ```

3. **Answer a late call with structure.** A call to a removed tool returns a
   tool result, not a protocol error, so the model can adapt:

   ```json
   {"isError": true, "content": [{"type": "text", "text": "graph_neighbors was removed: use explore with to= for the same answer."}],
    "structuredContent": {"error": "tool_removed", "replacedBy": "explore"}}
   ```

   A protocol error hides the cause behind the host's retry logic. A tool
   result is something the model reads and acts on.
4. **Finish what started.** A call in flight when the tool is removed MUST be
   answered.

---

## 6. Adding a tool

1. **Write the description for the moment of choice.** A model reads it to
   decide when to call. Lead with when, then what it returns, then that it is
   read-only (when it is).
2. **Annotate every tool.** Read-only, destructive and open world, all three
   stated, even where the spec would let one go unsaid: some directories
   require it.
3. **Keep the published copies in step.** A connector that publishes its menu
   elsewhere (a well-known manifest, a server card, docs) SHOULD generate
   them from the same table the server lists from, and fail its tests when
   they drift. Cork's test regenerates its website's manifest from the
   server's tool table and fails until the copy matches.
4. **Prefer one tool that answers a question to several that each answer a
   part.** A menu grows in tokens with every tool; a question answered in one
   call also saves the model's round trips.

---

## 7. Large menus

A connector with dozens of tools SHOULD let hosts load them lazily: names and
one-line descriptions first, the full schema when the model is about to call
one. Hosts already do this on their side (Claude Code's tool search loads a
deferred tool's schema on demand). A connector can help by keeping the first
line of each description self-sufficient, and MAY offer:

```json
{"method": "tools/search", "params": {"query": "dependents of a symbol", "limit": 5}}
```

answering the matching tools' full definitions, hidden tools included when
the caller may use them.

---

## 8. In a duplex session (MDSP)

Over an MDSP socket the connector sends `notifications/tools/changed` the
moment an input changes, and the host applies it before the model's next
step. The TTL remains the fallback when the socket is down.

---

## 9. One implementation today

What Cork's connector does, and where:

| Spec | Cork (`free/src/mcp.rs`) |
|---|---|
| listed or not (2.1) | `HIDDEN_TOOLS`: 16 implemented, unlisted, callable |
| anonymous callers (2.2) | `SANDBOX_TOOLS` for an unclaimed agent |
| what they may do (2.3) | `WRITE_TOOLS` hidden from a read-only member |
| what the host covers (2.4) | `CEREMONY_TOOLS` hidden once the person's hooks have reported |
| what it has to offer (2.5) | `skills` listed only when a skill is shared with them |
| what it can fill in (2.6) | `repo_id` optional where the server defaults it |
| unauthenticated list (2) | the whole public menu |
| caching (3) | `ttlMs: 300000`, `cacheScope: private` on every list |
| `listChanged` (4.1) | declared; the notification itself is not sent yet |
| published copies (6.3) | the site's `mcp.json` and server card written from `tool_table()` by a test |

Not built yet: sending `list_changed` (4.1), the change form (4.2), the
conditional list (4.3), deprecation annotations (5.2) and `tools/search` (7).

---

## 10. Open questions

- Should `menu` versions be per caller, or one version with per-caller
  filters applied on top?
- How should a host tell the model a tool disappeared mid-task: a system line,
  or only when it next reaches for it?
- Should hidden tools be searchable by default, or only on a capability?
