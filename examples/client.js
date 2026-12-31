// A client to play with: `npm run client [-- <MCP URL>]`. It follows the server's menu, and calls tools as you type them.
import { createInterface } from "node:readline";
import { Client } from "../src/index.js";

const client = new Client(process.argv[2] ?? "http://127.0.0.1:3000/mcp", { token: process.env.MCP_TOKEN });
client.on("close", (code) => console.log(`socket closed (${code})`));
client.on("open", () => console.log("socket open"));

const menu = async () => console.log(`tools: ${(await client.request("tools/list")).tools.map((t) => t.name).join(", ")}`);
console.log(`connected over ${await client.connect()}`);
await menu();
const sub = client.listen({ toolsListChanged: true }, () => {
  console.log("the server says its menu changed");
  menu();
});
let acks = 0;
sub.on("acknowledged", () => { if (acks++) menu(); }); // listening again after a reconnect: a change may have been missed
console.log('type a tool and its arguments, e.g. count {"to": 5}; type the next before it finishes, they share the socket\n');

for await (const line of createInterface({ input: process.stdin })) {
  const [, name, args] = /^(\S+)\s*(.*)$/.exec(line.trim()) ?? [];
  if (!name) continue;
  let parsed;
  try { parsed = args ? JSON.parse(args) : {}; } catch { console.log("the arguments are not JSON"); continue; }
  client.request("tools/call", { name, arguments: parsed }, { onProgress: (p) => console.log(`  ${name}: ${p.progress} of ${p.total}`) })
    .then((r) => console.log(`${name}: ${r.content.map((c) => c.text).join(" ")}`), (e) => console.log(`${name}: ${e.message}`));
}
