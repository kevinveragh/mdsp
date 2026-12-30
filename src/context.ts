/**
 * What both ends keep about context: which items were told (said once,
 * section 6.3), which were pushed and not yet told (replayed on resume,
 * section 5.7), and how a list of items fits a budget (section 5.5).
 */

import { estimateTokens, IMPORTANCE_ORDER, type At, type ContextItem, type Importance, type MessageItem } from "./protocol.js";

/** The order points come in a model's loop: an item due at a point may also
 * be said at any later one. */
const POINT_ORDER: Record<At, number> = { now: 0, next_step: 1, next_prompt: 2, idle: 3 };

/** Where a host is about to inject: the point names a host calls `take` at. */
export type Point = "now" | "step" | "prompt" | "idle";
const POINT_OF: Record<Point, At> = { now: "now", step: "next_step", prompt: "next_prompt", idle: "idle" };

/** Is an item due at this point: its `at` is this point or an earlier one. */
export function dueAt(at: At | undefined, point: Point): boolean {
  return POINT_ORDER[at ?? "next_step"] <= POINT_ORDER[POINT_OF[point]];
}

export function tokensOf(item: { text: string; tokens?: number }): number {
  return item.tokens && item.tokens > 0 ? item.tokens : estimateTokens(item.text);
}

function rank(importance: Importance | undefined): number {
  return IMPORTANCE_ORDER[importance ?? "normal"];
}

/**
 * The items that fit `budget` tokens, the most important kept first (ties:
 * the order given), and the ids of those cut. An item bigger than the whole
 * budget is cut, never truncated: half a fact is worse than none.
 */
export function fitBudget<T extends { id: string; text: string; tokens?: number; importance?: Importance }>(
  items: T[],
  budget: number | undefined,
): { kept: T[]; cut: string[]; tokens: number } {
  if (budget === undefined || budget <= 0 || !Number.isFinite(budget)) {
    return { kept: items, cut: [], tokens: items.reduce((sum, item) => sum + tokensOf(item), 0) };
  }
  const order = items.map((item, index) => ({ item, index })).sort((a, b) => rank(b.item.importance) - rank(a.item.importance) || a.index - b.index);
  const keep = new Set<number>();
  let used = 0;
  for (const { item, index } of order) {
    const cost = tokensOf(item);
    if (used + cost <= budget) {
      keep.add(index);
      used += cost;
    }
  }
  return {
    kept: items.filter((_, index) => keep.has(index)),
    cut: items.filter((_, index) => !keep.has(index)).map((item) => item.id),
    tokens: used,
  };
}

interface Pending<T> {
  item: T;
  pushed: number;
}

/**
 * One session's record of context: what the other end was told, and what
 * was sent and not yet told. A told id is never sent again on any channel;
 * an untold one is sent again after a reconnect, until it expires.
 */
export class Ledger<T extends ContextItem | MessageItem = ContextItem> {
  private told = new Set<string>();
  private pending = new Map<string, Pending<T>>();

  constructor(private readonly now: () => number = Date.now) {}

  wasTold(id: string): boolean {
    return this.told.has(id);
  }

  /** The items not told before, each recorded as sent (and pending). */
  send(items: T[]): T[] {
    const fresh: T[] = [];
    for (const item of items) {
      if (this.told.has(item.id)) continue;
      if (!this.pending.has(item.id)) this.pending.set(item.id, { item, pushed: this.now() });
      fresh.push(item);
    }
    return fresh;
  }

  /** The other end said these reached the model: never again. */
  markTold(ids: Iterable<string>): void {
    for (const id of ids) {
      this.told.add(id);
      this.pending.delete(id);
    }
  }

  /** The other end dropped these (over budget, expired): not told, not resent. */
  markDropped(ids: Iterable<string>): void {
    for (const id of ids) this.pending.delete(id);
  }

  /** What to send again after a reconnect: sent, untold, unexpired. */
  replay(): T[] {
    const now = this.now();
    const out: T[] = [];
    for (const [id, { item, pushed }] of this.pending) {
      const expires = "expires_ms" in item ? item.expires_ms : undefined;
      if (expires !== undefined && pushed + expires <= now) {
        this.pending.delete(id);
        continue;
      }
      out.push(item);
    }
    return out;
  }

  /** Untold items, in the order sent: what a fallback answer carries. */
  untold(): T[] {
    return this.replay();
  }

  toldIds(): string[] {
    return [...this.told];
  }
}
