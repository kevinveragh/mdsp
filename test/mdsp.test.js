import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  CLOSE, Client, ERROR, EXTENSION, Listeners, MCP_VERSION, META, McpError, SUBPROTOCOL, Server, checkSocketUrl,
} from "../src/index.js";

const cleanup = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function until(check, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (check()) return;
  assert.fail("timed out waiting");
}

const meta = { [META.version]: MCP_VERSION, [META.capabilities]: {} };
const msg = (id, method, params = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: { ...meta, ...params._meta } } });
const text = (t) => ({ content: [{ type: "text", text: String(t) }] });
const said = (r) => r.content[0].text;
const byNumber = (a, b) => a - b;

/** A small MCP server: tools, progress, a call that waits to be cancelled, and subscriptions. */
async function server(options = {}) {
  const listeners = new Listeners();
  const aborted = [];
  const handle = async (req, ctx) => {
    const p = req.params;
    switch (req.method) {
      case "server/discover":
        return { resultType: "complete", supportedVersions: [MCP_VERSION], capabilities: { tools: { listChanged: true } }, ttlMs: 60_000, cacheScope: "public" };
      case "tools/list":
        return { resultType: "complete", tools: [{ name: "echo", inputSchema: { type: "object" } }], ttlMs: 300_000, cacheScope: "private" };
      case "subscriptions/listen":
        return listeners.serve(req, ctx);
      case "tools/call": {
        const args = p.arguments ?? {};
        if (p.name === "echo") return text(args.text);
        if (p.name === "whoami") return text(`${ctx.principal} via ${ctx.transport}`);
        if (p.name === "count") {
          for (let i = 1; i <= args.to; i++) {
            await sleep(args.ms ?? 20);
            if (ctx.signal.aborted) { aborted.push(req.id); return text("stopped"); }
            if (p._meta?.progressToken !== undefined) ctx.notify("notifications/progress", { progressToken: p._meta.progressToken, progress: i, total: args.to });
          }
          return text(`counted to ${args.to}`);
        }
        if (p.name === "wait") {
          await new Promise((ok) => ctx.signal.addEventListener("abort", ok, { once: true }));
          aborted.push(req.id);
          return text("never sent");
        }
        throw new McpError(ERROR.params, `unknown tool ${p.name}`);
      }
    }
    throw new McpError(ERROR.method, `unknown method ${req.method}`);
  };
  const s = new Server({ handle, authorize: (t) => ({ a: "ana", b: "ben" })[t] ?? null, ...options });
  s.problem = (e) => { throw e; };
  s.endpoint = await s.listen();
  Object.assign(s, { listeners, aborted });
  cleanup.push(() => s.close());
  return s;
}

async function client(s, options = {}, expected = "websocket") {
  const c = new Client(s.endpoint, { token: "a", backoffMs: 20, ...options });
  c.on("problem", () => {});
  cleanup.push(() => c.close());
  assert.equal(await c.connect(), expected);
  return c;
}

/** A bare socket, for what the client would never send. */
async function raw(s, { token = "a", protocols = [SUBPROTOCOL], headers = {}, ...options } = {}) {
  const ws = new WebSocket(s.endpoint.replace("http", "ws"), protocols, { headers: { authorization: `Bearer ${token}`, ...headers }, ...options });
  cleanup.push(() => ws.terminate());
  ws.frames = [];
  ws.on("message", (d) => ws.frames.push(JSON.parse(d)));
  ws.closed = new Promise((ok) => ws.on("close", (code, reason) => ok({ code, reason: String(reason) })));
  await new Promise((ok, no) => { ws.once("open", ok); ws.once("error", no); });
  return ws;
}

