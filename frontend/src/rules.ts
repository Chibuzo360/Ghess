// Plain TypeScript copy of the GhessArena v2.3 rules (contracts/GhessArena.sol), used by mock mode and by the UI
// to highlight legal moves. Everything on the board is public, so the real client can use the same functions
// on state it reads from the chain. The secrets are each player's King and each player's 3 traps.

export type Pt = { x: number; y: number };
export type Player = 0 | 1;

export const BOARD = 8;
export const MAX = BOARD - 1;
export const UNITS = 8;
export const TRAPS = 3;
export const TURN_LIMIT = 24;
export const KILL_LIMIT = 4; // after this many kills your attacks still hurt but stop at 1 HP
export const RING_START = 20; // the storm first surges after 20 total turns
export const RING_STEP = 14; // then again 14 turns later
export const MAX_RING = 2; // two surges in total
export const MAX_SLIDE = 3;

export const KNIGHT = 0, ROOK = 1, BISHOP = 2, ARCHER = 3, SHIELD = 4, PAWN = 5;
export const TYPE_NAMES = ["Knight", "Rook", "Bishop", "Archer", "Shield", "Pawn", "Pawn", "Pawn"] as const;
export const SPECIALS = 2; // each player picks 2 special units, every other unit is a Pawn
export const SPECIAL_KINDS = [KNIGHT, ROOK, BISHOP, ARCHER, SHIELD];
export const FILES = "abcdefgh";
/** Slot s starts on this column (see SX below). A Pawn is named after the column its slot started on. */
export const START_X = [2, 0, 6, 4, 3, 1, 5, 7];
export const nameOf = (u: Unit, slot: number) => (u.kind === PAWN ? `Pawn ${FILES[START_X[slot]]}` : TYPE_NAMES[u.kind]);
export const MAX_HP = [4, 5, 4, 3, 7, 2, 2, 2];
export const ATK = [3, 2, 2, 2, 1, 1, 1, 1];
export const TOTAL_HP = MAX_HP.reduce((a, b) => a + b, 0);

export const MINE = 0, SNARE = 1, VENOM = 2;
export const TRAP_NAMES = ["Mine", "Snare", "Venom"] as const;
export const TRAP_INFO = [
  "3 damage to the unit that steps on it.",
  "1 damage, and the unit cannot move on its owner's next turn.",
  "1 damage, and the unit hits 1 weaker from then on.",
];
export const TRAP_ROWS: [number, number] = [2, 5]; // traps live in the neutral zone

export interface Unit { x: number; y: number; hp: number; rootedUntil: number; weak: boolean; kind: number }
export interface Last { player: Player; unit: number; from: Pt; to: Pt; target: number | null; damage: number; killed: boolean }
export interface Over { winner: Player | null; reason: "king" | "limit" | "kills" | "concede" | "cancel" }
export interface Scar { player: Player; trap: number; x: number; y: number } // a sprung trap is public

export interface State {
  units: [Unit[], Unit[]];
  turn: Player;
  turnsUsed: [number, number];
  ringApplied: number;
  sprung: boolean;
  king: [number, number]; // hidden in the real game: each side only knows its own
  traps: [Pt[], Pt[]]; // hidden in the real game: each side only knows its own
  trapUsed: [boolean[], boolean[]];
  scars: Scar[];
  kills: [number, number];
  pending: null | { victimP: Player; victimU: number; killer: Player };
  over: Over | null;
  last: Last | null;
  deadKing: Record<string, boolean>; // revealed answers: "p-u" -> was it the King
}

const SX = [2, 0, 6, 4, 3, 1, 5, 7];
const SY = [7, 7, 7, 7, 6, 6, 6, 6];

/** Three different tiles. (Stacking traps is still allowed when you place them by hand.) */
export function randomTraps(): Pt[] {
  const out: Pt[] = [];
  while (out.length < TRAPS) {
    const p = { x: Math.floor(Math.random() * BOARD), y: TRAP_ROWS[0] + Math.floor(Math.random() * (TRAP_ROWS[1] - TRAP_ROWS[0] + 1)) };
    if (!out.some((q) => q.x === p.x && q.y === p.y)) out.push(p);
  }
  return out;
}

const ALL_SPECIALS: [number[], number[]] = [SPECIAL_KINDS, SPECIAL_KINDS];
export const randomPicks = (): number[] => [...SPECIAL_KINDS].sort(() => Math.random() - 0.5).slice(0, SPECIALS);

