// Where the game lives. Change the address here (or set VITE_GHESS_ADDRESS) after a redeploy.
export const ARENA_ADDRESS: string =
  (import.meta.env.VITE_GHESS_ADDRESS as string | undefined) || "0x35E95f2E26Fb595fe6BC4d006b15f752c55BD043";
export const CHAIN_ID = 11155111; // Sepolia
export const CHAIN_HEX = "0xaa36a7";
/** Block the contract was deployed at. Optional: it only bounds the event search when a saved session is missing. */
export const DEPLOY_BLOCK: number | undefined = undefined;

/** Public Sepolia nodes, tried in this order. Set VITE_SEPOLIA_RPC to put your own first. */
export const RPC_URLS: string[] = [
  ...(import.meta.env.VITE_SEPOLIA_RPC ? [import.meta.env.VITE_SEPOLIA_RPC as string] : []),
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://sepolia.drpc.org",
  "https://1rpc.io/sepolia",
  "https://rpc.sepolia.org",
];