/** An upgrade the server refuses: its status, headers and body. */
function refused(s, { token = "a", protocols = [SUBPROTOCOL], headers = {} } = {}) {
  const ws = new WebSocket(s.endpoint.replace("http", "ws"), protocols, { headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  ws.on("error", () => {});
  return new Promise((ok, no) => {
    ws.once("open", () => no(new Error("the upgrade was accepted")));
    ws.once("unexpected-response", async (_, res) => {
      let body = "";
      for await (const c of res) body += c;
      ok({ status: res.statusCode, headers: res.headers, body: body ? JSON.parse(body) : null });
    });
  });
}

test("server/discover offers the socket, and the client takes it", async () => {
  const s = await server();
  const c = await client(s);
  assert.deepEqual(c.discovered.capabilities.extensions[EXTENSION], { version: "0", maxMessageBytes: 4 * 1024 * 1024 });
  assert.equal(c.discovered.cacheScope, "public"); // the handler's own answer, with the extension added
  assert.equal(said(await c.request("tools/call", { name: "whoami" })), "ana via websocket");
});

test("a server without the socket is plain Streamable HTTP, and the client uses that", async () => {
  const s = await server({ socket: false });
  const c = await client(s, {}, "http");
  assert.equal(c.discovered.capabilities.extensions, undefined);
  assert.equal(said(await c.request("tools/call", { name: "whoami" })), "ana via http");
  assert.equal((await refused(s)).status, 404);
});

test("the same request gets the same answer over either transport", async () => {
  const s = await server();
  const c = await client(s);
  assert.deepEqual(await c.request("tools/list"), await c.request("tools/list", {}, { transport: "http" }));
  for (const transport of [undefined, "http"]) {
    await assert.rejects(c.request("nope/nope", {}, { transport }), (e) => e instanceof McpError && e.code === ERROR.method);
    await assert.rejects(c.request("tools/call", { name: "nope" }, { transport }), (e) => e.code === ERROR.params);
  }
});

test("the upgrade is refused without the subprotocol, from a foreign origin, without a valid token, or for another MCP version", async () => {
  const s = await server();
  const bare = await refused(s, { protocols: [] });
  assert.equal(bare.status, 400);
  assert.equal(bare.body.error.code, ERROR.invalid);
  assert.equal((await refused(s, { headers: { origin: "https://evil.example" } })).status, 403);
  const anonymous = await refused(s, { token: null });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers["www-authenticate"], "Bearer");
  assert.equal((await refused(s, { token: "x" })).status, 401);
  const old = await refused(s, { headers: { "mcp-protocol-version": "2025-11-25" } });
  assert.equal(old.status, 400);
  assert.deepEqual(old.body.error, { code: ERROR.unsupportedVersion, message: "Unsupported protocol version", data: { supported: [MCP_VERSION], requested: "2025-11-25" } });
});

test("one JSON-RPC message per text frame, each request with MCP's own _meta", async () => {
  const s = await server();
  const ws = await raw(s);
  ws.send("{not json");
  ws.send(JSON.stringify([JSON.parse(msg(9, "tools/list"))])); // no batches
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  ws.send(msg(2, "tools/list", { _meta: { [META.version]: "1900-01-01" } }));
  ws.send(msg(3, "nope/nope"));
  ws.send(msg(4, "tools/list"));
  await until(() => ws.frames.length === 6);
  const by = (id) => ws.frames.find((f) => f.id === id);
  assert.deepEqual(ws.frames.filter((f) => f.id === null).map((f) => f.error.code).sort(byNumber), [ERROR.parse, ERROR.invalid].sort(byNumber));
  assert.equal(by(1).error.code, ERROR.params);
  assert.deepEqual(by(2).error.data, { supported: [MCP_VERSION], requested: "1900-01-01" });
  assert.equal(by(3).error.code, ERROR.method);
  assert.equal(by(4).result.tools[0].name, "echo");
});

test("a binary frame, a response from the client, an id already in flight or an oversized frame closes the socket", async () => {
  const s = await server({ maxBytes: 1024 });
  const cases = [
    [(ws) => ws.send(Buffer.from("{}"), { binary: true }), CLOSE.binary],
    [(ws) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })), CLOSE.policy],
    [(ws) => { ws.send(msg(7, "tools/call", { name: "wait" })); ws.send(msg(7, "tools/call", { name: "wait" })); }, CLOSE.policy],
    [(ws) => ws.send(msg(8, "tools/call", { name: "echo", arguments: { text: "x".repeat(2048) } })), CLOSE.tooBig],
  ];
  for (const [send, code] of cases) {
    const ws = await raw(s);
    send(ws);
    assert.equal((await ws.closed).code, code);
  }
});

