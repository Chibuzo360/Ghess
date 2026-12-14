// Talks to GhessArena on Sepolia: wallet, Zama relayer (encrypt, decrypt) and the game calls.
// Everything the UI needs comes back as the same State type the practice mode uses, always from MY point of view:
// I am player 0 at the bottom. If I am player 1 on chain, the board is flipped top to bottom.
import {
  BrowserProvider, Contract, JsonRpcProvider, Signature, Wallet,
  formatEther, hexlify, keccak256, parseEther, solidityPackedKeccak256, toUtf8Bytes, verifyMessage,
} from "ethers";
import { initSDK, createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/web";
import abi from "./abi.json";
import { ARENA_ADDRESS, CHAIN_HEX, CHAIN_ID, DEPLOY_BLOCK, RPC_URLS } from "./config";
import { MAX, PAWN, TRAPS, UNITS, type Player, type Pt, type Scar, type State, type Unit } from "../rules";

import type { Logged } from "./fast";
export const NO_TARGET = 255;
export const PHASE = { Open: 0, Seeding: 1, Playing: 2, Resolving: 3, Finished: 4 } as const;

export interface Session {
  gameId: string;
  me: 0 | 1; // my seat on chain
  fromBlock: number;
  king: number | null; // my secret King, once decrypted
  traps: Pt[] | null; // my traps in display coordinates, once decrypted
  account?: string; // the in-game account this session belongs to
}

export interface Snapshot {
  state: State;
  log?: [Logged[], Logged[]]; // every turn so far, by local seat. Only read for Fast play
  phase: number;
  me: 0 | 1;
  opponent: string;
  deadline: number;
  chainTime: number; // timestamp of the block this was read from. The contract's clock, not the PC's
  pending: null | { kind: "king" | "trap"; victimIsMine: boolean; unit: number; mine: boolean };
}

type Step = (text: string) => void;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Encryption freezes the page while it runs, so let the browser draw the loading state first. */
const letBrowserPaint = () => sleep(60);
const TX_TIMEOUT = 90_000;
/** A request that never answers must become an error, or everything queued behind it waits for ever. */
const within = <T,>(ms: number, what: string, p: Promise<T>): Promise<T> =>
  new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`${what} did not answer in ${ms / 1000}s`)), ms);
    p.then(ok, fail).finally(() => clearTimeout(t));
  });
const SAVE = "ghess.session";
/** Each in-game account keeps its own saved game, so two tabs in one browser do not overwrite each other. */
export const acctFromUrl = () => new URLSearchParams(window.location.search).get("acct") || "1";
// game numbers start again on every new contract, so a save only counts for the contract it was made on
const saveKey = (account: string) => `${SAVE}.${ARENA_ADDRESS.toLowerCase()}.${account.toLowerCase()}`;