/** `picks` are the special kinds each side chose. Default: the full 5-special army (menus and diagrams use it). */
export function newState(first: Player, mine: Pt[], theirs: Pt[], picks: [number[], number[]] = ALL_SPECIALS): State {
  const mk = (p: Player): Unit[] =>
    SX.map((x, i) => {
      const kind = i < SPECIAL_KINDS.length && picks[p].includes(i) ? i : PAWN;
      return { x, y: p === 0 ? SY[i] : MAX - SY[i], hp: MAX_HP[kind], rootedUntil: 0, weak: false, kind };
    });
  return {
    units: [mk(0), mk(1)],
    turn: first,
    turnsUsed: [0, 0],
    ringApplied: 0,
    sprung: false,
    king: [Math.floor(Math.random() * UNITS), Math.floor(Math.random() * UNITS)],
    traps: [mine, theirs],
    trapUsed: [[false, false, false], [false, false, false]],
    scars: [],
    kills: [0, 0],
    pending: null,
    over: null,
    last: null,
    deadKing: {},
  };
}

export const same = (a: Pt, b: Pt) => a.x === b.x && a.y === b.y;
export const inBoard = (p: Pt) => p.x >= 0 && p.x <= MAX && p.y >= 0 && p.y <= MAX;
const abs = Math.abs;

// ------------------------------------------------------------------ the ring
export const ringLevel = (s: State) => {
  const total = s.turnsUsed[0] + s.turnsUsed[1];
  return total < RING_START ? 0 : Math.min(MAX_RING, 1 + Math.floor((total - RING_START) / RING_STEP));
};
export const edge = (p: Pt) => Math.min(p.x, p.y, MAX - p.x, MAX - p.y);
export const closedAt = (p: Pt, level: number) => edge(p) < level;
/** Turns until the next storm surge, or null once both surges have happened. */
export function turnsToRing(s: State): number | null {
  const lvl = ringLevel(s);
  if (lvl >= MAX_RING) return null;
  return RING_START + RING_STEP * lvl - (s.turnsUsed[0] + s.turnsUsed[1]);
}

function advanceRing(s: State): State {
  const level = ringLevel(s);
  if (s.ringApplied >= level) return s;
  const units: [Unit[], Unit[]] = [s.units[0].map((u) => ({ ...u })), s.units[1].map((u) => ({ ...u }))];
  let applied = s.ringApplied;
  while (applied < level) {
    applied++;
    for (const p of [0, 1] as Player[])
      for (const u of units[p]) if (u.hp > 1 && closedAt(u, applied)) u.hp -= 1; // never kills
  }
  return { ...s, units, ringApplied: applied };
}

// ------------------------------------------------------------------ movement and reach
export function occupant(s: State, p: Pt): { player: Player; unit: number } | null {
  for (const pl of [0, 1] as Player[])
    for (let i = 0; i < UNITS; i++) {
      const u = s.units[pl][i];
      if (u.hp > 0 && u.x === p.x && u.y === p.y) return { player: pl, unit: i };
    }
  return null;
}

export function canMove(s: State, unit: number, from: Pt, to: Pt): boolean {
  if (!inBoard(to) || occupant(s, to)) return false;
  const dx = abs(from.x - to.x), dy = abs(from.y - to.y);
  if (unit === KNIGHT) return (dx === 1 && dy === 2) || (dx === 2 && dy === 1);
  if (unit === ARCHER) return dx <= 1 && dy <= 1 && dx + dy > 0;
  if (unit === SHIELD || unit >= PAWN) return dx + dy === 1;
  if (unit === ROOK) {
    if ((dx === 0) === (dy === 0) || dx + dy > MAX_SLIDE) return false;
  } else if (dx !== dy || dx === 0 || dx > MAX_SLIDE) return false;
  const sx = Math.sign(to.x - from.x), sy = Math.sign(to.y - from.y);
  for (let k = 1; k < Math.max(dx, dy); k++) if (occupant(s, { x: from.x + sx * k, y: from.y + sy * k })) return false;
  return true;
}

export const isRooted = (s: State, p: Player, unit: number) => s.turnsUsed[p] < s.units[p][unit].rootedUntil;

export function legalMoves(s: State, p: Player, unit: number): Pt[] {
  const u = s.units[p][unit];
  if (u.hp <= 0 || isRooted(s, p, unit)) return [];
  const out: Pt[] = []; // the storm never blocks a tile
  for (let x = 0; x < BOARD; x++)
    for (let y = 0; y < BOARD; y++) if (canMove(s, u.kind, u, { x, y })) out.push({ x, y });
  return out;
}

