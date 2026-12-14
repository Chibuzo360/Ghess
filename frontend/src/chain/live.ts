// The fast lane. Moves and passes go straight from browser to browser over WebRTC (PeerJS), so the other player sees
// them at once. They are only hints: the chain stays the truth, every move is still sent to the contract, and the
// board follows the chain as soon as it catches up. Each message is signed with the in-game key, so a stranger who
// guesses the peer id cannot inject moves. If the link never opens, the game simply runs on the chain alone.
import Peer, { type DataConnection, type PeerOptions } from "peerjs";
import { verifyMessage } from "ethers";

export type LiveMsg =
  | { t: "act"; n: number; unit: number; x: number; y: number; target: number | null }
  | { t: "pass"; n: number }
  | { t: "check"; n: number } // "I am checking a trap": show it on his screen at once
  | { t: "undo"; n: number } // "that one failed": drop it
  | { t: "fast"; n: number }; // my Fast play switch: 1 = on, 0 = off
export type LiveStatus = "connecting" | "live" | "off";

/** The exact text that is signed. Built field by field so key order can never differ between the two sides. */
export const livePayload = (gameId: string, m: LiveMsg): string =>
  m.t === "act"
    ? ["ghess", gameId, "act", m.n, m.unit, m.x, m.y, m.target ?? "-"].join("|")
    : ["ghess", gameId, m.t, m.n].join("|");

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/** Returns the message if it is well formed, otherwise null. */
export function parseLiveMsg(raw: any): LiveMsg | null {
  if (!raw || typeof raw !== "object") return null;
  if ((raw.t === "pass" || raw.t === "check" || raw.t === "undo" || raw.t === "fast") && isInt(raw.n, 0, 999)) return { t: raw.t, n: raw.n };
  if (raw.t === "act" && isInt(raw.n, 0, 999) && isInt(raw.unit, 0, 7) && isInt(raw.x, 0, 7) && isInt(raw.y, 0, 7) && (raw.target === null || isInt(raw.target, 0, 7))) {
    return { t: "act", n: raw.n, unit: raw.unit, x: raw.x, y: raw.y, target: raw.target };
  }
  return null;
}

export interface LiveOptions {
  gameId: string;
  seat: 0 | 1;
  arena: string; // contract address, part of the peer id so two deployments never collide
  opponent: string; // the other player's in-game address, the only signer we accept
  sign: (text: string) => Promise<string>;
  onMsg: (m: LiveMsg) => void;
  onStatus: (s: LiveStatus) => void;
}

export class Live {
  status: LiveStatus = "connecting";
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private stopped = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private fails = 0;

  constructor(private o: LiveOptions) {}

  get gameId() {
    return this.o.gameId;
  }

  private pid(seat: number) {
    return `ghess-${this.o.arena.slice(2, 10).toLowerCase()}-g${this.o.gameId}-s${seat}`;
  }
  private set(s: LiveStatus) {
    if (this.status !== s) {
      this.status = s;
      this.o.onStatus(s);
    }
  }
  private later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(t);
  }

  start() {
    this.open();
  }

  private open() {
    if (this.stopped) return;
    const env = import.meta.env as Record<string, string | undefined>;
    const opts: PeerOptions = env.VITE_PEER_HOST
      ? { host: env.VITE_PEER_HOST, port: Number(env.VITE_PEER_PORT || 9000), path: "/", secure: false }
      : {};
    let peer: Peer;
    try {
      peer = new Peer(this.pid(this.o.seat), opts);
    } catch {
      this.set("off");
      return;
    }
    this.peer = peer;
    peer.on("open", () => {
      if (this.o.seat === 1) this.dial();
    });
    peer.on("connection", (c) => this.adopt(c));
    peer.on("error", (e: any) => {
      if (e?.type === "peer-unavailable") {
        // the other side is not there yet
        if (this.o.seat === 1) this.later(() => this.dial(), 3000);
        return;
      }
      this.reopen();
    });
    peer.on("disconnected", () => this.reopen());
  }

  private reopen() {
    if (this.stopped) return;
    this.fails++;
    if (this.fails >= 2 && this.status !== "live") this.set("off");
    this.peer?.destroy();
    this.peer = null;
    this.later(() => this.open(), Math.min(4000 * this.fails, 15000));
  }

  private dial() {
    if (this.stopped || !this.peer || this.peer.destroyed || this.conn?.open) return;
    this.adopt(this.peer.connect(this.pid(0), { reliable: true }));
  }

  private adopt(c: DataConnection) {
    c.on("open", () => {
      if (this.conn && this.conn !== c && this.conn.open) this.conn.close();
      this.conn = c;
      this.fails = 0;
      this.set("live");
    });
    c.on("data", (d) => void this.recv(d));
    const lost = () => {
      if (this.conn === c) {
        this.conn = null;
        this.set("connecting");
        if (this.o.seat === 1) this.later(() => this.dial(), 2000);
      }
    };
    c.on("close", lost);
    c.on("error", lost);
  }

  async send(m: LiveMsg) {
    if (!this.conn?.open) return;
    try {
      const sig = await this.o.sign(livePayload(this.o.gameId, m));
      if (this.conn?.open) this.conn.send({ m, sig });
    } catch {
      /* the chain still gets the move */
    }
  }

  private async recv(d: any) {
    const m = parseLiveMsg(d?.m);
    if (!m || typeof d?.sig !== "string") return;
    try {
      const who = verifyMessage(livePayload(this.o.gameId, m), d.sig);
      if (who.toLowerCase() !== this.o.opponent.toLowerCase()) return;
    } catch {
      return;
    }
    this.o.onMsg(m);
  }

  stop() {
    this.stopped = true;
    this.timers.forEach(clearTimeout);
    this.timers.clear();
    try { this.conn?.close(); } catch { /* ignore */ }
    try { this.peer?.destroy(); } catch { /* ignore */ }
    this.conn = null;
    this.peer = null;
  }
}