// Fast play: both players keep moving over the live link while the chain catches up behind them. The queue holds every
// move the chain has not shown yet, in order, from both sides. Each browser sends only its own, one at a time, and only
// when that move is at the head. The board is always: the chain's state + the queue replayed on top of it.
import { TURN_LIMIT, act, canStrike, legalMoves, pass, same, type Player, type Pt, type State } from "../rules";

export const MAX_AHEAD = 4; // moves (both players together) allowed to be ahead of the chain

export type Move = { kind: "act"; unit: number; to: Pt; target: number | null } | { kind: "pass" };
/** What the chain says a player did with one turn. */
export type Logged = Move | { kind: "timeout" };
/** seat 0 = me, 1 = the other player. n = how many turns that player had used before this move. */
export type Entry = { seat: Player; n: number; move: Move };

export function canApply(s: State, e: Entry): boolean {
  // a kill is a barrier: nothing follows until the chain says whether it was the King
  if (s.over || s.pending || s.turn !== e.seat || s.turnsUsed[e.seat] !== e.n || e.n >= TURN_LIMIT) return false;
  const m = e.move;
  if (m.kind === "pass") return true;
  const u = s.units[e.seat][m.unit];
  if (!u || u.hp <= 0) return false;
  const moved = !same(u, m.to);
  if (m.target === null) return moved && legalMoves(s, e.seat, m.unit).some((p) => same(p, m.to));
  const t = s.units[1 - e.seat][m.target]; // a strike is made from where the unit stands
  return !moved && !!t && t.hp > 0 && canStrike(s, u.kind, u, t);
}

export const apply = (s: State, e: Entry): State =>
  e.move.kind === "pass" ? pass(s, e.seat) : act(s, e.seat, e.move.unit, e.move.to, e.move.target);

const sameMove = (a: Move, b: Logged): boolean =>
  a.kind === "pass"
    ? b.kind === "pass"
    : b.kind === "act" && a.unit === b.unit && same(a.to, b.to) && a.target === b.target;

export type Broke = { seat: Player; why: "changed" | "skipped" | "illegal" };

/**
 * Lines the queue up with the chain. `log[seat][n]` is what the chain recorded for that player's turn n, read from the
 * same block as `base`. Confirmed moves leave the queue. If the chain recorded something else, or a queued move no
 * longer fits the board, that move and everything built on it is dropped.
 */
export function reconcile(base: State, log: [Logged[], Logged[]], queue: Entry[]): { queue: Entry[]; state: State; broke: Broke | null } {
  let i = 0;
  for (; i < queue.length; i++) {
    const e = queue[i];
    const done = log[e.seat][e.n];
    if (!done) break;
    if (!sameMove(e.move, done))
      return { queue: [], state: base, broke: { seat: e.seat, why: done.kind === "timeout" ? "skipped" : "changed" } };
  }
  const rest = queue.slice(i);
  if (base.over) return { queue: [], state: base, broke: null };
  let state = base;
  for (let k = 0; k < rest.length; k++) {
    if (!canApply(state, rest[k])) return { queue: rest.slice(0, k), state, broke: { seat: rest[k].seat, why: "illegal" } };
    state = apply(state, rest[k]);
  }
  return { queue: rest, state, broke: null };
}

export const brokeText = (b: Broke): string =>
  b.why === "skipped"
    ? b.seat === 0 ? "Your turn timed out on the chain, so the queued moves were dropped." : "Their turn timed out on the chain, so the queued moves were dropped."
    : b.why === "changed"
      ? b.seat === 0 ? "The chain has a different move of yours. The board went back to the chain's." : "The other player sent the chain a different move from the one they showed you. The board went back to the chain's."
      : "A queued move no longer fits the board. It and the moves after it were dropped.";

// ------------------------------------------------------------------ surviving a refresh
export type Saved = { on: boolean; q: Entry[] };
const key = (arena: string, gameId: string, account: string) => `ghess-fast-${arena}-${gameId}-${account}`.toLowerCase();

export function loadFast(arena: string, gameId: string, account: string): Saved {
  try {
    const v = JSON.parse(window.localStorage.getItem(key(arena, gameId, account)) ?? "null");
    if (v && Array.isArray(v.q)) return { on: !!v.on, q: v.q };
  } catch {
    /* storage can be blocked */
  }
  return { on: false, q: [] };
}
export function saveFast(arena: string, gameId: string, account: string, v: Saved) {
  try {
    window.localStorage.setItem(key(arena, gameId, account), JSON.stringify(v));
  } catch {
    /* storage can be blocked */
  }
}
