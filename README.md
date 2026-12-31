# MDSP

![npm run demo: three tool calls on one socket, one cancelled; a deployed tool announced on the same socket; 200 calls over the socket and over HTTP](docs/demo.gif)

**MCP on one WebSocket, both ways.** MDSP (Model Duplex Socket Protocol) is to MCP what WebSocket was to HTTP. A client finds it in the server's `server/discover` and upgrades the MCP endpoint. From then on, one connection carries MCP's messages in both directions: many calls in flight at once, progress and change notices the moment they happen, and one call cancelled without touching the others. Nothing about MCP changes. Where the socket can't open, the same requests go over Streamable HTTP.

Draft 0, for MCP 2026-07-28. The name and the details may change.

## Install

```sh
npm install github:kevinveragh/mdsp     # until it is on npm: npm install mdsp
```

One package, a server and a client, like `ws`. It needs Node 20.3 or later, and `ws` is its only dependency.

## See it

```sh
git clone https://github.com/kevinveragh/mdsp && cd mdsp
npm ci
npm run demo
```

```
connected over websocket: server/discover offered com.corkcli/mdsp, then GET /mcp upgraded

three calls at once, on one socket:
  echo            1 ms  hi
  count to 20    72 ms  cancelled; the other calls went on
  count to 4    130 ms  progress 1 2 3 4, then: counted to 4

the server deploys a tool, and says so on the same socket:
  notifications/tools/list_changed, 0.2 ms after the server sent it
  tools/list: echo, count, weather

200 tools/list calls, one after another:
  websocket  22 ms
  http       51 ms
```

The server, the client and the socket are real, and the numbers are measured on your machine each run.

## Play with it

In one terminal, `npm run server`. In another, `npm run client`.

- Type a tool name in the server's terminal and press enter. It goes on the menu, and the client prints the change at once.
- In the client, type `count {"to": 10}`, then `echo {"text": "hi"}` before the count finishes. Both run on the one socket, and the echo answers first.
- Stop the server and start it again: the client reconnects and listens again on its own.

## What changes on the wire

| | Streamable HTTP | MDSP |
|---|---|---|
| A request | a POST each | a message on the socket; many in flight |
| Progress | an SSE stream on that request's response | messages on the socket, naming the request |
| Change notices | a `subscriptions/listen` POST held open, one per subscription | messages on the socket |
| Cancelling | closing that request's stream | `notifications/cancelled` |
| Liveness | none (MCP removed `ping`) | WebSocket ping and pong; a close code says why |
| Credentials | on every POST | on the upgrade; the socket closes (`4401`) when they expire |

What stays the same: every request carries MCP's `_meta`, the server keeps no state between requests, and `input_required` works unchanged. The socket is not a session.

## Use it

A server: one MCP handler for both transports.

```js
import { Listeners, Server } from "mdsp";

const listeners = new Listeners();
const server = new Server({
  authorize: (token) => lookUpUser(token), // who is calling, or null
  handle: async (request, ctx) => {        // ctx: principal, transport, signal, notify()
    switch (request.method) {
      case "server/discover": return { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: true } }, ttlMs: 3600000, cacheScope: "public" };
      case "tools/list": return { resultType: "complete", tools, ttlMs: 300000, cacheScope: "private" };
      case "tools/call": return callTool(request.params, ctx);
      case "subscriptions/listen": return listeners.serve(request, ctx);
    }
  },
});
await server.listen(3000);
listeners.toolsChanged();    // after the menu changes: everyone who asked hears it
```

The server adds `com.corkcli/mdsp` to your `server/discover` answer for you. Like ws's `WebSocketServer`, it can run on its own (`listen`), share an HTTP server you run (`new Server({ handle, server: httpServer })`, with your request handler passing the MCP path's POSTs to `server.handleHttp(req, res)`), or take both by hand (`handleHttp` and `handleUpgrade(req, socket, head)`).

A client: the socket when there is one, HTTP when there isn't.

```js
import { Client } from "mdsp";

const client = new Client("https://example.com/mcp", { token });
await client.connect();                                   // "websocket", or "http"
const { tools } = await client.request("tools/list");
const result = await client.request("tools/call", { name: "count", arguments: { to: 5 } }, { onProgress, signal });
client.listen({ toolsListChanged: true }, () => refetchTools());
```

Claude Code's MCP transports are stdio, SSE and HTTP, so it doesn't use the socket yet. A host adds MDSP by connecting through a client like this one.

## What's here

| | |
|---|---|
| [`SPEC.md`](SPEC.md) | The protocol |
| [`TOOLS.md`](TOOLS.md) | Tool menus that fit the caller and change live |
| `src/` | A server and a client, for Node 20.3 or later. `ws` is the only dependency |
| `examples/` | The demo, and a server and a client to play with |
| `test/` | `npm test` |

MDSP is an independent draft, not part of MCP.

MIT.
