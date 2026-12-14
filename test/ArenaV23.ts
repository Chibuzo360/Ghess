import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { readFileSync } from "fs";
import * as path from "path";
import * as ts from "typescript";

// The app's own rules, loaded from the real file. frontend/ is an ES module package and Hardhat's tests are not, so
// it cannot simply be imported: compile it here instead. (rules.ts has no imports of its own.)
function loadRules(): any {
  const source = readFileSync(path.join(__dirname, "../frontend/src/rules.ts"), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} as any };
  new Function("exports", "module", js)(mod.exports, mod);
  return mod.exports;
}
const { act, botTurn, checkLimit, damageOf, hpNow, newState, pass, resolveKill, totalHp, KILL_LIMIT, MAX, PAWN } = loadRules();
type Player = 0 | 1;
type State = any;

const NO_TARGET = 255;

describe("GhessArena v2.4: kill limit, pawn reach, cancel, app agreement", function () {
  this.timeout(600000);
  let arena: any, addr: string, players: any[];

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    players = (await ethers.getSigners()).slice(0, 2);
    arena = await (await ethers.getContractFactory("GhessArena")).deploy(90, 2);
    addr = await arena.getAddress();
  });

  const traps = async (who: any) => {
    const input = fhevm.createEncryptedInput(addr, who.address);
    for (const t of [0, 1, 2]) input.add8(t); // all in row 2, far from most fights
    const e = await input.encrypt();
    return [e.handles, e.inputProof] as const;
  };
  const create = async () => {
    await (await arena.connect(players[0]).createGame([0, 1], ...(await traps(players[0])))).wait();
    return (await arena.nextGameId()) - 1n;
  };
  const start = async () => {
    const id = await create();
    await (await arena.connect(players[1]).join(id, [0, 1], ...(await traps(players[1])))).wait();
    const r = await fhevm.publicDecrypt([await arena.getFirstMoverHandle(id)]);
    await (await arena.revealFirst(id, r.abiEncodedClearValues, r.decryptionProof)).wait();
    return id;
  };
  const resolve = async (id: bigint) => {
    const r = await fhevm.publicDecrypt([(await arena.getPending(id)).bit]);
    await (await arena.resolve(id, r.abiEncodedClearValues, r.decryptionProof)).wait();
  };

  it("a pawn reaches all 8 neighbours and nothing further", async function () {
    for (const [ex, ey] of [[2, 2], [3, 2], [4, 2], [2, 3], [4, 3], [2, 4], [3, 4], [4, 4]]) expect(await arena.inReach(PAWN, 3, 3, ex, ey)).to.eq(true);
    expect(await arena.inReach(PAWN, 3, 3, 3, 5)).to.eq(false);
    expect(await arena.inReach(2 /* bishop */, 3, 3, 3, 4)).to.eq(false);
  });

  it("the app counts a due storm surge before saying what an attack will do", async function () {
    const s = newState(0, [], [], [[0, 1], [0, 1]]);
    s.turnsUsed = [10, 10]; // a surge is due
    s.kills = [KILL_LIMIT, 0];
    s.units[1][5] = { ...s.units[1][5], x: 0, y: 3, hp: 2 }; // an edge pawn: the surge takes it to 1
    expect(damageOf(s, 0, 5, 5)).to.eq(0);
  });

  it("only the creator can cancel, and only before someone joins", async function () {
    const id = await create();
    await expect(arena.connect(players[1]).cancelGame(id)).to.be.revertedWith("nothing to cancel");
    await (await arena.connect(players[0]).cancelGame(id)).wait();
    expect((await arena.getResult(id)).reason).to.eq(5);
    await expect(arena.connect(players[1]).join(id, [0, 1], ...(await traps(players[1])))).to.be.revertedWith("not open");
    const started = await start();
    await expect(arena.connect(players[0]).cancelGame(started)).to.be.revertedWith("nothing to cancel");
  });

  /** Plays greedy games with the app's own rules (never touching a King) and checks the chain agrees every turn. */
  it("after 4 kills an attack stops at 1 HP, and two spent players are decided on HP", async function () {
    let sawWound = false, sawBothOut = false;
    for (let game = 0; game < 12 && !(sawWound && sawBothOut); game++) {
      const id = await start();
      const king = await Promise.all([0, 1].map(async (p) =>
        Number(await fhevm.userDecryptEuint(FhevmType.euint8, await arena.getKingHandle(id, p), addr, players[p]))));
      let s: State = newState(Number((await arena.getInfo(id)).turn) as Player, [], [], [[0, 1], [0, 1]]);
      s.king = [king[0], king[1]];
      s.traps = [[{ x: 0, y: 2 }, { x: 1, y: 2 }, { x: 2, y: 2 }], []];

      while (!s.over) {
        const p = s.turn, e = (1 - p) as Player;
        const hidden = { ...s, units: [s.units[0], s.units[1]] as State["units"], trapUsed: [[true, true, true], [true, true, true]] as State["trapUsed"] };
        let m = botTurn(hidden, p);
        // never finish a King: the game must run long enough to use up the kills (the King stays on the board)
        if (m.kind === "act" && m.target === king[e] && damageOf(s, p, m.unit, m.target) >= hpNow(s, e, m.target)) m = { kind: "pass" };
        if (m.kind !== "act") {
          await (await arena.connect(players[p]).pass(id)).wait();
          s = pass(s, p); // a pass also triggers a due storm surge
        } else {
          const spent = s.kills[p] >= KILL_LIMIT;
          const hp = m.target === null ? 0 : s.units[e][m.target].hp;
          if (m.target !== null) expect(damageOf(s, p, m.unit, m.target)).to.be.greaterThan(0);
          await (await arena.connect(players[p]).act(id, m.unit, m.to.x, m.to.y, m.target ?? NO_TARGET)).wait();
          s = act(s, p, m.unit, m.to, m.target);
          if (spent && m.target !== null && s.units[e][m.target].hp === 1 && hp > 1) sawWound = true;
          if (s.pending) { await resolve(id); s = resolveKill(s); }
        }
        const chain = await arena.getUnits(id);
        const all = [...s.units[0], ...s.units[1]] as any[];
        expect(Array.from(chain.xs, Number)).to.deep.eq(all.map((u) => u.x)); // squares too: kills move the striker
        expect(Array.from(chain.ys, Number)).to.deep.eq(all.map((u) => u.y));
        expect(Array.from(chain.hps, Number)).to.deep.eq([...s.units[0], ...s.units[1]].map((u: any) => u.hp));
        expect(Array.from(await arena.getKills(id), Number)).to.deep.eq(s.kills);
        if (!s.over) {
          s = checkLimit(s);
          if (s.over?.reason === "limit") await (await arena.endByLimit(id)).wait();
        }
      }
      const res = await arena.getResult(id);
      expect(res.finished).to.eq(true);
      const want = s.over.winner === null ? ethers.ZeroAddress : players[s.over.winner].address;
      expect(res.winner).to.eq(want);
      expect(Number(res.reason)).to.eq({ king: 1, limit: 2, kills: 4 }[s.over.reason as "king" | "limit" | "kills"]);
      if (s.over.reason === "kills") sawBothOut = true;
      console.log(`      game ${game + 1}: ended by ${s.over.reason}, kills ${s.kills}, HP ${totalHp(s, 0)} v ${totalHp(s, 1)}`);
    }
    console.log("      saw a spent attack stop at 1 HP:", sawWound, "| saw both run out:", sawBothOut);
    expect(sawWound, "never exercised the 1 HP floor").to.eq(true);
    expect(sawBothOut, "never exercised both running out").to.eq(true);
  });
});