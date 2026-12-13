import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

// Turn clock in seconds. 20 is too tight for Sepolia (blocks are about 12s and decryption adds more),
// so the default is 60. Override with: $env:TURN_SECONDS="45"; npx hardhat --network sepolia deploy --tags Ghess
const TURN_SECONDS = Number(process.env.TURN_SECONDS ?? 60);
const START_TRAPS = Number(process.env.START_TRAPS ?? 1);

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const ghess = await deploy("Ghess", { from: deployer, args: [TURN_SECONDS, START_TRAPS], log: true });
  const match = await deploy("GhessMatch", { from: deployer, args: [ghess.address], log: true });

  console.log(`Ghess      : ${ghess.address}  (turn clock ${TURN_SECONDS}s, ${START_TRAPS} starting trap)`);
  console.log(`GhessMatch : ${match.address}`);
};
export default func;
func.id = "deploy_ghess";
func.tags = ["Ghess"];