export function inReach(unit: number, a: Pt, e: Pt): boolean {
  const dx = abs(a.x - e.x), dy = abs(a.y - e.y), cheb = Math.max(dx, dy);
  if (unit === KNIGHT || unit === SHIELD || unit >= PAWN) return cheb === 1;
  if (unit === ROOK) return dx + dy === 1;
  if (unit === BISHOP) return dx === 1 && dy === 1;
  return (dx === 0 || dy === 0 || dx === dy) && cheb >= 2 && cheb <= 3; // archer
}

export function targetsFrom(s: State, p: Player, unit: number, from: Pt): number[] {
  const kind = s.units[p][unit].kind;
  const e = (1 - p) as Player;
  const out: number[] = [];
  for (let i = 0; i < UNITS; i++) {
    const t = s.units[e][i];
    if (t.hp > 0 && inReach(kind, from, t)) out.push(i);
  }
  return out;
}

export const attackOf = (unit: number, weak: boolean) => {
  const base = ATK[unit];
  return weak && base > 1 ? base - 1 : base;
};

/** HP as it will be when the next move lands: a storm surge that is due bites first. */
export const hpNow = (s: State, p: Player, unit: number) => advanceRing(s).units[p][unit].hp;

/** What an attack by this unit would really take off the target. 0 means it cannot be attacked (out of kills). */
export function damageOf(s: State, p: Player, unit: number, target: number): number {
  const u = s.units[p][unit], t = { hp: hpNow(s, (1 - p) as Player, target) };
  const hit = Math.min(attackOf(u.kind, u.weak), t.hp);
  return s.kills[p] >= KILL_LIMIT && hit >= t.hp ? t.hp - 1 : hit;
}

export const totalHp = (s: State, p: Player) => s.units[p].reduce((a, u) => a + u.hp, 0);
export const alive = (s: State, p: Player) => s.units[p].filter((u) => u.hp > 0).length;

// ------------------------------------------------------------------ turns
function endTurn(s: State, p: Player): State {
  const turnsUsed: [number, number] = [s.turnsUsed[0], s.turnsUsed[1]];
  turnsUsed[p]++;
  return { ...s, turnsUsed, turn: (1 - p) as Player, sprung: false };
}

/** Applies one turn (the caller has checked legality). */
export function act(s0: State, p: Player, unit: number, to: Pt, target: number | null): State {
  const s = advanceRing(s0);
  const units: [Unit[], Unit[]] = [s.units[0].map((u) => ({ ...u })), s.units[1].map((u) => ({ ...u }))];
  const u = units[p][unit];
  const from = { x: u.x, y: u.y };
  u.x = to.x;
  u.y = to.y;
  let damage = 0, killed = false;
  const kills: [number, number] = [s.kills[0], s.kills[1]];
  let pending: State["pending"] = null;
  if (target !== null) {
    const e = (1 - p) as Player;
    const t = units[e][target];
    damage = damageOf(s, p, unit, target);
    t.hp -= damage;
    if (t.hp === 0) {
      killed = true;
      kills[p]++;
      pending = { victimP: e, victimU: target, killer: p };
    }
  }
  return { ...endTurn({ ...s, units }, p), kills, pending, last: { player: p, unit, from, to, target, damage, killed } };
}

export function pass(s0: State, p: Player): State {
  const s = advanceRing(s0);
  return { ...endTurn(s, p), last: null };
}

// ------------------------------------------------------------------ traps
/** Your own trap checks: which enemy units stand on which of YOUR unspent traps right now. */
export function springOptions(s: State, p: Player): { trap: number; victim: number }[] {
  if (s.sprung) return [];
  const e = (1 - p) as Player;
  const out: { trap: number; victim: number }[] = [];
  for (let t = 0; t < TRAPS; t++) {
    if (s.trapUsed[p][t]) continue;
    for (let i = 0; i < UNITS; i++) {
      const v = s.units[e][i];
      if (v.hp > 0 && same(v, s.traps[p][t])) out.push({ trap: t, victim: i });
    }
  }
  return out;
}

