// Conformance (SPEC.md section 10): the handshake, falling back, deadlines
// (a late answer is allow), once (a told id never returns), holds (the retry
// passes), resuming (untold pushes replay), budgets, menus, messages, waking,
// and an MCP session carried on the socket by the official SDK.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

import WebSocket from "ws";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Connector, fitBudget, Host, Ledger, SUBPROTOCOL, type ConnectorOptions, type ContextItem } from "../src/index.js";

const servers: Server[] = [];
const connectors: Connector[] = [];
after(() => {
  for (const connector of connectors) connector.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

async function connectorOn(options: ConnectorOptions = {}): Promise<{ connector: Connector; url: string }> {
  const connector = new Connector({ pingMs: 0, ...options });
  connectors.push(connector);
  const server = createServer((_, res) => res.end("ok"));
  connector.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { connector, url: `ws://127.0.0.1:${port}/mcp/duplex` };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 1000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

test("the upgrade takes mdsp.0 and the MCP session, and refuses a socket without them", async () => {
  const { url } = await connectorOn();
  const ok = new WebSocket(url, [SUBPROTOCOL, "mcp"], { headers: { "Mcp-Session-Id": "s-1" } });
  await new Promise((resolve, reject) => {
    ok.on("open", resolve);
    ok.on("error", reject);
  });
  assert.equal(ok.protocol, SUBPROTOCOL);
  ok.close();
  for (const [protocols, headers] of [
    [["mcp"], { "Mcp-Session-Id": "s-1" }],
    [[SUBPROTOCOL], {}],
  ] as const) {
    const bad = new WebSocket(url, [...protocols], { headers });
    const status = await new Promise<number>((resolve) => bad.on("unexpected-response", (_, res) => resolve(res.statusCode ?? 0)).on("error", () => resolve(0)));
    assert.equal(status, 400);
  }
});

test("a connector that refuses the caller answers 401", async () => {
  const { url } = await connectorOn({ authenticate: (req) => req.headers.authorization === "Bearer right" });
  await assert.rejects(Host.connect({ url, session: "s-x", token: "wrong", reconnectMs: 0 }));
  const host = await Host.connect({ url, session: "s-x", token: "right", reconnectMs: 0 });
  assert.ok(host.connected);
  host.close();
});

test("an event's warning reaches the host, and a late answer is allow", async () => {
  const { url } = await connectorOn({
    onEvent: async (event) => {
      if (event.payload.tool === "slow") await sleep(300);
      return { decision: "warn", context: [{ id: "w1", text: "Ana's agent is writing billing.py, which calls compute_tax." }] };
    },
  });
  const host = await Host.connect({ url, session: "s-2", reconnectMs: 0 });
  const answer = await host.event("tool.before", { tool: "edit", effect: { paths: ["tax.py"], changes: ["compute_tax"] } });
  assert.equal(answer.decision, "warn");
  assert.equal(answer.context?.[0].id, "w1");
  const started = Date.now();
  const late = await host.event("tool.before", { tool: "slow" }, { deadlineMs: 80 });
  assert.deepEqual(late, { decision: "allow", timedOut: true });
  assert.ok(Date.now() - started < 250, "fails open at the deadline, not when the connector answers");
  host.close();
});

test("a hold is once: the same call again passes", async () => {
  const { url } = await connectorOn({ onEvent: () => ({ decision: "hold", reason: "tax.py is being renamed by another agent" }) });
  const host = await Host.connect({ url, session: "s-3", reconnectMs: 0 });
  const call = { tool: "edit", effect: { paths: ["tax.py"], changes: ["compute_tax"] } };
  const first = await host.event("tool.before", call);
  assert.equal(first.decision, "hold");
  assert.equal(first.once, true);
  assert.match(first.reason ?? "", /renamed/);
  const retry = await host.event("tool.before", call);
  assert.notEqual(retry.decision, "hold");
  const other = await host.event("tool.before", { ...call, effect: { paths: ["billing.py"] } });
  assert.equal(other.decision, "hold", "a different cause holds once too");
  host.close();
});

test("pushed context waits for the point it asked for, is told when taken, and is never said again", async () => {
  const { connector, url } = await connectorOn();
  const host = await Host.connect({ url, session: "s-4", reconnectMs: 0 });
  const heard: ContextItem[][] = [];
  host.on("push", (items) => heard.push(items));
  connector.push("s-4", [
    { id: "p-step", text: "Kevin renamed compute_tax to tax_for", at: "next_step" },
    { id: "p-prompt", text: "The deploy is frozen until 5pm", at: "next_prompt" },
  ]);
  await until(() => heard.length > 0);
  assert.deepEqual(host.take("now").map((i) => i.id), []);
  assert.deepEqual(host.take("step").map((i) => i.id), ["p-step"]);
  assert.deepEqual(host.take("prompt").map((i) => i.id), ["p-prompt"]);
  await until(() => connector.session("s-4").context.wasTold("p-prompt"));
  // told: the connector leaves it out from then on, on every channel
  assert.deepEqual(connector.push("s-4", [{ id: "p-step", text: "again" }]), []);
  host.close();
});

test("budgets keep the most important items and say what they cut", async () => {
  const items = [
    { id: "a", text: "x".repeat(40), importance: "low" as const },
    { id: "b", text: "y".repeat(40), importance: "urgent" as const },
    { id: "c", text: "z".repeat(40) },
  ];
  const { kept, cut } = fitBudget(items, 20);
  assert.deepEqual(kept.map((i) => i.id), ["b", "c"]);
  assert.deepEqual(cut, ["a"]);
  const { connector, url } = await connectorOn();
  // the connector keeps to the budget the host declared: what does not fit is never sent
  const host = await Host.connect({ url, session: "s-5", reconnectMs: 0, capability: { budgets: { push: 12 } } });
  const sent = connector.push("s-5", items.map((i) => ({ ...i, at: "next_step" as const })));
  assert.deepEqual(sent.map((i) => i.id), ["b"], "12 tokens hold one 10-token item: the urgent one");
  await until(() => host.pending().context.length === 1);
  // and the host keeps to it too, whatever a connector sends
  host.budget({ push: 5 });
  assert.deepEqual(host.take("step"), [], "a 10-token item does not fit 5: dropped, said so");
  await until(() => connector.session("s-5").context.untold().length === 0);
  assert.equal(connector.session("s-5").budgets.push, 5, "the budget change reached the connector");
  host.close();
});

test("a host that reconnects gets the pushes it was sent and never told, and none it told", async () => {
  const { connector, url } = await connectorOn();
  let host = await Host.connect({ url, session: "s-6", reconnectMs: 0 });
  connector.push("s-6", [
    { id: "told", text: "taken before the drop", at: "next_step" },
    { id: "untold", text: "still waiting", at: "next_prompt" },
  ]);
  await until(() => host.pending().context.length === 2);
  host.take("step");
  await until(() => connector.session("s-6").context.wasTold("told"));
  host.close();
  await until(() => !connector.session("s-6").connected);
  host = await Host.connect({ url, session: "s-6", reconnectMs: 0 });
  assert.deepEqual(host.pending().context.map((i) => i.id), ["untold"]);
  host.close();
});

test("with no socket, events go as plain requests and the pushes ride their answers", async () => {
  const connector = new Connector({ onEvent: () => ({ decision: "allow" }) });
  const host = await Host.connect({
    session: "s-7",
    fallback: (method, params) => connector.handleRequest("s-7", method, params),
  });
  assert.equal(host.connected, false);
  connector.push("s-7", [{ id: "f1", text: "queued while the host had no socket" }]);
  const answer = await host.event("tool.after", { tool: "edit", ok: true });
  assert.deepEqual(answer.context?.map((i) => i.id), ["f1"]);
  const again = await host.event("turn.end", { tools: 1 });
  assert.deepEqual(again.context ?? [], [], "said once, in fallback too");
});

test("the menu's change, messages and replies, waking and interrupting", async () => {
  const replies: string[] = [];
  const { connector, url } = await connectorOn({ onReply: (reply) => replies.push(`${reply.id}:${reply.text}`) });
  const host = await Host.connect({ url, session: "s-8", reconnectMs: 0, capability: { wake: true, interrupt: true } });
  const changes: string[] = [];
  const woken: string[] = [];
  const interrupted: string[] = [];
  host.on("tools", (change) => changes.push(...change.added.map((t) => `+${t.name}`), ...change.removed.map((t) => `-${t}`)));
  host.on("wake", (item) => woken.push(item.id));
  host.on("interrupt", (item) => interrupted.push(item.id));
  connector.changeTools("s-8", { added: [{ name: "explore", inputSchema: { type: "object" } }], removed: ["graph_neighbors"] });
  connector.message("s-8", { id: "m1", from: "kim@x.dev", text: "Can you take the billing page?", at: "idle", reply: "required" });
  connector.push("s-8", [{ id: "u1", text: "Production is down: stop deploying", at: "now", importance: "urgent" }]);
  await until(() => changes.length === 2 && woken.length === 2 && interrupted.length === 1);
  assert.deepEqual(changes, ["+explore", "-graph_neighbors"]);
  assert.deepEqual(woken.sort(), ["m1", "u1"]);
  assert.deepEqual(interrupted, ["u1"]);
  const [message] = host.takeMessages("idle");
  assert.equal(message.reply, "required");
  host.reply(message.id, "Yes, on it.");
  await until(() => replies.length === 1);
  assert.deepEqual(replies, ["m1:Yes, on it."]);
  host.close();
});

test("an MCP session runs on the same socket: the official SDK lists and calls tools over it", async () => {
  const { url } = await connectorOn({
    mcp: async (transport) => {
      const server = new McpServer({ name: "demo", version: "1.0.0" });
      server.tool("add", "Add two numbers", {}, async () => ({ content: [{ type: "text", text: "3" }] }));
      await server.connect(transport);
    },
  });
  const host = await Host.connect({ url, session: "s-9", reconnectMs: 0 });
  const client = new Client({ name: "host", version: "1.0.0" });
  await client.connect(host.mcp());
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name), ["add"]);
  const result = await client.callTool({ name: "add", arguments: {} });
  assert.deepEqual(result.content, [{ type: "text", text: "3" }]);
  // MDSP and MCP share the socket without crossing
  assert.equal((await host.event("turn.end", { tools: 1 })).decision, "allow");
  await client.close();
  host.close();
});

test("a ledger forgets an expired push instead of replaying it", () => {
  let now = 1000;
  const ledger = new Ledger<ContextItem>(() => now);
  ledger.send([{ id: "e", text: "short-lived", expires_ms: 50 }, { id: "k", text: "kept" }]);
  now += 100;
  assert.deepEqual(ledger.replay().map((i) => i.id), ["k"]);
});
