# MDSP: Model Duplex Socket Protocol

Version 0, draft. December 31, 2026. Kevin Vera. Working name.

MDSP turns an MCP connection into a socket. A client that finds it in a server's `server/discover` result upgrades the MCP endpoint to a WebSocket, and from then on one connection carries MCP's JSON-RPC messages in both directions, with many requests in flight at once. Nothing about MCP changes: the same methods, the same `_meta` on every request, the same results. MDSP defines only how they travel. It is a custom transport, as MCP's transports section allows, for MCP revision 2026-07-28, and it falls back to Streamable HTTP wherever the socket cannot open.

The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Why

MCP 2026-07-28 has two standard transports.

- **stdio** is one connection that carries messages both ways: requests side by side, notifications whenever they come, cancellation by message. It reaches only a process on the same machine.
- **Streamable HTTP** reaches anywhere, with HTTP's authorization, TLS and proxies. But every message is its own POST. A request that has something to say before its answer turns its response into an SSE stream. A client that wants change notices holds a `subscriptions/listen` POST open, one per subscription, which proxies and load balancers time out. The only way to cancel a request is to close its stream.

MDSP gives a remote server what stdio gives a local one: one long-lived connection, both ways. It keeps HTTP's discovery, authorization and fallback.

- **One connection.** There is no HTTP request per call. Many calls are in flight at once, and each is answered when it finishes.
- **Notices on the same connection.** `subscriptions/listen` answers on the socket. When a server's menu changes, the notice is one frame away.
- **Cancel one request without touching the others.** `notifications/cancelled`, as on stdio.
- **Liveness.** WebSocket's ping and pong stand in for MCP's removed `ping`, and a close code says why a connection ended.

What it does not change: MCP is stateless, and so is MDSP. The socket is not a session (section 6).

## 2. How HTTP became WebSocket

Before WebSocket, a browser that wanted to hear from a server polled, or held a request open until the server had something to say (long polling, "Comet"), then opened another. Server-Sent Events gave a clean one-way stream. None of it was a conversation.

RFC 6455 (2011) did it in two moves:

1. Start as HTTP. The client sends an ordinary `GET` with `Upgrade: websocket`, `Connection: Upgrade`, a random `Sec-WebSocket-Key` and `Sec-WebSocket-Version: 13`, and may offer `Sec-WebSocket-Protocol` names. The server answers `101 Switching Protocols` with `Sec-WebSocket-Accept` (the key plus a fixed GUID, SHA-1, base64) and the subprotocol it chose. Proxies, ports, TLS and cookies all work, because it is HTTP until that moment.
2. Then frame both ways. The same connection carries messages in either direction at any time: text and binary data, `ping`/`pong` for liveness, and `close` with a code. Meaning lives in the subprotocol, not in WebSocket.

Later RFCs carried it over HTTP/2 (RFC 8441, extended `CONNECT`) and HTTP/3 (RFC 9220).

What MDSP borrows: begin inside the protocol everyone already speaks (MCP's own endpoint and MCP's own discovery); negotiate and fall back rather than assume; keep framing separate from meaning, so the meaning stays MCP's; and make liveness and a clean close part of the protocol.

MCP's own path so far: stdio and HTTP with Server-Sent Events (2024), then Streamable HTTP (2025), then a stateless core (2026) that dropped sessions, the handshake, `ping`, stream resumption and server-initiated requests. MDSP keeps all of that, and gives it one connection.

## 3. Discovery

MDSP is an MCP extension with the identifier `com.corkcli/mdsp`. A server that accepts the socket lists it in its `server/discover` result:

```json
{
  "resultType": "complete",
  "supportedVersions": ["2026-07-28"],
  "capabilities": {
    "tools": { "listChanged": true },
    "extensions": { "com.corkcli/mdsp": { "version": "0", "maxMessageBytes": 4194304 } }
  },
  "ttlMs": 3600000,
  "cacheScope": "public"
}
```

The settings:

- `version` (string, required): `"0"` for this draft.
- `url` (string, optional): where to upgrade, relative to the MCP endpoint. When absent, the MCP endpoint itself. It MUST be on the MCP endpoint's host (section 11).
- `maxMessageBytes` (integer, optional): the largest message the server accepts on the socket.

A client MAY skip discovery and try the upgrade directly. A 2026-07-28 server without MDSP answers a `GET` with `405`, and the client carries on over HTTP. A client needs to declare nothing: offering the subprotocol is its opt-in. Servers on earlier revisions are covered in section 13.

## 4. The upgrade

```
GET /mcp HTTP/1.1
Host: example.com
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Version: 13
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Protocol: mdsp.0
Authorization: Bearer <the token the client sends on its POSTs>
MCP-Protocol-Version: 2026-07-28
```

The server checks, in this order, and refuses with an HTTP status:

1. No socket at this path: `404`.
2. An `Origin` header that is present and not allowed: `403`. MCP's DNS-rebinding rule applies to the upgrade as it does to every POST.
3. Credentials missing or invalid: `401` with `WWW-Authenticate`, exactly as on a POST, so the client runs MCP's authorization flow and tries again.
4. `mdsp.0` not offered: `400`.
5. An `MCP-Protocol-Version` the server does not support: `400`, with the JSON-RPC error `-32022` (`data: {supported, requested}`) as the body.

Otherwise it answers `101 Switching Protocols` with `Sec-WebSocket-Protocol: mdsp.0`. A client MUST close a socket on which the server chose another subprotocol, or none.

`MCP-Protocol-Version` on the upgrade is an early check only. Every request still carries its own version in `_meta`.

## 5. Framing

- Each WebSocket message (a text frame, or a fragmented series of them) carries exactly one JSON-RPC message, as UTF-8 JSON.
- There are no batches. A JSON array is answered with `-32600` and a null id.
- A message that is not JSON is answered with `-32700` and a null id. The socket stays open.
- A binary message closes the socket with `1003`.
- A message larger than `maxMessageBytes` closes the socket with `1009`.

This is the counterpart of stdio's one message per line. MCP asks a custom transport over a byte stream to reuse stdio's framing; WebSocket already delimits messages, so MDSP adds no framing of its own.

## 6. Messages

MCP requires a custom transport to preserve the JSON-RPC message format, the message patterns and the per-request metadata model. On the socket:

- **Who sends what.** The client sends requests and notifications. The server sends responses and notifications. The server MUST NOT send requests, and the client MUST NOT send responses: a server that receives a response closes the socket with `1008`. A server that needs something from the client answers `input_required` (section 10).
- **Every request carries MCP's `_meta`**: `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`, and SHOULD carry `io.modelcontextprotocol/clientInfo`, on the socket as on any transport. A request without them is answered `-32602`; one with a version the server does not support, `-32022`.
- **The socket is not a session.** A server MUST handle each request on the socket as if it had arrived alone. Nothing from earlier requests on the same socket, and nothing about the socket beyond the credentials it was opened with (section 11), may change an answer. Lists MUST NOT vary per socket. A server SHOULD pass requests from the socket to the same handler as its POSTs.
- **Side by side.** Requests may be in flight at the same time. Their ids MUST be unique among the client's requests in flight on that socket; a server that receives an id already in flight closes the socket with `1008`. A server MAY answer in any order, and SHOULD handle requests concurrently.
- Client notifications other than `notifications/cancelled` are ignored, until a revision of MCP defines some.

## 7. Notifications about a request

