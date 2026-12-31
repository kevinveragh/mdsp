// One command: an MCP server and a client on one socket. Everything here is real; nothing is scripted but the tools.
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Server } from "../src/index.js";
import { example } from "./example.js";

const mcp = example({ name: "demo" });
const server = new Server({ handle: mcp.handle });
const endpoint = await server.listen();
const client = new Client(endpoint);
const call = (name, args, options) => client.request("tools/call", { name, arguments: args }, options).then((r) => r.content[0].text);

console.log(`connected over ${await client.connect()}: server/discover offered com.corkcli/mdsp, then GET /mcp upgraded\n`);

console.log("three calls at once, on one socket:");
const started = performance.now();
const ms = () => `${Math.round(performance.now() - started)} ms`.padStart(7);
const counted = [];
const stop = new AbortController();
await Promise.all([
  call("echo", { text: "hi" }).then((r) => console.log(`  echo         ${ms()}  ${r}`)),
  call("count", { to: 4 }, { onProgress: (p) => counted.push(p.progress) })
    .then((r) => console.log(`  count to 4   ${ms()}  progress ${counted.join(" ")}, then: ${r}`)),
  call("count", { to: 20 }, { signal: stop.signal })
    .catch(() => console.log(`  count to 20  ${ms()}  cancelled; the other calls went on`)),
  sleep(70).then(() => stop.abort()),
]);

console.log("\nthe server deploys a tool, and says so on the same socket:");
let sent;
const notice = await new Promise((ok) => {
  client.listen({ toolsListChanged: true }, ok).acknowledged.then(() => {
    sent = performance.now();
    mcp.deploy("weather");
  });
});
console.log(`  ${notice.method}, ${(performance.now() - sent).toFixed(1)} ms after the server sent it`);
const { tools } = await client.request("tools/list");
console.log(`  tools/list: ${tools.map((t) => t.name).join(", ")}`);

console.log("\n200 tools/list calls, one after another:");
for (const transport of ["websocket", "http"]) {
  const t = performance.now();
  for (let i = 0; i < 200; i++) await client.request("tools/list", {}, { transport });
  console.log(`  ${transport.padEnd(9)}  ${Math.round(performance.now() - t)} ms`);
}

client.close();
await server.close();