test("requests run side by side and are answered as they finish, matched by id", async () => {
  const s = await server();
  const c = await client(s);
  const order = [];
  await Promise.all([
    c.request("tools/call", { name: "count", arguments: { to: 5 } }).then((r) => order.push(said(r))),
    c.request("tools/call", { name: "count", arguments: { to: 2 } }).then((r) => order.push(said(r))),
    c.request("tools/call", { name: "echo", arguments: { text: "hi" } }).then((r) => order.push(said(r))),
  ]);
  assert.deepEqual(order, ["hi", "counted to 2", "counted to 5"]);
});

test("progress comes before the answer and names its request; nothing comes after the answer", async () => {
  const s = await server();
  const ws = await raw(s);
  ws.send(msg(1, "tools/call", { name: "count", arguments: { to: 3, ms: 5 }, _meta: { progressToken: "t" } }));
  await until(() => ws.frames.some((f) => f.id === 1));
  await sleep(30);
  assert.deepEqual(ws.frames.map((f) => f.method ?? "answer"), [...Array(3).fill("notifications/progress"), "answer"]);
  assert.ok(ws.frames.slice(0, 3).every((f) => f.params.progressToken === "t" && f.params._meta[META.request] === 1));

  const c = await client(s);
  const seen = [];
  await c.request("tools/call", { name: "count", arguments: { to: 3, ms: 5 } }, { onProgress: (p) => seen.push(p.progress) });
  assert.deepEqual(seen, [1, 2, 3]);
});

test("notifications/cancelled stops one request, and the server says nothing more about it; the others go on", async () => {
  const s = await server();
  const ws = await raw(s);
  ws.send(msg(1, "tools/call", { name: "wait" }));
  ws.send(msg(2, "tools/call", { name: "count", arguments: { to: 3, ms: 10 } }));
  await sleep(20);
  ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "changed my mind" } }));
  await until(() => ws.frames.some((f) => f.id === 2));
  await sleep(30);
  assert.deepEqual(s.aborted, [1]);
  assert.equal(ws.frames.filter((f) => f.id === 1).length, 0);

  const c = await client(s); // an AbortSignal sends it
  const controller = new AbortController();
  const call = c.request("tools/call", { name: "wait" }, { signal: controller.signal });
  const rejected = assert.rejects(call, { name: "AbortError" });
  await sleep(20);
  controller.abort();
  await rejected;
  await until(() => s.aborted.length === 2);
});

test("a socket that closes cancels everything in flight on it", async () => {
  const s = await server();
  const ws = await raw(s);
  ws.send(msg(1, "tools/call", { name: "wait" }));
  ws.send(msg(2, "tools/call", { name: "wait" }));
  await sleep(20);
  ws.close();
  await until(() => s.aborted.length === 2);
});

test("subscriptions/listen on the socket: acknowledged first, then only what was asked for, until the server ends it", async () => {
  const s = await server();
  const ws = await raw(s);
  ws.send(msg(5, "subscriptions/listen", { notifications: { toolsListChanged: true, somethingElse: true } }));
  await until(() => ws.frames.length === 1);
  assert.deepEqual(ws.frames[0], {
    jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged",
    params: { _meta: { [META.subscription]: 5, [META.request]: 5 }, notifications: { toolsListChanged: true } },
  });
  assert.equal(s.listeners.promptsChanged(), 0);
  assert.equal(s.listeners.toolsChanged(), 1);
  s.listeners.end();
  await until(() => ws.frames.length === 3);
  assert.equal(ws.frames[1].method, "notifications/tools/list_changed");
  assert.equal(ws.frames[1].params._meta[META.subscription], 5);
  assert.deepEqual(ws.frames[2], { jsonrpc: "2.0", id: 5, result: { resultType: "complete", _meta: { [META.subscription]: 5 } } });
});

