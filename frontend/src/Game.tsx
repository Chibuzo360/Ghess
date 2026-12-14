import { useEffect, useMemo, useRef, useState } from "react";
import { AccountBox } from "./screens/AccountBox";
import { Chain, loadSession, saveSession, type Session, type Snapshot } from "./chain/client";
import { Live, type LiveMsg, type LiveStatus } from "./chain/live";
import { ARENA_ADDRESS } from "./chain/config";
import { Crown, Token, TrapIcon } from "./Sprites";
import {
  BOARD,
  MAX,
  MAX_HP,
  ATK,
  TOTAL_HP,
  TRAPS,
  TRAP_INFO,
  TRAP_NAMES,
  TRAP_ROWS,
  TURN_LIMIT,
  KILL_LIMIT,
  damageOf,
  hpNow,
  TYPE_NAMES,
  UNITS,
  nameOf,
  SPECIALS,
  SPECIAL_KINDS,
  randomPicks,
  act,
  alive,
  attackOf,
  botTurn,
  checkLimit,
  closedAt,
  canStrike,
  isRooted,
  legalMoves,
  newState,
  occupant,
  pass,
  randomTraps,
  resolveKill,
  ringLevel,
  same,
  springOptions,
  springTrap,
  totalHp,
  turnsToRing,
  type Player,
  type Pt,
  type State,
} from "./rules";
import { MAX_AHEAD, apply, brokeText, canApply, loadFast, reconcile, saveFast, type Entry, type Move } from "./chain/fast";

/** Shown while a move is on its way to the chain. Sepolia usually takes about 20 seconds. */
function ThinkRing({ note }: { note?: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setLate(true), 20_000);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <div className="think" role="status">
      <svg viewBox="0 0 36 36" aria-hidden="true">
        <circle cx="18" cy="18" r="15.9" />
        <circle className="fill" cx="18" cy="18" r="15.9" />
      </svg>
      <span>
        {late ? "Still confirming…" : "Think ahead"}
        <small>{note ?? (late ? "Sepolia is slow right now" : "usually about 20 s")}</small>
      </span>
    </div>
  );
}

type Fx = { id: number; x: number; y: number; text: string; cls: string };
/** A reply picked while the other player's move was still confirming. move = null means pass. */
type Queued = { move: { unit: number; to: Pt; target: number | null } | null; theirTurns: number; myTurns: number };
type Screen = "setup" | "locking" | "waiting" | "play";
const errText = (e: any): string => String(e?.shortMessage ?? e?.reason ?? e?.message ?? e).slice(0, 220);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait times. "Slow" imitates Sepolia: a plain move confirms in ~12s, a trap check takes ~24s. Scaled down a bit for demos. */
const TIMES = {
  fast: { confirm: 200, trap: 1400, king: 1400, bot: 800, encrypt: 1200, create: 700, draw: 900 },
  slow: { confirm: 4000, trap: 9000, king: 5000, bot: 4000, encrypt: 7000, create: 4000, draw: 4000 },
};

/** ?scene=spring jumps to the moment an enemy Knight stands on your Mine. Handy for demos and screenshots. */
function sceneState(): State | null {
  const scene = new URLSearchParams(window.location.search).get("scene");
  if (scene === "strike") {
    const s0 = newState(0, [{ x: 0, y: 3 }, { x: 1, y: 3 }, { x: 2, y: 3 }], [{ x: 5, y: 4 }, { x: 6, y: 4 }, { x: 7, y: 4 }]);
    const mine = s0.units[0].map((u, i) => (i === 0 ? { ...u, x: 4, y: 4 } : u)); // a Knight's jump from the Pawn
    const theirs = s0.units[1].map((u, i) => (i === 5 ? { ...u, x: 2, y: 3 } : u));
    return { ...s0, units: [mine, theirs] as State["units"] };
  }
  if (scene !== "spring") return null;
  let s = newState(1, [{ x: 3, y: 2 }, { x: 4, y: 4 }, { x: 5, y: 3 }], [{ x: 2, y: 4 }, { x: 6, y: 3 }, { x: 1, y: 5 }]);
  s = act(s, 1, 0, { x: 3, y: 2 }, null);
  return s;
}

