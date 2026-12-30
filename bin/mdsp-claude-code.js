#!/usr/bin/env node
// Claude Code hook -> MDSP, over plain HTTP. One process per hook, so state is one small file per session.
// Whatever goes wrong, it exits 0 and says nothing: a broken connector never stops Claude.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { Host, render } from "../src/index.js";

const EVENTS = {
  SessionStart: "session.start", UserPromptSubmit: "prompt", PreToolUse: "tool.before", PostToolUse: "tool.after",
  Stop: "turn.end", SubagentStart: "subagent.start", SubagentStop: "subagent.end", SessionEnd: "session.end",
};
const SPEAKS = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"]);

/** Names only: never file text, commands or the prompt itself. */
export function payloadOf(hook) {
  const cwd = hook.cwd ?? process.cwd();
  const local = (p) => { const r = relative(cwd, p); return isAbsolute(p) && !r.startsWith("..") ? r : p; };
  if (hook.hook_event_name === "UserPromptSubmit") {
    const text = String(hook.prompt ?? "");
    const refs = [...text.matchAll(/`([\w./:-]{1,120})`|\b([\w-]+(?:\/[\w.-]+)*\.[a-z]{1,5})\b/g)].map((m) => m[1] ?? m[2]);
    return { words: text.split(/\s+/).filter(Boolean).length, refs: [...new Set(refs)].slice(0, 30) };
  }
  if (hook.tool_name) {
    const path = hook.tool_input?.file_path ?? hook.tool_input?.notebook_path;
    return { tool: hook.tool_name, effect: { paths: path ? [local(path)] : [] } };
  }
  return hook.agent_id ? { agent: hook.agent_id } : {};
}

async function main() {
  const endpoint = process.env.MDSP_URL;
  if (!endpoint) return;
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const hook = JSON.parse(input);
  const event = EVENTS[hook.hook_event_name];
  if (!event || !hook.session_id) return;

  const dir = process.env.MDSP_STATE_DIR ?? join(homedir(), ".cache", "mdsp");
  const file = join(dir, createHash("sha256").update(`${endpoint}\n${hook.session_id}`).digest("hex").slice(0, 32) + ".json");
  let state = {};
  try { state = JSON.parse(readFileSync(file, "utf8")); } catch { /* first event */ }

  const host = new Host({
    endpoint, token: process.env.MDSP_TOKEN, session: hook.session_id, name: process.env.MDSP_NAME ?? "connector", socket: false,
  });
  host.held = new Set(state.held);
  host.told = new Set(state.told);
  host.spent = state.spent ?? 0;
  host.seq = state.seq ?? 0;
  if (hook.hook_event_name === "SessionStart" && ["compact", "clear"].includes(hook.source)) host.reset();

  // A context-only event has nowhere to put an answer it did not ask for.
  if (!SPEAKS.has(hook.hook_event_name)) host.budgets.event = 0;
  const answer = await host.event(event, payloadOf(hook));
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ held: [...host.held], told: [...host.told].slice(-1000), spent: host.spent, seq: host.seq }), { mode: 0o600 });
  } catch { /* no state: a fact may repeat */ }

  if (!SPEAKS.has(hook.hook_event_name)) return;
  const notes = answer.context.map(render);
  const out = { hookEventName: hook.hook_event_name };
  if (answer.decision === "hold" && event === "tool.before") {
    out.permissionDecision = "deny";
    out.permissionDecisionReason = [`Held once by ${host.name}: ${answer.reason}`, ...notes, "Trying the same call again will go through."].join("\n");
  } else if (notes.length) out.additionalContext = notes.join("\n");
  else return;
  await new Promise((ok) => process.stdout.write(JSON.stringify({ hookSpecificOutput: out }), ok));
}

// Claude Code waits for this process to exit. The notices the host sends after its answer (context/told) get a
// moment, not the 2 s a connector that never answers them would take: what was told is in the state file anyway.
main().catch(() => {}).finally(() => {
  process.exitCode = 0;
  setTimeout(() => process.exit(0), 100).unref();
});