test("the client holds several subscriptions on one socket, each hearing only its own, and ends one by cancelling it", async () => {
  const s = await server();
  const c = await client(s);
  const heard = { tools: [], file: [] };
  const tools = c.listen({ toolsListChanged: true }, (n) => heard.tools.push(n.method));
  const file = c.listen({ resourceSubscriptions: ["file:///a"] }, (n) => heard.file.push(n.params.uri));
  assert.deepEqual(await tools.acknowledged, { toolsListChanged: true });
  assert.deepEqual(await file.acknowledged, { resourceSubscriptions: ["file:///a"] });
  assert.equal(s.listeners.toolsChanged(), 1);
  assert.equal(s.listeners.resourceUpdated("file:///b"), 0);
  assert.equal(s.listeners.resourceUpdated("file:///a"), 1);
  await until(() => heard.tools.length === 1 && heard.file.length === 1);
  assert.deepEqual(heard, { tools: ["notifications/tools/list_changed"], file: ["file:///a"] });

  tools.close();
  await until(() => s.listeners.active.size === 1);
  const ended = new Promise((ok) => file.once("ended", ok));
  s.listeners.end();
  assert.equal(await ended, "server");
});

test("over plain HTTP: progress and subscriptions on SSE streams, cancelling by closing the stream", async () => {
  const s = await server({ socket: false });
  const c = await client(s, {}, "http");
  const progress = [];
  assert.equal(said(await c.request("tools/call", { name: "count", arguments: { to: 3, ms: 5 } }, { onProgress: (p) => progress.push(p.progress) })), "counted to 3");
  assert.deepEqual(progress, [1, 2, 3]);

  const notices = [];
  const sub = c.listen({ toolsListChanged: true }, (n) => notices.push(n.method));
  assert.deepEqual(await sub.acknowledged, { toolsListChanged: true });
  s.listeners.toolsChanged();
  await until(() => notices.length === 1);
  sub.close();
  await until(() => s.listeners.active.size === 0);

  const controller = new AbortController();
  const rejected = assert.rejects(c.request("tools/call", { name: "wait" }, { signal: controller.signal }));
  await sleep(20);
  controller.abort();
  await rejected;
  await until(() => s.aborted.length === 1);
});

test("Streamable HTTP's headers must agree with the body", async () => {
  const s = await server();
  const post = (headers, body) => fetch(s.endpoint, {
    method: "POST", body,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer a", ...headers },
  });
  const ok = { "mcp-protocol-version": MCP_VERSION, "mcp-method": "tools/call", "mcp-name": "echo" };
  const call = msg(1, "tools/call", { name: "echo", arguments: { text: "x" } });
  assert.equal((await post(ok, call)).status, 200);
  for (const wrong of [{ "mcp-method": "tools/list" }, { "mcp-name": "count" }, { "mcp-protocol-version": "2025-11-25" }]) {
    const res = await post({ ...ok, ...wrong }, call);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, ERROR.headerMismatch);
  }
  assert.equal((await fetch(s.endpoint)).status, 405);
});

test("after a restart (1001) the client comes back by itself and listens again; a request in flight is reported lost", async () => {
  const s = await server();
  const c = await client(s);
  const acks = [];
  const notices = [];
  const sub = c.listen({ toolsListChanged: true }, (n) => notices.push(n));
  sub.on("acknowledged", (h) => acks.push(h));
  await sub.acknowledged;
  const lost = assert.rejects(c.request("tools/call", { name: "wait" }), { name: "ConnectionClosed" });
  await sleep(20);
  await s.closeSockets(CLOSE.goingAway, "deploy");
  await lost;
  await until(() => acks.length === 2 && c.live);
  assert.equal(s.listeners.toolsChanged(), 1);
  await until(() => notices.length === 1);
});

