import { task } from "hardhat/config";

task("accounts", "Prints accounts and their balances", async (_taskArgs, hre) => {
  const signers = await hre.ethers.getSigners();
  for (let i = 0; i < signers.length; i++) {
    const bal = await hre.ethers.provider.getBalance(signers[i].address);
    console.log(`#${i} ${signers[i].address}  ${hre.ethers.formatEther(bal)} ETH`);
  }
});

task("sweep", "Sends ETH from one of your accounts to another")
  .addParam("from", "index of the sender account, e.g. 1")
  .addParam("to", "index of the receiver account, e.g. 0")
  .addParam("eth", "amount in ETH, e.g. 0.02")
  .setAction(async (args, hre) => {
    const signers = await hre.ethers.getSigners();
    const from = signers[Number(args.from)];
    const to = signers[Number(args.to)];
    if (!from || !to) throw new Error("account index out of range");
    const tx = await from.sendTransaction({ to: to.address, value: hre.ethers.parseEther(args.eth) });
    console.log(`sent ${args.eth} ETH ${from.address} -> ${to.address}, tx ${tx.hash}`);
    await tx.wait();
    console.log("confirmed");
  });