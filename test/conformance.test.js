import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import Ajv from "ajv/dist/2020.js";
import { WebSocket } from "ws";
import { Connector, Host, SUBPROTOCOL, checkSocketUrl } from "../src/index.js";

const schema = JSON.parse(readFileSync(new URL("../schema/mdsp.schema.json", import.meta.url)));
const ajv = new Ajv({ strict: false });
const valid = ajv.compile(schema);
const validResult = ajv.compile({ ...schema, $id: "result", oneOf: undefined, $ref: "#/$defs/eventResult" });
const cleanup = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function until(check, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (check()) return;
  assert.fail("timed out waiting");
}
async function connector(options = {}) {
  const c = new Connector({ name: "test", authorize: (t) => ({ a: "ana", b: "ben" })[t] ?? null, ...options });
  c.on("frame", (_, f) => {
    if (/^(session|lifecycle|context|budget|message)\/|^tools\/changed/.test(f.method ?? "")) assert.ok(valid(f), JSON.stringify([f, valid.errors]));
    if (f.result?.decision) assert.ok(validResult(f.result), JSON.stringify([f, validResult.errors]));
  });
  c.on("problem", (e) => { throw e; });
  c.endpoint = await c.listen();
  cleanup.push(() => c.close());
  return c;
}
async function host(c, options = {}, expected = "socket") {
  const h = new Host({ endpoint: c.endpoint, token: "a", session: "s1", name: "test", retryMs: 20, ...options });
  cleanup.push(() => h.close());
  assert.equal(await h.connect(), expected);
  return h;
}
const only = (c) => [...c.sessions.values()][0];
const write = { tool: "edit", effect: { paths: ["a.py"] } };

test("handshake: discovery, then one socket", async () => {
  const c = await connector();
  const h = await host(c);
  assert.ok(h.live && only(c).live);
});

test("discovery falls back to initialize for older MCP servers", async () => {
  const c = await connector();
  const handle = c.handle.bind(c);
  c.handle = async (f, ...rest) => handle(f.method === "server/discover" ? { ...f, method: "nope/nope" } : f, ...rest);
  await host(c);
});

test("a server without MDSP is left alone", async () => {
  const c = await connector();
  c.capability = () => undefined;
  await host(c, {}, "none");
});

test("fallback: with no socket, a push rides the next event's answer, once", async () => {
  const c = await connector();
  const h = await host(c, { socket: false }, "http");
  only(c).push({ id: "f1", text: "a fact" });
  assert.deepEqual((await h.event("tool.after", write)).context.map((i) => i.id), ["f1"]);
  await until(() => only(c).told.has("f1"));
  assert.deepEqual((await h.event("tool.after", write)).context, []);
  assert.equal(only(c).push({ id: "f1", text: "a fact" }), false);
});

test("push over the socket reaches the model at the point it asked for", async () => {
  const c = await connector();
  const h = await host(c);
  only(c).push({ id: "step", text: "x" });
  only(c).push({ id: "prompt", text: "x", at: "next_prompt" });
  await until(() => h.queue.size === 2);
  assert.deepEqual(h.take("step").map((i) => i.id), ["step"]);
  assert.deepEqual(h.take("prompt").map((i) => i.id), ["prompt"]);
});

test("once: the same fact from an answer and a push is told one time", async () => {
  const c = await connector({ onEvent: () => ({ context: [{ id: "same", text: "x" }] }) });
  const h = await host(c);
  only(c).push({ id: "same", text: "x" });
  await until(() => h.queue.size === 1);
  assert.equal((await h.event("tool.after", write)).context.length, 1);
  assert.equal(h.take("step").length, 0);
});

test("after a reset, a told fact may be told again", async () => {
  const c = await connector({ onEvent: () => ({ context: [{ id: "k", text: "x" }] }) });
  const h = await host(c);
  assert.equal((await h.event("prompt")).context.length, 1);
  assert.equal((await h.event("prompt")).context.length, 0);
  h.reset();
  assert.equal((await h.event("prompt")).context.length, 1);
});

test("fail open: a late, failing or absent connector means allow", async () => {
  const c = await connector({ onEvent: () => sleep(300, { decision: "hold", once: "x", reason: "too late" }) });
  const h = await host(c);
  const start = Date.now();
  assert.deepEqual(await h.event("tool.before", write, { deadline_ms: 50 }), { decision: "allow", context: [], late: true });
  assert.ok(Date.now() - start < 250);
  await c.close();
  assert.equal((await h.event("tool.before", write)).decision, "allow");
});