export default function Game({ onExit, online = false }: { onExit: () => void; online?: boolean }) {
  const scene = useRef(sceneState()).current;
  const [screen, setScreen] = useState<Screen>(scene ? "play" : "setup");
  const [placed, setPlaced] = useState<(Pt | null)[]>([null, null, null]);
  const [selTrap, setSelTrap] = useState(0);
  const [picks, setPicks] = useState<number[]>([]);
  const [peeked, setPeeked] = useState<number[] | null>(null);
  const [lockStep, setLockStep] = useState("");
  const [game, setGame] = useState<State>(() => scene ?? newState(0, [], []));
  const [sel, setSel] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [fx, setFx] = useState<Fx[]>([]);
  const [flash, setFlash] = useState<Pt | null>(null);
  const [shake, setShake] = useState(0);
  // ---- on-chain mode
  const chainRef = useRef<Chain | null>(null);
  if (online && !chainRef.current) chainRef.current = new Chain(new URLSearchParams(window.location.search).get("acct") || "1");
  const chain = chainRef.current!;
  const [wallet, setWallet] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [joinId, setJoinId] = useState(() => new URLSearchParams(window.location.search).get("game") ?? "");
  const [netBusy, setNetBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [skippable, setSkippable] = useState(false);
  const [saved, setSaved] = useState<Session | null>(null);
  const invited = useMemo(() => !!new URLSearchParams(window.location.search).get("game"), []);
  const [wantCreate, setWantCreate] = useState(false);
  const [bluffing, setBluffing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [going, setGoing] = useState<"create" | "join" | "resume" | null>(null);
  const inflight = useRef(0);
  const springChain = useRef<Promise<unknown>>(Promise.resolve());
  /** Set when the other player's move arrived over the live link before the chain showed it. */
  const liveAhead = useRef<{ turns: number; at: number } | null>(null);
  /** Their move is on my board but not yet on chain. I may queue one reply; nothing is sent until theirs lands. */
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [queued, setQueued] = useState<Queued | null>(null);
  /** They told us they are checking a trap; the chain has not shown it yet. */
  const enemyCheck = useRef<{ n: number; at: number } | null>(null);
  const [enemyChecking, setEnemyChecking] = useState(false);
  const liveRef = useRef<Live | null>(null);
  const [liveStatus, setLiveStatus] = useState<LiveStatus>("off");
  const settling = useRef(false);
  const [kings, setKings] = useState<[number, number] | null>(null); // [mine, theirs], public after the game
  /** Fast play. `q` is every move the chain has not shown yet, both sides, in order (see chain/fast.ts). */
  const fast = useRef({ mine: false, theirs: false, q: [] as Entry[], sending: false, mined: -1, fails: 0 });
  const [fastMine, setFastMine] = useState(false);
  const [fastTheirs, setFastTheirs] = useState(false);
  const [aheadBy, setAheadBy] = useState(0);
  const pendingSince = useRef<number | null>(null);
  const waitSignal = useRef({ stop: false });
  const limitSent = useRef(false);
  const gameRef = useRef<State | null>(null);
  const run = useRef(0); // bumps on reset so old timers stop
  const fxId = useRef(0);
  const slowRef = useRef(slow);
  slowRef.current = slow;
  const T = () => (slowRef.current ? TIMES.slow : TIMES.fast);

  gameRef.current = game;
  const busyText = busy ?? netBusy ?? (enemyChecking ? "The enemy is checking a trap…" : null);
  const playing = screen === "play";
  const myTurn = playing && game.turn === 0 && !busyText && !game.over && !game.pending && !queued && aheadBy < MAX_AHEAD;
  const origin = sel !== null ? game.units[0][sel] : null;
  const moves = useMemo(() => (sel !== null && myTurn ? legalMoves(game, 0, sel) : []), [game, sel, myTurn]);
  /** Every enemy the selected unit can strike this turn. A snared unit can still strike. */
  const plans = useMemo(() => {
    const out = new Set<number>();
    if (sel === null || !origin || !myTurn) return out;
    for (let e = 0; e < UNITS; e++) {
      const t = game.units[1][e];
      if (t.hp <= 0 || damageOf(game, 0, sel, e) === 0) continue; // out of kills: a unit on 1 HP is safe from me
      if (canStrike(game, game.units[0][sel].kind, origin, t)) out.add(e);
    }
    return out;
  }, [game, sel, origin?.x, origin?.y, myTurn]);
  const springs = useMemo(() => (myTurn && !unconfirmed && !aheadBy ? springOptions(game, 0) : []), [game, myTurn, unconfirmed, aheadBy]);
  // a deliberate empty check: the other player sees the same "checking a trap" as for a real one
  const canBluff = myTurn && !unconfirmed && !aheadBy && !game.sprung && game.trapUsed[0].some((used) => !used);
  const level = ringLevel(game);
  const ringIn = turnsToRing(game);

  function setAhead(v: { turns: number; at: number } | null) {
    liveAhead.current = v;
    setUnconfirmed(v !== null);
  }
  function setCheck(v: { n: number; at: number } | null) {
    enemyCheck.current = v;
    setEnemyChecking(v !== null);
  }
  function pushFx(x: number, y: number, text: string, cls: string) {
    const id = ++fxId.current;
    setFx((f) => [...f, { id, x, y, text, cls }]);
    window.setTimeout(() => setFx((f) => f.filter((q) => q.id !== id)), 1300);
  }
  function hit(x: number, y: number) {
    setFlash({ x, y });
    window.setTimeout(() => setFlash(null), 350);
    setShake(Date.now());
  }

  /** If a unit just died, ask the chain "was it the King?" (one public decryption) and show the answer. */
  async function settleKill(s0: State, token: number): Promise<State> {
    let s = s0;
    if (s.pending) {
      const { victimP, victimU } = s.pending;
      setBusy("Was that unit the King? The network is checking…");
      await sleep(T().king);
      if (run.current !== token) return s;
      const v = s.units[victimP][victimU];
      s = resolveKill(s);
      setGame(s);
      const wasKing = s.deadKing[`${victimP}-${victimU}`];
      pushFx(v.x, v.y, wasKing ? "KING!" : "not the King", wasKing ? "king" : "info");
      setBusy(null);
    }
    s = checkLimit(s);
    setGame(s);
    return s;
  }

  /** One attack/move turn for `p`. The board updates at once; only the King check makes anyone wait. */
  async function perform(s0: State, p: Player, unit: number, to: Pt, target: number | null, token: number): Promise<State> {
    const s = act(s0, p, unit, to, target);
    setGame(s);
    if (target !== null) {
      const e = s.units[(1 - p) as Player][target];
      hit(e.x, e.y);
      pushFx(e.x, e.y, `-${s.last!.damage}`, "dmg");
    }
    return settleKill(s, token);
  }

  /** `p` checks one of their own traps against an enemy unit. Hit or miss, the answer is public. */
  async function doSpring(s0: State, p: Player, trap: number, victim: number, token: number): Promise<State> {
    const e = (1 - p) as Player;
    const v = s0.units[e][victim];
    setBusy(`${p === 0 ? "You spring" : "Enemy springs"} a trap on the ${nameOf(v, victim)}… the network is checking`);
    pushFx(v.x, v.y, "?", "info");
    await sleep(T().trap);
    if (run.current !== token) return s0;
    const r = springTrap(s0, p, trap, victim);
    setGame(r.s);
    setBusy(null);
    if (r.hit) {
      hit(v.x, v.y);
      pushFx(v.x, v.y, `${TRAP_NAMES[trap].toUpperCase()}! -${r.s.last!.damage}`, "boom");
    } else {
      pushFx(v.x, v.y, "miss", "info");
    }
    return r.hit ? settleKill(r.s, token) : r.s;
  }

  /** The bot's whole turn: it may spring a trap first (that does not use the turn), then moves. */
  async function botMove(s0: State, token: number) {
    let s = s0;
    setBusy("Enemy is thinking…");
    await sleep(T().bot);
    if (run.current !== token) return;
    setBusy(null);
    for (let guard = 0; guard < 4 && !s.over && s.turn === 1; guard++) {
      const m = botTurn(s, 1);
      if (m.kind === "spring") {
        s = await doSpring(s, 1, m.trap, m.victim, token);
      } else if (m.kind === "act") {
        s = await perform(s, 1, m.unit, m.to, m.target, token);
      } else {
        s = pass(s, 1);
        setGame(s);
      }
      if (run.current !== token) return;
    }
    s = checkLimit(s);
    setGame(s);
  }

  async function myAction(unit: number, to: Pt, target: number | null) {
    if (online) return onlineAction(unit, to, target);
    const token = run.current;
    setSel(null);
    const s = await perform(game, 0, unit, to, target, token); // optimistic: shown at once
    if (run.current !== token || s.over) return;
    setConfirming("Settling on-chain…");
    await sleep(T().confirm);
    if (run.current !== token) return;
    setConfirming(null);
    await botMove(s, token);
  }

  async function mySpring(trap: number, victim: number) {
    if (online) return onlineSpring(trap, victim);
    const token = run.current;
    setSel(null);
    await doSpring(game, 0, trap, victim, token);
  }

  async function myPass() {
    if (online) return onlinePass();
    const token = run.current;
    setSel(null);
    const s = pass(game, 0);
    setGame(s);
    setConfirming("Settling on-chain…");
    await sleep(T().confirm);
    if (run.current !== token) return;
    setConfirming(null);
    await botMove(checkLimit(s), token);
  }

  // ------------------------------------------------------------------ fast play
  const fastActive = () => fast.current.mine && fast.current.theirs && liveRef.current?.status === "live";

  function keepFast(gameId: string | undefined, q: Entry[]) {
    fast.current.q = q;
    setAheadBy(q.length);
    if (gameId && chain?.address) saveFast(ARENA_ADDRESS, gameId, chain.address, { on: fast.current.mine, q });
  }

  function switchFast(on: boolean) {
    fast.current.mine = on;
    setFastMine(on);
    keepFast(session?.gameId, fast.current.q);
    void liveRef.current?.send({ t: "fast", n: on ? 1 : 0 });
  }

  function resetFast() {
    fast.current = { mine: false, theirs: false, q: [], sending: false, mined: -1, fails: 0 };
    setFastMine(false);
    setFastTheirs(false);
    setAheadBy(0);
  }

  /** Puts one move (mine or theirs) on the board ahead of the chain. */
  function showAhead(g: State, e: Entry, gameId: string | undefined) {
    const s = apply(g, e);
    gameRef.current = s;
    setGame(s);
    if (e.move.kind === "act" && e.move.target !== null) {
      const t = s.units[1 - e.seat][e.move.target];
      hit(t.x, t.y);
      pushFx(t.x, t.y, `-${s.last!.damage}`, "dmg");
    }
    keepFast(gameId, [...fast.current.q, e]);
  }

  function fastPlay(move: Move) {
    if (!session) return;
    const e: Entry = { seat: 0, n: game.turnsUsed[0], move };
    setSel(null);
    if (!canApply(game, e)) return;
    showAhead(game, e, session.gameId);
    void liveRef.current?.send(
      move.kind === "pass"
        ? { t: "pass", n: e.n }
        : { t: "act", n: e.n, unit: move.unit, x: move.to.x, y: move.to.y, target: move.target },
    );
  }

  /** Sends my oldest queued move, once the chain has caught up to it. */
  function pump(sess: Session, snap: Snapshot) {
    const f = fast.current;
    const head = f.q[0];
    if (!head || head.seat !== 0 || f.sending || snap.pending) return;
    if (snap.state.turn !== 0 || snap.state.turnsUsed[0] !== head.n || head.n <= f.mined) return;
    f.sending = true;
    const sent = head.move.kind === "pass" ? chain.pass(sess) : chain.act(sess, head.move.unit, head.move.to, head.move.target);
    sent
      .then(() => {
        f.mined = head.n;
        f.fails = 0;
      })
      .catch((err) => {
        if (fast.current !== f || ++f.fails < 3) return; // the next read tries again
        f.fails = 0;
        keepFast(sess.gameId, []);
        void liveRef.current?.send({ t: "undo", n: head.n });
        setErr("Your move could not be sent, so it and the moves after it were dropped: " + errText(err));
      })
      .finally(() => {
        f.sending = false;
      });
  }

  // tell the other player where my switch is (repeated, so a reload or a reconnect on either side catches up)
  useEffect(() => {
    if (!online || screen !== "play" || liveStatus !== "live") return;
    const tell = () => void liveRef.current?.send({ t: "fast", n: fast.current.mine ? 1 : 0 });
    tell();
    const t = window.setInterval(tell, 4000);
    return () => window.clearInterval(t);
  }, [online, screen, liveStatus]);

  // the game is over: the contract has made both Kings public, so fetch them and show them
  const ended = screen === "play" && !!game.over;
  useEffect(() => {
    setKings(null);
    if (!ended) return;
    if (!online) return setKings([game.king[0], game.king[1]]);
    if (!session) return;
    let dead = false;
    (async () => {
      for (let i = 0; i < 6 && !dead; i++) {
        try {
          const k = await chain.revealKings(session);
          if (!dead) setKings(k);
          return;
        } catch {
          await sleep(5000); // the network may not have caught up yet
        }
      }
    })();
    return () => { dead = true; };
  }, [ended, session?.gameId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------------ on-chain mode
  /** Adopt the chain's state. Anything that changed while we were not looking (the other player's move, a trap answer)
   *  is replayed as floating text so it does not just silently appear. */
  function adopt(snap: Snapshot) {
    // the live link may have shown the other player's move before the chain did: do not roll it back
    const la = liveAhead.current;
    if (la) {
      if (snap.state.turnsUsed[1] >= la.turns || Date.now() - la.at > 45000) setAhead(null);
      else return;
    }
    const prev = gameRef.current;
    let next = snap.state;
    if (fast.current.q.length) {
      if (!snap.log) return; // read before the first queued move: the next read has the log
      const r = reconcile(snap.state, snap.log, fast.current.q);
      keepFast(session?.gameId, r.queue);
      if (r.broke) setErr(brokeText(r.broke));
      next = r.state;
    }
    if (prev) {
      let last = prev.last;
      for (const p of [0, 1] as Player[]) {
        for (let i = 0; i < UNITS; i++) {
          const a = prev.units[p][i], b = next.units[p][i];
          if (b.hp < a.hp) {
            pushFx(b.x, b.y, `-${a.hp - b.hp}`, "dmg");
            hit(b.x, b.y);
          }
          if (p === 1 && (a.x !== b.x || a.y !== b.y)) last = { player: 1, unit: i, from: { x: a.x, y: a.y }, to: { x: b.x, y: b.y }, target: null, damage: 0, killed: false };
        }
      }
      for (const k of Object.keys(next.deadKing)) {
        if (k in prev.deadKing) continue;
        const [pp, uu] = k.split("-").map(Number);
        const u = next.units[pp as Player][uu];
        pushFx(u.x, u.y, next.deadKing[k] ? "KING!" : "not the King", next.deadKing[k] ? "king" : "info");
      }
      if (next.scars.length > prev.scars.length) {
        const sc = next.scars[next.scars.length - 1];
        pushFx(sc.x, sc.y, `${TRAP_NAMES[sc.trap].toUpperCase()}!`, "boom");
      }
      next.last = last;
    }
    setGame(next);
  }

  async function syncOnce(sess: Session) {
    const snap = await chain.snapshot(sess, fast.current.q.length > 0);
    if (inflight.current === 0) adopt(snap);
    return snap;
  }

  /** Runs while a game is on screen: follows the chain, settles pending answers, skips idle opponents. */
  useEffect(() => {
    if (!online || screen !== "play" || !session) return;
    let stop = false;
    limitSent.current = false;
    (async () => {
      while (!stop) {
        try {
          if (inflight.current > 0) await sleep(1000);
          else {
            const snap = await chain.snapshot(session, fast.current.q.length > 0);
            if (stop) return;
            if (inflight.current > 0) continue; // I clicked while this read was on its way: it is out of date
            const ec = enemyCheck.current;
            if (ec && (snap.pending || snap.state.sprung || snap.state.turnsUsed[1] > ec.n || Date.now() - ec.at > 45000)) setCheck(null);
            adopt(snap);
            pump(session, snap);
            if (snap.pending) {
              setNetBusy(
                snap.pending.kind === "trap"
                  ? snap.pending.mine ? "Your trap is being checked by the network…" : "The enemy is checking a trap…"
                  : "Was that unit the King? The network is checking…",
              );
              const since = (pendingSince.current ??= Date.now());
              if (!settling.current && (snap.pending.mine || Date.now() - since > 15000)) {
                settling.current = true;
                chain.settle(session).catch((e) => setErr("The network answer is not in yet: " + errText(e))).finally(() => { settling.current = false; });
              }
            } else {
              pendingSince.current = null;
              setNetBusy(null);
            }
            setSkippable(snap.phase === 2 && snap.state.turn === 1 && snap.chainTime > snap.deadline);
            const used = snap.state.turnsUsed;
            if (snap.phase === 2 && used[0] >= TURN_LIMIT && used[1] >= TURN_LIMIT && !limitSent.current) {
              limitSent.current = true;
              chain.endByLimit(session).catch(() => { limitSent.current = false; });
            }
            if (snap.state.over) return;
          }
        } catch {
          /* transient network trouble: try again */
        }
        await sleep(liveAhead.current || enemyCheck.current || fast.current.q.length ? 1500 : 3500);
      }
    })();
    return () => { stop = true; };
  }, [screen, session]); // eslint-disable-line react-hooks/exhaustive-deps

  // while setting up, the board previews your army with the picks made so far
  useEffect(() => {
    if (screen === "setup" && !scene) setGame(newState(0, [], [], [picks, picks]));
  }, [picks, screen]); // eslint-disable-line react-hooks/exhaustive-deps

  // joining: show what the creator picked, so you can counter-pick
  useEffect(() => {
    setPeeked(null);
    if (!online || !wallet || !joinId) return;
    const t = setTimeout(() => void chain.peekPicks(joinId).then(setPeeked).catch(() => setPeeked(null)), 500);
    return () => clearTimeout(t);
  }, [joinId, wallet]); // eslint-disable-line react-hooks/exhaustive-deps

  async function connectWallet() {
    setErr(null);
    try {
      setWallet(await chain.init(setNetBusy));
    } catch (e) {
      setErr(errText(e));
    } finally {
      setNetBusy(null);
    }
  }
  useEffect(() => {
    if (!wallet) return;
    setSaved(loadSession(wallet));
  }, [wallet]);

  // a returning player is signed in from this browser: no click and no MetaMask
  const triedRestore = useRef(false);
  useEffect(() => {
    if (!online || triedRestore.current) return;
    triedRestore.current = true;
    if (chain.restore()) void connectWallet();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** MetaMask connects, signs one message the first time (never a transaction), and that wallet's accounts open. */
  async function connectMetaMask() {
    setErr(null);
    try {
      setNetBusy("Connecting MetaMask…");
      await chain.connectExternal();
      setNetBusy("Opening your accounts. Sign the message if MetaMask asks…");
      await chain.unlock();
      setWallet(await chain.init(setNetBusy));
    } catch (e) {
      setErr(errText(e));
    } finally {
      setNetBusy(null);
    }
  }

  async function enterPlay(s0: Session) {
    setLockStep("Unlocking your secret King…");
    const s = await chain.readMySecrets(s0, setLockStep);
    saveSession(s, chain.address);
    setSession(s);
    setAhead(null);
    setQueued(null);
    setCheck(null);
    resetFast();
    const saved = loadFast(ARENA_ADDRESS, s.gameId, chain.address);
    const snap = await chain.snapshot(s, saved.q.length > 0);
    const r = saved.q.length ? reconcile(snap.state, snap.log!, saved.q) : null;
    fast.current.mine = saved.on;
    setFastMine(saved.on);
    keepFast(s.gameId, r ? r.queue : []);
    if (r?.broke) setErr(brokeText(r.broke));
    setGame(r ? r.state : snap.state);
    setSel(null);
    setFx([]);
    setScreen("play");
  }

  async function startOnline(mode: "create" | "join") {
    if (placed.some((p) => p === null)) return;
    setErr(null);
    setGoing(mode);
    waitSignal.current = { stop: false };
    const sig = waitSignal.current;
    setLockStep(mode === "create" ? "Creating your game…" : "Joining the game…");
    setScreen("locking");
    try {
      let s = mode === "create" ? await chain.create(placed as Pt[], picks, setLockStep) : await chain.join(joinId.trim(), picks, placed as Pt[], setLockStep);
      saveSession(s, chain.address);
      if (mode === "create") {
        setSession(s);
        setScreen("waiting");
        await chain.waitForOpponent(s, sig);
        if (sig.stop) return;
        setScreen("locking");
      }
      await chain.ensureStarted(s, setLockStep);
      await enterPlay(s);
    } catch (e) {
      if (!sig.stop) {
        setErr(errText(e));
        setScreen("setup");
      }
    }
  }

  async function resumeOnline() {
    if (!saved) return;
    setErr(null);
    setGoing("resume");
    setScreen("locking");
    try {
      setLockStep("Reconnecting…");
      if (!chain.connected) setWallet(await chain.init(setLockStep));
      const snap = await chain.snapshot(saved);
      if (snap.phase === 4) { saveSession(null, chain.address); setSaved(null); throw new Error("That game is already over."); }
      if (snap.phase <= 1) {
        setSession(saved);
        setScreen("waiting");
        waitSignal.current = { stop: false };
        const sig = waitSignal.current;
        await chain.waitForOpponent(saved, sig);
        if (sig.stop) return;
      }
      await chain.ensureStarted(saved, setLockStep);
      await enterPlay(saved);
    } catch (e) {
      setErr(errText(e));
      setScreen("setup");
    }
  }

  // an unfinished game comes back by itself after a reload (unless the link invites you to a different one)
  const triedResume = useRef(false);
  useEffect(() => {
    if (!saved || triedResume.current || screen !== "setup") return;
    triedResume.current = true;
    const linked = new URLSearchParams(window.location.search).get("game");
    if (!linked || linked === saved.gameId) void resumeOnline();
  }, [saved]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Step away from the waiting screen. The game stays open and can be resumed. */
  function leaveWaiting() {
    waitSignal.current.stop = true;
    setSession(null);
    setSaved(wallet ? loadSession(wallet) : null);
    setScreen("setup");
  }

  async function cancelGame() {
    if (!session || !window.confirm(`Cancel game #${session.gameId}? Nobody will be able to join it.`)) return;
    setErr(null);
    setCancelling(true);
    waitSignal.current.stop = true;
    try {
      await chain.cancelGame(session);
      saveSession(null, chain.address);
      setSaved(null);
    } catch (e) {
      setErr("Could not cancel (someone may have just joined): " + errText(e));
      setSaved(session);
    } finally {
      setCancelling(false);
      setSession(null);
      setScreen("setup");
    }
  }

  /** The other player's move, straight from his browser. Shown at once; the chain confirms it later. */
  function applyLive(m: LiveMsg) {
    const g = gameRef.current;
    const f = fast.current;
    const gameId = liveRef.current?.gameId;
    if (m.t === "fast") {
      f.theirs = m.n === 1;
      setFastTheirs(f.theirs);
      return;
    }
    if (m.t === "undo") {
      const at = f.q.findIndex((e) => e.seat === 1 && e.n === m.n);
      if (at >= 0) {
        keepFast(gameId, f.q.slice(0, at)); // the next read puts the board back
        setErr("The other player's move did not go through.");
        return;
      }
      setQueued((q) => (q && q.theirTurns === m.n + 1 ? null : q)); // it answered a move that never happened
      if (enemyCheck.current?.n === m.n) setCheck(null);
      if (liveAhead.current?.turns === m.n + 1) {
        setAhead(null); // the next read puts the board back
        setErr("The other player's move did not go through. It is still their turn.");
      }
      return;
    }
    if (!g || g.over || g.pending || g.turn !== 1 || m.n !== g.turnsUsed[1]) return;
    if (m.t === "check") return setCheck({ n: m.n, at: Date.now() });
    setCheck(null);
    if (f.mine && f.theirs) {
      const move: Move = m.t === "pass" ? { kind: "pass" } : { kind: "act", unit: m.unit, to: { x: m.x, y: MAX - m.y }, target: m.target };
      const e: Entry = { seat: 1, n: m.n, move };
      if (canApply(g, e)) showAhead(g, e, gameId);
      return;
    }
    if (m.t === "pass") {
      setGame(pass(g, 1));
      setAhead({ turns: g.turnsUsed[1] + 1, at: Date.now() });
      return;
    }
    const to = { x: m.x, y: MAX - m.y }; // his board is mine turned upside down
    if (!canApply(g, { seat: 1, n: m.n, move: { kind: "act", unit: m.unit, to, target: m.target } })) return;
    const s = act(g, 1, m.unit, to, m.target);
    setGame(s);
    if (m.target !== null) {
      const t = s.units[0][m.target];
      hit(t.x, t.y);
      pushFx(t.x, t.y, `-${s.last!.damage}`, "dmg");
    }
    setAhead({ turns: s.turnsUsed[1], at: Date.now() });
  }

  /** Before any transaction of mine: earlier ones of mine first, and the other player's move must have landed. */
  async function beforeChainTx(sess: Session) {
    await springChain.current;
    if (!liveAhead.current) return;
    for (let i = 0; i < 45; i++) {
      const snap = await chain.snapshot(sess).catch(() => null);
      if (snap && snap.state.turn === 0 && !snap.pending) {
        setAhead(null);
        return;
      }
      await sleep(2000);
    }
    throw new Error("The other player's last move never reached the chain, so yours was not sent.");
  }

  // the live link lives as long as a game is on screen
  useEffect(() => {
    if (!online || screen !== "play" || !session) return;
    let dead = false;
    let live: Live | null = null;
    (async () => {
      try {
        const snap = await chain.snapshot(session);
        if (dead) return;
        live = new Live({
          gameId: session.gameId,
          seat: session.me,
          arena: ARENA_ADDRESS,
          opponent: snap.opponent,
          sign: (t) => chain.signText(t),
          onMsg: applyLive,
          onStatus: setLiveStatus,
        });
        liveRef.current = live;
        live.start();
      } catch {
        setLiveStatus("off");
      }
    })();
    return () => {
      dead = true;
      live?.stop();
      liveRef.current = null;
      setLiveStatus("off");
    };
  }, [screen, session?.gameId]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Their move is still confirming: keep my reply in the browser instead of sending it. */
  function queueReply(move: Queued["move"]) {
    setSel(null);
    setQueued({ move, theirTurns: game.turnsUsed[1], myTurns: game.turnsUsed[0] });
  }

  // send the queued reply once their move is on chain, or drop it if the board is not the one I answered
  useEffect(() => {
    if (!queued || unconfirmed || busyText || game.pending) return;
    setQueued(null);
    if (game.over) return;
    if (game.turn !== 0 || game.turnsUsed[1] !== queued.theirTurns || game.turnsUsed[0] !== queued.myTurns) {
      setErr("Your queued move was dropped because the other player's move did not land.");
      return;
    }
    const q = queued.move;
    if (!q) return void onlinePass();
    if (!canApply(game, { seat: 0, n: game.turnsUsed[0], move: { kind: "act", ...q } }))
      return setErr("Your queued move is no longer possible. Pick another.");
    void onlineAction(q.unit, q.to, q.target);
  }, [queued, unconfirmed, busyText, game]); // eslint-disable-line react-hooks/exhaustive-deps

  async function onlineAction(unit: number, to: Pt, target: number | null) {
    if (!session) return;
    if (liveAhead.current) return queueReply({ unit, to, target });
    if (fastActive() || fast.current.q.length) return fastPlay({ kind: "act", unit, to, target });
    const before = game;
    setSel(null);
    const s = { ...act(game, 0, unit, to, target), pending: null }; // optimistic; the chain has the final word
    setGame(s);
    if (target !== null) {
      const e = s.units[1][target];
      hit(e.x, e.y);
      pushFx(e.x, e.y, `-${s.last!.damage}`, "dmg");
    }
    const n = before.turnsUsed[0];
    let told = false;
    setConfirming("Settling on-chain…");
    inflight.current++;
    try {
      await beforeChainTx(session);
      await chain.act(session, unit, to, target, () => {
        told = true;
        void liveRef.current?.send({ t: "act", n, unit, x: to.x, y: to.y, target });
      });
    } catch (e) {
      setAhead(null);
      setGame(before);
      setErr("The move was rejected: " + errText(e));
      if (told) void liveRef.current?.send({ t: "undo", n });
    } finally {
      inflight.current--;
      setConfirming(null);
    }
    await syncOnce(session).catch(() => {});
  }

  async function onlineSpring(trap: number, victim: number) {
    if (!session) return;
    const before = game;
    const v = game.units[1][victim];
    setSel(null);
    // The owner already knows it is a hit (the button only shows when an enemy stands on his trap), so show it now.
    const r = springTrap(game, 0, trap, victim);
    if (r.hit) {
      setGame(r.s);
      hit(v.x, v.y);
      pushFx(v.x, v.y, `${TRAP_NAMES[trap].toUpperCase()}! -${r.s.last!.damage}`, "boom");
    } else {
      pushFx(v.x, v.y, "?", "info");
    }
    setNetBusy("Your trap is being checked by the network…");
    inflight.current++;
    const n = before.turnsUsed[0];
    let told = false;
    const job = (async () => {
      await beforeChainTx(session);
      await chain.springTrap(session, trap, victim, () => {
        told = true;
        void liveRef.current?.send({ t: "check", n });
      });
      await chain.settle(session);
    })();
    springChain.current = job.catch(() => {}); // moves made meanwhile wait for the answer, the contract needs it first
    try {
      await job;
    } catch (e) {
      setAhead(null);
      setGame(before);
      setErr("The trap check failed: " + errText(e));
      if (told) void liveRef.current?.send({ t: "undo", n });
    } finally {
      inflight.current--;
      setNetBusy(null);
    }
    const snap = await syncOnce(session).catch(() => null);
    if (!r.hit && snap && snap.state.scars.length === before.scars.length) pushFx(v.x, v.y, "miss", "info");
  }

  async function onlinePass() {
    if (!session) return;
    if (liveAhead.current) return queueReply(null);
    if (fastActive() || fast.current.q.length) return fastPlay({ kind: "pass" });
    const before = game;
    setSel(null);
    setGame(pass(game, 0));
    const n = before.turnsUsed[0];
    let told = false;
    setConfirming("Settling on-chain…");
    inflight.current++;
    try {
      await beforeChainTx(session);
      await chain.pass(session, () => {
        told = true;
        void liveRef.current?.send({ t: "pass", n });
      });
    } catch (e) {
      setAhead(null);
      setGame(before);
      setErr(errText(e));
      if (told) void liveRef.current?.send({ t: "undo", n });
    } finally {
      inflight.current--;
      setConfirming(null);
    }
    await syncOnce(session).catch(() => {});
  }

  async function concedeOnline() {
    if (!session || !window.confirm("Give up this game? Your opponent wins.")) return;
    try {
      await chain.concede(session);
      await syncOnce(session);
    } catch (e) {
      setErr(errText(e));
    }
  }

  async function skipIdle() {
    if (!session) return;
    try {
      await chain.claimTimeout(session);
      await syncOnce(session);
    } catch (e) {
      setErr(errText(e));
    }
  }

  // ------------------------------------------------------------------ setup
  function placeTrap(p: Pt) {
    if (p.y < TRAP_ROWS[0] || p.y > TRAP_ROWS[1]) return;
    setPlaced((cur) => {
      const next = [...cur];
      next[selTrap] = p;
      return next;
    });
    const nextFree = placed.findIndex((q, i) => i !== selTrap && q === null);
    if (nextFree >= 0) setSelTrap(nextFree);
  }

  function randomise() {
    setPlaced(randomTraps());
  }

  async function lockIn() {
    if (placed.some((p) => p === null)) return;
    const token = ++run.current;
    setScreen("locking");
    setLockStep("Encrypting your 3 trap positions in your browser…");
    await sleep(T().encrypt);
    if (run.current !== token) return;
    setLockStep("Creating the game on-chain. Only you can ever read your traps…");
    await sleep(T().create);
    if (run.current !== token) return;
    setLockStep("Drawing both Kings and the first-move coin from onchain randomness…");
    await sleep(T().draw);
    if (run.current !== token) return;
    const first: Player = Math.random() < 0.5 ? 0 : 1;
    const g = newState(first, placed as Pt[], randomTraps(), [picks, randomPicks()]);
    setGame(g);
    setSel(null);
    setFx([]);
    setScreen("play");
    if (first === 1) {
      setBusy("Enemy moves first (the coin said so)…");
      await sleep(T().bot);
      if (run.current !== token) return;
      setBusy(null);
      await botMove(g, token);
    }
  }

  function backToSetup() {
    run.current++;
    waitSignal.current.stop = true;
    if (chain?.address) {
      saveSession(null, chain.address);
      setSaved(null);
    }
    setSession(null);
    setAhead(null);
    setQueued(null);
    resetFast();
    setCheck(null);
    setNetBusy(null);
    setErr(null);
    setBusy(null);
    setConfirming(null);
    setSel(null);
    setFx([]);
    setGame(newState(0, [], [])); // clears the old result so the end screen stops covering the board
    setPlaced([null, null, null]);
    setSelTrap(0);
    setScreen("setup");
  }

  // ------------------------------------------------------------------ board clicks
  function onTile(p: Pt) {
    if (screen === "setup") return placeTrap(p);
    if (!myTurn) return;
    const occ = occupant(game, p);
    if (bluffing && canBluff && occ && occ.player === 1) {
      const empty = game.traps[0].findIndex((q, i) => !game.trapUsed[0][i] && !same(q, p));
      setBluffing(false);
      if (empty >= 0) void mySpring(empty, occ.unit);
      return;
    }
    setBluffing(false);
    if (occ && occ.player === 0) {
      setSel(sel === occ.unit ? null : occ.unit);
      return;
    }
    if (sel === null) return;
    if (occ && occ.player === 1) {
      if (plans.has(occ.unit)) void myAction(sel, { x: origin!.x, y: origin!.y }, occ.unit);
      return;
    }
    if (moves.some((m) => same(m, p))) void myAction(sel, p, null); // a plain move is one tap
  }

  const myKing = game.king[0];
  const result = playing ? game.over : null;
  const youWon = result && result.winner === 0;

  function tile(x: number, y: number) {
    const p = { x, y };
    const cls = ["tile", (x + y) % 2 ? "dark" : "light"];
    const kids: JSX.Element[] = [];

    // ---- setup screen: armies are shown faded, the neutral zone is where traps go
    if (screen !== "play") {
      const preview = game; // reflects the specials picked so far
      const occ = occupant(preview, p);
      const inZone = y >= TRAP_ROWS[0] && y <= TRAP_ROWS[1];
      cls.push(inZone ? "zone" : "offzone");
      if (occ)
        kids.push(
          <div key="u" className="unit faded">
            <Token type={preview.units[occ.player][occ.unit].kind} side={occ.player === 0 ? "mine" : "foe"} />
          </div>,
        );
      placed.forEach((q, i) => {
        if (q && same(q, p)) kids.push(<span key={"t" + i} className={"trapslot s" + i}><TrapIcon kind={i} /></span>);
      });
      return { cls, kids };
    }

    const occ = occupant(game, p);
    const isSelHere = sel !== null && origin && origin.x === x && origin.y === y;
    if (closedAt(p, level)) cls.push("storm");
    else if (ringIn !== null && ringIn <= 6 && closedAt(p, level + 1)) cls.push("stormsoon");
    if (isSelHere) cls.push("sel");
    if (game.last && (same(game.last.from, p) || same(game.last.to, p))) cls.push("lastmove");
    if (myTurn && sel !== null && moves.some((m) => same(m, p))) cls.push("move");
    if (occ && occ.player === 1 && plans.has(occ.unit)) cls.push("target");
    if (occ && occ.player === 1 && springs.some((s) => s.victim === occ.unit)) cls.push("trapped");
    if (flash && same(flash, p)) cls.push("flash");

    // my own hidden traps (only I see them), and traps that have been sprung (public)
    game.traps[0].forEach((q, i) => {
      if (same(q, p) && !game.trapUsed[0][i]) kids.push(<span key={"mt" + i} className={"trapslot s" + i}><TrapIcon kind={i} /></span>);
    });
    game.scars.forEach((sc, i) => {
      if (sc.x === x && sc.y === y) kids.push(<span key={"sc" + i} className="scar"><TrapIcon kind={sc.trap} used /></span>);
    });

    if (occ) {
      const u = game.units[occ.player][occ.unit];
      const mine = occ.player === 0;
      const rooted = isRooted(game, occ.player, occ.unit);
      kids.push(
        <div key="u" className="unit">
          <Token type={u.kind} side={mine ? "mine" : "foe"} selected={!!isSelHere} />
          <i className="hpbar"><b style={{ width: `${(u.hp / MAX_HP[u.kind]) * 100}%` }} /></i>
          {mine && occ.unit === myKing && <Crown />}
          {rooted && <span className="status root" title="Snared: cannot move this turn"><TrapIcon kind={1} /></span>}
          {u.weak && <span className="status weak" title="Venom: hits 1 weaker"><TrapIcon kind={2} /></span>}
          {!mine && sel !== null && plans.has(occ.unit) && (
            <span className={"badge " + (damageOf(game, 0, sel, occ.unit) >= hpNow(game, 1, occ.unit) ? "kill" : "dmg")}>
              {damageOf(game, 0, sel, occ.unit) >= hpNow(game, 1, occ.unit) ? "Kill" : `-${damageOf(game, 0, sel, occ.unit)}`}
            </span>
          )}
        </div>,
      );
    }
    fx.filter((f) => f.x === x && f.y === y).forEach((f) => kids.push(<span key={f.id} className={"float " + f.cls}>{f.text}</span>));
    return { cls, kids };
  }

  /** A button's label, with a spinner while the thing it started is still running. */
  const label = (mine: "create" | "join" | "resume", idle: string, working: string) =>
    going === mine && screen === "locking" ? <><span className="spin small" />{working}</> : idle;
  const busyBtn = (mine: "create" | "join" | "resume") => (going === mine && screen === "locking" ? " loading" : "");

  const allPlaced = picks.length === SPECIALS && placed.every((q) => q !== null);

  return (
    <div className="game">
      <header className="topbar">
        <button className="btn ghost" onClick={onExit}>Menu</button>
        <span className="brand">Ghess</span>
        <span className="mode">{online ? `Sepolia${session ? ` · game #${session.gameId}` : ""}` : "Practice vs bot · nothing on-chain"}</span>
        <div className="topspace">
          {!online && (
            <label className="switch">
              <input type="checkbox" checked={slow} onChange={(e) => setSlow(e.target.checked)} />
              simulate Sepolia wait
            </label>
          )}
          {online && playing && (
            <label className="switch" title="Keep moving while the chain catches up. Both players must switch it on. It trusts your opponent not to change a move after showing it.">
              <input type="checkbox" checked={fastMine} disabled={aheadBy > 0} onChange={(e) => switchFast(e.target.checked)} />
              Fast play{fastMine && !fastTheirs ? " (waiting for them)" : !fastMine && fastTheirs ? " (they are ready)" : ""}
            </label>
          )}
          {online && playing && (
            <span className="mode" title="Moves travel straight between the two browsers, the chain confirms them">
              Live link: {liveStatus === "live" ? "connected" : liveStatus === "connecting" ? "connecting…" : "unavailable, using the chain only"}
            </span>
          )}
          {online && !wallet && <button className="btn" disabled={!!netBusy} onClick={() => void connectMetaMask()}>{netBusy ?? "Connect wallet"}</button>}
          {online && wallet && <AccountBox chain={chain} address={wallet} onError={setErr} />}
        </div>
      </header>

      <main className={playing ? "m3" : "m2"}>
        {playing && (
          <aside className="col foe">
            <div className="colhead">
              <div className="who"><h2>Enemy</h2><span>{totalHp(game, 1)} HP</span></div>
              <div className="hpline foe"><b style={{ width: `${(totalHp(game, 1) / TOTAL_HP) * 100}%` }} /></div>
              <p className="small">{game.kills[1] >= KILL_LIMIT ? "Out of kills: attacks stop at 1 HP" : `Kills left: ${KILL_LIMIT - game.kills[1]} of ${KILL_LIMIT}`}</p>
            </div>
            <div>
              <h3>Army · {alive(game, 1)} left</h3>
              <ul className="army foe">
                {Array.from({ length: UNITS }).map((_, i) => {
                  const u = game.units[1][i];
                  const k = game.deadKing[`1-${i}`];
                  return (
                    <li key={i} className={u.hp <= 0 ? "dead" : ""}>
                      <span className="nm">{nameOf(u, i)}{u.hp <= 0 && <small>{k ? "was the King" : "not the King"}</small>}{isRooted(game, 1, i) && u.hp > 0 && <small>snared</small>}{u.weak && u.hp > 0 && <small>venom</small>}</span>
                      <i className="hpbar"><b style={{ width: `${(u.hp / MAX_HP[u.kind]) * 100}%` }} /></i>
                      <em>{u.hp}/{MAX_HP[u.kind]}</em>
                    </li>
                  );
                })}
              </ul>
            </div>
            <div>
              <h3>Traps</h3>
              <p className="small">{TRAPS - game.trapUsed[1].filter(Boolean).length} of {TRAPS} still hidden. Their King is hidden too: a kill reveals only “King or not”, a sprung trap only that trap.</p>
            </div>
          </aside>
        )}

        <section className="stage">
          {playing ? (
            <div className="statusbar">
              <div className="turncount">
                turns: you {game.turnsUsed[0]}/{TURN_LIMIT} · enemy {game.turnsUsed[1]}/{TURN_LIMIT}
                <br />
                <span className={"ringnote" + (ringIn !== null && ringIn <= 4 ? " soon" : "")}>
                  storm {level}/2{ringIn === null ? " (at its widest)" : ` · next surge in ${ringIn} turns`}
                </span>
              </div>
              <div className={"whoturn " + (result ? "" : game.turn === 0 ? "mine" : "foe")}>
                {result ? "game over" : game.turn === 1 ? "enemy's move" : queued ? "move queued" : "your move"}
              </div>
            </div>
          ) : (
            <div className="statusbar setup">
              <div>
                <b>{picks.length < SPECIALS ? `Step 1: pick ${SPECIALS} special units` : "Step 2: hide your 3 traps"}</b>
                <div className="turncount">{picks.length < SPECIALS ? "Your other six units will be Pawns. Choose in the panel." : `Pick a trap, then click a tile in the middle band. Rows ${TRAP_ROWS[0] + 1} to ${TRAP_ROWS[1] + 1} only. The enemy never sees where.`}</div>
              </div>
            </div>
          )}

          <div key={shake} className={"board" + (shake && playing ? " shake" : "")} style={{ ["--n" as string]: BOARD }}>
            {Array.from({ length: BOARD * BOARD }).map((_, i) => {
              const x = i % BOARD, y = Math.floor(i / BOARD);
              const { cls, kids } = tile(x, y);
              return (
                <button key={i} className={cls.join(" ")} onClick={() => onTile({ x, y })} aria-label={`tile ${x},${y}`}>
                  {kids}
                </button>
              );
            })}
            {playing && busyText && !result && (
              <div className="toast"><span className="spin" />{busyText}</div>
            )}
            {playing && aheadBy > 0 && !busyText && !result && (
              <div className="chip">
                <span className="spin small" />
                {game.pending ? "Kill: the King check runs once the chain catches up." : aheadBy >= MAX_AHEAD ? "Waiting for the chain to catch up." : `${aheadBy} ${aheadBy === 1 ? "move" : "moves"} on the way to the chain`}
              </div>
            )}
            {playing && queued && !result && (
              <div className="chip">
                <span className="spin small" />Move queued. It sends when theirs confirms.
                <button className="btn ghost" onClick={() => setQueued(null)}>Cancel</button>
              </div>
            )}
            {screen === "waiting" && session && (
              <div className="busy">
                <span className="spin big" />
                <p className="big">Game #{session.gameId} is open. Waiting for an opponent…</p>
                <p className="small">Send them this id, or this link. They need their own wallet with a little Sepolia ETH.</p>
                <code className="sharebox">{`${window.location.origin}${window.location.pathname}?view=online&game=${session.gameId}`}</code>
                <button className="btn ghost" onClick={() => void navigator.clipboard?.writeText(`${window.location.origin}${window.location.pathname}?view=online&game=${session.gameId}`)}>Copy link</button>
                <button className="btn ghost" onClick={() => window.open(`${window.location.origin}${window.location.pathname}?view=online&game=${session.gameId}&acct=${chain.acct === "2" ? "1" : "2"}`, "_blank")}>Open as the other player (same browser)</button>
                <button className={"btn ghost" + (cancelling ? " loading" : "")} disabled={cancelling} onClick={() => void cancelGame()}>
                  {cancelling ? <><span className="spin small" />Cancelling…</> : "Cancel game"}
                </button>
                <button className="linkbtn" disabled={cancelling} onClick={leaveWaiting}>Back to the lobby</button>
              </div>
            )}
            {online && playing && !result && game.turn === 1 && !busyText && !confirming && !aheadBy && (
              <div className="chip"><span className="spin small" />Waiting for the other player…</div>
            )}
            {screen === "locking" && (
              <div className="busy">
                <span className="spin big" />
                <p className="big">{lockStep}</p>
                <p className="small">Your traps are encrypted before they leave your browser. Not even the contract can read them.</p>
              </div>
            )}
            {result && (
              <div className="busy result">
                <h2>{result.winner === null ? "Draw" : youWon ? "Victory" : "Defeat"}</h2>
                <p className="big">
                  {result.reason === "king"
                    ? youWon ? "You killed the enemy King." : "Your King fell."
                    : result.reason === "concede"
                      ? youWon ? "The other player gave up." : "You gave up."
                      : `${result.reason === "kills" ? "Both sides are out of kills" : "Turn limit reached"} · HP ${totalHp(game, 0)} vs ${totalHp(game, 1)}`}
                </p>
                {kings && result.reason !== "cancel" && (
                  <p className="small">
                    Kings revealed: yours was the {nameOf(game.units[0][kings[0]], kings[0])}, theirs was the {nameOf(game.units[1][kings[1]], kings[1])}.
                  </p>
                )}
                <button className="btn" onClick={backToSetup}>Play again</button>
              </div>
            )}
          </div>
          {playing && !queued && !busyText && !result && (confirming || (unconfirmed && game.turn === 0)) && (
            <ThinkRing note={confirming ? undefined : "You can queue your reply."} />
          )}

          {playing && springs.length > 0 && (
            <div className="springbar">
              {springs.map((s) => (
                <button key={s.trap + "-" + s.victim} className="btn spring" onClick={() => void mySpring(s.trap, s.victim)}>
                  <TrapIcon kind={s.trap} /> Spring your {TRAP_NAMES[s.trap]} on the enemy {nameOf(game.units[1][s.victim], s.victim)}
                </button>
              ))}
              <span className="small">The enemy stepped on a trap of yours. Spring it now, because he can walk away next turn.</span>
            </div>
          )}

          {playing && canBluff && !result && (
            <div className="springbar">
              <button className="btn ghost" aria-pressed={bluffing} onClick={() => setBluffing((b) => !b)}>{bluffing ? "Cancel bluff" : "Bluff check"}</button>
              {bluffing && <span className="small">Tap any enemy unit. They see a trap check that comes up empty. It uses your one check this turn and costs a little gas.</span>}
            </div>
          )}

          {err && <p className="errline" role="alert">{err} <button className="linkbtn" onClick={() => setErr(null)}>dismiss</button></p>}
          {skippable && <p className="errline">The other player has run out of time. <button className="btn" onClick={() => void skipIdle()}>Skip their turn</button></p>}
          <p className="hint">
            {screen !== "play"
              ? "Selected trap is highlighted in the panel. Click a tile in the highlighted band to place it, click another tile to move it."
              : sel === null
                ? "Click one of your units to see where it can go."
                : "Tap a white dot to move there. Tap a red enemy to strike it. If the strike finishes it, your unit takes the square."}
          </p>
        </section>

        <aside className="panel">
          {screen !== "play" ? (
            <>
              {saved && <button className={"btn ghost" + busyBtn("resume")} disabled={screen !== "setup"} onClick={() => void resumeOnline()}>{label("resume", `Resume game #${saved.gameId}`, "Resuming…")}</button>}
              <h3>Your special units</h3>
              <p className="small">Choose {SPECIALS}. Everything else you field is a Pawn.</p>
              <div className="draft">
                {SPECIAL_KINDS.map((k) => {
                  const on = picks.includes(k);
                  const full = picks.length >= SPECIALS && !on;
                  return (
                    <button key={k} className={"draftcard" + (on ? " on" : "")} disabled={full || screen !== "setup"} aria-pressed={on}
                      onClick={() => setPicks((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]))}>
                      <span className="dtok"><Token type={k} side="mine" /></span>
                      <span className="dtxt"><b>{TYPE_NAMES[k]}</b><i>{MAX_HP[k]} HP · {ATK[k]} dmg</i></span>
                    </button>
                  );
                })}
              </div>
              {online && peeked && <p className="small">Game #{joinId}: the creator picked {peeked.map((k) => TYPE_NAMES[k]).join(" and ")}.</p>}
              <h3>Your traps</h3>
              <ul className="traplist">
                {Array.from({ length: TRAPS }).map((_, i) => (
                  <li key={i} className={selTrap === i ? "on" : ""} onClick={() => setSelTrap(i)}>
                    <TrapIcon kind={i} />
                    <div>
                      <b>{TRAP_NAMES[i]}</b> <em>{placed[i] ? `row ${placed[i]!.y + 1}, col ${placed[i]!.x + 1}` : "not placed"}</em>
                      <div className="small">{TRAP_INFO[i]}</div>
                    </div>
                  </li>
                ))}
              </ul>
              <button className="btn ghost" disabled={screen !== "setup"} onClick={randomise}>Place randomly</button>
              {online ? (
                <>
                  {!wallet ? (
                    <>
                      <div>
                        <h3>Wallet</h3>
                        <p className="small">Connect once to get your game account. MetaMask asks you to sign a message, not a transaction. You then stay signed in here for 48 hours after your last visit.</p>
                      </div>
                      <button className="btn" disabled={!!netBusy} onClick={() => void connectMetaMask()}>{netBusy ?? "Connect wallet"}</button>
                      <button className="linkbtn" disabled={!!netBusy} onClick={() => void connectWallet()}>Play without MetaMask</button>
                    </>
                  ) : (
                    <>
                      <div>
                        <h3>Signed in</h3>
                        <p className="small">
                          {chain.externalAddress ? `MetaMask ${chain.externalAddress.slice(0, 6)}…${chain.externalAddress.slice(-4)}` : "No MetaMask (guest)"}
                          {chain.owner ? ` · account ${chain.index} ` : " · guest account "}({wallet.slice(0, 6)}…{wallet.slice(-4)}). Manage it from the wallet menu at the top.
                        </p>
                      </div>
                      {invited && !wantCreate ? (
                        <>
                          <p className="small">You were invited to game #{joinId}.</p>
                          <button className={"btn" + busyBtn("join")} disabled={!allPlaced || !joinId || screen !== "setup"} onClick={() => void startOnline("join")}>
                            {label("join", `Join game #${joinId}`, "Joining…")}
                          </button>
                          <button className="linkbtn" onClick={() => setWantCreate(true)}>Create my own game instead</button>
                        </>
                      ) : (
                        <>
                          <button className={"btn" + busyBtn("create")} disabled={!allPlaced || screen !== "setup"} onClick={() => void startOnline("create")}>
                            {label("create", "Create a game", "Creating…")}
                          </button>
                          <div className="joinrow">
                            <input className="idbox" inputMode="numeric" placeholder="Game id" value={joinId} onChange={(e) => setJoinId(e.target.value.replace(/\D/g, ""))} aria-label="Game id" />
                            <button className={"btn ghost" + busyBtn("join")} disabled={!allPlaced || !joinId || screen !== "setup"} onClick={() => void startOnline("join")}>{label("join", "Join", "Joining…")}</button>
                          </div>
                        </>
                      )}
                      {!allPlaced && <p className="small">Before you can create or join: pick {SPECIALS} special units and place all {TRAPS} traps.</p>}
                      {err && <p className="errline" role="alert">{err}</p>}
                    </>
                  )}
                </>
              ) : (
                <button className="btn" disabled={!allPlaced || screen === "locking"} onClick={() => void lockIn()}>
                  Lock in and start
                </button>
              )}
              <p className="small">
                A trap only works when an enemy unit ends a move on it, and you spring it on your own turn. Traps can share a tile. After it springs, the trap is revealed to everyone.
              </p>
            </>
          ) : (
            <>
              <div className="colhead">
                <div className="who"><h2>You</h2><span>{totalHp(game, 0)} HP</span></div>
                <div className="hpline"><b style={{ width: `${(totalHp(game, 0) / TOTAL_HP) * 100}%` }} /></div>
              <p className="small">{game.kills[0] >= KILL_LIMIT ? "Out of kills: attacks stop at 1 HP" : `Kills left: ${KILL_LIMIT - game.kills[0]} of ${KILL_LIMIT}`}</p>
              </div>
              <div className="kingnote">
                <Crown /><span>Your King is the <b>{nameOf(game.units[0][myKing], myKing)}</b>. Only you can see this. Lose it and you lose.</span>
              </div>

              <h3>Your army</h3>
              <ul className="army">
                {Array.from({ length: UNITS }).map((_, i) => {
                  const u = game.units[0][i];
                  return (
                    <li key={i} className={(u.hp <= 0 ? "dead " : "") + (sel === i ? "on" : "")} onClick={() => u.hp > 0 && myTurn && setSel(i)}>
                      <span className="nm">{nameOf(u, i)}{i === myKing && <small>King</small>}{isRooted(game, 0, i) && u.hp > 0 && <small>snared</small>}{u.weak && u.hp > 0 && <small>venom</small>}</span>
                      <i className="hpbar"><b style={{ width: `${(u.hp / MAX_HP[u.kind]) * 100}%` }} /></i>
                      <em>{u.hp}/{MAX_HP[u.kind]}</em>
                    </li>
                  );
                })}
              </ul>

              <h3>Your traps</h3>
              <ul className="traplist compact">
                {Array.from({ length: TRAPS }).map((_, i) => (
                  <li key={i} className={game.trapUsed[0][i] ? "spent" : ""}>
                    <TrapIcon kind={i} used={game.trapUsed[0][i]} />
                    <span><b>{TRAP_NAMES[i]}</b> row {game.traps[0][i].y + 1}, col {game.traps[0][i].x + 1}{game.trapUsed[0][i] ? <small> · spent</small> : null}</span>
                  </li>
                ))}
              </ul>

              {sel !== null && (
                <p className="small">
                  {TYPE_NAMES[game.units[0][sel].kind]}: moves and strikes the same way. Deals {attackOf(game.units[0][sel].kind, game.units[0][sel].weak)} damage.{" "}
                  {["Jumps in an L.", "Slides up to 3, straight.", "Slides up to 3, diagonal.", "Slides up to 2, any direction.", "One step, any direction. Tough.", "One step, any direction."][game.units[0][sel].kind]}
                </p>
              )}
              <p className="small">The storm hurts units on tinted tiles by 1 HP at each surge (never below 1). It never blocks a tile, so leave the edges before it surges.</p>
                            <button className="btn ghost" disabled={!myTurn} onClick={() => void myPass()}>Pass this turn</button>
              {online && !result ? (
                <button className="btn ghost" onClick={() => void concedeOnline()}>Give up</button>
              ) : (
                <button className="btn ghost" onClick={backToSetup}>{online ? "Back to lobby" : "New game"}</button>
              )}
            </>
          )}
        </aside>
      </main>
    </div>
  );
}