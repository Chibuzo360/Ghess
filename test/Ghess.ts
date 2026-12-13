import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { Ghess, Ghess__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

type Signers = {
  defender: HardhatEthersSigner;
  attacker: HardhatEthersSigner;
  stranger: HardhatEthersSigner;
};

type Pt = [number, number];
// Board is 7x7, tiles 0..6. The attacker starts on (3,3) with 9 HP. A trap deals 3 damage.
// Only the first `startTraps` traps (a deploy-time rule) exist when the round starts.
type Setup = { flag: Pt; traps: Pt[] };

const TURN_SECONDS = 20;
const ATTACKER = 0;
const DEFENDER = 1;
const PHASE = { Open: 0, Seeding: 1, Playing: 2, Ending: 3, Finished: 4 };

// Core tests use 3 starting traps, so the old "traps are already there" scenarios still work.
const DEFAULT: Setup = { flag: [6, 3], traps: [[3, 5], [5, 5], [1, 1]] };
const DEADLY: Setup = { flag: [6, 6], traps: [[4, 3], [0, 0], [0, 6]] };
// Defender-turn tests use 1 starting trap, parked in a far corner so it stays out of the way.
const ONE_TRAP: Setup = { flag: [6, 3], traps: [[6, 0], [0, 0], [0, 0]] };

describe("Ghess", function () {
  let signers: Signers;
  let ghess: Ghess;
  let addr: string;

  before(async function () {
    const s = await ethers.getSigners();
    signers = { defender: s[1], attacker: s[2], stranger: s[3] };
  });

  async function deployWith(startTraps: number) {
    if (!fhevm.isMock) {
      console.warn("Ghess unit tests run on the local FHEVM mock only");
      return false;
    }
    const factory = (await ethers.getContractFactory("Ghess")) as Ghess__factory;
    ghess = (await factory.deploy(TURN_SECONDS, startTraps)) as Ghess;
    addr = await ghess.getAddress();
    return true;
  }

  // ------------------------------------------------------------- helpers
  async function create(setup: Setup, invited: string = ethers.ZeroAddress): Promise<bigint> {
    const traps = [...setup.traps];
    while (traps.length < 3) traps.push([0, 0]);
    const input = fhevm.createEncryptedInput(addr, signers.defender.address);
    input.add8(setup.flag[0]).add8(setup.flag[1]);
    for (const t of traps) input.add8(t[0]);
    for (const t of traps) input.add8(t[1]);
    const enc = await input.encrypt();
    const h = enc.handles;
    await (
      await ghess
        .connect(signers.defender)
        .createGame(h[0], h[1], [h[2], h[3], h[4]], [h[5], h[6], h[7]], invited, enc.inputProof)
    ).wait();
    return (await ghess.nextGameId()) - 1n;
  }

  /** Anyone submits the publicly decrypted coin plus the KMS proof. */
  async function reveal(id: bigint) {
    const handle = await ghess.getFirstMoverHandle(id);
    const res = await fhevm.publicDecrypt([handle]);
    await (await ghess.connect(signers.stranger).revealFirst(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
  }

  async function start(setup: Setup, bishop = false): Promise<bigint> {
    const id = await create(setup);
    await (await ghess.connect(signers.attacker).join(id, bishop)).wait();
    await reveal(id);
    return id;
  }

  async function info(id: bigint) {
    const i = await ghess.getInfo(id);
    return { phase: Number(i.phase), turn: Number(i.turn), turnsUsed: Number(i.turnsUsed), deadline: Number(i.deadline) };
  }

  async function defendRaw(id: bigint, o: { trap?: Pt; place?: boolean; shift?: Pt; doShift?: boolean } = {}) {
    const t = o.trap ?? [0, 0];
    const f = o.shift ?? [0, 0];
    const place = o.place ?? o.trap !== undefined;
    const doShift = o.doShift ?? o.shift !== undefined;
    const input = fhevm.createEncryptedInput(addr, signers.defender.address);
    input.add8(t[0]).add8(t[1]).addBool(place).add8(f[0]).add8(f[1]).addBool(doShift);
    const enc = await input.encrypt();
    const h = enc.handles;
    const tx = await ghess.connect(signers.defender).defend(id, h[0], h[1], h[2], h[3], h[4], h[5], enc.inputProof);
    await tx.wait();
  }

  /** If the defender is waiting, he passes (a bluff turn) so the attacker can act. */
  async function ensureAttackerTurn(id: bigint) {
    if ((await info(id)).turn === DEFENDER) await defendRaw(id);
  }

  /** If the attacker is up, he burns a turn on a pointless far guess so the defender can act. */
  async function ensureDefenderTurn(id: bigint) {
    if ((await info(id)).turn === ATTACKER) await (await ghess.connect(signers.attacker).guess(id, 0, 0)).wait();
  }

  async function defend(id: bigint, o: Parameters<typeof defendRaw>[1] = {}) {
    await ensureDefenderTurn(id);
    await defendRaw(id, o);
  }

  async function pos(id: bigint, who: HardhatEthersSigner = signers.attacker): Promise<Pt> {
    const [hx, hy] = await ghess.getPosition(id);
    const x = await fhevm.userDecryptEuint(FhevmType.euint8, hx, addr, who);
    const y = await fhevm.userDecryptEuint(FhevmType.euint8, hy, addr, who);
    return [Number(x), Number(y)];
  }

  async function hp(id: bigint, who: HardhatEthersSigner = signers.attacker): Promise<number> {
    return Number(await fhevm.userDecryptEuint(FhevmType.euint8, await ghess.getHp(id), addr, who));
  }

  async function move(id: bigint, dx: number, dy: number, dist: number) {
    await ensureAttackerTurn(id);
    await (await ghess.connect(signers.attacker).move(id, dx, dy, dist)).wait();
  }

  async function guess(id: bigint, gx: number, gy: number): Promise<boolean> {
    await ensureAttackerTurn(id);
    await (await ghess.connect(signers.attacker).guess(id, gx, gy)).wait();
    return fhevm.userDecryptEbool(await ghess.getLastGuessHit(id), addr, signers.attacker);
  }

  async function flagOf(id: bigint): Promise<Pt> {
    const [fx, fy] = await ghess.getFlag(id);
    const x = await fhevm.userDecryptEuint(FhevmType.euint8, fx, addr, signers.defender);
    const y = await fhevm.userDecryptEuint(FhevmType.euint8, fy, addr, signers.defender);
    return [Number(x), Number(y)];
  }

  async function trapOf(id: bigint, i: number): Promise<{ at: Pt; live: boolean }> {
    const [tx, ty, live] = await ghess.getTrap(id, i);
    return {
      at: [
        Number(await fhevm.userDecryptEuint(FhevmType.euint8, tx, addr, signers.defender)),
        Number(await fhevm.userDecryptEuint(FhevmType.euint8, ty, addr, signers.defender)),
      ],
      live: await fhevm.userDecryptEbool(live, addr, signers.defender),
    };
  }

  async function rumble(id: bigint): Promise<boolean> {
    return fhevm.userDecryptEbool(await ghess.getLastRumble(id), addr, signers.attacker);
  }

  // =================================================================
  describe("core rules (3 starting traps)", function () {
    beforeEach(async function () {
      if (!(await deployWith(3))) this.skip();
    });

    it("a new game starts the attacker on (3,3) with 9 HP", async function () {
      const id = await start(DEFAULT);
      expect(await pos(id)).to.deep.eq([3, 3]);
      expect(await hp(id)).to.eq(9);
      expect((await info(id)).phase).to.eq(PHASE.Playing);
    });

    it("the defender can also see the attacker's position (so he can react), a stranger cannot", async function () {
      const id = await start(DEFAULT);
      expect(await pos(id, signers.defender)).to.deep.eq([3, 3]);
      let failed = false;
      try {
        await pos(id, signers.stranger);
      } catch {
        failed = true;
      }
      expect(failed, "a stranger must not be able to decrypt the attacker position").to.eq(true);
    });

    it("the attacker cannot decrypt the flag or the traps", async function () {
      const id = await start(DEFAULT);
      const [fx] = await ghess.getFlag(id);
      const [tx0] = await ghess.getTrap(id, 0);

      expect(await fhevm.userDecryptEuint(FhevmType.euint8, fx, addr, signers.defender)).to.eq(6n);
      expect(await fhevm.userDecryptEuint(FhevmType.euint8, tx0, addr, signers.defender)).to.eq(3n);

      for (const handle of [fx, tx0]) {
        let failed = false;
        try {
          await fhevm.userDecryptEuint(FhevmType.euint8, handle, addr, signers.attacker);
        } catch {
          failed = true;
        }
        expect(failed, "attacker must not read defender secrets").to.eq(true);
      }
    });

    it("an illegal flag (not on an edge) falls back to the corner (0,0)", async function () {
      const id = await create({ flag: [3, 3], traps: [[1, 1], [2, 2], [4, 4]] });
      expect(await flagOf(id)).to.deep.eq([0, 0]);
    });

    it("a trap coordinate above 6 is clamped onto the board", async function () {
      const id = await create({ flag: [6, 3], traps: [[200, 2], [1, 1], [2, 2]] });
      expect((await trapOf(id, 0)).at[0]).to.eq(6);
    });

    it("the defender cannot join his own game", async function () {
      const id = await create(DEFAULT);
      await expect(ghess.connect(signers.defender).join(id, false)).to.be.revertedWith("defender cannot attack");
    });

    it("a game locked to an invited attacker rejects everyone else", async function () {
      const id = await create(DEFAULT, signers.attacker.address);
      expect(await ghess.getInvited(id)).to.eq(signers.attacker.address);
      await expect(ghess.connect(signers.stranger).join(id, false)).to.be.revertedWith("not invited");
      await (await ghess.connect(signers.attacker).join(id, false)).wait();
      expect((await info(id)).phase).to.eq(PHASE.Seeding);
    });

    it("an open game (invited = 0) accepts any attacker", async function () {
      const id = await create(DEFAULT);
      await (await ghess.connect(signers.stranger).join(id, false)).wait();
      expect((await ghess.getInfo(id)).attacker).to.eq(signers.stranger.address);
    });

    it("a clear rook slide moves the attacker and costs no HP", async function () {
      const id = await start(DEFAULT);
      await move(id, 1, 0, 2); // (3,3) -> (5,3)
      expect(await pos(id)).to.deep.eq([5, 3]);
      expect(await hp(id)).to.eq(9);
    });

    it("a hidden trap stops a rook slide on the trap tile and deals 3 damage", async function () {
      const id = await start(DEFAULT);
      await move(id, 0, 1, 4); // path (3,4) (3,5)=trap -> stops on (3,5)
      expect(await pos(id)).to.deep.eq([3, 5]);
      expect(await hp(id)).to.eq(6);
    });

    it("a bishop slide that looks clear is caught by a trap partway along", async function () {
      const id = await start(DEFAULT, true);
      await move(id, 1, 1, 4); // (4,4) (5,5)=trap -> stops on (5,5)
      expect(await pos(id)).to.deep.eq([5, 5]);
      expect(await hp(id)).to.eq(6);
    });

    it("a slide stops at the board edge instead of wrapping around", async function () {
      const id = await start(DEFAULT);
      await move(id, -1, 0, 4); // (2,3) (1,3) (0,3) then off board
      expect(await pos(id)).to.deep.eq([0, 3]);
      expect(await hp(id)).to.eq(9);
    });

    it("a rook cannot move diagonally and a bishop cannot move straight", async function () {
      const rook = await start(DEFAULT);
      await ensureAttackerTurn(rook);
      await expect(ghess.connect(signers.attacker).move(rook, 1, 1, 1)).to.be.revertedWith("illegal for this piece");
      const bishop = await start(DEFAULT, true);
      await ensureAttackerTurn(bishop);
      await expect(ghess.connect(signers.attacker).move(bishop, 1, 0, 1)).to.be.revertedWith("illegal for this piece");
    });

    it("rejects bad distances and non-attackers", async function () {
      const id = await start(DEFAULT);
      await ensureAttackerTurn(id);
      await expect(ghess.connect(signers.attacker).move(id, 1, 0, 0)).to.be.revertedWith("bad distance");
      await expect(ghess.connect(signers.attacker).move(id, 1, 0, 5)).to.be.revertedWith("bad distance");
      await expect(ghess.connect(signers.stranger).move(id, 1, 0, 1)).to.be.revertedWith("only the attacker");
    });

    it("three trap hits kill the attacker and a dead attacker cannot move", async function () {
      const id = await start(DEADLY);
      await move(id, 1, 0, 1); // (4,3) trap, hp 6
      await move(id, -1, 0, 1); // back to (3,3)
      await move(id, 1, 0, 1); // hp 3
      await move(id, -1, 0, 1);
      await move(id, 1, 0, 1); // hp 0
      expect(await hp(id)).to.eq(0);
      expect(await pos(id)).to.deep.eq([4, 3]);
      await move(id, -1, 0, 1); // dead: the move is blocked
      expect(await pos(id)).to.deep.eq([4, 3]);
      expect(await hp(id)).to.eq(0);
    });

    it("a correct guess beside the flag captures it, a wrong or distant one does not", async function () {
      const id = await start(DEFAULT);
      expect(await guess(id, 6, 3), "too far away").to.eq(false);
      await move(id, 1, 0, 2); // (5,3), beside the flag on (6,3)
      expect(await guess(id, 6, 4), "wrong tile").to.eq(false);
      expect(await guess(id, 6, 3), "right tile").to.eq(true);
      const captured = await fhevm.userDecryptEbool(await ghess.getCaptured(id), addr, signers.attacker);
      expect(captured).to.eq(true);
      const turn = await fhevm.userDecryptEuint(FhevmType.euint8, await ghess.getCaptureTurn(id), addr, signers.attacker);
      expect(turn).to.eq(4n); // guess, move, guess, guess
    });

    it("rejects a guess off the board", async function () {
      const id = await start(DEFAULT);
      await ensureAttackerTurn(id);
      await expect(ghess.connect(signers.attacker).guess(id, 7, 0)).to.be.revertedWith("off board");
    });

    // ----------------------------------------------------- end of round and the audit
    async function endAndFinalize(id: bigint, ender: HardhatEthersSigner) {
      await (await ghess.connect(ender).endRound(id)).wait();
      const [fx, fy] = await ghess.getFlag(id);
      const handles: string[] = [
        await ghess.getCaptured(id),
        await ghess.getCaptureTurn(id),
        await ghess.getHp(id),
        fx,
        fy,
      ];
      for (let i = 0; i < 3; i++) handles.push((await ghess.getTrap(id, i))[0]);
      for (let i = 0; i < 3; i++) handles.push((await ghess.getTrap(id, i))[1]);
      for (let i = 0; i < 3; i++) handles.push((await ghess.getTrap(id, i))[2]);
      const result = await fhevm.publicDecrypt(handles);
      await (
        await ghess.connect(signers.stranger).finalize(id, result.abiEncodedClearValues, result.decryptionProof)
      ).wait();
    }

    it("after a capture the round can be ended and anyone can finalize and audit it", async function () {
      const id = await start(DEFAULT);
      await move(id, 1, 0, 2);
      await guess(id, 6, 3); // captured on turn 2
      await endAndFinalize(id, signers.attacker);

      const r = await ghess.getResult(id);
      expect(r.finished).to.eq(true);
      expect(r.captured).to.eq(true);
      expect(r.score).to.eq(2);
      expect(r.hpLeft).to.eq(9);

      // the audit reveals the defender's secrets to everyone
      const logs = await ghess.queryFilter(ghess.filters.Revealed(id));
      expect(logs.length).to.eq(1);
      expect([Number(logs[0].args.flagX), Number(logs[0].args.flagY)]).to.deep.eq([6, 3]);
      expect(logs[0].args.trapX.map(Number)).to.deep.eq([3, 5, 1]);
      expect(logs[0].args.trapY.map(Number)).to.deep.eq([5, 5, 1]);
      expect(logs[0].args.trapLive.map(Number)).to.deep.eq([1, 1, 1]);
    });

    it("a failed round scores the full 15-turn limit, and only the defender may end it after the limit", async function () {
      const id = await start(DEFAULT);
      for (let i = 0; i < 15; i++) await move(id, i % 2 === 0 ? 1 : -1, 0, 1); // (4,3) <-> (3,3), no traps there
      await expect(ghess.connect(signers.attacker).move(id, 1, 0, 1)).to.be.revertedWith("turn limit reached");
      await expect(ghess.connect(signers.stranger).endRound(id)).to.be.revertedWith("not allowed to end the round");
      await endAndFinalize(id, signers.defender);
      const r = await ghess.getResult(id);
      expect(r.captured).to.eq(false);
      expect(r.score).to.eq(15);
    });

    it("the defender cannot end a round early", async function () {
      const id = await start(DEFAULT);
      await expect(ghess.connect(signers.defender).endRound(id)).to.be.revertedWith("not allowed to end the round");
    });

    it("finalize is rejected before the round has ended", async function () {
      const id = await start(DEFAULT);
      await expect(ghess.connect(signers.stranger).finalize(id, "0x", "0x")).to.be.revertedWith("round not ended");
    });
  });

  // =================================================================
  describe("random first mover", function () {
    beforeEach(async function () {
      if (!(await deployWith(1))) this.skip();
    });

    it("nobody can act until the coin has been revealed with a valid proof", async function () {
      const id = await create(ONE_TRAP);
      await (await ghess.connect(signers.attacker).join(id, false)).wait();
      expect((await info(id)).phase).to.eq(PHASE.Seeding);

      await expect(ghess.connect(signers.attacker).move(id, 1, 0, 1)).to.be.revertedWith("not playing");
      await expect(defendRaw(id)).to.be.revertedWith("not playing");

      // a forged coin with a garbage proof is rejected
      await expect(ghess.connect(signers.stranger).revealFirst(id, ethers.ZeroHash, "0x1234")).to.be.reverted;
      expect((await info(id)).phase).to.eq(PHASE.Seeding);

      await reveal(id);
      expect((await info(id)).phase).to.eq(PHASE.Playing);
      await expect(reveal(id)).to.be.revertedWith("not seeding");
    });

    it("the revealed coin decides who moves first", async function () {
      const id = await create(ONE_TRAP);
      await (await ghess.connect(signers.attacker).join(id, false)).wait();
      const handle = await ghess.getFirstMoverHandle(id);
      const defenderStarts = await fhevm.publicDecryptEbool(handle);
      await reveal(id);
      expect((await info(id)).turn).to.eq(defenderStarts ? DEFENDER : ATTACKER);
      const logs = await ghess.queryFilter(ghess.filters.FirstMover(id));
      expect(logs[0].args.defenderStarts).to.eq(defenderStarts);
    });

    it("both players get to start first across many games", async function () {
      const seen = new Set<number>();
      for (let i = 0; i < 24 && seen.size < 2; i++) {
        const id = await start(ONE_TRAP);
        seen.add((await info(id)).turn);
      }
      expect(seen.size, "the coin should land both ways").to.eq(2);
    });
  });

  // =================================================================
  describe("defender turns (1 starting trap)", function () {
    beforeEach(async function () {
      if (!(await deployWith(1))) this.skip();
    });

    it("turns strictly alternate", async function () {
      const id = await start(ONE_TRAP);
      await ensureAttackerTurn(id);
      await (await ghess.connect(signers.attacker).move(id, 1, 0, 1)).wait();
      await expect(ghess.connect(signers.attacker).move(id, -1, 0, 1)).to.be.revertedWith("not your turn");
      await expect(ghess.connect(signers.attacker).guess(id, 0, 0)).to.be.revertedWith("not your turn");
      await defendRaw(id);
      await expect(defendRaw(id)).to.be.revertedWith("not your turn");
      await expect(
        ghess.connect(signers.stranger).defend(id, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash, "0x"),
      ).to.be.revertedWith("only the defender");
    });

    it("only the starting traps exist before the defender deploys any", async function () {
      const id = await start(ONE_TRAP);
      expect((await trapOf(id, 0)).live).to.eq(true);
      expect((await trapOf(id, 1)).live).to.eq(false);
      expect((await trapOf(id, 2)).live).to.eq(false);
    });

    it("a trap deployed during play catches the attacker", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [3, 5] });
      await move(id, 0, 1, 4); // (3,4) then the new trap on (3,5)
      expect(await pos(id)).to.deep.eq([3, 5]);
      expect(await hp(id)).to.eq(6);
    });

    it("a bluff (place = false) leaves no trap, even with coordinates on the attacker's path", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [3, 5], place: false });
      await move(id, 0, 1, 4); // (3,4) (3,5) (3,6) then off board
      expect(await pos(id)).to.deep.eq([3, 6]);
      expect(await hp(id)).to.eq(9);
      expect((await trapOf(id, 1)).live).to.eq(false);
    });

    it("a trap cannot be deployed on the attacker's own tile", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [3, 3] });
      expect((await trapOf(id, 1)).live).to.eq(false);
    });

    it("deploying on an existing trap wastes the turn but not a slot", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [3, 5] });
      await defend(id, { trap: [3, 5] }); // duplicate
      expect((await trapOf(id, 1)).live).to.eq(true);
      expect((await trapOf(id, 2)).live).to.eq(false);
    });

    it("the hand holds 3 traps in total, so a 4th deployment does nothing", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [3, 5] });
      await defend(id, { trap: [5, 5] });
      await defend(id, { trap: [1, 1] }); // hand is full: slot 0 (start trap) + 2 deployed
      expect((await trapOf(id, 0)).at).to.deep.eq([6, 0]);
      expect((await trapOf(id, 1)).at).to.deep.eq([3, 5]);
      expect((await trapOf(id, 2)).at).to.deep.eq([5, 5]);
    });

    it("rumble tells the attacker only that a trap was really deployed within 2 tiles of him", async function () {
      const id = await start(ONE_TRAP); // attacker on (3,3)
      await defend(id, { trap: [4, 4] }); // 1 tile away, real
      expect(await rumble(id), "near and real").to.eq(true);

      await defend(id, { trap: [3, 4], place: false }); // near but a bluff
      expect(await rumble(id), "near but fake").to.eq(false);

      await defend(id, { trap: [0, 6] }); // real but far (3 columns away)
      expect(await rumble(id), "real but far").to.eq(false);

      await defend(id); // pass
      expect(await rumble(id), "pass").to.eq(false);
    });

    it("the defender can move the flag one step along the edge, and a guess then needs the new tile", async function () {
      const id = await start(ONE_TRAP); // flag on (6,3)
      await move(id, 1, 0, 2); // attacker on (5,3)
      await defend(id, { shift: [6, 4] });
      expect(await flagOf(id)).to.deep.eq([6, 4]);
      expect(await guess(id, 6, 3), "old tile").to.eq(false);
      await ensureAttackerTurn(id);
      expect(await guess(id, 6, 4), "new tile").to.eq(true);
    });

    it("illegal flag moves are ignored: off the edge, two steps away, or a bluff", async function () {
      const id = await start(ONE_TRAP); // flag on (6,3)
      await defend(id, { shift: [5, 3] }); // not an edge tile
      expect(await flagOf(id)).to.deep.eq([6, 3]);
      await defend(id, { shift: [6, 5] }); // two steps
      expect(await flagOf(id)).to.deep.eq([6, 3]);
      await defend(id, { shift: [6, 2], doShift: false }); // legal tile, but a bluff
      expect(await flagOf(id)).to.deep.eq([6, 3]);
      await defend(id, { shift: [6, 2] }); // legal
      expect(await flagOf(id)).to.deep.eq([6, 2]);
    });

    it("a trap and a flag move can happen in the same turn", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [2, 3], shift: [6, 4] });
      expect((await trapOf(id, 1)).at).to.deep.eq([2, 3]);
      expect(await flagOf(id)).to.deep.eq([6, 4]);
    });

    it("traps deployed mid-game appear in the final audit", async function () {
      const id = await start(ONE_TRAP);
      await defend(id, { trap: [3, 5] });
      await (await ghess.connect(signers.attacker).endRound(id)).wait();
      const [fx, fy] = await ghess.getFlag(id);
      const handles: string[] = [
        await ghess.getCaptured(id),
        await ghess.getCaptureTurn(id),
        await ghess.getHp(id),
        fx,
        fy,
      ];
      for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) handles.push((await ghess.getTrap(id, i))[k]);
      const res = await fhevm.publicDecrypt(handles);
      await (await ghess.connect(signers.stranger).finalize(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
      const logs = await ghess.queryFilter(ghess.filters.Revealed(id));
      expect(logs[0].args.trapLive.map(Number)).to.deep.eq([1, 1, 0]);
      expect(Number(logs[0].args.trapX[1])).to.eq(3);
      expect(Number(logs[0].args.trapY[1])).to.eq(5);
    });

    // ----------------------------------------------------- stalling
    it("an idle defender can be skipped once the 20-second clock runs out", async function () {
      const id = await start(ONE_TRAP);
      await ensureAttackerTurn(id);
      await (await ghess.connect(signers.attacker).move(id, 1, 0, 1)).wait(); // now the defender is up
      expect((await info(id)).turn).to.eq(DEFENDER);

      await expect(ghess.connect(signers.attacker).claimTimeout(id)).to.be.revertedWith("too early");
      await time.increase(TURN_SECONDS + 1);
      await expect(ghess.connect(signers.defender).claimTimeout(id)).to.be.revertedWith("only the waiting player");

      await (await ghess.connect(signers.attacker).claimTimeout(id)).wait();
      expect((await info(id)).turn).to.eq(ATTACKER);
    });

    it("an idle attacker loses a turn from his 15-turn budget", async function () {
      const id = await start(ONE_TRAP);
      await ensureDefenderTurn(id);
      await defendRaw(id); // now the attacker is up
      const before = (await info(id)).turnsUsed;
      await time.increase(TURN_SECONDS + 1);
      await (await ghess.connect(signers.defender).claimTimeout(id)).wait();
      const after = await info(id);
      expect(after.turn).to.eq(DEFENDER);
      expect(after.turnsUsed).to.eq(before + 1);
    });
  });
});