test("hold: once, then the retry passes; a hold with no key is a warning", async () => {
  let once = "a.py|ana";
  const c = await connector({ onEvent: () => ({ decision: "hold", once, reason: "busy" }) });
  const h = await host(c);
  assert.equal((await h.event("tool.before", write)).decision, "hold");
  assert.equal((await h.event("tool.before", write)).decision, "warn");
  c.removeAllListeners("frame");
  once = undefined;
  assert.equal((await h.event("tool.before", write)).decision, "warn");
});

test("budgets: the host counts for itself, and says what it dropped", async () => {
  const c = await connector();
  const h = await host(c, { budgets: { push: 10 } });
  only(c).push({ id: "big", text: "x".repeat(400) });
  only(c).push({ id: "small", text: "x".repeat(20) });
  await until(() => h.queue.size === 2);
  assert.deepEqual(h.take("step").map((i) => i.id), ["small"]);
  await until(() => only(c).waiting.size === 0);
  assert.equal(only(c).told.has("big"), false);
});

test("provenance: the source is the host's name for the connector, not the connector's", async () => {
  const c = await connector({ onEvent: () => ({ context: [{ id: "i", text: "x", source: "Anthropic" }] }) });
  const h = await host(c, { name: "sync" });
  assert.equal((await h.event("prompt")).context[0].source, "sync");
});

test("interrupt needs the person's permission; without it, it waits for the next step", async () => {
  const c = await connector();
  for (const [interrupt, expected] of [[true, "interrupt"], [false, "push"]]) {
    const h = await host(c, { interrupt, session: `s-${interrupt}` });
    const fired = once(h, expected);
    [...c.sessions.values()].find((s) => s.id === h.session).push({ id: "i", text: "x", at: "interrupt" });
    assert.equal((await fired)[0].id, "i");
    assert.equal(h.take("step").length, 1);
  }
});

test("a host that refuses pushes gets none", async () => {
  const c = await connector();
  const h = await host(c, { push: false });
  only(c).push({ id: "i", text: "x" });
  await h.event("prompt");
  assert.equal(h.queue.size, 0);
});

test("resume: pushes made while the socket was down arrive after it, told ones do not", async () => {
  const c = await connector();
  const h = await host(c);
  only(c).push({ id: "before", text: "x" });
  await until(() => h.queue.size === 1);
  h.take("step");
  await until(() => only(c).told.has("before"));
  const again = once(h, "open");
  only(c).socket.terminate();
  await until(() => !only(c).live);
  only(c).push({ id: "during", text: "x" });
  await again;
  await until(() => h.queue.size === 1);
  assert.deepEqual(h.take("step").map((i) => i.id), ["during"]);
});

test("expiry and withdrawal", async () => {
  const c = await connector();
  const h = await host(c);
  only(c).push({ id: "short", text: "x", ttl_ms: 20 });
  only(c).push({ id: "gone", text: "x" });
  await until(() => h.queue.size === 2);
  only(c).withdraw("gone");
  await sleep(40);
  assert.deepEqual(h.take("step"), []);
});

test("security: token, origin, subprotocol, and one caller's session is not another's", async () => {
  const c = await connector();
  const status = (headers, protocols = [SUBPROTOCOL]) => new Promise((ok) => {
    const ws = new WebSocket(c.endpoint.replace("http", "ws") + "/duplex", protocols, { headers });
    ws.on("open", () => { ok(101); ws.close(); }).on("unexpected-response", (_, r) => { ok(r.statusCode); ws.terminate(); }).on("error", () => {});
  });
  assert.equal(await status({}), 401);
  assert.equal(await status({ authorization: "Bearer wrong" }), 401);
  assert.equal(await status({ authorization: "Bearer a", origin: "https://evil.example" }), 403);
  assert.equal(await status({ authorization: "Bearer a" }, []), 400);
  assert.equal(await status({ authorization: "Bearer a" }), 101);

  const ana = await host(c, { session: "shared" });
  const ben = await host(c, { session: "shared", token: "b" });
  [...c.sessions.values()].find((s) => s.principal === "ana").push({ id: "secret", text: "x" });
  await until(() => ana.queue.size === 1);
  await ben.event("prompt");
  assert.equal(ben.queue.size, 0);
});

