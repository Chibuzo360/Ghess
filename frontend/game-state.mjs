// Read-only: prints what the chain says about one game. Run inside \frontend:  node game-state.mjs 9
import { Contract, JsonRpcProvider } from "ethers";
import { readFileSync } from "node:fs";

const config = readFileSync("src/chain/config.ts", "utf8");
const address = config.match(/0x[0-9a-fA-F]{40}/)[0];
const urls = config.match(/https:\/\/[^"'`\s,\]]+/g);
const abi = JSON.parse(readFileSync("src/chain/abi.json", "utf8"));
const id = BigInt(process.argv[2] ?? 9);

let provider;
for (const url of urls) {
  try {
    const p = new JsonRpcProvider(url, 11155111, { staticNetwork: true });
    await p.getBlockNumber();
    provider = p;
    break;
  } catch {
    console.log("no answer from", url);
  }
}
if (!provider) throw new Error("No Sepolia node answered.");

const arena = new Contract(address, abi.abi ?? abi, provider);
const plain = (v) => {
  if (typeof v === "bigint") return v.toString();
  if (v?.toArray) {
    try { return Object.fromEntries(Object.entries(v.toObject()).map(([k, x]) => [k, plain(x)])); } catch { return v.toArray().map(plain); }
  }
  return v;
};
console.log("now", Math.floor(Date.now() / 1000), "| game", id.toString(), "| contract", address);
for (const fn of ["getInfo", "getPending", "getResult", "getUnits"]) {
  try { console.log(fn, JSON.stringify(plain(await arena[fn](id)))); } catch (e) { console.log(fn, "failed:", e.shortMessage ?? e.message); }
}
console.log("contract functions:", arena.interface.fragments.filter((f) => f.type === "function").map((f) => f.name).join(", "));