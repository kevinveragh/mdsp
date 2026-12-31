// A server to play with: `npm run server`, then type a tool name and press enter to deploy it.
import { createInterface } from "node:readline";
import { Server } from "../src/index.js";
import { example } from "./example.js";

const mcp = example({ name: "playground", beatMs: 400 });
const server = new Server({
  handle: (request, ctx) => {
    console.log(`  ${ctx.transport.padEnd(9)} ${request.method}${request.params?.name ? ` ${request.params.name}` : ""}`);
    return mcp.handle(request, ctx);
  },
});
const endpoint = await server.listen(Number(process.env.PORT ?? 3000));
console.log(`MCP on ${endpoint}: POST for plain HTTP, or upgrade the same URL to the MDSP socket`);
console.log("type a tool name and press enter to deploy it; clients listening hear about it at once\n");

for await (const line of createInterface({ input: process.stdin })) {
  const name = line.trim();
  if (name) console.log(`deployed ${name}: told ${mcp.deploy(name)} listener(s)`);
}