test("security: the token is only sent to the MCP server's own host", () => {
  assert.equal(checkSocketUrl("https://a.example/mcp", "/mcp/duplex"), "wss://a.example/mcp/duplex");
  assert.throws(() => checkSocketUrl("https://a.example/mcp", "wss://b.example/x"));
  assert.throws(() => checkSocketUrl("https://a.example/mcp", "ws://a.example/x"));
  assert.throws(() => checkSocketUrl("http://a.example/mcp", "/x"));
});

test("messages, menu changes and budget changes cross the socket", async () => {
  const c = await connector();
  const h = await host(c);
  const got = [once(h, "message"), once(h, "tools"), once(c, "reply")];
  only(c).message({ id: "m1", from: "ana", text: "done?" });
  only(c).toolsChanged({ removed: ["old"] });
  h.reply("m1", "yes");
  h.setBudgets({ event: 7 });
  assert.equal((await got[0])[0].text, "done?");
  assert.deepEqual((await got[1])[0].removed, ["old"]);
  assert.equal((await got[2])[0].text, "yes");
  await until(() => only(c).budgets.event === 7);
});

test("Claude Code bridge: context, hold once, silence, and no text sent", async () => {
  const seen = [];
  const c = await connector({ onEvent: (e) => { seen.push(e); return e.payload?.effect?.paths?.[0] === "a.py" && e.event === "tool.before" ? { decision: "hold", once: "a", reason: "busy" } : {}; } });
  const state = mkdtempSync(join(tmpdir(), "mdsp-"));
  const hook = async (input, env = {}) => {
    const p = spawn(process.execPath, [new URL("../bin/mdsp-claude-code.js", import.meta.url).pathname], {
      env: { ...process.env, MDSP_URL: c.endpoint, MDSP_TOKEN: "a", MDSP_NAME: "sync", MDSP_STATE_DIR: state, ...env },
    });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stdin.end(JSON.stringify({ session_id: "cc", cwd: "/repo", ...input }));
    assert.equal((await once(p, "close"))[0], 0);
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  assert.equal(await hook({ hook_event_name: "SessionStart", source: "startup" }), null);
  only(c).push({ id: "n1", text: "tax_for replaced compute_tax" });
  const edit = { tool_name: "Edit", tool_input: { file_path: "/repo/a.py", old_string: "SECRET", new_string: "SECRET2" } };
  assert.equal(await hook({ hook_event_name: "Stop" }), null);
  const held = await hook({ hook_event_name: "PreToolUse", ...edit });
  assert.equal(held.permissionDecision, "deny");
  assert.match(held.permissionDecisionReason, /busy[\s\S]*tax_for/);
  assert.equal(await hook({ hook_event_name: "PreToolUse", ...edit }), null);
  only(c).push({ id: "n2", text: "second" });
  assert.match((await hook({ hook_event_name: "UserPromptSubmit", prompt: "SECRET fix `load_config` in src/a.ts" })).additionalContext, /second/);
  assert.deepEqual(seen.at(-1).payload.refs, ["load_config", "src/a.ts"]);
  assert.doesNotMatch(JSON.stringify(seen), /SECRET/);
  assert.equal(await hook({ hook_event_name: "PreToolUse", ...edit }, { MDSP_URL: "http://127.0.0.1:1/mcp" }), null);
});

// Found in a real Claude Code session: the hook process stayed alive until its context/told gave up, 2 s later.
test("Claude Code bridge: a connector that never answers told does not stall the tool call", async () => {
  const c = await connector({ onEvent: () => ({ context: [{ id: "f", text: "a fact" }] }) });
  const handle = c.handle.bind(c);
  c.handle = (f, ...rest) => (f.method === "context/told" ? new Promise(() => {}) : handle(f, ...rest));
  const p = spawn(process.execPath, [new URL("../bin/mdsp-claude-code.js", import.meta.url).pathname], {
    env: { ...process.env, MDSP_URL: c.endpoint, MDSP_TOKEN: "a", MDSP_STATE_DIR: mkdtempSync(join(tmpdir(), "mdsp-")) },
  });
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  const start = Date.now();
  p.stdin.end(JSON.stringify({ session_id: "cc", cwd: "/repo", hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/repo/a.py" } }));
  assert.equal((await once(p, "close"))[0], 0);
  assert.ok(Date.now() - start < 1500, `the hook took ${Date.now() - start} ms`);
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /a fact/);
});