export function loadSession(account: string): Session | null {
  try {
    const raw = window.localStorage.getItem(saveKey(account));
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}
export function saveSession(s: Session | null, account: string) {
  try {
    if (s) window.localStorage.setItem(saveKey(account), JSON.stringify({ ...s, account }));
    else window.localStorage.removeItem(saveKey(account));
  } catch {
    /* storage can be blocked */
  }
}

/**
 * The message a MetaMask wallet signs once to create its in-game accounts. NEVER change a character of it:
 * every account key is derived from the signature, so a new message means new, empty accounts.
 */
const UNLOCK_MESSAGE =
  "Ghess: unlock my in-game accounts.\n\n" +
  "This is not a transaction and costs nothing.\n" +
  "Anyone holding this signature controls those accounts, so sign it only on Ghess.\n" +
  "They are for Sepolia test ETH only.";
const BURNER = "ghess.burner.";
const seedKey = (owner: string) => `ghess.seed.${owner.toLowerCase()}`;
const countKey = (owner: string) => `ghess.count.${owner.toLowerCase()}`;
/** Who is signed in on this browser. `owner` is empty for a guest, whose key never expires (it could not be rebuilt). */
function readLogin(): { owner: string; until: number } | null {
  try {
    return JSON.parse(window.localStorage.getItem(LOGIN) ?? "null");
  } catch {
    return null;
  }
}
const MIN_ACCOUNTS = 1; // a new player gets one; "Add account" makes more
const LOGIN = "ghess.login";
const STAY_SIGNED_IN = 48 * 60 * 60 * 1000; // counted from the last time the game was open
const SCAN_ACCOUNTS = 8; // on a new browser, look this far for accounts that were already used

export interface Funds { address: string; balance: bigint }
export interface Account extends Funds { index: number }
export interface OldKey extends Funds { name: string }

/** A trap tile the contract understands: y * 8 + x, sent minus 16 because the contract repairs it into rows 2..5. */
const tileInput = (absY: number, x: number) => absY * 8 + x - 16;

const retry = async <T,>(label: string, fn: () => Promise<T>, tries = 4): Promise<T> => {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw new Error(`${label}: ${last?.shortMessage ?? last?.message ?? last}`);
};

/**
 * An in-game account is a small wallet that signs every move itself, so there are no pop-ups. With MetaMask, the
 * accounts are derived from one signature of that wallet (same wallet, same accounts, on any browser). Without it,
 * a guest key is made and kept in this browser only. For Sepolia test ETH only.
 */
export class Chain {
  private provider!: JsonRpcProvider;
  private wallet!: Wallet;
  private arena!: Contract;
  private fhe: any;
  private queue: Promise<unknown> = Promise.resolve();
  private seenBlock = 0; // newest block this tab has seen: a node that is behind it would show the past
  address = "";
  externalAddress = ""; // the MetaMask account used for top-ups, once connected
  owner = ""; // the MetaMask wallet the in-game accounts belong to. Empty for a guest
  private seed = "";

  constructor(readonly acct = "1") {}

  get connected() {
    return !!this.address;
  }

  get index() {
    return Math.max(1, Math.floor(Number(this.acct)) || 1);
  }
  private keyFor(index: number): string {
    return solidityPackedKeccak256(["bytes32", "uint32"], [this.seed, index]);
  }

  /** Connects MetaMask (account list and network only, no transaction). Then call unlock() and init(). */
  async connectExternal(): Promise<string> {
    const eth1193 = (window as any).ethereum;
    if (!eth1193) throw new Error("No MetaMask found. Install it, or choose to play without it.");
    const accs = (await eth1193.request({ method: "eth_requestAccounts" })) as string[];
    try {
      await eth1193.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
    } catch (e: any) {
      if (e?.code === 4902) {
        await eth1193.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: CHAIN_HEX, chainName: "Sepolia", nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 }, rpcUrls: [RPC_URLS[0]] }],
        });
      } else throw e;
    }
    this.externalAddress = accs[0];
    return this.externalAddress;
  }

  /** Turns the connected wallet into its in-game accounts. Asks for one signature the first time in a browser. */
  async unlock(): Promise<void> {
    const owner = this.externalAddress;
    let seed = window.localStorage.getItem(seedKey(owner));
    if (!seed) {
      const sig: string = await (window as any).ethereum.request({ method: "personal_sign", params: [hexlify(toUtf8Bytes(UNLOCK_MESSAGE)), owner] });
      if (verifyMessage(UNLOCK_MESSAGE, sig).toLowerCase() !== owner.toLowerCase()) throw new Error("This wallet type cannot create in-game accounts. Use a normal MetaMask account.");
      seed = keccak256(Signature.from(sig).serialized);
      window.localStorage.setItem(seedKey(owner), seed);
    }
    this.seed = seed;
    this.owner = owner;
  }

  /**
   * Signs the player back in from this browser alone, without touching MetaMask. False if nobody is signed in, or the
   * 48 hours ran out (the secret is then erased, and connecting the same wallet rebuilds the same accounts).
   */
  restore(): boolean {
    const login = readLogin();
    if (!login) return false;
    if (!login.owner) return true; // guest
    const seed = window.localStorage.getItem(seedKey(login.owner));
    if (!seed || Date.now() > login.until) {
      window.localStorage.removeItem(LOGIN);
      window.localStorage.removeItem(seedKey(login.owner));
      return false;
    }
    this.seed = seed;
    this.owner = this.externalAddress = login.owner;
    return true;
  }
  private remember() {
    window.localStorage.setItem(LOGIN, JSON.stringify({ owner: this.owner, until: Date.now() + STAY_SIGNED_IN }));
  }
  /** Keeps an open game signed in. Does nothing if the player disconnected in another tab. */
  touch() {
    if (readLogin()?.owner === this.owner) this.remember();
  }
  async disconnect(): Promise<void> {
    window.localStorage.removeItem(LOGIN);
    if (this.owner) window.localStorage.removeItem(seedKey(this.owner));
    // so that the next Connect asks which wallet again; not every wallet supports this
    await (window as any).ethereum?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
  }

  private loadOrCreateWallet(): Wallet {
    if (this.owner) return new Wallet(this.keyFor(this.index));
    try {
      const k = window.localStorage.getItem(BURNER + this.acct);
      if (k) return new Wallet(k);
      const w = Wallet.createRandom();
      window.localStorage.setItem(BURNER + this.acct, w.privateKey);
      return new Wallet(w.privateKey);
    } catch {
      throw new Error("This browser blocks local storage, so the in-game account cannot be kept. Allow site data for this page.");
    }
  }

  // ------------------------------------------------------------------ the wallet's accounts
  private count(): number {
    return Math.max(MIN_ACCOUNTS, this.index, Number(window.localStorage.getItem(countKey(this.owner))) || 0);
  }
  private setCount(n: number) {
    window.localStorage.setItem(countKey(this.owner), String(n));
  }
  addAccount() {
    this.setCount(this.count() + 1);
  }
  /** A fresh browser does not know how many accounts were made: keep every one that has ever been funded or used. */
  private async findUsedAccounts() {
    if (!this.owner || window.localStorage.getItem(countKey(this.owner))) return;
    const used = await Promise.all(
      Array.from({ length: SCAN_ACCOUNTS }, async (_, i) => {
        const address = new Wallet(this.keyFor(i + 1)).address;
        const [bal, sent] = await Promise.all([this.provider.getBalance(address), this.provider.getTransactionCount(address)]);
        return bal > 0n || sent > 0 ? i + 1 : 0;
      }),
    );
    this.setCount(Math.max(MIN_ACCOUNTS, ...used));
  }
  async accounts(): Promise<Account[]> {
    if (!this.owner) return [];
    return Promise.all(
      Array.from({ length: this.count() }, async (_, i) => {
        const address = new Wallet(this.keyFor(i + 1)).address;
        return { index: i + 1, address, balance: await this.provider.getBalance(address) };
      }),
    );
  }

  /** Keys saved by earlier builds (and guest keys) that still hold ETH. Nothing here is ever deleted. */
  async oldKeys(): Promise<OldKey[]> {
    const names = Object.keys(window.localStorage).filter((k) => k.startsWith(BURNER));
    const found = await Promise.all(
      names.map(async (name) => {
        try {
          const address = new Wallet(window.localStorage.getItem(name)!).address;
          return { name, address, balance: await this.provider.getBalance(address) };
        } catch {
          return null;
        }
      }),
    );
    return found.filter((k): k is OldKey => !!k && k.balance > parseEther("0.0001") && k.address !== this.address);
  }
  /** Moves an old key's ETH to your MetaMask (or into the current in-game account if none is connected). */
  async recoverOld(name: string): Promise<string> {
    const key = window.localStorage.getItem(name);
    if (!key) throw new Error("That key is no longer in this browser.");
    return this.sendAll(new Wallet(key, this.provider), this.externalAddress || this.address);
  }
  exportKey(): string {
    return this.wallet.privateKey;
  }
  /** Signs a short text with the in-game key (used to authenticate the live link). */
  signText(text: string): Promise<string> {
    return this.wallet.signMessage(text);
  }

  /** Sends are one at a time so two transactions never fight over the same nonce. */
  private send<T>(fn: () => Promise<T>): Promise<T> {
    const task = async () => {
      const out = await fn();
      const mined = (out as any)?.blockNumber;
      if (typeof mined === "number") this.seenBlock = Math.max(this.seenBlock, mined);
      return out;
    };
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  private async pickRpc(): Promise<JsonRpcProvider> {
    let last: any;
    for (const url of RPC_URLS) {
      try {
        const p = new JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true });
        await Promise.race([p.getBlockNumber(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 6000))]);
        this.rpcUrl = url;
        return p;
      } catch (e) {
        last = e;
      }
    }
    throw new Error("No Sepolia RPC answered (" + (last?.message ?? last) + "). Check your connection and reload.");
  }
  private rpcUrl = "";

  /** Opens the in-game account and loads the Zama encryption keys. Safe to call again after a failure. */
  async init(onStep?: Step): Promise<string> {
    onStep?.("Finding a Sepolia node…");
    const provider = await this.pickRpc();
    this.wallet = this.loadOrCreateWallet().connect(provider) as Wallet;
    this.provider = provider;
    await this.findUsedAccounts().catch(() => {}); // a busy node must not block the login
    this.address = this.wallet.address;
    this.arena = new Contract(ARENA_ADDRESS, abi as any, this.wallet);
    if (!this.fhe) {
      onStep?.("Loading the encryption keys…");
      await retry("Zama encryption service", async () => {
        await initSDK();
        this.fhe = await createInstance({ ...SepoliaConfig, network: this.rpcUrl });
      });
    }
    this.remember();
    return this.address;
  }

  async balance(): Promise<bigint> {
    return this.provider.getBalance(this.address);
  }

  /** Opens the wallet so the player picks which account pays, then confirms one transfer into the in-game account. */
  async topUp(eth: string): Promise<void> {
    const eth1193 = (window as any).ethereum;
    if (!eth1193) throw new Error("No wallet found. Install MetaMask, or send Sepolia ETH to the in-game address from anywhere.");
    try {
      await eth1193.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }); // the account chooser
    } catch (e: any) {
      if (e?.code === 4001) throw new Error("Funding cancelled in the wallet.");
      /* a wallet without a chooser: use its current account */
    }
    await eth1193.request({ method: "eth_requestAccounts" });
    try {
      await eth1193.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
    } catch (e: any) {
      if (e?.code === 4902) {
        await eth1193.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: CHAIN_HEX, chainName: "Sepolia", nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 }, rpcUrls: [RPC_URLS[0]] }],
        });
      } else throw e;
    }
    const signer = await new BrowserProvider(eth1193, CHAIN_ID).getSigner();
    if (!this.owner) this.externalAddress = await signer.getAddress(); // a guest withdraws back to whoever paid
    await (await signer.sendTransaction({ to: this.address, value: parseEther(eth) })).wait(1, TX_TIMEOUT);
  }

  /** Sends everything except the network fee to `to` (default: the MetaMask account used for top-ups). */
  async withdraw(to?: string): Promise<string> {
    let dest = to || this.externalAddress;
    const eth1193 = (window as any).ethereum;
    if (!dest && eth1193) {
      const accs = (await eth1193.request({ method: "eth_requestAccounts" })) as string[];
      dest = this.externalAddress = accs?.[0] ?? "";
    }
    if (!dest) throw new Error("Paste the address to send to, or connect MetaMask.");
    return this.sendAll(this.wallet, dest);
  }

  private sendAll(from: Wallet, to: string): Promise<string> {
    return this.send(async () => {
      const bal = await this.provider.getBalance(from.address);
      const fee = await this.provider.getFeeData();
      const price = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
      const cost = 21000n * price;
      if (bal <= cost) throw new Error("Not enough in that account to cover the network fee.");
      const tx = await from.sendTransaction({ to, value: bal - cost, gasLimit: 21000n, maxFeePerGas: price, maxPriorityFeePerGas: fee.maxPriorityFeePerGas ?? 0n });
      await tx.wait(1, TX_TIMEOUT);
      return formatEther(bal - cost);
    });
  }

  // ------------------------------------------------------------------ creating and joining
  private async encryptTraps(traps: Pt[], me: 0 | 1, onStep?: Step) {
    onStep?.("Encrypting your 3 traps in this browser…");
    await letBrowserPaint();
    const input = this.fhe.createEncryptedInput(ARENA_ADDRESS, this.address);
    for (const t of traps) input.add8(tileInput(me === 1 ? MAX - t.y : t.y, t.x));
    const enc = await input.encrypt();
    return { tiles: enc.handles.map((h: Uint8Array) => hexlify(h)), proof: hexlify(enc.inputProof) };
  }

  async create(traps: Pt[], picks: number[], onStep?: Step): Promise<Session> {
    const e = await this.encryptTraps(traps, 0, onStep);
    onStep?.("Creating the game…");
    const rc = await this.send(async () => (await this.arena.createGame(picks, e.tiles, e.proof)).wait(1, TX_TIMEOUT));
    const gameId = String((await this.arena.nextGameId()) - 1n);
    // the id is read after the fact; the event confirms it if another game was created in between
    for (const log of rc.logs) {
      try {
        const p = this.arena.interface.parseLog(log);
        if (p?.name === "GameCreated") return { gameId: String(p.args.gameId), me: 0, fromBlock: rc.blockNumber, king: null, traps };
      } catch {
        /* not ours */
      }
    }
    return { gameId, me: 0, fromBlock: rc.blockNumber, king: null, traps };
  }

  async join(gameId: string, picks: number[], traps: Pt[], onStep?: Step): Promise<Session> {
    const info = await this.arena.getInfo(BigInt(gameId));
    if (Number(info.phase) !== PHASE.Open) throw new Error("That game is not open. It may already have an opponent.");
    if (String(info.player0).toLowerCase() === this.address.toLowerCase()) throw new Error("That is your own game. Open the link in a different wallet.");
    const e = await this.encryptTraps(traps, 1, onStep);
    onStep?.("Joining the game…");
    const before = await this.provider.getBlockNumber();
    try {
      const rc = await this.send(async () => (await this.arena.join(BigInt(gameId), picks, e.tiles, e.proof)).wait(1, TX_TIMEOUT));
      return { gameId, me: 1, fromBlock: rc.blockNumber, king: null, traps };
    } catch (err) {
      // a public node can fail while reporting a transaction that did go through, so ask the chain before giving up
      onStep?.("The node stumbled. Checking whether you got in…");
      for (let i = 0; i < 10; i++) {
        const now = await this.arena.getInfo(BigInt(gameId)).catch(() => null);
        if (now && Number(now.phase) !== PHASE.Open) {
          if (String(now.player1).toLowerCase() !== this.address.toLowerCase()) break;
          return { gameId, me: 1, fromBlock: before, king: null, traps };
        }
        await sleep(4000);
      }
      throw err;
    }
  }

  /** What the game creator picked, so a joiner can counter-pick. Player 0 is the creator. */
  async peekPicks(gameId: string): Promise<number[]> {
    const k = await this.arena.getKinds(BigInt(gameId));
    const out: number[] = [];
    for (let i = 0; i < UNITS; i++) if (Number(k[i]) !== PAWN) out.push(Number(k[i]));
    return out;
  }

  /** Wait until an opponent has joined (host side). */
  async waitForOpponent(s: Session, signal: { stop: boolean }): Promise<void> {
    while (!signal.stop) {
      const info = await this.arena.getInfo(BigInt(s.gameId));
      if (Number(info.phase) === PHASE.Finished) throw new Error("That game was cancelled.");
      if (Number(info.phase) >= PHASE.Seeding) return;
      await sleep(4000);
    }
  }

  /** The first mover is a hidden coin. Anyone may reveal it; if both try, the second call just fails and is ignored. */
  async ensureStarted(s: Session, onStep?: Step): Promise<void> {
    const id = BigInt(s.gameId);
    for (let i = 0; i < 40; i++) {
      const info = await this.arena.getInfo(id);
      if (Number(info.phase) !== PHASE.Seeding) return;
      if (i === 0 || i % 6 === 0) {
        try {
          onStep?.("Flipping the first-move coin…");
          const h = await this.arena.getFirstMoverHandle(id);
          const r = await within<any>(60_000, "The Zama relayer", this.fhe.publicDecrypt([h]));
          await this.send(async () => (await this.arena.revealFirst(id, r.abiEncodedClearValues, r.decryptionProof)).wait(1, TX_TIMEOUT));
          return;
        } catch {
          /* the other player probably did it first */
        }
      }
      await sleep(3000);
    }
    throw new Error("The first-move coin never settled. Reload and try again.");
  }

  // ------------------------------------------------------------------ my secrets
  /** One wallet signature unlocks my King and my 3 trap tiles. Nobody else can ever decrypt them. */
  async readMySecrets(s: Session, onStep?: Step): Promise<Session> {
    if (s.king !== null && s.traps) return s;
    onStep?.("Unlocking your secret King…");
    await letBrowserPaint();
    const id = BigInt(s.gameId);
    const kingH: string = await this.arena.getKingHandle(id, s.me);
    const trapH: string[] = [...(await this.arena.getTrapHandles(id, s.me))];
    const handles = [kingH, ...trapH];
    const pairs = handles.map((handle) => ({ handle, contractAddress: ARENA_ADDRESS }));
    const kp = this.fhe.generateKeypair();
    const start = (await this.provider.getBlock("latest"))!.timestamp; // chain time: a wrong PC clock must not break this
    const days = 1;
    const eip = this.fhe.createEIP712(kp.publicKey, [ARENA_ADDRESS], start, days);
    const sig = await this.wallet.signTypedData(eip.domain, { UserDecryptRequestVerification: eip.types.UserDecryptRequestVerification }, eip.message);
    const out = await this.fhe.userDecrypt(pairs, kp.privateKey, kp.publicKey, sig.replace("0x", ""), [ARENA_ADDRESS], this.address, start, days);
    const get = (h: string): number => {
      const k = Object.keys(out).find((x) => x.toLowerCase() === h.toLowerCase());
      return Number(out[k as string]);
    };
    const king = get(kingH);
    const traps: Pt[] = trapH.map((h) => {
      const t = get(h); // absolute tile y * 8 + x
      const absY = Math.floor(t / 8);
      return { x: t % 8, y: s.me === 1 ? MAX - absY : absY };
    });
    return { ...s, king, traps: traps.slice(0, TRAPS) };
  }

  /** Both Kings, by seat (mine first). Only works once the game has finished: the contract opens them then. */
  async revealKings(s: Session): Promise<[number, number]> {
    const id = BigInt(s.gameId);
    const handles: string[] = [await this.arena.getKingHandle(id, s.me), await this.arena.getKingHandle(id, 1 - s.me)];
    const r = await within<any>(60_000, "The Zama relayer", this.fhe.publicDecrypt(handles));
    const get = (h: string) => Number(r.clearValues[Object.keys(r.clearValues).find((k) => k.toLowerCase() === h.toLowerCase()) as string]);
    return [get(handles[0]), get(handles[1])];
  }

  // ------------------------------------------------------------------ reading the game
  /** The whole game as it was in ONE block, never older than what we have already seen. */
  async snapshot(s: Session, withLog = false): Promise<Snapshot> {
    return retry("Reading the game", async () => {
      const block = await this.provider.getBlockNumber();
      if (block < this.seenBlock) throw new Error("the Sepolia node is behind");
      const [game, head] = await within(20_000, "The Sepolia node", Promise.all([this.readGame(s, block, withLog), this.provider.getBlock(block)]));
      if (!head) throw new Error("the Sepolia node is behind");
      const snap: Snapshot = { ...game, chainTime: head.timestamp };
      this.seenBlock = Math.max(this.seenBlock, block);
      return snap;
    });
  }

  private async readGame(s: Session, block: number, withLog: boolean): Promise<Omit<Snapshot, "chainTime">> {
    const at = { blockTag: block };
    const id = BigInt(s.gameId);
    const me = s.me;
    const fy = (y: number) => (me === 1 ? MAX - y : y);
    const from = s.fromBlock || DEPLOY_BLOCK || 0;
    const [info, u, st, pend, res, trapEv, killEv, kinds, kills] = await Promise.all([
      this.arena.getInfo(id, at),
      this.arena.getUnits(id, at),
      this.arena.getStatus(id, at),
      this.arena.getPending(id, at),
      this.arena.getResult(id, at),
      this.arena.queryFilter(this.arena.filters.TrapResult(id), from, block),
      this.arena.queryFilter(this.arena.filters.KillResolved(id), from, block),
      this.arena.getKinds(id, at),
      this.arena.getKills(id, at),
    ]);
    const seat = (g: number): Player => (g === me ? 0 : 1);
    const mk = (side: Player): Unit[] => {
      const g = side === 0 ? me : 1 - me;
      return Array.from({ length: UNITS }, (_, i) => {
        const idx = g * UNITS + i;
        return { x: Number(u.xs[idx]), y: fy(Number(u.ys[idx])), hp: Number(u.hps[idx]), rootedUntil: Number(st.rootedUntil[idx]), weak: Boolean(st.weak[idx]), kind: Number(kinds[idx]) };
      });
    };
    const used = (g: number) => Array.from({ length: TRAPS }, (_, i) => Boolean(st.trapUsed[g * TRAPS + i]));

    const scars: Scar[] = [];
    for (const e of trapEv as any[]) {
      if (e.args.hit) scars.push({ player: seat(Number(e.args.owner)), trap: Number(e.args.trap), x: Number(e.args.x), y: fy(Number(e.args.y)) });
    }
    const deadKing: Record<string, boolean> = {};
    for (const e of killEv as any[]) deadKing[`${seat(Number(e.args.victimPlayer))}-${Number(e.args.victimUnit)}`] = Boolean(e.args.wasKing);

    const phase = Number(info.phase);
    const turns = me === 0 ? [Number(info.turns0), Number(info.turns1)] : [Number(info.turns1), Number(info.turns0)];
    let over: State["over"] = null;
    if (res.finished) {
      const reason = Number(res.reason);
      const winner: Player | null = res.draw ? null : String(res.winner).toLowerCase() === this.address.toLowerCase() ? 0 : 1;
      over = { winner, reason: (["king", "limit", "concede", "kills", "cancel"] as const)[reason - 1] };
    }
    const state: State = {
      units: [mk(0), mk(1)],
      turn: seat(Number(info.turn)),
      turnsUsed: [turns[0], turns[1]],
      ringApplied: Number(info.ringLevel),
      sprung: Boolean(info.sprungThisTurn),
      king: [s.king ?? 0, -1],
      traps: [s.traps ?? [], []],
      trapUsed: [used(me), used(1 - me)],
      scars,
      kills: [Number(kills[me]), Number(kills[1 - me])],
      pending: null,
      over,
      last: null,
      deadKing,
    };
    const pending =
      phase === PHASE.Resolving
        ? {
            kind: (Number(pend.kind) === 1 ? "trap" : "king") as "king" | "trap",
            victimIsMine: Number(pend.victimPlayer) === me,
            unit: Number(pend.victimUnit),
            mine: Number(pend.actor) === me,
          }
        : null;
    const log = withLog ? await this.readLog(s, block) : undefined;
    return { state, log, phase, me, opponent: String(me === 0 ? info.player1 : info.player0), deadline: Number(info.deadline), pending };
  }

  private async readLog(s: Session, block: number): Promise<[Logged[], Logged[]]> {
    const id = BigInt(s.gameId);
    const from = s.fromBlock || DEPLOY_BLOCK || 0;
    const f = this.arena.filters;
    const events = (
      await Promise.all([f.Acted(id), f.Passed(id), f.TimedOut(id)].map((q) => this.arena.queryFilter(q, from, block)))
    ).flat() as any[];
    events.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    const log: [Logged[], Logged[]] = [[], []];
    for (const e of events) {
      const seat = Number(e.args.player) === s.me ? 0 : 1;
      const name = e.eventName;
      if (name === "Passed") log[seat].push({ kind: "pass" });
      else if (name === "TimedOut") log[seat].push({ kind: "timeout" });
      else {
        const target = Number(e.args.target);
        log[seat].push({
          kind: "act",
          unit: Number(e.args.unit),
          to: { x: Number(e.args.toX), y: this.absY(s.me, Number(e.args.toY)) },
          target: target === NO_TARGET ? null : target,
        });
      }
    }
    return log;
  }

  // ------------------------------------------------------------------ playing
  private absY = (me: 0 | 1, y: number) => (me === 1 ? MAX - y : y);

  /**
   * Simulates first, and only then tells the other player (`accepted`) and sends. A move the contract would refuse
   * therefore never reaches his screen.
   */
  private async play(method: string, args: unknown[], accepted?: () => void) {
    await this.send(async () => {
      const call = this.arena.getFunction(method);
      const gas: bigint = await retry("The contract refused it", () => within<bigint>(20_000, "The Sepolia node", call.estimateGas(...args)), 3);
      accepted?.();
      return (await call(...args, { gasLimit: (gas * 12n) / 10n })).wait(1, TX_TIMEOUT);
    });
  }

  async act(s: Session, unit: number, to: Pt, target: number | null, accepted?: () => void) {
    await this.play("act", [BigInt(s.gameId), unit, to.x, this.absY(s.me, to.y), target ?? NO_TARGET], accepted);
  }
  async pass(s: Session, accepted?: () => void) {
    await this.play("pass", [BigInt(s.gameId)], accepted);
  }
  async springTrap(s: Session, trap: number, victim: number, accepted?: () => void) {
    await this.play("springTrap", [BigInt(s.gameId), trap, victim], accepted);
  }
  /** Withdraws a game nobody has joined yet. */
  async cancelGame(s: Session) {
    await this.play("cancelGame", [BigInt(s.gameId)]);
  }
  async concede(s: Session) {
    await this.send(async () => (await this.arena.concede(BigInt(s.gameId))).wait(1, TX_TIMEOUT));
  }
  async claimTimeout(s: Session) {
    const id = BigInt(s.gameId);
    const turn = async () => { const i = await this.arena.getInfo(id); return `${i.phase}-${i.turn}-${i.turns0}-${i.turns1}`; };
    const before = await turn();
    try {
      await this.send(async () => (await this.arena.claimTimeout(id)).wait(1, TX_TIMEOUT));
    } catch (e) {
      if ((await turn()) === before) throw e; // it only counts as a failure if nothing moved on
    }
  }
  async endByLimit(s: Session) {
    const id = BigInt(s.gameId);
    if (Number((await this.arena.getInfo(id)).phase) !== PHASE.Playing) return; // already ended by the other player
    try {
      await this.send(async () => (await this.arena.endByLimit(id)).wait(1, TX_TIMEOUT));
    } catch (e) {
      if (Number((await this.arena.getInfo(id)).phase) === PHASE.Playing) throw e; // both players race to call it: the loser's revert is harmless
    }
  }

  /** If an answer is pending ("did the trap hit?" or "was it the King?"), fetch it from the network and submit it. */
  async settle(s: Session): Promise<boolean> {
    const id = BigInt(s.gameId);
    const info = await this.arena.getInfo(id);
    if (Number(info.phase) !== PHASE.Resolving) return false;
    const pend = await this.arena.getPending(id);
    let lastErr: unknown;
    for (let i = 0; i < 12; i++) {
      try {
        const r = await within<any>(60_000, "The Zama relayer", this.fhe.publicDecrypt([pend.bit]));
        await this.send(async () => (await this.arena.resolve(id, r.abiEncodedClearValues, r.decryptionProof)).wait(1, TX_TIMEOUT));
        return true;
      } catch (e) {
        lastErr = e;
        const again = await this.arena.getInfo(id);
        if (Number(again.phase) !== PHASE.Resolving) return true; // the other player settled it
        await sleep(3000);
      }
    }
    throw lastErr;
  }
}