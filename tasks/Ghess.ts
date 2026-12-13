import { task } from "hardhat/config";

/**
 * Plays ONE full Ghess round by script and prints how long every step takes.
 *   Local check : npx hardhat node  (other terminal), then deploy and smoke with --network localhost
 *   Sepolia     : npx hardhat --network sepolia deploy --tags Ghess
 *                 npx hardhat --network sepolia task:ghess-smoke
 * Account 0 defends, account 1 attacks. On Sepolia, account 0 sends account 1 a little ETH first.
 */
task("task:ghess-smoke", "Plays one full round and times each step").setAction(async function (_args, hre) {
  const { ethers, fhevm, deployments } = hre;
  await fhevm.initializeCLIApi();

  const [defender, attacker] = await ethers.getSigners();
  const ghessAddr = (await deployments.get("Ghess")).address;
  const ghess = await ethers.getContractAt("Ghess", ghessAddr);
  const stamps: [string, number][] = [];
  let t0 = Date.now();
  const lap = (label: string) => {
    const now = Date.now();
    stamps.push([label, now - t0]);
    console.log(`${label.padEnd(34)} ${((now - t0) / 1000).toFixed(1)}s`);
    t0 = Date.now();
  };

  if (hre.network.name === "sepolia") {
    const bal = await ethers.provider.getBalance(attacker.address);
    if (bal < ethers.parseEther("0.02")) {
      await (await defender.sendTransaction({ to: attacker.address, value: ethers.parseEther("0.03") })).wait();
      lap("fund attacker account");
    }
  }

  // defender: flag (6,3), one live trap far away on (6,0), two dummy slots
  const input = fhevm.createEncryptedInput(ghessAddr, defender.address);
  input.add8(6).add8(3);
  for (const x of [6, 0, 0]) input.add8(x);
  for (const y of [0, 0, 0]) input.add8(y);
  const enc = await input.encrypt();
  lap("encrypt createGame inputs");
  const h = enc.handles;
  await (
    await ghess.connect(defender).createGame(h[0], h[1], [h[2], h[3], h[4]], [h[5], h[6], h[7]], attacker.address, enc.inputProof)
  ).wait();
  const id = (await ghess.nextGameId()) - 1n;
  lap("createGame");

  await (await ghess.connect(attacker).join(id, false)).wait();
  lap("join (draws the coin)");

  const coin = await fhevm.publicDecrypt([await ghess.getFirstMoverHandle(id)]);
  lap("public decrypt of the coin");
  await (await ghess.connect(defender).revealFirst(id, coin.abiEncodedClearValues, coin.decryptionProof)).wait();
  lap("revealFirst");

  const pass = async () => {
    const i = fhevm.createEncryptedInput(ghessAddr, defender.address);
    i.add8(0).add8(0).addBool(false).add8(0).add8(0).addBool(false);
    const e = await i.encrypt();
    const x = e.handles;
    await (await ghess.connect(defender).defend(id, x[0], x[1], x[2], x[3], x[4], x[5], e.inputProof)).wait();
    lap("defend (encrypt + tx)");
  };
  const attackerTurn = async () => {
    if (Number((await ghess.getInfo(id)).turn) === 1) await pass();
  };

  await attackerTurn();
  await (await ghess.connect(attacker).move(id, 1, 0, 2)).wait();
  lap("move (rook, 2 tiles)");

  await attackerTurn();
  await (await ghess.connect(attacker).guess(id, 6, 3)).wait();
  lap("guess");

  const hit = await fhevm.userDecryptEbool(await ghess.getLastGuessHit(id), ghessAddr, attacker);
  lap("private decrypt (guess result)");
  console.log(`captured the flag: ${hit}`);

  await (await ghess.connect(attacker).endRound(id)).wait();
  lap("endRound");
  const [fx, fy] = await ghess.getFlag(id);
  const handles: string[] = [await ghess.getCaptured(id), await ghess.getCaptureTurn(id), await ghess.getHp(id), fx, fy];
  for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) handles.push((await ghess.getTrap(id, i))[k]);
  const res = await fhevm.publicDecrypt(handles);
  lap("public decrypt of the result");
  await (await ghess.connect(attacker).finalize(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
  lap("finalize");

  const r = await ghess.getResult(id);
  console.log(`\nresult: captured=${r.captured} score=${r.score} hpLeft=${r.hpLeft} finished=${r.finished}`);
  const total = stamps.reduce((a, [, ms]) => a + ms, 0);
  console.log(`total time: ${(total / 1000).toFixed(1)}s`);
});