/** The trap check. Does not use the turn. Returns whether it hit. */
export function springTrap(s: State, p: Player, trap: number, victim: number): { s: State; hit: boolean } {
  const e = (1 - p) as Player;
  const v0 = s.units[e][victim];
  const hit = same(v0, s.traps[p][trap]);
  if (!hit) return { s: { ...s, sprung: true }, hit: false };
  const units: [Unit[], Unit[]] = [s.units[0].map((u) => ({ ...u })), s.units[1].map((u) => ({ ...u }))];
  const v = units[e][victim];
  const trapUsed: [boolean[], boolean[]] = [[...s.trapUsed[0]], [...s.trapUsed[1]]];
  trapUsed[p][trap] = true;
  const dmg = trap === MINE ? 3 : 1;
  if (trap === SNARE) v.rootedUntil = s.turnsUsed[e] + 1;
  if (trap === VENOM) v.weak = true;
  const dealt = Math.min(dmg, v.hp);
  v.hp -= dealt;
  const killed = v.hp === 0;
  return {
    hit: true,
    s: {
      ...s,
      units,
      trapUsed,
      sprung: true,
      scars: [...s.scars, { player: p, trap, x: v.x, y: v.y }],
      pending: killed ? { victimP: e, victimU: victim, killer: p } : null,
      last: { player: p, unit: victim, from: { x: v.x, y: v.y }, to: { x: v.x, y: v.y }, target: null, damage: dealt, killed },
    },
  };
}

/** The public "was it the King?" answer. */
export function resolveKill(s: State): State {
  if (!s.pending) return s;
  const { victimP, victimU, killer } = s.pending;
  const wasKing = s.king[victimP] === victimU;
  const deadKing = { ...s.deadKing, [`${victimP}-${victimU}`]: wasKing };
  const outOfKills = s.kills[0] >= KILL_LIMIT && s.kills[1] >= KILL_LIMIT;
  const answered = { ...s, deadKing, pending: null };
  if (wasKing) return { ...answered, over: { winner: killer, reason: "king" } };
  if (!outOfKills) return { ...answered, over: null };
  const end = advanceRing(answered); // as the contract does: a due surge bites before HP is compared
  return { ...end, over: byHp(end, "kills") };
}

function byHp(s: State, reason: "limit" | "kills"): Over {
  const a = totalHp(s, 0), b = totalHp(s, 1);
  return { winner: a > b ? 0 : b > a ? 1 : null, reason };
}

export function checkLimit(s0: State): State {
  if (s0.over || s0.pending) return s0;
  if (s0.turnsUsed[0] >= TURN_LIMIT && s0.turnsUsed[1] >= TURN_LIMIT) {
    const s = advanceRing(s0);
    return { ...s, over: byHp(s, "limit") };
  }
  return s0;
}

// ------------------------------------------------------------------ the mock opponent
export type BotMove =
  | { kind: "spring"; trap: number; victim: number }
  | { kind: "act"; unit: number; to: Pt; target: number | null }
  | { kind: "pass" };

/** A simple, honest opponent. It does not know your King or your traps. */
export function botTurn(s: State, p: Player): BotMove {
  const spring = springOptions(s, p)[0];
  if (spring) return { kind: "spring", ...spring };

  type Opt = { unit: number; to: Pt; target: number | null; score: number };
  const opts: Opt[] = [];
  const enemy = (1 - p) as Player;
  for (let unit = 0; unit < UNITS; unit++) {
    const u = s.units[p][unit];
    if (u.hp <= 0) continue;
    const dests: Pt[] = [{ x: u.x, y: u.y }, ...legalMoves(s, p, unit)];
    for (const to of dests) {
      const moved = !same(to, u);
      const targets = targetsFrom(s, p, unit, to).filter((t) => damageOf(s, p, unit, t) > 0);
      const options: (number | null)[] = targets.length ? targets : [null];
      for (const target of options) {
        if (!moved && target === null) continue;
        let score = Math.random() * 2;
        if (target !== null) {
          const t = s.units[enemy][target];
          const dmg = damageOf(s, p, unit, target);
          score += 10 * dmg + (dmg >= t.hp ? 40 : 0);
        } else {
          let best = 99;
          for (const e of s.units[enemy]) if (e.hp > 0) best = Math.min(best, Math.max(abs(e.x - to.x), abs(e.y - to.y)));
          score -= best * 1.5;
          if (u.kind === SHIELD) score -= 1; // the Shield trails behind
          if (u.kind >= PAWN) score -= 0.5;
        }
        opts.push({ unit, to, target, score });
      }
    }
  }
  if (!opts.length) return { kind: "pass" };
  opts.sort((a, b) => b.score - a.score);
  const o = opts[0];
  return { kind: "act", unit: o.unit, to: o.to, target: o.target };
}