import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { Ghess, Ghess__factory, GhessMatch, GhessMatch__factory } from "../types";
import { expect } from "chai";

// Two players play a match. `p1` creates it, `p2` joins it. A coin picks who defends in round 1.
const TURN_SECONDS = 20;
const PHASE = { Open: 0, Seeding: 1, Playing: 2, Settled: 3 };
const GAME_PHASE = { Open: 0, Seeding: 1, Playing: 2, Ending: 3, Finished: 4 };
const ATTACKER = 0;
const DEFENDER = 1;

type Pt = [number, number];
// flag on (6,3). One far trap that never gets in the way. The attacker starts on (3,3).
const FLAG: Pt = [6, 3];
const FAR_TRAP: Pt = [6, 0];

describe("GhessMatch", function () {
  let p1: HardhatEthersSigner;
  let p2: HardhatEthersSigner;
  let stranger: HardhatEthersSigner;
  let ghess: Ghess;
  let ghessAddr: string;
  let match: GhessMatch;

  before(async function () {
    const s = await ethers.getSigners();
    p1 = s[1];
    p2 = s[2];
    stranger = s[3];
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    ghess = (await ((await ethers.getContractFactory("Ghess")) as Ghess__factory).deploy(TURN_SECONDS, 1)) as Ghess;
    ghessAddr = await ghess.getAddress();
    match = (await ((await ethers.getContractFactory("GhessMatch")) as GhessMatch__factory).deploy(ghessAddr)) as GhessMatch;
  });

  // ------------------------------------------------------------- match helpers
  async function reveal(matchId: bigint) {
    const res = await fhevm.publicDecrypt([await match.getOrderHandle(matchId)]);
    await (await match.connect(stranger).revealOrder(matchId, res.abiEncodedClearValues, res.decryptionProof)).wait();
  }

  /** p1 creates, p2 joins, the coin is revealed. Returns the id and who defends round 1. */
  async function startMatch() {
    await (await match.connect(p1).createMatch()).wait();
    const id = (await match.nextMatchId()) - 1n;
    await (await match.connect(p2).joinMatch(id)).wait();
    await reveal(id);
    const m = await match.getMatch(id);
    const d1 = m.defenderRound1 === p1.address ? p1 : p2;
    const a1 = d1 === p1 ? p2 : p1;
    return { id, d1, a1 };
  }

  // ------------------------------------------------------------- Ghess helpers
  async function createGame(defender: HardhatEthersSigner, invited: string): Promise<bigint> {
    const input = fhevm.createEncryptedInput(ghessAddr, defender.address);
    input.add8(FLAG[0]).add8(FLAG[1]);
    for (let i = 0; i < 3; i++) input.add8(FAR_TRAP[0]);
    for (let i = 0; i < 3; i++) input.add8(FAR_TRAP[1]);
    const enc = await input.encrypt();
    const h = enc.handles;
    await (
      await ghess.connect(defender).createGame(h[0], h[1], [h[2], h[3], h[4]], [h[5], h[6], h[7]], invited, enc.inputProof)
    ).wait();
    return (await ghess.nextGameId()) - 1n;
  }

  async function revealCoin(gameId: bigint) {
    const res = await fhevm.publicDecrypt([await ghess.getFirstMoverHandle(gameId)]);
    await (await ghess.connect(stranger).revealFirst(gameId, res.abiEncodedClearValues, res.decryptionProof)).wait();
  }

  async function turnOf(gameId: bigint) {
    return Number((await ghess.getInfo(gameId)).turn);
  }

  async function pass(gameId: bigint, defender: HardhatEthersSigner) {
    const input = fhevm.createEncryptedInput(ghessAddr, defender.address);
    input.add8(0).add8(0).addBool(false).add8(0).add8(0).addBool(false);
    const enc = await input.encrypt();
    const h = enc.handles;
    await (await ghess.connect(defender).defend(gameId, h[0], h[1], h[2], h[3], h[4], h[5], enc.inputProof)).wait();
  }

  /** Run a whole Ghess round and finalize it. The attacker either captures on turn `captureOnTurn` or fails. */
  async function playRound(
    gameId: bigint,
    defender: HardhatEthersSigner,
    attacker: HardhatEthersSigner,
    captureOnTurn: number | "fail",
  ) {
    await (await ghess.connect(attacker).join(gameId, false)).wait();
    await revealCoin(gameId);

    const attackerTurn = async () => {
      if ((await turnOf(gameId)) === DEFENDER) await pass(gameId, defender);
    };

    if (captureOnTurn === "fail") {
      for (let i = 0; i < 15; i++) {
        await attackerTurn();
        await (await ghess.connect(attacker).move(gameId, i % 2 === 0 ? 1 : -1, 0, 1)).wait();
      }
      // the defender ends a round once the attacker has used all 15 turns
      await finish(gameId, defender);
      return;
    }

    // turn 1: move to (5,3). Then waste guesses on a far tile until the winning guess lands on `captureOnTurn`.
    await attackerTurn();
    await (await ghess.connect(attacker).move(gameId, 1, 0, 2)).wait();
    for (let t = 2; t < captureOnTurn; t++) {
      await attackerTurn();
      await (await ghess.connect(attacker).guess(gameId, 0, 0)).wait();
    }
    await attackerTurn();
    await (await ghess.connect(attacker).guess(gameId, FLAG[0], FLAG[1])).wait();
    await finish(gameId, attacker);
  }

  async function finish(gameId: bigint, ender: HardhatEthersSigner) {
    await (await ghess.connect(ender).endRound(gameId)).wait();
    const [fx, fy] = await ghess.getFlag(gameId);
    const handles: string[] = [
      await ghess.getCaptured(gameId),
      await ghess.getCaptureTurn(gameId),
      await ghess.getHp(gameId),
      fx,
      fy,
    ];
    for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) handles.push((await ghess.getTrap(gameId, i))[k]);
    const res = await fhevm.publicDecrypt(handles);
    await (await ghess.connect(stranger).finalize(gameId, res.abiEncodedClearValues, res.decryptionProof)).wait();
  }

  /** The defender creates and links the round's game, locked to his opponent. */
  async function setupRound(matchId: bigint, round: number, defender: HardhatEthersSigner, attacker: HardhatEthersSigner) {
    const gameId = await createGame(defender, attacker.address);
    await (await match.connect(defender).linkRound(matchId, round, gameId)).wait();
    return gameId;
  }

  // =================================================================
  describe("setting up the match", function () {
    it("the creator cannot join his own match, and nothing can be linked before the coin is revealed", async function () {
      await (await match.connect(p1).createMatch()).wait();
      await expect(match.connect(p1).joinMatch(0)).to.be.revertedWith("cannot play yourself");
      await expect(match.connect(p1).linkRound(0, 1, 0)).to.be.revertedWith("not playing");

      await (await match.connect(p2).joinMatch(0)).wait();
      expect((await match.getMatch(0)).phase).to.eq(PHASE.Seeding);
      await expect(match.connect(p1).linkRound(0, 1, 0)).to.be.revertedWith("not playing");
      await expect(match.connect(stranger).joinMatch(0)).to.be.revertedWith("not open");

      // a forged coin is rejected
      await expect(match.connect(stranger).revealOrder(0, ethers.ZeroHash, "0x1234")).to.be.reverted;
      expect((await match.getMatch(0)).phase).to.eq(PHASE.Seeding);

      await reveal(0n);
      expect((await match.getMatch(0)).phase).to.eq(PHASE.Playing);
      await expect(reveal(0n)).to.be.revertedWith("not seeding");
    });

    it("the revealed coin decides who defends round 1, and both players get to defend first across matches", async function () {
      const seen = new Set<string>();
      for (let i = 0; i < 24 && seen.size < 2; i++) {
        await (await match.connect(p1).createMatch()).wait();
        const id = (await match.nextMatchId()) - 1n;
        await (await match.connect(p2).joinMatch(id)).wait();
        const creatorFirst = await fhevm.publicDecryptEbool(await match.getOrderHandle(id));
        await reveal(id);
        const d1 = (await match.getMatch(id)).defenderRound1;
        expect(d1).to.eq(creatorFirst ? p1.address : p2.address);
        seen.add(d1);
      }
      expect(seen.size, "the coin should land both ways").to.eq(2);
    });
  });

  // =================================================================
  describe("linking the two games", function () {
    it("only the defender of that round can link it, and round 2 belongs to the other player", async function () {
      const { id, d1, a1 } = await startMatch();
      const g1 = await createGame(d1, a1.address);
      await expect(match.connect(a1).linkRound(id, 1, g1)).to.be.revertedWith("not the defender of this round");
      await expect(match.connect(stranger).linkRound(id, 1, g1)).to.be.revertedWith("not the defender of this round");
      await expect(match.connect(d1).linkRound(id, 0, g1)).to.be.revertedWith("round must be 1 or 2");
      await expect(match.connect(d1).linkRound(id, 3, g1)).to.be.revertedWith("round must be 1 or 2");
      // d1 is the attacker in round 2, so he may not link round 2
      await expect(match.connect(d1).linkRound(id, 2, g1)).to.be.revertedWith("not the defender of this round");

      await (await match.connect(d1).linkRound(id, 1, g1)).wait();
      expect(await match.getLinked(id)).to.deep.eq([true, false]);
      await expect(match.connect(d1).linkRound(id, 1, g1)).to.be.revertedWith("round already linked");

      const g2 = await createGame(a1, d1.address);
      await (await match.connect(a1).linkRound(id, 2, g2)).wait();
      expect(await match.getLinked(id)).to.deep.eq([true, true]);
      const m = await match.getMatch(id);
      expect([m.gameRound1, m.gameRound2]).to.deep.eq([g1, g2]);
    });

    it("rejects a game that is open to everyone or locked to the wrong person", async function () {
      const { id, d1, a1 } = await startMatch();
      const openGame = await createGame(d1, ethers.ZeroAddress);
      await expect(match.connect(d1).linkRound(id, 1, openGame)).to.be.revertedWith("game not locked to the opponent");
      const wrongSeat = await createGame(d1, stranger.address);
      await expect(match.connect(d1).linkRound(id, 1, wrongSeat)).to.be.revertedWith("game not locked to the opponent");
      // a game made by someone else cannot be claimed either
      const theirs = await createGame(a1, d1.address);
      await expect(match.connect(d1).linkRound(id, 1, theirs)).to.be.revertedWith("wrong defender");
    });

    it("rejects a game made before the match began, and a game that does not exist", async function () {
      await (await match.connect(p1).createMatch()).wait();
      await (await match.connect(p2).joinMatch(0)).wait();
      const oldGame = await createGame(p1, p2.address); // created while the match is still Seeding
      const oldGame2 = await createGame(p2, p1.address);
      await reveal(0n);
      const m = await match.getMatch(0);
      const d1 = m.defenderRound1 === p1.address ? p1 : p2;
      const old = d1 === p1 ? oldGame : oldGame2;
      await expect(match.connect(d1).linkRound(0, 1, old)).to.be.revertedWith("game not created after the match began");
      await expect(match.connect(d1).linkRound(0, 1, 9999)).to.be.revertedWith("game not created after the match began");
    });

    it("rejects a game that already started or already belongs to a match", async function () {
      const { id, d1, a1 } = await startMatch();
      const started = await createGame(d1, a1.address);
      await playRound(started, d1, a1, 2); // played and finished before being linked
      await expect(match.connect(d1).linkRound(id, 1, started)).to.be.revertedWith("game already over");

      // two matches are both running before the game exists, so the game is new for either of them
      await (await match.connect(p1).createMatch()).wait();
      const other = (await match.nextMatchId()) - 1n;
      await (await match.connect(p2).joinMatch(other)).wait();
      await reveal(other);
      const g = await createGame(d1, a1.address);
      await (await match.connect(d1).linkRound(id, 1, g)).wait();
      const d1Other = (await match.getMatch(other)).defenderRound1;
      const roundInOther = d1Other === d1.address ? 1 : 2;
      await expect(match.connect(d1).linkRound(other, roundInOther, g)).to.be.revertedWith("game already in a match");
      expect(await match.gameInMatch(g)).to.eq(true);
    });
  });

  // =================================================================
  describe("scoring", function () {
    it("settle waits until both rounds are linked and finished", async function () {
      const { id, d1, a1 } = await startMatch();
      await expect(match.connect(stranger).settle(id)).to.be.revertedWith("both rounds must be linked");
      const g1 = await setupRound(id, 1, d1, a1);
      const g2 = await setupRound(id, 2, a1, d1);
      await expect(match.connect(stranger).settle(id)).to.be.revertedWith("both rounds must be finished");
      await playRound(g1, d1, a1, 2);
      await expect(match.connect(stranger).settle(id)).to.be.revertedWith("both rounds must be finished");
      await playRound(g2, a1, d1, 2);
      await (await match.connect(stranger).settle(id)).wait();
      await expect(match.connect(stranger).settle(id)).to.be.revertedWith("not playing");
    });

    it("the player with the lower total turns wins, whoever defended first", async function () {
      const { id, d1, a1 } = await startMatch();
      const g1 = await setupRound(id, 1, d1, a1);
      const g2 = await setupRound(id, 2, a1, d1);
      await playRound(g1, d1, a1, 2); // a1 captures on turn 2
      await playRound(g2, a1, d1, 4); // d1 needs 4 turns
      await (await match.connect(stranger).settle(id)).wait();

      const r = await match.getResult(id);
      expect(r.settled).to.eq(true);
      expect(r.draw).to.eq(false);
      expect(r.winner).to.eq(a1.address);
      const score = (who: HardhatEthersSigner) => (who.address === p1.address ? r.creatorScore : r.joinerScore);
      expect(score(a1)).to.eq(2);
      expect(score(d1)).to.eq(4);
      expect((await match.getMatch(id)).phase).to.eq(PHASE.Settled);
    });

    it("a failed round counts 15 turns, so a capture beats it", async function () {
      const { id, d1, a1 } = await startMatch();
      const g1 = await setupRound(id, 1, d1, a1);
      const g2 = await setupRound(id, 2, a1, d1);
      await playRound(g1, d1, a1, "fail"); // a1 never captures
      await playRound(g2, a1, d1, 3); // d1 captures on turn 3
      await (await match.connect(stranger).settle(id)).wait();

      const r = await match.getResult(id);
      expect(r.winner).to.eq(d1.address);
      const score = (who: HardhatEthersSigner) => (who.address === p1.address ? r.creatorScore : r.joinerScore);
      expect(score(a1)).to.eq(15);
      expect(score(d1)).to.eq(3);
    });

    it("equal totals are a draw", async function () {
      const { id, d1, a1 } = await startMatch();
      const g1 = await setupRound(id, 1, d1, a1);
      const g2 = await setupRound(id, 2, a1, d1);
      await playRound(g1, d1, a1, 3);
      await playRound(g2, a1, d1, 3);
      await (await match.connect(stranger).settle(id)).wait();

      const r = await match.getResult(id);
      expect(r.draw).to.eq(true);
      expect(r.winner).to.eq(ethers.ZeroAddress);
      expect(r.creatorScore).to.eq(3);
      expect(r.joinerScore).to.eq(3);
    });

    it("a locked game cannot be joined by a stranger mid-match", async function () {
      const { id, d1, a1 } = await startMatch();
      const g1 = await setupRound(id, 1, d1, a1);
      await expect(ghess.connect(stranger).join(g1, false)).to.be.revertedWith("not invited");
    });
  });
});
