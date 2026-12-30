// A connector and a host in one process: the host's model is warned before
// a tool runs, hears a teammate's change at its next step, and is woken by a
// message it answers. Run: npm run demo
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { Connector, Host } from "../src/index.js";

const connector = new Connector({
  pingMs: 0,
  onEvent: (event) => {
    if (event.event === "tool.before" && event.payload.effect?.changes?.includes("compute_tax")) {
      return { decision: "warn", context: [{ id: "rename", text: "Ana's agent is renaming compute_tax to tax_for right now." }] };
    }
  },
  onReply: (reply) => console.log(`connector  ← reply to ${reply.id}: "${reply.text}"`),
});
const http = createServer((_, res) => res.end("an MCP server lives here"));
connector.attach(http);
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const { port } = http.address() as AddressInfo;
console.log(`connector  advertises ${JSON.stringify(connector.capability(`ws://127.0.0.1:${port}/mcp/duplex`))}`);

const host = await Host.connect({ url: `ws://127.0.0.1:${port}/mcp/duplex`, session: "demo", capability: { wake: true }, reconnectMs: 0 });
host.on("wake", (item) => console.log(`host       woken by ${item.id}`));

const before = await host.event("tool.before", { tool: "edit", effect: { paths: ["billing.py"], changes: ["compute_tax"] } });
console.log(`host       tool.before → ${before.decision}: ${before.context?.map((c) => c.text).join(" ")}`);

connector.push("demo", [{ id: "landed", text: "Ana landed the rename: write against tax_for.", at: "next_step" }]);
connector.message("demo", { id: "m-1", from: "kim@example.com", text: "Can you take the billing page next?", at: "idle", reply: "required" });
await new Promise((resolve) => setTimeout(resolve, 50));

console.log(`host       next step's tool result gets: ${host.take("step").map((c) => c.text).join(" ")}`);
for (const message of host.takeMessages("idle")) {
  console.log(`host       ${message.from} asks: "${message.text}"`);
  host.reply(message.id, "Yes, after this test run.");
}
await new Promise((resolve) => setTimeout(resolve, 50));
host.close();
connector.close();
http.close();
