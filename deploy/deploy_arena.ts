import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

// Turn clock in seconds. Moves are plain public transactions (about 10-15s on Sepolia), so 90s is generous.
// Override with: $env:TURN_SECONDS="60"; npx hardhat --network sepolia deploy --tags Arena
const TURN_SECONDS = Number(process.env.TURN_SECONDS ?? 90);

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const arena = await hre.deployments.deploy("GhessArena", { from: deployer, args: [TURN_SECONDS, 2], log: true });
  console.log(`GhessArena : ${arena.address}  (turn clock ${TURN_SECONDS}s)`);
};
export default func;
func.id = "deploy_arena";
func.tags = ["Arena"];
