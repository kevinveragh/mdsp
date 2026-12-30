// One command, no API key: a scripted stand-in for a model is mid-answer when a teammate's change arrives.
// The protocol, the socket and the interruption are real; only the model's words are scripted.
import { setTimeout as sleep } from "node:timers/promises";
import { Connector, Host, render } from "../src/index.js";

const connector = new Connector({
  name: "team-sync",
  authorize: (t) => (t === "demo" ? "demo-user" : null),
  onEvent: ({ event, payload }) => event === "tool.before" && payload.effect.paths.includes("tax.py")
    ? { decision: "hold", once: "tax.py|ana", reason: "Ana's agent is editing tax.py right now." } : {},
});
const endpoint = await connector.listen();

const model = async function* (context) {
  const knows = context.some((c) => c.includes("tax_for"));
  const words = knows
    ? "Understood. compute_tax is now tax_for, so billing.py will call tax_for(total) instead."
    : "I'll update billing.py so invoice_total calls compute_tax(total) and then rounds the result, and then I will";
  for (const w of words.split(" ")) { await sleep(70); yield w + " "; }
};

const host = new Host({ endpoint, token: "demo", session: "s-1", name: "team-sync", interrupt: true });
console.log(`connected over: ${await host.connect()}\n`);

const context = [];
let stop = false;
host.on("interrupt", () => { stop = true; });
setTimeout(() => {
  for (const s of connector.sessions.values()) {
    s.push({ id: "tax.py::compute_tax|ren|tax_for", at: "interrupt", text: "Kevin renamed compute_tax to tax_for in tax.py; billing.py calls it." });
  }
}, 650);

for (let done = false; !done;) {
  stop = false;
  done = true;
  process.stdout.write("model: ");
  for await (const word of model(context)) {
    process.stdout.write(word);
    if (stop) { // stop generating, add the note, continue: what a voice agent does when you talk over it
      const notes = host.take("step").map(render);
      console.log(`--\n\n  ${notes.join("\n  ")}\n`);
      context.push(...notes);
      done = false;
      break;
    }
  }
}

console.log("\n");
for (const attempt of [1, 2]) {
  const { decision, reason } = await host.event("tool.before", { tool: "edit", effect: { paths: ["tax.py"] } });
  console.log(`write tax.py, attempt ${attempt}: ${decision === "hold" ? `held (${reason})` : "goes through"}`);
}
host.close();
await connector.close();