test("while there is no socket, requests go over HTTP", async () => {
  const s = await server();
  const c = await client(s, { reconnect: false });
  await s.closeSockets();
  await until(() => !c.live);
  assert.equal(said(await c.request("tools/call", { name: "whoami" })), "ana via http");
});

test("credentials that expire close the socket with 4401, and the client reconnects with a fresh token", async () => {
  let issued = 0;
  const s = await server({ authorize: (t) => (t?.startsWith("tok-") ? { principal: "ana", expiresAt: Date.now() + 150 } : null) });
  const c = await client(s, { token: () => `tok-${++issued}` });
  const closes = [];
  c.on("close", (code) => closes.push(code));
  await until(() => closes.length >= 1 && c.live);
  assert.equal(closes[0], CLOSE.unauthorized);
  assert.ok(issued >= 3, `${issued} tokens: one for discovery, one per socket`);
});

test("a client that stops answering pings is dropped", async () => {
  const s = await server({ pingMs: 40 });
  const silent = await raw(s, { autoPong: false });
  const live = await raw(s);
  assert.equal((await silent.closed).code, 1006); // terminated, no close frame
  assert.equal(live.readyState, WebSocket.OPEN);
});

test("an initialize-era server can take the socket too: it checks its own versions, and initialize offers MDSP", async () => {
  const s = new Server({ versions: null, handle: async (req) => (req.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "old", version: "1" } } : {}) });
  s.endpoint = await s.listen();
  cleanup.push(() => s.close());
  const ws = await raw(s);
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } }));
  await until(() => ws.frames.length === 1);
  assert.equal(ws.frames[0].result.capabilities.experimental[EXTENSION].version, "0");
});

test("on an HTTP server you run, as with ws's { server }: the socket at its path, your routes untouched", async () => {
  const handle = async (req) => (req.method === "server/discover" ? { resultType: "complete", supportedVersions: [MCP_VERSION], capabilities: {}, ttlMs: 0, cacheScope: "public" } : text("hi"));
  const http = createServer((req, res) => (new URL(req.url, "http://x").pathname === "/mcp" ? mdsp.handleHttp(req, res) : res.end("my app")));
  const mdsp = new Server({ handle, server: http });
  await new Promise((ok) => http.listen(0, "127.0.0.1", ok));
  cleanup.push(async () => { await mdsp.close(); http.closeAllConnections(); await new Promise((ok) => http.close(ok)); });
  const base = `http://127.0.0.1:${http.address().port}`;
  assert.equal(await (await fetch(`${base}/`)).text(), "my app");
  const c = new Client(`${base}/mcp`);
  cleanup.push(() => c.close());
  assert.equal(await c.connect(), "websocket");
  assert.equal(said(await c.request("tools/call", { name: "any" })), "hi");
});

test("the token goes only to the MCP server's own host, encrypted unless it stays on this machine", () => {
  assert.equal(checkSocketUrl("https://a.example/mcp"), "wss://a.example/mcp");
  assert.equal(checkSocketUrl("https://a.example/mcp", "/socket"), "wss://a.example/socket");
  assert.equal(checkSocketUrl("http://localhost:3000/mcp"), "ws://localhost:3000/mcp");
  assert.throws(() => checkSocketUrl("https://a.example/mcp", "wss://b.example/mcp"), /not the MCP host/);
  assert.throws(() => checkSocketUrl("https://a.example/mcp", "ws://a.example/mcp"), /encrypted/);
  assert.throws(() => checkSocketUrl("http://a.example/mcp"), /this machine only/);
});
