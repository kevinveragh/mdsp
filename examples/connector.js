// A connector you can talk through: type a line and every connected session hears it at its next step.
//   npm run connector
// Start a line with ! to mark it "interrupt". A write to a path containing "locked" is held once.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { Connector } from "../src/index.js";

const token = process.env.MDSP_TOKEN ?? randomBytes(16).toString("hex");
const connector = new Connector({
  name: "note-passer",
  authorize: (t) => (t === token ? "me" : null),
  onEvent: ({ event, payload }) => {
    const path = payload.effect?.paths?.find((p) => p.includes("locked"));
    if (event === "tool.before" && path) return { decision: "hold", once: `locked|${path}`, reason: `${path} is being migrated by someone else.` };
  },
});
connector.on("session", (s) => console.log(`+ session ${s.id}`));
connector.on("event", (e) => console.log(`  ${e.event} ${JSON.stringify(e.payload)}`));

const url = await connector.listen(Number(process.env.PORT ?? 7337));
console.log(`Listening. For the Claude Code bridge:\n\n  export MDSP_URL=${url}\n  export MDSP_TOKEN=${token}\n  export MDSP_NAME=note-passer\n\nType a line to push it.\n`);
let n = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const text = line.replace(/^!/, "").trim();
  if (!text) return;
  const item = { id: `typed|${Date.now()}|${n++}`, text, at: line.startsWith("!") ? "interrupt" : "next_step" };
  for (const s of connector.sessions.values()) s.push(item);
  console.log(`> pushed to ${connector.sessions.size} session(s)`);
});
