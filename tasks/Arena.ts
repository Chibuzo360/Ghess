import { FhevmType } from "@fhevm/hardhat-plugin";
import { task } from "hardhat/config";

/**
 * Plays a short real fight on GhessArena v2 and prints how long every step takes.
 *   Local : npx hardhat node   (other terminal)
 *           npx hardhat --network localhost deploy --tags Arena
 *           npx hardhat --network localhost task:arena-smoke
 *   Sepolia: npx hardhat --network sepolia deploy --tags Arena
 *            npx hardhat --network sepolia task:arena-smoke
 * Account 0 plays south (player 0), account 1 plays north (player 1).
 *
 * What it proves live:
 *   1. both players hide 3 traps (encrypted inputs) and get a secret King and a coin (onchain randomness)
 *   2. an enemy walks onto a hidden Mine, the owner springs it, the KMS answers "hit", damage lands
 *   3. a second hidden trap on the same tile finishes the unit, which triggers the "was it the King?" check
 */
task("task:arena-smoke", "Plays a short fight and times each step")
  .addOptionalParam("address", "Use this already deployed GhessArena instead of the saved deployment")
  .setAction(async function (args, hre) {
  const { ethers, fhevm, deployments } = hre;
  await fhevm.initializeCLIApi();

  const [a, b] = await ethers.getSigners();
  const players = [a, b];
  const arenaAddr = args.address ?? (await deployments.get("GhessArena")).address;
  const arena = await ethers.getContractAt("GhessArena", arenaAddr);
  const NO_TARGET = 255;
  const KNIGHT = 0;
  const MINE = 0, VENOM = 2;

  let t0 = Date.now();
  const lap = (label: string) => {
    console.log(`${label.padEnd(44)} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    t0 = Date.now();
  };

  if (hre.network.name === "sepolia") {
    const bal = await ethers.provider.getBalance(b.address);
    if (bal < ethers.parseEther("0.02")) {
      await (await a.sendTransaction({ to: b.address, value: ethers.parseEther("0.03") })).wait();
      lap("fund player 1");
    }
  }

  // A trap is one tile number y * 8 + x. The contract repairs it into the neutral zone (tiles 16..47) as
  // 16 + (value mod 32), so a client sends tile - 16.
  const encTraps = async (signer: any, tiles: [number, number][]) => {
    const input = fhevm.createEncryptedInput(arenaAddr, signer.address);
    tiles.forEach(([x, y]) => input.add8(y * 8 + x - 16));
    const enc = await input.encrypt();
    const h = enc.handles;
    return { tiles: [h[0], h[1], h[2]] as any, proof: enc.inputProof };
  };

  // Player 0: Mine and Venom hidden on the same tile (3,2), Snare somewhere else.
  const e0 = await encTraps(a, [[3, 2], [4, 3], [3, 2]]);
  lap("encrypt p0 traps (client side)");
  await (await arena.connect(a).createGame([KNIGHT, 1], e0.tiles, e0.proof)).wait();
  const id = (await arena.nextGameId()) - 1n;
  lap("createGame (3 hidden traps)");

  const e1 = await encTraps(b, [[5, 4], [6, 4], [7, 4]]);
  lap("encrypt p1 traps (client side)");
  await (await arena.connect(b).join(id, [KNIGHT, 3], e1.tiles, e1.proof)).wait();
  lap("join (traps + kings + coin)");

  const coin = await fhevm.publicDecrypt([await arena.getFirstMoverHandle(id)]);
  lap("public decrypt of the coin");
  await (await arena.connect(a).revealFirst(id, coin.abiEncodedClearValues, coin.decryptionProof)).wait();
  lap("revealFirst");

  const k0 = Number(await fhevm.userDecryptEuint(FhevmType.euint8, await arena.getKingHandle(id, 0), arenaAddr, a));
  lap("private decrypt of my King");
  const th = await arena.getTrapHandles(id, 0);
  const mine = [];
  for (let i = 0; i < 3; i++) {
    const t = Number(await fhevm.userDecryptEuint(FhevmType.euint8, th[i], arenaAddr, a));
    mine.push(`(${t % 8},${Math.floor(t / 8)})`);
  }
  lap("private decrypt of my 3 traps");
  console.log(`player 0's secret King is unit ${k0}; his traps (Mine, Snare, Venom) sit on ${mine.join(" ")}`);

  const turnOf = async () => Number((await arena.getInfo(id)).turn);
  const ready = async (p: number) => {
    if ((await turnOf()) !== p) {
      await (await arena.connect(players[1 - p]).pass(id)).wait();
      lap("  opponent passes (plain tx)");
    }
  };
  const resolve = async (label: string) => {
    const pending = await arena.getPending(id);
    const res = await fhevm.publicDecrypt([pending.bit]);
    lap(`public decrypt: ${label}`);
    await (await arena.connect(b).resolve(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
    lap(`resolve (${label})`);
  };

  // player 1's Knight walks onto the hidden Mine
  await ready(1);
  await (await arena.connect(b).act(id, KNIGHT, 3, 2, NO_TARGET)).wait();
  lap("p1 Knight steps on (3,2) (plain tx)");

  await (await arena.connect(a).springTrap(id, MINE, KNIGHT)).wait();
  lap("p0 springTrap Mine (1 FHE op)");
  await resolve("did the Mine hit?");
  console.log(`   enemy Knight HP now ${(await arena.getUnits(id)).hps[8 + KNIGHT]} (was 4)`);

  // p0 ends the turn, p1 passes, and the Venom on the same tile finishes the 1-HP Knight
  await (await arena.connect(a).pass(id)).wait();
  lap("p0 passes (plain tx)");
  await (await arena.connect(b).pass(id)).wait();
  lap("p1 passes (plain tx)");
  await (await arena.connect(a).springTrap(id, VENOM, KNIGHT)).wait();
  lap("p0 springTrap Venom (1 FHE op)");
  await resolve("did the Venom hit?");

  const info = await arena.getInfo(id);
  if (Number(info.phase) === 3) {
    await resolve("was the Knight the King?");
  }

  const r = await arena.getResult(id);
  console.log(`\nfinished=${r.finished} winner=${r.winner} reason=${r.reason}`);
  console.log(
    r.finished
      ? "The Knight WAS player 1's King, so the game ended."
      : "The Knight was not the King, so the game goes on. Run again for a different draw.",
  );
});
