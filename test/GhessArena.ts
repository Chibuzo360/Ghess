import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { GhessArena, GhessArena__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

const TURN_SECONDS = 20;
const NO_TARGET = 255;
const TURN_LIMIT = 24;
const PHASE = { Open: 0, Seeding: 1, Playing: 2, Resolving: 3, Finished: 4 };
// unit ids = unit types
const KNIGHT = 0, ROOK = 1, BISHOP = 2, QUEEN = 3, SHIELD = 4, PAWN_A = 5, PAWN_B = 6, PAWN_C = 7;
const MINE = 0, SNARE = 1, VENOM = 2;
const ALL = [0, 1, 2, 3, 4]; // the main suite runs the full 5-special army; the draft suite below runs the real 2-special game
// Starting tiles, player 0 (south). Player 1 (north) is mirrored: y -> 7 - y.
//   Knight (2,7) Rook (0,7) Bishop (6,7) Archer (4,7) Shield (3,6) Pawns (1,6) (5,6) (7,6)
const HP = [4, 5, 4, 3, 7, 2, 2, 2];
const SX = [2, 0, 6, 4, 3, 1, 5, 7];
const SY = [7, 7, 7, 7, 6, 6, 6, 6];

type Tile = [number, number];
type Traps = [Tile, Tile, Tile]; // Mine, Snare, Venom, as real board tiles (rows 2..5)

const DEFAULT_T0: Traps = [[0, 3], [1, 3], [2, 3]];
const DEFAULT_T1: Traps = [[5, 4], [6, 4], [7, 4]];

describe("GhessArena", function () {
  this.timeout(300000);
  let p0: HardhatEthersSigner;
  let p1: HardhatEthersSigner;
  let stranger: HardhatEthersSigner;
  let arena: GhessArena;
  let addr: string;

  before(async function () {
    const s = await ethers.getSigners();
    p0 = s[1];
    p1 = s[2];
    stranger = s[3];
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    arena = (await ((await ethers.getContractFactory("GhessArena")) as GhessArena__factory).deploy(TURN_SECONDS, 5)) as GhessArena;
    addr = await arena.getAddress();
  });

  const who = (i: number) => (i === 0 ? p0 : p1);

  // ------------------------------------------------------------- helpers
  /** A trap is one tile number y * 8 + x. The contract repairs it into 16..47 (rows 2..5) as 16 + (value mod 32),
   *  so a client sends tile - 16 for the tile it wants. */
  async function encTraps(signer: HardhatEthersSigner, t: Traps, raw?: number[]) {
    const input = fhevm.createEncryptedInput(addr, signer.address);
    for (let i = 0; i < 3; i++) input.add8(raw ? raw[i] : t[i][1] * 8 + t[i][0] - 16);
    const enc = await input.encrypt();
    const h = enc.handles;
    return { tiles: [h[0], h[1], h[2]] as [Uint8Array, Uint8Array, Uint8Array], proof: enc.inputProof };
  }

  async function reveal(id: bigint) {
    const res = await fhevm.publicDecrypt([await arena.getFirstMoverHandle(id)]);
    await (await arena.connect(stranger).revealFirst(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
  }

  async function open(t0: Traps = DEFAULT_T0): Promise<bigint> {
    const e = await encTraps(p0, t0);
    await (await arena.connect(p0).createGame(ALL, e.tiles, e.proof)).wait();
    return (await arena.nextGameId()) - 1n;
  }

  async function joinGame(id: bigint, t1: Traps = DEFAULT_T1) {
    const e = await encTraps(p1, t1);
    await (await arena.connect(p1).join(id, ALL, e.tiles, e.proof)).wait();
  }

  async function start(t0: Traps = DEFAULT_T0, t1: Traps = DEFAULT_T1): Promise<bigint> {
    const id = await open(t0);
    await joinGame(id, t1);
    await reveal(id);
    return id;
  }

  async function turnOf(id: bigint) {
    return Number((await arena.getInfo(id)).turn);
  }

  async function units(id: bigint) {
    const u = await arena.getUnits(id);
    const at = (p: number, i: number) => ({ x: Number(u.xs[p * 8 + i]), y: Number(u.ys[p * 8 + i]), hp: Number(u.hps[p * 8 + i]) });
    return { at };
  }

  async function king(id: bigint, player: number, reader: HardhatEthersSigner = who(player)): Promise<number> {
    const h = await arena.getKingHandle(id, player);
    return Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, addr, reader));
  }

  async function myTraps(id: bigint, player: number, reader: HardhatEthersSigner = who(player)): Promise<Tile[]> {
    const h = await arena.getTrapHandles(id, player);
    const out: Tile[] = [];
    for (let i = 0; i < 3; i++) {
      const t = Number(await fhevm.userDecryptEuint(FhevmType.euint8, h[i], addr, reader));
      out.push([t % 8, Math.floor(t / 8)]);
    }
    return out;
  }

  /** The current player burns a turn. */
  async function passOne(id: bigint) {
    const t = await turnOf(id);
    await (await arena.connect(who(t)).pass(id)).wait();
  }

  async function passTurns(id: bigint, n: number) {
    for (let i = 0; i < n; i++) await passOne(id);
  }

  /** Make `player` the one to move, by letting the other burn a turn if needed. */
  async function ready(id: bigint, player: number) {
    if ((await turnOf(id)) !== player) await passOne(id);
  }

  async function act(id: bigint, player: number, unit: number, toX: number, toY: number, target = NO_TARGET) {
    await ready(id, player);
    await (await arena.connect(who(player)).act(id, unit, toX, toY, target)).wait();
  }

  /** player 0's Knight jumps to (2,3), an L away from player 1's Shield on (3,1). */
  async function knightToShield(id: bigint) {
    await act(id, 0, KNIGHT, 3, 5);
    await act(id, 0, KNIGHT, 2, 3);
  }

  /** Creates games until the chosen player's King matches (or does not match) a unit. */
  async function startWithKing(player: number, unit: number, wanted: boolean, t0: Traps = DEFAULT_T0, t1: Traps = DEFAULT_T1) {
    for (let i = 0; i < 150; i++) {
      const id = await start(t0, t1);
      if (((await king(id, player)) === unit) === wanted) return id;
    }
    throw new Error("random draw never matched");
  }

  async function resolve(id: bigint) {
    const pending = await arena.getPending(id);
    const res = await fhevm.publicDecrypt([pending.bit]);
    return arena.connect(stranger).resolve(id, res.abiEncodedClearValues, res.decryptionProof);
  }

  /** player 1's Knight jumps onto (3,2), then it is player 0's turn. */
  async function enemyKnightOn32(id: bigint) {
    await act(id, 1, KNIGHT, 3, 2);
    expect(await turnOf(id)).to.eq(0);
  }

  // =================================================================
  describe("starting a game", function () {
    it("a game opens, an opponent joins, and nothing happens until the coin is revealed", async function () {
      const id = await open();
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Open);
      const e = await encTraps(p0, DEFAULT_T0);
      await expect(arena.connect(p0).join(id, ALL, e.tiles, e.proof)).to.be.revertedWith("cannot play yourself");
      await expect(arena.connect(p0).act(id, ROOK, 0, 6, NO_TARGET)).to.be.revertedWith("not playing");

      await joinGame(id);
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Seeding);
      const e2 = await encTraps(stranger, DEFAULT_T1);
      await expect(arena.connect(stranger).join(id, ALL, e2.tiles, e2.proof)).to.be.revertedWith("not open");
      await expect(arena.connect(p1).act(id, ROOK, 0, 1, NO_TARGET)).to.be.revertedWith("not playing");
      await expect(arena.connect(stranger).revealFirst(id, ethers.ZeroHash, "0x1234")).to.be.reverted;

      await reveal(id);
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Playing);
      await expect(reveal(id)).to.be.revertedWith("not seeding");
    });

    it("both sides start with 8 visible units (3 pawns) in mirrored formations", async function () {
      const id = await start();
      const u = await units(id);
      for (let i = 0; i < 8; i++) {
        expect(u.at(0, i)).to.deep.eq({ x: SX[i], y: SY[i], hp: HP[i] });
        expect(u.at(1, i)).to.deep.eq({ x: SX[i], y: 7 - SY[i], hp: HP[i] });
      }
    });

    it("the coin lands both ways across games", async function () {
      const seen = new Set<number>();
      for (let i = 0; i < 30 && seen.size < 2; i++) seen.add(await turnOf(await start()));
      expect(seen.size).to.eq(2);
    });
  });

  // =================================================================
  describe("the secret King", function () {
    it("each player can read his own King, nobody else can", async function () {
      const id = await start();
      expect(await king(id, 0)).to.be.lessThan(8);
      expect(await king(id, 1)).to.be.lessThan(8);
      for (const [owner, reader] of [[1, p0], [0, p1], [0, stranger], [1, stranger]] as [number, HardhatEthersSigner][]) {
        let failed = false;
        try {
          await king(id, owner, reader);
        } catch {
          failed = true;
        }
        expect(failed, `a reader must not decrypt player ${owner}'s King`).to.eq(true);
      }
    });

    it("the King is random: all 8 unit slots, pawns included, get chosen across games", async function () {
      const seen = new Set<number>();
      for (let i = 0; i < 60 && seen.size < 8; i++) {
        const id = await start();
        seen.add(await king(id, 0));
        seen.add(await king(id, 1));
      }
      expect(seen.size, "all 8 slots should appear").to.eq(8);
    });
  });

  // =================================================================
  describe("the hidden traps", function () {
    it("the owner can read his own traps, nobody else can", async function () {
      const id = await start();
      expect(await myTraps(id, 0)).to.deep.eq(DEFAULT_T0);
      expect(await myTraps(id, 1)).to.deep.eq(DEFAULT_T1);
      for (const [owner, reader] of [[1, p0], [0, p1], [0, stranger], [1, stranger]] as [number, HardhatEthersSigner][]) {
        let failed = false;
        try {
          await myTraps(id, owner, reader);
        } catch {
          failed = true;
        }
        expect(failed, `a reader must not decrypt player ${owner}'s traps`).to.eq(true);
      }
    });

    it("silly inputs are repaired into the neutral zone, never rejected", async function () {
      // 200 mod 32 = 8 -> tile 24 = (0,3).  0 -> tile 16 = (0,2).  255 mod 32 = 31 -> tile 47 = (7,5).
      const e = await encTraps(p0, DEFAULT_T0, [200, 0, 255]);
      await (await arena.connect(p0).createGame(ALL, e.tiles, e.proof)).wait();
      const id = (await arena.nextGameId()) - 1n;
      await joinGame(id);
      expect(await myTraps(id, 0)).to.deep.eq([[0, 3], [0, 2], [7, 5]]);
    });

    it("every tile of the neutral zone can be chosen, and nothing outside it", async function () {
      // all 32 raw values map to 32 distinct tiles inside rows 2..5
      const seen = new Set<string>();
      for (let batch = 0; batch < 11; batch++) {
        const raw = [batch * 3, batch * 3 + 1, batch * 3 + 2].map((v) => v % 32);
        const e = await encTraps(p0, DEFAULT_T0, raw);
        await (await arena.connect(p0).createGame(ALL, e.tiles, e.proof)).wait();
        const id = (await arena.nextGameId()) - 1n;
        for (const [x, y] of await myTraps(id, 0)) {
          expect(y).to.be.within(2, 5);
          expect(x).to.be.within(0, 7);
          seen.add(`${x},${y}`);
        }
      }
      expect(seen.size).to.eq(32);
    });

    it("springing needs your turn, a live enemy unit and an unspent trap, and only once per turn", async function () {
      const id = await start();
      const up = await turnOf(id);
      await expect(arena.connect(who(1 - up)).springTrap(id, MINE, KNIGHT)).to.be.revertedWith("not your turn");
      await expect(arena.connect(stranger).springTrap(id, MINE, KNIGHT)).to.be.revertedWith("not your turn");
      await expect(arena.connect(who(up)).springTrap(id, 3, KNIGHT)).to.be.revertedWith("bad trap");
      await expect(arena.connect(who(up)).springTrap(id, MINE, 8)).to.be.revertedWith("bad victim");
    });

    it("a miss is public, costs nothing but the attempt, and you only get one attempt a turn", async function () {
      const id = await start();
      const up = await turnOf(id);
      await (await arena.connect(who(up)).springTrap(id, MINE, KNIGHT)).wait(); // nobody is on it
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Resolving);
      await (await resolve(id)).wait();
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Playing);

      const miss = (await arena.queryFilter(arena.filters.TrapResult(id)))[0];
      expect(miss.args.hit).to.eq(false);
      expect((await arena.getStatus(id)).trapUsed[up * 3 + MINE]).to.eq(false); // still armed

      await expect(arena.connect(who(up)).springTrap(id, SNARE, KNIGHT)).to.be.revertedWith("already tried this turn");
      await (await arena.connect(who(up)).pass(id)).wait();
      await passOne(id);
      // new turn, new attempt
      await (await arena.connect(who(up)).springTrap(id, SNARE, KNIGHT)).wait();
    });

    it("nobody can act while a trap answer is pending, and a forged answer is rejected", async function () {
      const id = await start();
      const up = await turnOf(id);
      await (await arena.connect(who(up)).springTrap(id, MINE, KNIGHT)).wait();
      await expect(arena.connect(who(up)).act(id, ROOK, 0, 5, NO_TARGET)).to.be.revertedWith("not playing");
      await expect(arena.connect(who(1 - up)).claimTimeout(id)).to.be.revertedWith("not playing");
      await expect(arena.connect(stranger).resolve(id, ethers.ZeroHash, "0x1234")).to.be.reverted;
    });

    it("a Mine hits an enemy standing on it for 3 damage, and the trap is spent", async function () {
      const id = await start([[3, 2], [0, 3], [1, 3]]);
      await enemyKnightOn32(id);
      await (await arena.connect(p0).springTrap(id, MINE, KNIGHT)).wait();
      await (await resolve(id)).wait();

      expect((await units(id)).at(1, KNIGHT).hp).to.eq(1); // 4 - 3
      const hit = (await arena.queryFilter(arena.filters.TrapResult(id)))[0];
      expect(hit.args.hit).to.eq(true);
      expect([Number(hit.args.x), Number(hit.args.y), Number(hit.args.trap)]).to.deep.eq([3, 2, MINE]);
      expect((await arena.getStatus(id)).trapUsed[MINE]).to.eq(true);
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Playing);
      expect(await turnOf(id)).to.eq(0); // springing does not use the turn
      await expect(arena.connect(p0).springTrap(id, MINE, KNIGHT)).to.be.revertedWith("already tried this turn");
    });

    it("a near miss is a miss: right column or right row is not enough", async function () {
      // enemy Knight will stand on (3,2). Mine on (3,3) shares the column, Snare on (4,2) shares the row.
      const id = await start([[3, 3], [4, 2], [1, 3]]);
      await enemyKnightOn32(id);
      await (await arena.connect(p0).springTrap(id, MINE, KNIGHT)).wait();
      await (await resolve(id)).wait();
      await (await arena.connect(p0).pass(id)).wait();
      await passOne(id);
      await (await arena.connect(p0).springTrap(id, SNARE, KNIGHT)).wait();
      await (await resolve(id)).wait();
      expect((await units(id)).at(1, KNIGHT).hp).to.eq(4);
      const results = await arena.queryFilter(arena.filters.TrapResult(id));
      expect(results.map((r) => r.args.hit)).to.deep.eq([false, false]);
    });

    it("a spent trap cannot be sprung again", async function () {
      const id = await start([[3, 2], [0, 3], [1, 3]]);
      await enemyKnightOn32(id);
      await (await arena.connect(p0).springTrap(id, MINE, KNIGHT)).wait();
      await (await resolve(id)).wait();
      await (await arena.connect(p0).pass(id)).wait();
      await passOne(id);
      await expect(arena.connect(p0).springTrap(id, MINE, KNIGHT)).to.be.revertedWith("bad trap");
    });

    it("a Snare hurts for 1 and the unit cannot MOVE during its owner's next turn", async function () {
      const id = await start([[0, 3], [3, 2], [1, 3]]);
      await enemyKnightOn32(id);
      await (await arena.connect(p0).springTrap(id, SNARE, KNIGHT)).wait();
      await (await resolve(id)).wait();
      expect((await units(id)).at(1, KNIGHT).hp).to.eq(3);

      await (await arena.connect(p0).pass(id)).wait(); // p0 ends his turn, now p1 is up
      await expect(arena.connect(p1).act(id, KNIGHT, 1, 3, NO_TARGET)).to.be.revertedWith("unit is snared");
      await (await arena.connect(p1).act(id, ROOK, 0, 1, NO_TARGET)).wait(); // other units are free
      await (await arena.connect(p0).pass(id)).wait();
      await (await arena.connect(p1).act(id, KNIGHT, 1, 3, NO_TARGET)).wait(); // the snare has worn off
      expect((await units(id)).at(1, KNIGHT)).to.include({ x: 1, y: 3 });
    });

    it("a Venom hurts for 1 and weakens the unit", async function () {
      const id = await start([[0, 3], [1, 3], [3, 2]]);
      await enemyKnightOn32(id);
      await (await arena.connect(p0).springTrap(id, VENOM, KNIGHT)).wait();
      await (await resolve(id)).wait();
      expect((await units(id)).at(1, KNIGHT).hp).to.eq(3);
      expect((await arena.getStatus(id)).weak[8 + KNIGHT]).to.eq(true);

      // a weakened Knight hits for 2 instead of 3
      await (await arena.connect(p0).act(id, KNIGHT, 0, 6, NO_TARGET)).wait();
      await (await arena.connect(p1).pass(id)).wait();
      await (await arena.connect(p0).act(id, KNIGHT, 2, 5, NO_TARGET)).wait();
      await (await arena.connect(p1).pass(id)).wait();
      await (await arena.connect(p0).act(id, KNIGHT, 1, 3, NO_TARGET)).wait(); // an L away from (3,2)
      await (await arena.connect(p1).act(id, KNIGHT, 3, 2, KNIGHT)).wait();
      expect((await units(id)).at(0, KNIGHT).hp).to.eq(2); // 4 - 2
    });

    it("a trap that kills a non-King unit lets play go on after the King check", async function () {
      // player 1's pawn B steps onto a Mine on (5,2) and dies (2 HP vs 3 damage)
      const id = await startWithKing(1, PAWN_B, false, [[5, 2], [0, 3], [1, 3]]);
      await act(id, 1, PAWN_B, 5, 2);
      await (await arena.connect(p0).springTrap(id, MINE, PAWN_B)).wait();
      await (await resolve(id)).wait(); // the trap answer
      expect((await units(id)).at(1, PAWN_B).hp).to.eq(0);
      const mid = await arena.getPending(id);
      expect(Number(mid.kind)).to.eq(0); // KIND_KING: now asking "was it the King?"
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Resolving);

      await (await resolve(id)).wait(); // the King answer
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Playing);
      expect((await arena.getResult(id)).finished).to.eq(false);
      expect((await arena.queryFilter(arena.filters.KillResolved(id)))[0].args.wasKing).to.eq(false);
    });

    it("a trap that kills the enemy King wins the game for its owner", async function () {
      const id = await startWithKing(1, PAWN_B, true, [[5, 2], [0, 3], [1, 3]]);
      await act(id, 1, PAWN_B, 5, 2);
      await (await arena.connect(p0).springTrap(id, MINE, PAWN_B)).wait();
      await (await resolve(id)).wait();
      await (await resolve(id)).wait();
      const r = await arena.getResult(id);
      expect(r.finished).to.eq(true);
      expect(r.winner).to.eq(p0.address);
      expect(r.reason).to.eq(1);
    });
  });

  // =================================================================
  describe("moving", function () {
    it("every unit type moves the way it should", async function () {
      const id = await start();
      const u = () => units(id);
      await act(id, 0, KNIGHT, 3, 5); // L jump over the Shield
      expect((await u()).at(0, KNIGHT)).to.include({ x: 3, y: 5 });
      await act(id, 0, QUEEN, 3, 7); // one step sideways
      expect((await u()).at(0, QUEEN)).to.include({ x: 3, y: 7 });
      await act(id, 0, ROOK, 0, 4); // 3 tiles straight up
      expect((await u()).at(0, ROOK)).to.include({ x: 0, y: 4 });
      await act(id, 0, PAWN_B, 5, 5); // pawns must clear the Bishop's diagonal first
      await act(id, 0, BISHOP, 4, 5); // 2 tiles diagonally
      expect((await u()).at(0, BISHOP)).to.include({ x: 4, y: 5 });
      await act(id, 0, SHIELD, 2, 6); // one tile sideways
      expect((await u()).at(0, SHIELD)).to.include({ x: 2, y: 6 });
    });

    it("pawns step one tile in any direction, never two", async function () {
      const id = await start();
      await act(id, 0, PAWN_A, 1, 5);
      await act(id, 0, PAWN_A, 0, 4); // diagonally
      expect((await units(id)).at(0, PAWN_A)).to.include({ x: 0, y: 4 });
      await ready(id, 0);
      await expect(arena.connect(p0).act(id, PAWN_A, 0, 2, NO_TARGET)).to.be.revertedWith("illegal move");
      await expect(arena.connect(p0).act(id, PAWN_A, 2, 3, NO_TARGET)).to.be.revertedWith("illegal move");
    });

    it("rejects illegal shapes, blocked paths, occupied tiles and off-board moves", async function () {
      const id = await start();
      await ready(id, 0);
      const bad = (unit: number, x: number, y: number) => expect(arena.connect(p0).act(id, unit, x, y, NO_TARGET));
      await bad(KNIGHT, 2, 6).to.be.revertedWith("illegal move"); // one step is not an L
      await bad(QUEEN, 3, 6).to.be.revertedWith("illegal move"); // occupied by the Shield
      await bad(QUEEN, 2, 5).to.be.revertedWith("illegal move"); // the Shield is in the way
      await bad(QUEEN, 4, 4).to.be.revertedWith("illegal move"); // three tiles is too far for a Queen
    });

    it("more illegal moves", async function () {
      const id = await start();
      await ready(id, 0);
      const bad = (unit: number, x: number, y: number) => expect(arena.connect(p0).act(id, unit, x, y, NO_TARGET));
      await bad(ROOK, 1, 6).to.be.revertedWith("illegal move"); // rooks do not go diagonal
      await bad(ROOK, 0, 3).to.be.revertedWith("illegal move"); // 4 tiles is too far
      await bad(BISHOP, 6, 6).to.be.revertedWith("illegal move"); // bishops do not go straight
      await bad(SHIELD, 3, 4).to.be.revertedWith("illegal move"); // one step only
      await bad(ROOK, 8, 7).to.be.revertedWith("off board");
      await bad(ROOK, 0, 7).to.be.revertedWith("do something"); // standing still with no strike
    });

    it("only the player whose turn it is can act, and only with his own live units", async function () {
      const id = await start();
      const first = await turnOf(id);
      const second = 1 - first;
      await expect(arena.connect(stranger).act(id, ROOK, 0, 6, NO_TARGET)).to.be.revertedWith("not your turn");
      await expect(arena.connect(who(second)).act(id, ROOK, 0, 6, NO_TARGET)).to.be.revertedWith("not your turn");
      await expect(arena.connect(who(first)).act(id, 8, 0, 6, NO_TARGET)).to.be.revertedWith("bad unit");
    });

    it("a unit cannot land on a tile held by an enemy", async function () {
      const id = await start();
      await act(id, 0, KNIGHT, 3, 5);
      await act(id, 0, KNIGHT, 2, 3);
      await ready(id, 0);
      // (3,1) is an L away from (2,3) and holds the enemy Shield
      await expect(arena.connect(p0).act(id, KNIGHT, 3, 1, NO_TARGET)).to.be.revertedWith("illegal move");
    });
  });

  // =================================================================
  describe("strikes, as in chess", function () {
    it("a unit strikes exactly the squares it can move to", async function () {
      const reach = (u: number, ex: number, ey: number) => arena.inReach(u, 3, 3, ex, ey);
      for (const u of [SHIELD, PAWN_A]) {
        expect(await reach(u, 4, 4)).to.eq(true);
        expect(await reach(u, 3, 4)).to.eq(true);
        expect(await reach(u, 3, 5)).to.eq(false);
      }
      expect(await reach(KNIGHT, 4, 5)).to.eq(true);
      expect(await reach(KNIGHT, 4, 4)).to.eq(false);
      expect(await reach(ROOK, 3, 0)).to.eq(true);
      expect(await reach(ROOK, 7, 3)).to.eq(false); // four away
      expect(await reach(ROOK, 4, 4)).to.eq(false);
      expect(await reach(BISHOP, 6, 6)).to.eq(true);
      expect(await reach(BISHOP, 3, 4)).to.eq(false);
      expect(await reach(QUEEN, 5, 5)).to.eq(true);
      expect(await reach(QUEEN, 3, 1)).to.eq(true);
      expect(await reach(QUEEN, 3, 6)).to.eq(false); // three away
      expect(await reach(QUEEN, 5, 4)).to.eq(false); // not in line
    });

    it("cannot move and strike in one turn, and cannot strike out of reach", async function () {
      const id = await start();
      await ready(id, 0);
      await expect(arena.connect(p0).act(id, KNIGHT, 3, 5, SHIELD)).to.be.revertedWith("strike from where you stand");
      await expect(arena.connect(p0).act(id, KNIGHT, 2, 7, SHIELD)).to.be.revertedWith("target out of reach");
      await expect(arena.connect(p0).act(id, KNIGHT, 2, 7, 9)).to.be.revertedWith("bad target");
    });

    it("a wounded target keeps its square and so does the striker; a kill takes the square", async function () {
      const id = await startWithKing(1, SHIELD, false);
      await knightToShield(id);
      await act(id, 0, KNIGHT, 2, 3, SHIELD);
      expect((await units(id)).at(0, KNIGHT)).to.include({ x: 2, y: 3 });
      await act(id, 0, KNIGHT, 2, 3, SHIELD);
      await act(id, 0, KNIGHT, 2, 3, SHIELD);
      expect((await units(id)).at(0, KNIGHT)).to.include({ x: 3, y: 1 });
    });

    it("a slider cannot strike through another unit, and can once the way is clear", async function () {
      const id = await start();
      await act(id, 0, ROOK, 0, 4);
      await act(id, 1, ROOK, 0, 2); // the enemy Rook, two squares up the same file
      await act(id, 0, PAWN_A, 1, 5);
      await act(id, 0, PAWN_A, 1, 4);
      await act(id, 0, PAWN_A, 0, 3); // right in between
      await ready(id, 0);
      await expect(arena.connect(p0).act(id, ROOK, 0, 4, ROOK)).to.be.revertedWith("target out of reach");
      await act(id, 0, PAWN_A, 1, 3);
      await act(id, 0, ROOK, 0, 4, ROOK);
      expect((await units(id)).at(1, ROOK).hp).to.eq(3); // 5 - 2
    });

    it("a snared unit can still strike, but does not step into the square", async function () {
      const id = await start([[0, 3], [3, 2], [1, 3]]); // player 0's Snare is on (3,2)
      await act(id, 0, PAWN_B, 5, 5);
      await act(id, 0, PAWN_B, 4, 4);
      await enemyKnightOn32(id);
      await (await arena.connect(p0).springTrap(id, SNARE, KNIGHT)).wait();
      await (await resolve(id)).wait();
      await act(id, 1, KNIGHT, 3, 2, PAWN_B); // 3 damage against 2 HP
      expect((await units(id)).at(0, PAWN_B).hp).to.eq(0);
      expect((await units(id)).at(1, KNIGHT)).to.include({ x: 3, y: 2 });
    });

    it("both Kings become public once the game ends, and not before", async function () {
      const id = await start();
      const handles = [await arena.getKingHandle(id, 0), await arena.getKingHandle(id, 1)];
      const kings = [await king(id, 0), await king(id, 1)];
      await expect(fhevm.publicDecrypt(handles)).to.be.rejected;
      await (await arena.connect(p0).concede(id)).wait();
      const r = await fhevm.publicDecrypt(handles);
      expect([Number(r.clearValues[handles[0] as `0x${string}`]), Number(r.clearValues[handles[1] as `0x${string}`])]).to.deep.eq(kings);
    });
  });

  // =================================================================
  describe("killing and the King check", function () {
    it("damage lands, and a kill of a unit that is NOT the King lets play go on", async function () {
      const id = await startWithKing(1, SHIELD, false);
      await knightToShield(id);
      await act(id, 0, KNIGHT, 2, 3, SHIELD);
      expect((await units(id)).at(1, SHIELD).hp).to.eq(4); // 7 - 3
      await act(id, 0, KNIGHT, 2, 3, SHIELD);
      expect((await units(id)).at(1, SHIELD).hp).to.eq(1);
      await act(id, 0, KNIGHT, 2, 3, SHIELD); // the kill

      expect((await units(id)).at(1, SHIELD).hp).to.eq(0);
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Resolving);
      const p = await arena.getPending(id);
      expect([Number(p.kind), Number(p.victimPlayer), Number(p.victimUnit), Number(p.actor)]).to.deep.eq([0, 1, SHIELD, 0]);

      await expect(arena.connect(p1).act(id, ROOK, 0, 1, NO_TARGET)).to.be.revertedWith("not playing");
      await expect(arena.connect(p0).claimTimeout(id)).to.be.revertedWith("not playing");
      await expect(arena.connect(stranger).resolve(id, ethers.ZeroHash, "0x1234")).to.be.reverted;

      await (await resolve(id)).wait();
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Playing);
      expect((await arena.getResult(id)).finished).to.eq(false);
      expect((await arena.queryFilter(arena.filters.KillResolved(id)))[0].args.wasKing).to.eq(false);

      await ready(id, 0);
      await expect(arena.connect(p0).act(id, KNIGHT, 3, 1, SHIELD)).to.be.revertedWith("bad target");
      await expect(arena.connect(p0).act(id, KNIGHT, 3, 1, NO_TARGET)).to.be.revertedWith("do something");
    });

    it("killing the enemy King ends the game and the killer wins", async function () {
      const id = await startWithKing(1, SHIELD, true);
      await knightToShield(id);
      for (let i = 0; i < 3; i++) await act(id, 0, KNIGHT, 2, 3, SHIELD);
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Resolving);

      await (await resolve(id)).wait();
      const r = await arena.getResult(id);
      expect(r.finished).to.eq(true);
      expect(r.winner).to.eq(p0.address);
      expect(r.draw).to.eq(false);
      expect(r.reason).to.eq(1);
      await expect(arena.connect(p1).act(id, ROOK, 0, 1, NO_TARGET)).to.be.revertedWith("not playing");
      await expect(arena.connect(stranger).resolve(id, "0x", "0x")).to.be.revertedWith("nothing to resolve");
    });

    it("the answer reveals only 'King or not', never which unit the King is", async function () {
      const id = await startWithKing(1, SHIELD, false);
      await knightToShield(id);
      for (let i = 0; i < 3; i++) await act(id, 0, KNIGHT, 2, 3, SHIELD);
      await (await resolve(id)).wait();
      let failed = false;
      try {
        await king(id, 1, p0);
      } catch {
        failed = true;
      }
      expect(failed).to.eq(true);
    });
  });

  // =================================================================
  describe("the storm", function () {
    it("first surges after 20 turns, hurts the edge, never blocks a tile, never goes below 1 HP", async function () {
      const id = await start();
      await passTurns(id, 20);
      expect((await arena.getInfo(id)).ringLevel).to.eq(1);
      expect((await units(id)).at(0, ROOK).hp).to.eq(5); // nobody has acted since, so no damage yet

      // no tile is ever blocked: the Knight may step onto an edge tile inside the storm
      await ready(id, 0);
      await (await arena.connect(p0).act(id, KNIGHT, 0, 6, NO_TARGET)).wait();

      const u = await units(id);
      // the storm bites at the start of the turn, so the Knight was still on row 7 when it was hit
      expect([KNIGHT, ROOK, BISHOP, QUEEN].map((i) => u.at(0, i).hp)).to.deep.eq([3, 4, 3, 2]);
      expect(u.at(0, SHIELD).hp).to.eq(7); // one step inside the edge: safe until the second surge
      expect(u.at(0, PAWN_A).hp).to.eq(2);
      expect(u.at(0, PAWN_C).hp).to.eq(1); // 2 -> 1 on the edge column
      expect(u.at(1, ROOK).hp).to.eq(4); // it bites both sides
      const logs = await arena.queryFilter(arena.filters.RingClosed(id));
      expect(logs.length).to.eq(1);
      expect(logs[0].args.level).to.eq(1);
    });

    it("surges a second time, then stops: two surges in total, and units never die from it", async function () {
      const id = await start();
      await passTurns(id, 21); // the first surge lands on the 21st turn
      expect((await units(id)).at(0, SHIELD).hp).to.eq(7);
      await passTurns(id, 14); // 35 turns in total: the second surge lands on the 35th
      const u = await units(id);
      expect((await arena.getInfo(id)).ringLevel).to.eq(2);
      expect(u.at(0, SHIELD).hp).to.eq(6);
      expect(u.at(0, ROOK).hp).to.eq(3); // 5 - 2
      expect(u.at(0, QUEEN).hp).to.eq(1); // 3 - 2
      expect(u.at(0, PAWN_A).hp).to.eq(1); // second layer, hit once
      for (let i = 0; i < 8; i++) {
        expect(u.at(0, i).hp).to.be.greaterThan(0);
        expect(u.at(1, i).hp).to.be.greaterThan(0);
      }
      await passTurns(id, 13); // 48 turns, the whole game: the storm is capped at two surges
      expect((await arena.getInfo(id)).ringLevel).to.eq(2);
      expect((await units(id)).at(0, ROOK).hp).to.eq(3);
      expect((await arena.getInfo(id)).phase).to.eq(PHASE.Playing);
    });
  });

  // =================================================================
  describe("stalling, limit and concession", function () {
    it("an idle player is skipped after the clock, by the waiting player only", async function () {
      const id = await start();
      const idle = await turnOf(id);
      const waiting = 1 - idle;
      await expect(arena.connect(who(waiting)).claimTimeout(id)).to.be.revertedWith("too early");
      await time.increase(TURN_SECONDS + 1);
      await expect(arena.connect(who(idle)).claimTimeout(id)).to.be.revertedWith("only the waiting player");
      await (await arena.connect(who(waiting)).claimTimeout(id)).wait();
      const info = await arena.getInfo(id);
      expect(Number(info.turn)).to.eq(waiting);
      expect(Number(idle === 0 ? info.turns0 : info.turns1)).to.eq(1);
    });

    async function burnAllTurns(id: bigint) {
      for (let guard = 0; guard < 120; guard++) {
        const info = await arena.getInfo(id);
        if (Number(info.turns0) >= TURN_LIMIT && Number(info.turns1) >= TURN_LIMIT) return;
        const t = Number(info.turn);
        if ((t === 0 ? Number(info.turns0) : Number(info.turns1)) >= TURN_LIMIT) {
          await time.increase(TURN_SECONDS + 1);
          await (await arena.connect(who(1 - t)).claimTimeout(id)).wait();
        } else {
          await (await arena.connect(who(t)).pass(id)).wait();
        }
      }
    }

    it("when the turns run out with no King killed, equal HP is a draw", async function () {
      const id = await start();
      await burnAllTurns(id);
      const up = await turnOf(id);
      await expect(arena.connect(who(up)).act(id, ROOK, 0, 6, NO_TARGET)).to.be.revertedWith("turn limit reached");
      await (await arena.connect(stranger).endByLimit(id)).wait();
      const r = await arena.getResult(id);
      expect(r.finished).to.eq(true);
      expect(r.draw).to.eq(true);
      expect(r.reason).to.eq(2);
    });

    it("when the turns run out, the player with more HP left wins", async function () {
      const id = await startWithKing(1, SHIELD, false);
      await knightToShield(id);
      await act(id, 0, KNIGHT, 2, 3, SHIELD); // player 1 loses 3 HP
      await burnAllTurns(id);
      await expect(arena.connect(stranger).endByLimit(id)).not.to.be.reverted;
      const r = await arena.getResult(id);
      expect(r.winner).to.eq(p0.address);
      expect(r.reason).to.eq(2);
    });

    it("endByLimit waits until both players have used all their turns", async function () {
      const id = await start();
      await expect(arena.connect(stranger).endByLimit(id)).to.be.revertedWith("turns remain");
    });

    it("a pass uses a turn and nothing else", async function () {
      const id = await start();
      const up = await turnOf(id);
      await expect(arena.connect(who(1 - up)).pass(id)).to.be.revertedWith("not your turn");
      await (await arena.connect(who(up)).pass(id)).wait();
      const info = await arena.getInfo(id);
      expect(Number(up === 0 ? info.turns0 : info.turns1)).to.eq(1);
      expect(Number(info.turn)).to.eq(1 - up);
    });

    it("a player can concede, and only a player in a running game", async function () {
      const id = await open();
      await expect(arena.connect(p0).concede(id)).to.be.revertedWith("not in progress");
      await joinGame(id);
      await reveal(id);
      await expect(arena.connect(stranger).concede(id)).to.be.revertedWith("not a player");
      await (await arena.connect(p1).concede(id)).wait();
      const r = await arena.getResult(id);
      expect(r.winner).to.eq(p0.address);
      expect(r.reason).to.eq(3);
    });
  });

  // ================================================================ the real game: pick 2 specials
  describe("the draft: 2 special units, the rest are Pawns", function () {
    let duel: GhessArena;
    let duelAddr: string;

    beforeEach(async function () {
      duel = (await ((await ethers.getContractFactory("GhessArena")) as GhessArena__factory).deploy(TURN_SECONDS, 2)) as GhessArena;
      duelAddr = await duel.getAddress();
    });

    async function enc(signer: HardhatEthersSigner, t: Traps) {
      const input = fhevm.createEncryptedInput(duelAddr, signer.address);
      for (let i = 0; i < 3; i++) input.add8(t[i][1] * 8 + t[i][0] - 16);
      const e = await input.encrypt();
      return { tiles: [e.handles[0], e.handles[1], e.handles[2]] as [Uint8Array, Uint8Array, Uint8Array], proof: e.inputProof };
    }
    async function create(picks: number[]) {
      const e = await enc(p0, DEFAULT_T0);
      await (await duel.connect(p0).createGame(picks, e.tiles, e.proof)).wait();
      return (await duel.nextGameId()) - 1n;
    }
    const kindsOf = async (id: bigint) => (await duel.getKinds(id)).map(Number);

    it("the army is the 2 picked specials plus 6 Pawns, on the usual tiles", async function () {
      const id = await create([ROOK, SHIELD]);
      const e = await enc(p1, DEFAULT_T1);
      await (await duel.connect(p1).join(id, [KNIGHT, QUEEN], e.tiles, e.proof)).wait();
      const k = await kindsOf(id);
      // player 0: Rook (slot 1) and Shield (slot 4) are special, everything else is a Pawn (kind 5)
      expect(k.slice(0, 8)).to.deep.equal([5, ROOK, 5, 5, SHIELD, 5, 5, 5]);
      // player 1: Knight (slot 0) and Archer (slot 3)
      expect(k.slice(8)).to.deep.equal([KNIGHT, 5, 5, QUEEN, 5, 5, 5, 5]);
      const u = await duel.getUnits(id);
      const hp = (i: number) => Number(u.hps[i]);
      expect(hp(ROOK)).to.equal(5); // Rook
      expect(hp(4)).to.equal(7); // Shield
      expect(hp(0)).to.equal(2); // slot 0 would have been the Knight, now a 2 HP Pawn
      expect(hp(8 + QUEEN)).to.equal(3);
      // a converted slot keeps its starting tile (Knight slot: (2,7) for south, (2,0) for north)
      expect([Number(u.xs[0]), Number(u.ys[0])]).to.deep.equal([2, 7]);
      expect([Number(u.xs[8]), Number(u.ys[8])]).to.deep.equal([2, 0]);
    });

    it("rejects the wrong number of picks, repeats and non-special units", async function () {
      const e = await enc(p0, DEFAULT_T0);
      await expect(duel.connect(p0).createGame([KNIGHT], e.tiles, e.proof)).to.be.revertedWith("wrong number of picks");
      const e2 = await enc(p0, DEFAULT_T0);
      await expect(duel.connect(p0).createGame([KNIGHT, ROOK, BISHOP], e2.tiles, e2.proof)).to.be.revertedWith("wrong number of picks");
      const e3 = await enc(p0, DEFAULT_T0);
      await expect(duel.connect(p0).createGame([ROOK, ROOK], e3.tiles, e3.proof)).to.be.revertedWith("pick each unit once");
      const e4 = await enc(p0, DEFAULT_T0);
      await expect(duel.connect(p0).createGame([ROOK, 5], e4.tiles, e4.proof)).to.be.revertedWith("not a special unit");
      const id = await create([KNIGHT, ROOK]);
      const e5 = await enc(p1, DEFAULT_T1);
      await expect(duel.connect(p1).join(id, [QUEEN, QUEEN], e5.tiles, e5.proof)).to.be.revertedWith("pick each unit once");
    });

    it("a converted slot moves and strikes like a Pawn, a picked one like its kind", async function () {
      const id = await create([KNIGHT, QUEEN]);
      const e = await enc(p1, DEFAULT_T1);
      await (await duel.connect(p1).join(id, [BISHOP, SHIELD], e.tiles, e.proof)).wait();
      const res = await fhevm.publicDecrypt([await duel.getFirstMoverHandle(id)]);
      await (await duel.connect(stranger).revealFirst(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
      const first = Number((await duel.getInfo(id)).turn);
      const a = who(first), b = who(1 - first);
      if (first === 1) {
        // player 1 (north) moves first: its Rook slot is a Pawn at (0,0); it may step 1 straight but not slide 3
        await expect(duel.connect(a).act(id, 1, 0, 3, NO_TARGET)).to.be.revertedWith("illegal move");
        await (await duel.connect(a).act(id, 1, 0, 1, NO_TARGET)).wait();
        await (await duel.connect(b).pass(id)).wait();
      } else {
        // player 0 (south) moves first: its Rook slot is a Pawn at (0,7)
        await expect(duel.connect(a).act(id, 1, 0, 4, NO_TARGET)).to.be.revertedWith("illegal move");
        await (await duel.connect(a).act(id, 1, 0, 6, NO_TARGET)).wait();
        await (await duel.connect(b).pass(id)).wait();
      }
      // the Knight (picked by player 0, slot 0) still jumps
      if (Number((await duel.getInfo(id)).turn) === 1) await (await duel.connect(p1).pass(id)).wait();
      await (await duel.connect(p0).act(id, KNIGHT, 3, 5, NO_TARGET)).wait(); // (2,7) -> (3,5)
      const u = await duel.getUnits(id);
      expect([Number(u.xs[KNIGHT]), Number(u.ys[KNIGHT])]).to.deep.equal([3, 5]);
    });

    it("the King is still drawn from all 8 units, Pawns included", async function () {
      const seen = new Set<number>();
      for (let n = 0; n < 24 && seen.size < 8; n++) {
        const id = await create([KNIGHT, ROOK]);
        const e = await enc(p1, DEFAULT_T1);
        await (await duel.connect(p1).join(id, [BISHOP, QUEEN], e.tiles, e.proof)).wait();
        const h = await duel.getKingHandle(id, 0);
        seen.add(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, duelAddr, p0)));
      }
      expect(seen.size).to.be.greaterThan(5);
      for (const k of seen) expect(k).to.be.lessThan(8);
    });
  });
});