On HTTP, a notification about a request (its progress, a subscription's notices) travels on that request's SSE stream, so it is clear which request it belongs to. A socket has no stream per request, so:

- Every notification the server sends about a request MUST carry that request's id in `_meta`, under `com.corkcli/mdsp/requestId`. Progress also carries its `progressToken`, and a subscription's notices their `io.modelcontextprotocol/subscriptionId`; the request id lets a client route every notification the same way.
- The server MUST NOT send any message about a request after its response, or after the request was cancelled.

```json
{"jsonrpc": "2.0", "method": "notifications/progress",
 "params": {"progressToken": "p-7", "progress": 2, "total": 4, "_meta": {"com.corkcli/mdsp/requestId": 7}}}
```

## 8. Cancellation

- A client cancels a request with `notifications/cancelled` (`{requestId, reason?}`), as on stdio. The server SHOULD stop work on it as soon as practical, and MUST NOT send any further message for it, its response included. The request no longer counts as in flight, so its id is free again.
- Closing the socket cancels every request in flight on it.
- A client SHOULD time out the requests it sends, and cancel them when it does.

## 9. Subscriptions

`subscriptions/listen` works on the socket as on stdio:

- The client sends the request. The server sends `notifications/subscriptions/acknowledged` first, with `io.modelcontextprotocol/subscriptionId` set to the request's id and the filter it will honor. Then it sends only the notification types the client asked for, each carrying the subscription id.
- The client ends a subscription with `notifications/cancelled` for its request id. The server ends one with the `complete` response, or with `notifications/cancelled` naming it: MCP's subscriptions page and its cancellation page each name one, and a client treats either as the end.
- A client MAY hold several subscriptions on one socket.
- When the socket closes, every subscription on it ends. After reconnecting, the client MUST send its `subscriptions/listen` requests again (the server keeps nothing), and SHOULD fetch the lists it follows again, since it may have missed a change in between.

## 10. Input required

Unchanged. A server that needs input answers `tools/call`, `prompts/get` or `resources/read` with `resultType: "input_required"`, and the client sends the request again, under a new id, with `inputResponses` and `requestState`. Because the server keeps no state, the retry MAY go over either transport: the socket, or HTTP if the socket dropped in between.

## 11. Authorization

- The client presents the same credentials on the upgrade as on its POSTs. Every request on the socket runs under them. The server authorizes each request as it would a POST carrying them: a tool the token's scopes don't allow is refused on the socket too.
- When the credentials expire or are revoked, the server closes the socket with `4401`. The client gets fresh credentials and reconnects. Requests in flight at that moment are lost (section 12).
- The token goes only to the server it was issued for. The socket's URL MUST have the MCP endpoint's host, MUST use `wss` when the endpoint uses `https`, and MAY use `ws` only on a loopback address.

## 12. Liveness, closing and reconnecting

Either side MAY send WebSocket pings, and the other answers with a pong (most WebSocket libraries do it for you). A server SHOULD ping a socket every 30 seconds, and drop it when a ping is still unanswered at the next.

| Close code | Meaning | The client then |
|---|---|---|
| `1000` | Normal close | does not reconnect |
| `1001` | Going away: a restart or a deploy | reconnects after a random delay of up to its first backoff |
| `1003` | It sent a binary message | does not reconnect |
| `1006` | The connection was lost, with no close frame | reconnects with backoff |
| `1008` | It broke a rule of section 6 | does not reconnect |
| `1009` | It sent a message that was too big | does not reconnect |
| `1011` | Server error | reconnects with backoff |
| `4401` | Credentials expired or revoked | gets fresh credentials and reconnects |

- **Nothing resumes, because nothing was kept.** A client reconnects, sends its subscriptions again and carries on. A request whose answer had not arrived is lost, as a broken HTTP stream loses its request. The client MAY send it again, under a new id, only when repeating it is safe: a list, a read, or a tool annotated idempotent or read-only.
- **Backoff** is exponential, from about half a second to at most 30 seconds, with jitter.
- **While there is no socket**, a client MAY send its requests over Streamable HTTP, and the server answers them the same.

## 13. Earlier MCP revisions

A server on MCP 2025-11-25 or earlier lists the same settings in its `initialize` result, under `capabilities.experimental["com.corkcli/mdsp"]`. On the socket, the client sends `initialize` and `notifications/initialized` first, as on stdio, and the socket is its session: there is no `Mcp-Session-Id`. Framing is the same, and server-initiated requests are allowed in those revisions, so on their socket the server may send requests and the client answers them.

## 14. Security

- The upgrade is HTTP until the `101`: MCP's rules for its endpoint (TLS, `Origin`, authorization) apply to it.
- A socket outlives one token check, so the server MUST close it when its credentials expire, and SHOULD close it when they are revoked.
- A server SHOULD bound the size of messages, the requests in flight per socket and the sockets per principal.
- Request ids are scoped to their socket: one client's ids never touch another's.
- Since lists MUST NOT vary per socket, a cache keyed by socket is a bug.

## 15. Open questions

- **Browsers.** A page cannot set `Authorization` on a WebSocket. A token offered as a second subprotocol (Kubernetes does this), or a one-time ticket from a POST?
- **Step-up authorization.** On HTTP, a request that needs more scope gets `403` with `WWW-Authenticate: insufficient_scope`. A socket has no status per message: a JSON-RPC error that carries the challenge, or a close and a new upgrade?
- **Compression.** Tool results compress well. Should `permessage-deflate` be on by default?
- **HTTP/2 and HTTP/3.** There the upgrade is extended `CONNECT` (RFC 8441, RFC 9220). Worth specifying now?
- **A home in MCP.** If MCP's transports work wants a WebSocket binding, `com.corkcli/mdsp` should become whatever identifier it picks.

## Appendix: one exchange

```
→ POST /mcp                     {"id":1,"method":"server/discover","params":{"_meta":{…}}}
← 200                           {"id":1,"result":{…,"capabilities":{"extensions":{"com.corkcli/mdsp":{"version":"0"}}}}}
→ GET /mcp  Upgrade: websocket  Sec-WebSocket-Protocol: mdsp.0  Authorization: Bearer …
← 101 Switching Protocols       Sec-WebSocket-Protocol: mdsp.0

→ {"id":2,"method":"subscriptions/listen","params":{"notifications":{"toolsListChanged":true},"_meta":{…}}}
← {"method":"notifications/subscriptions/acknowledged","params":{"notifications":{"toolsListChanged":true},"_meta":{"io.modelcontextprotocol/subscriptionId":2,"com.corkcli/mdsp/requestId":2}}}
→ {"id":3,"method":"tools/call","params":{"name":"count","arguments":{"to":4},"_meta":{"progressToken":"p-3",…}}}
→ {"id":4,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"},"_meta":{…}}}
← {"id":4,"result":{"content":[{"type":"text","text":"hi"}]}}
← {"method":"notifications/progress","params":{"progressToken":"p-3","progress":1,"total":4,"_meta":{"com.corkcli/mdsp/requestId":3}}}
← {"method":"notifications/tools/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":2,"com.corkcli/mdsp/requestId":2}}}
→ {"method":"notifications/cancelled","params":{"requestId":3,"reason":"no longer needed"}}
→ {"id":5,"method":"tools/list","params":{"_meta":{…}}}
← {"id":5,"result":{"resultType":"complete","tools":[…],"ttlMs":300000,"cacheScope":"public"}}
```

(`"jsonrpc":"2.0"` is left out of every message above, and `{…}` stands for MCP's required `_meta`.)
