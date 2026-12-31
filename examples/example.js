// A small MCP server (revision 2026-07-28) with nothing MDSP-specific in it: the same handler serves HTTP and the socket.
import { setTimeout as sleep } from "node:timers/promises";
import { ERROR, Listeners, MCP_VERSION, McpError } from "../src/index.js";

const text = (t) => ({ content: [{ type: "text", text: String(t) }] });

export function example({ name = "example", beatMs = 30 } = {}) {
  const listeners = new Listeners();
  const tools = new Map([
    ["echo", { description: "Says back what it was given.", readOnly: true, run: (args) => args.text }],
    ["count", {
      description: "Counts to `to`, one beat at a time, reporting progress as it goes.",
      readOnly: true,
      run: async (args, ctx, token) => {
        for (let i = 1; i <= args.to; i++) {
          await sleep(beatMs);
          if (ctx.signal.aborted) return "stopped";
          if (token !== undefined) ctx.notify("notifications/progress", { progressToken: token, progress: i, total: args.to });
        }
        return `counted to ${args.to}`;
      },
    }],
  ]);

  async function handle(request, ctx) {
    const p = request.params;
    switch (request.method) {
      case "server/discover":
        return {
          resultType: "complete", supportedVersions: [MCP_VERSION],
          capabilities: { tools: { listChanged: true } },
          _meta: { "io.modelcontextprotocol/serverInfo": { name, version: "0.0.1" } }, ttlMs: 3_600_000, cacheScope: "public",
        };
      case "tools/list":
        return {
          resultType: "complete",
          tools: [...tools].map(([n, t]) => ({
            name: n, description: t.description, inputSchema: { type: "object" },
            annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false, openWorldHint: false },
          })),
          ttlMs: 300_000, cacheScope: "public",
        };
      case "tools/call": {
        const tool = tools.get(p.name);
        if (!tool) throw new McpError(ERROR.params, `unknown tool ${p.name}`);
        return text(await tool.run(p.arguments ?? {}, ctx, p._meta?.progressToken));
      }
      case "subscriptions/listen":
        return listeners.serve(request, ctx);
    }
    throw new McpError(ERROR.method, `unknown method ${request.method}`);
  }

  return {
    handle, listeners, tools,
    /** Put a tool on the menu, and tell everyone listening for menu changes. */
    deploy(toolName, tool = { description: `The ${toolName} tool.`, readOnly: true, run: () => `${toolName}: ok` }) {
      tools.set(toolName, tool);
      return listeners.toolsChanged();
    },
  };
}
