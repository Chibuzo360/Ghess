# Ghess

> This project is not audited, endorsed or operated by Zama. Use at your own risk.

I called it Ghess because it is basically chess, but the players have to guess who to kill.

A two-player tactics game where the whole board is public and the two things that matter are not: **which unit is your King**, and **where your traps are**. Both stay encrypted onchain with Zama FHEVM.

- **Play:** https://ghess.pxxl.click/
- **Video (3 min):** https://youtu.be/9lgA-0ReqEc?si=O1VscepKNquXSB9K
- **Contract (Sepolia):** [`0x35E95f2E26Fb595fe6BC4d006b15f752c55BD043`](https://sepolia.etherscan.io/address/0x35E95f2E26Fb595fe6BC4d006b15f752c55BD043)

## Why it needs FHE

In chess, everyone knows which piece is the King. In Ghess, the King is one of your 8 units, drawn at random onchain, and only you can read which. Your opponent has to kill units and find out. You can use your King as a fighter and look ordinary, or hide him and make that obvious.

On a public chain this is impossible without encryption: anyone could read the King from contract storage. A commit-reveal scheme would need the players to choose the King themselves and stay online to reveal it. With FHE the contract draws the secret, holds it, and answers one yes/no question about it when a unit dies.

## How to play

1. Each player has 8 units on an 8x8 board: 2 specials you pick, and 6 Pawns.
2. Each player secretly places 3 traps in the middle four rows.
3. A hidden coin decides who moves first.
4. On your turn, move one unit or strike with one. You may also check one trap.
5. **Win by killing the enemy King.**

Strikes work as in chess: a unit can strike only a square it could move to. If the strike finishes the target, the unit takes that square. If the target survives, the unit stays where it was. A snared unit can still strike, but does not move.

| Unit | HP | Attack | Moves and strikes |
|---|---|---|---|
| Knight | 4 | 3 | L-shaped jump |
| Rook | 5 | 2 | up to 3, straight |
| Bishop | 4 | 2 | up to 3, diagonal |
| Queen | 3 | 2 | up to 2, any direction |
| Shield | 7 | 1 | 1 step, any direction |
| Pawn | 2 | 1 | 1 step, any direction |

| Trap | Effect when sprung |
|---|---|
| Mine | 3 damage |
| Snare | 1 damage, and the unit cannot move on its owner's next turn |
| Venom | 1 damage, and the unit attacks 1 weaker (never below 1) |

A trap does nothing until its owner checks it on their own turn. Checking an enemy unit that is *not* on the trap is allowed: that is the bluff, and it looks the same until the answer comes back.

**Kill limit.** Your attacks can kill only 4 units. After that they still hurt, but stop at 1 HP. Trap kills do not count. A player out of kills can still win if the opponent fails to catch their King.

**The storm.** After 20 total turns, units on the outer edge lose 1 HP. After 34, the second ring does too. The storm never kills.

**If no King falls:** when both players are out of kills, or both have used 24 turns, the higher total HP wins. Equal HP is a draw. A player who lets the 90-second clock run out can be skipped.

There is also a practice mode against a bot that runs entirely in the browser.

## Fast play (optional, off by default)

Both players can switch on Fast play. Moves then go browser to browser at once and reach the chain afterwards, in order, with at most about four waiting. Each browser sends only its own moves, and a kill stops the queue until the chain answers whether it was the King. If the chain records something different, or a move never lands, the board falls back to the chain's.

The trade-off: the contract still checks that every move is legal, but it cannot force a player to send the same move they showed over the live link. A modified or dishonest client could see your reply and then send a different move. The app detects this and says so, but cannot prevent it. Leave Fast play off against someone you do not trust.

## Confidentiality design

| Data | Visibility | How |
|---|---|---|
| Positions, HP, picks, moves | Public | plain storage |
| Which unit is the King | Owner only | `FHE.randEuint8(8)`, `FHE.allow(owner)` |
| Trap tiles | Owner only | encrypted input, `FHE.allow(owner)` |
| Both Kings, after the game | Public once it ends | `FHE.makePubliclyDecryptable` when the game finishes, so anyone can check the result |
| First mover | Hidden until both have joined, then public | `FHE.randEbool()`, public decryption |
| "Was that unit the King?" | Public, one bit, after a kill | `FHE.eq`, public decryption |
| "Was that unit on my trap?" | Public, one bit, when checked | `FHE.eq`, public decryption |

Points worth checking in [`contracts/GhessArena.sol`](contracts/GhessArena.sol):

- **The King stays secret while it matters.** During a game only the result of an equality test on a dead unit is public. When the game ends both Kings are opened, and the app shows them, so players can verify the result was honest.
- **Neither player can lie.** Every public answer is submitted with a KMS signature that the contract verifies (`FHE.checkSignatures`) before acting on it. Anyone may submit it, so a losing player cannot hold the game hostage by withholding it.
- **Randomness is generated onchain** by the FHEVM. No player, server or deployer chooses or can read it in advance. The draw over 8 is uniform.
- **Bad encrypted input cannot break a game.** A contract cannot reject a value it cannot see, so trap tiles are folded into the legal zone: `16 + (value mod 32)`.
- **No confidential tokens.** Ghess has no stakes, balances or rewards, so ERC-7984 does not apply to it.
- **FHE work is kept small.** Movement and combat are plain logic. Encrypted work is the draws and input handling at the start, then one comparison per kill and one per trap check.

## Playing it

- **Sign in once.** A MetaMask wallet signs one message (not a transaction). Your in-game accounts are derived from that signature, so the same wallet gets the same accounts in any browser. After that, moves are signed in the browser with no pop-ups, and you stay signed in for 48 hours.
- **Fund** the in-game account with a little Sepolia ETH from your wallet.
- **Create** a game and share the invite link or game number. An unjoined game can be cancelled.
- **Live link.** Moves also travel browser-to-browser over WebRTC, so your opponent sees them before the block lands. These messages are signed hints only: the chain decides.

## Run it

Contracts, from the project root:

```bash
npm install
npm test
npx hardhat deploy --network sepolia --tags Arena
npx hardhat task:arena-smoke --network sepolia
```

App:

```bash
cd frontend
npm install
npm run dev
```

The contract address is set in `frontend/src/chain/config.ts`.

## Layout

```
contracts/GhessArena.sol     the game
test/GhessArena.ts           rules, traps, King check, storm, draft
test/ArenaV23.ts             kill limit, cancel, app and contract agreement
deploy/deploy_arena.ts       deployment
frontend/src/rules.ts        TypeScript copy of the public rules
frontend/src/chain/          contract client, FHE decryption, live link
```

`Ghess.sol` and `GhessMatch.sol` are earlier prototypes, kept for history. The submission is `GhessArena`.

## Limits, honestly

- Every move is a Sepolia transaction. The live link hides most of the wait, not all of it.
- A trap check announces which trap and which unit before the answer arrives. Only the answer is secret.
- Each dead unit that was not the King narrows down where the King is. That is the game, but it is also a leak by design.
- In-game keys live in browser storage. This is built for testnet funds only.
- Nothing stops one person from playing both sides.
- The app depends on a public Sepolia RPC and the Zama relayer being up.

## Next

Ranked play and a leaderboard from onchain events, and cosmetic board and piece sets.

A store with its own wallet was planned, and was scrapped from this version.

## Credits

Trap icons by [Icons8](https://icons8.com). Piece art: Toan Hoang (MIT) and RhosGFX (CC0).

