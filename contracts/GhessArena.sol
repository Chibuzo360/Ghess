// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title GhessArena v2.4: public armies, a secret King, and hidden traps
/// @notice Each player commands 8 visible units on an 8x8 board. Before the game each player picks 2 special units
///         (of Knight, Rook, Bishop, Queen, Shield); every other unit is a Pawn. Positions, HP, moves and attacks are public, so the
///         fight is tactics. As in chess, a unit strikes only where it can move, and takes the square when the strike
///         finishes its target. Two things are secret and both live under Zama FHE:
///           1. WHICH of your 8 units is your King (drawn at random onchain, only you can decrypt it).
///           2. WHERE your 3 traps are (Mine, Snare, Venom). You choose them, encrypted, when you create or join.
///         Killing the enemy King wins. Each player's units can make only KILL_LIMIT kills: after that their attacks
///         still hurt but stop at 1 HP (traps can still kill, and do not count). When both players have run out and
///         neither King has fallen, the higher total HP wins. A kill triggers one encrypted check, "was that the King?", and only that bit
///         is revealed with a KMS proof. A trap is revealed only when it is sprung on an enemy standing on it.
///         A storm creeps in from the board edges late in the game and hurts units standing in it (never to death),
///         so sitting in a corner stops working. No tile is ever blocked.
/// @dev    Cost design: moves and attacks are plain public logic. Encrypted work: 3 random draws and 6 input
///         clamps at game start, one equality per kill, one FHE op per trap spring.
contract GhessArena is ZamaEthereumConfig {
    // ---------------------------------------------------------------- constants
    uint8 public constant BOARD_MAX = 7; // tiles 0..7
    uint8 public constant UNITS = 8; // per player
    uint8 public constant SPECIAL_KINDS = 5; // Knight, Rook, Bishop, Queen, Shield
    uint8 public constant TRAPS = 3; // per player
    uint8 public constant TURN_LIMIT = 24; // turns per player
    uint8 public constant RING_START = 20; // the storm first surges after 20 total turns (10 each)
    uint8 public constant RING_STEP = 14; // then again 14 total turns later
    uint8 public constant MAX_RING = 2; // two surges: the outer edge, then the second layer
    uint8 public constant NO_TARGET = 255;
    uint8 public constant MAX_SLIDE = 3; // Rook and Bishop
    uint8 public constant QUEEN_SLIDE = 2;
    uint8 public constant KILL_LIMIT = 4; // kills each player's attacks may make

    // unit kinds: 0 Knight, 1 Rook, 2 Bishop, 3 Queen, 4 Shield, 5 Pawn. A unit's slot id (0..7) is where it starts:
    // slots 0..4 start where the Knight..Shield stand and are that kind if picked (a Pawn otherwise); 5..7 are Pawns.
    uint8 public constant KNIGHT = 0;
    uint8 public constant ROOK = 1;
    uint8 public constant BISHOP = 2;
    uint8 public constant QUEEN = 3;
    uint8 public constant SHIELD = 4;
    uint8 public constant PAWN = 5; // ids 5, 6, 7

    // trap types are the trap slot: 0 Mine (3 dmg), 1 Snare (1 dmg + cannot move next turn), 2 Venom (1 dmg + weakened)
    uint8 public constant MINE = 0;
    uint8 public constant SNARE = 1;
    uint8 public constant VENOM = 2;

    // what a pending public decryption is about
    uint8 public constant KIND_KING = 0;
    uint8 public constant KIND_TRAP = 1;

    /// @notice seconds a player has to act before the other may call `claimTimeout`
    uint64 public immutable TURN_SECONDS;
    /// @notice how many special units each player picks (2 in the real game)
    uint8 public immutable SPECIALS;

    enum Phase {
        Open, // creator is waiting for an opponent
        Seeding, // opponent joined, waiting for the first-mover coin to be revealed
        Playing,
        Resolving, // waiting for a public answer: "was it the King?" or "did the trap hit?"
        Finished
    }

    struct Unit {
        uint8 x;
        uint8 y;
        uint8 hp; // 0 = dead
        uint8 rootedUntil; // cannot MOVE while its owner's turnsUsed < rootedUntil
        bool weak; // attack reduced by 1 (never below 1)
        uint8 kind; // KNIGHT..PAWN
    }

    struct Game {
        address[2] players; // 0 = creator (south side), 1 = joiner (north side)
        Phase phase;
        uint8 turn; // index of the player to move
        uint8[2] turnsUsed;
        uint8 ringApplied; // ring level whose damage has already been dealt
        bool sprung; // the player to move has used his spring attempt this turn
        uint64 deadline;
        Unit[8][2] units;
        bool[3][2] trapUsed;
        // --- encrypted ---
        euint8[2] king; // index 0..7 of each player's King, readable only by that player
        euint8[3][2] trapTile; // tile number y * 8 + x, only the owner can read them
        ebool firstIsJoiner; // the coin
        // --- pending public decryption ---
        ebool pendingBit;
        uint8 pendingKind;
        uint8 pendingVictimPlayer;
        uint8 pendingVictimUnit;
        uint8 pendingActor; // KIND_KING: the killer. KIND_TRAP: the trap owner
        uint8 pendingTrap; // KIND_TRAP only
        // --- result ---
        address winner; // address(0) with finished = true means a draw
        uint8 reason; // 0 none, 1 king killed, 2 turn limit, 3 concession, 4 both out of kills, 5 cancelled
        uint8[2] kills; // units each player has killed by attacking
    }

    mapping(uint256 => Game) private _games;
    uint256 public nextGameId;

    // ---------------------------------------------------------------- events
    event GameCreated(uint256 indexed gameId, address indexed creator);
    event GameJoined(uint256 indexed gameId, address indexed joiner);
    event FirstMover(uint256 indexed gameId, bool joinerStarts);
    event Acted(
        uint256 indexed gameId,
        uint8 player,
        uint8 unit,
        uint8 toX,
        uint8 toY,
        uint8 target,
        uint8 damage,
        bool killed
    );
    event Passed(uint256 indexed gameId, uint8 player);
    event TrapChecked(uint256 indexed gameId, uint8 owner, uint8 trap, uint8 victimUnit);
    event TrapResult(uint256 indexed gameId, uint8 owner, uint8 trap, uint8 victimUnit, bool hit, uint8 x, uint8 y);
    event RingClosed(uint256 indexed gameId, uint8 level);
    event KillResolved(uint256 indexed gameId, uint8 victimPlayer, uint8 victimUnit, bool wasKing);
    event Cancelled(uint256 indexed gameId);
    event TimedOut(uint256 indexed gameId, uint8 player);
    event Finished(uint256 indexed gameId, address winner, uint8 reason);

    constructor(uint64 turnSeconds, uint8 specials) {
        require(turnSeconds > 0, "turn time must be positive");
        require(specials >= 1 && specials <= SPECIAL_KINDS, "bad special count");
        TURN_SECONDS = turnSeconds;
        SPECIALS = specials;
    }

    // ---------------------------------------------------------------- setup
    /// @param trapTileIn three encrypted tile numbers, one per trap (Mine, Snare, Venom). A client sends
    ///        (y * 8 + x) - 16 for the tile it wants; any value is repaired into the neutral zone (rows 2..5, tiles
    ///        16..47) as 16 + (value mod 32), so no trap can sit on an army or off the board.
    function createGame(
        uint8[] calldata picks,
        externalEuint8[3] calldata trapTileIn,
        bytes calldata inputProof
    ) external returns (uint256 gameId) {
        gameId = nextGameId++;
        Game storage g = _games[gameId];
        g.players[0] = msg.sender;
        g.phase = Phase.Open;
        _formation(g, 0, picks);
        _storeTraps(g, 0, trapTileIn, inputProof);
        emit GameCreated(gameId, msg.sender);
    }

    /// @dev Fixed, mirrored formations. Player 0 is south (y = 7, 6), player 1 is north (y = 0, 1).
    ///      Slot:     0 Knight, 1 Rook, 2 Bishop, 3 Queen, 4 Shield, 5-7 Pawns
    ///      Each picked kind keeps its own starting tile; every other slot starts there as a Pawn.
    ///      The picks are public (a choice, not a secret). The joiner sees the creator's picks before choosing.
    function _formation(Game storage g, uint8 p, uint8[] calldata picks) internal {
        require(picks.length == SPECIALS, "wrong number of picks");
        bool[5] memory picked;
        for (uint8 i = 0; i < picks.length; i++) {
            require(picks[i] < SPECIAL_KINDS, "not a special unit");
            require(!picked[picks[i]], "pick each unit once");
            picked[picks[i]] = true;
        }
        uint8[8] memory sx = [2, 0, 6, 4, 3, 1, 5, 7];
        uint8[8] memory sy = [7, 7, 7, 7, 6, 6, 6, 6];
        for (uint8 i = 0; i < UNITS; i++) {
            uint8 kind = (i < SPECIAL_KINDS && picked[i]) ? i : PAWN;
            uint8 y = p == 0 ? sy[i] : BOARD_MAX - sy[i];
            g.units[p][i] = Unit(sx[i], y, _maxHp(kind), 0, false, kind);
        }
    }

    /// @notice The opponent joins with his own encrypted traps. This draws both Kings and the first-mover coin.
    function join(
        uint256 gameId,
        uint8[] calldata picks,
        externalEuint8[3] calldata trapTileIn,
        bytes calldata inputProof
    ) external {
        Game storage g = _games[gameId];
        require(g.players[0] != address(0), "no such game");
        require(g.phase == Phase.Open, "not open");
        require(msg.sender != g.players[0], "cannot play yourself");
        g.players[1] = msg.sender;
        g.phase = Phase.Seeding;
        _formation(g, 1, picks);

        _storeTraps(g, 1, trapTileIn, inputProof);

        for (uint8 p = 0; p < 2; p++) {
            euint8 k = FHE.randEuint8(8); // uniform 0..7, no bias
            g.king[p] = k;
            FHE.allowThis(k);
            FHE.allow(k, g.players[p]); // only its owner can ever read it
        }

        g.firstIsJoiner = FHE.randEbool();
        FHE.allowThis(g.firstIsJoiner);
        FHE.makePubliclyDecryptable(g.firstIsJoiner);

        emit GameJoined(gameId, msg.sender);
    }

    /// @notice The creator can withdraw a game nobody has joined.
    function cancelGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Open && msg.sender == g.players[0], "nothing to cancel");
        g.phase = Phase.Finished;
        g.reason = 5;
        emit Cancelled(gameId);
    }

    /// @dev The contract cannot revert on an encrypted value, so bad inputs are repaired instead of rejected.
    function _storeTraps(Game storage g, uint8 p, externalEuint8[3] calldata tileIn, bytes calldata proof) internal {
        for (uint8 i = 0; i < TRAPS; i++) {
            euint8 tile = FHE.add(FHE.rem(FHE.fromExternal(tileIn[i], proof), 32), 16);
            g.trapTile[p][i] = tile;
            FHE.allowThis(tile);
            FHE.allow(tile, g.players[p]);
        }
    }

    /// @notice Anyone submits the decrypted coin and the KMS proof. The proof is checked onchain.
    function revealFirst(uint256 gameId, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Seeding, "not seeding");

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(g.firstIsJoiner);
        FHE.checkSignatures(handles, abiEncodedClearValues, decryptionProof);

        bool joinerStarts = abi.decode(abiEncodedClearValues, (bool));
        g.turn = joinerStarts ? 1 : 0;
        g.phase = Phase.Playing;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        emit FirstMover(gameId, joinerStarts);
    }

    // ---------------------------------------------------------------- a turn
    /// @notice Pick one unit and either move it or strike with it. A strike reaches any enemy the unit could move to.
    ///         If it finishes the target, the unit takes that square (unless snared); otherwise it stays put.
    /// @param unit    your unit id 0..7
    /// @param toX     destination column; when striking, pass the unit's current tile
    /// @param toY     destination row
    /// @param target  enemy unit id 0..7 to strike, or NO_TARGET (255) to move
    function act(uint256 gameId, uint8 unit, uint8 toX, uint8 toY, uint8 target) external {
        Game storage g = _games[gameId];
        uint8 me = _startTurn(gameId, g);
        require(unit < UNITS && g.units[me][unit].hp > 0, "bad unit");
        require(toX <= BOARD_MAX && toY <= BOARD_MAX, "off board");

        Unit storage u = g.units[me][unit];
        bool moved = !(toX == u.x && toY == u.y);
        bool snared = g.turnsUsed[me] < u.rootedUntil;

        uint8 damage = 0;
        bool killed = false;
        if (target == NO_TARGET) {
            require(moved, "do something");
            require(!snared, "unit is snared");
            require(_canMove(g, u.kind, u.x, u.y, toX, toY), "illegal move");
            u.x = toX;
            u.y = toY;
        } else {
            require(!moved, "strike from where you stand");
            uint8 enemy = 1 - me;
            require(target < UNITS && g.units[enemy][target].hp > 0, "bad target");
            Unit storage t = g.units[enemy][target];
            require(_pattern(g, u.kind, u.x, u.y, t.x, t.y), "target out of reach");
            damage = _attack(u.kind, u.weak);
            if (g.kills[me] >= KILL_LIMIT && damage >= t.hp) {
                // out of kills: wound, never finish. On a unit already at 1 HP this does nothing, but the turn still
                // goes through: a storm surge can lower a target in the same transaction, and that must not revert.
                damage = t.hp - 1;
            }
            killed = _hit(t, damage);
            if (killed) {
                if (!snared) {
                    u.x = t.x;
                    u.y = t.y;
                }
                g.kills[me]++;
                _startKingCheck(g, enemy, target, me);
            }
        }

        _endTurn(g, me);
        emit Acted(gameId, me, unit, toX, toY, target, damage, killed);
    }

    /// @notice Skip your turn. It still uses a turn.
    function pass(uint256 gameId) external {
        Game storage g = _games[gameId];
        uint8 me = _startTurn(gameId, g);
        _endTurn(g, me);
        emit Passed(gameId, me);
    }

    function _startTurn(uint256 gameId, Game storage g) internal returns (uint8 me) {
        require(g.phase == Phase.Playing, "not playing");
        me = g.turn;
        require(msg.sender == g.players[me], "not your turn");
        require(g.turnsUsed[me] < TURN_LIMIT, "turn limit reached");
        _advanceRing(gameId, g);
    }

    function _endTurn(Game storage g, uint8 me) internal {
        g.turnsUsed[me]++;
        g.turn = 1 - me;
        g.sprung = false;
        // a Resolving phase (a kill is pending) keeps its own clock restart in resolve()
        if (g.phase == Phase.Playing) g.deadline = uint64(block.timestamp) + TURN_SECONDS;
    }

    /// @dev Applies damage, returns true if the unit died.
    function _hit(Unit storage t, uint8 damage) internal returns (bool) {
        if (t.hp <= damage) {
            t.hp = 0;
            return true;
        }
        t.hp -= damage;
        return false;
    }

    // ---------------------------------------------------------------- hidden traps
    /// @notice On your own turn, check whether an enemy unit is standing on one of YOUR traps. You know your trap
    ///         positions (you can decrypt them), so call this only when you are sure. One FHE op, then a public
    ///         answer. A miss is public too; a deliberate one is a bluff. One attempt per turn.
    function springTrap(uint256 gameId, uint8 trap, uint8 victimUnit) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing, "not playing");
        uint8 me = g.turn;
        require(msg.sender == g.players[me], "not your turn");
        require(!g.sprung, "already tried this turn");
        require(trap < TRAPS && !g.trapUsed[me][trap], "bad trap");
        uint8 enemy = 1 - me;
        require(victimUnit < UNITS && g.units[enemy][victimUnit].hp > 0, "bad victim");

        Unit storage v = g.units[enemy][victimUnit];
        ebool hit = FHE.eq(g.trapTile[me][trap], v.y * 8 + v.x); // one encrypted comparison
        FHE.allowThis(hit);
        FHE.makePubliclyDecryptable(hit);

        g.pendingBit = hit;
        g.pendingKind = KIND_TRAP;
        g.pendingVictimPlayer = enemy;
        g.pendingVictimUnit = victimUnit;
        g.pendingActor = me;
        g.pendingTrap = trap;
        g.sprung = true;
        g.phase = Phase.Resolving;
        emit TrapChecked(gameId, me, trap, victimUnit);
    }

    function _applyTrap(uint256 gameId, Game storage g) internal returns (bool killed) {
        uint8 owner = g.pendingActor;
        uint8 trap = g.pendingTrap;
        Unit storage v = g.units[g.pendingVictimPlayer][g.pendingVictimUnit];
        g.trapUsed[owner][trap] = true;
        emit TrapResult(gameId, owner, trap, g.pendingVictimUnit, true, v.x, v.y);

        uint8 damage = trap == MINE ? 3 : 1;
        if (trap == SNARE) v.rootedUntil = g.turnsUsed[g.pendingVictimPlayer] + 1;
        if (trap == VENOM) v.weak = true;
        return _hit(v, damage);
    }

    // ---------------------------------------------------------------- the King check
    /// @dev One encrypted equality: is the unit that just died the victim's King? Only that bit is revealed.
    function _startKingCheck(Game storage g, uint8 victimPlayer, uint8 victimUnit, uint8 killer) internal {
        ebool isKing = FHE.eq(g.king[victimPlayer], victimUnit);
        g.pendingBit = isKing;
        FHE.allowThis(isKing);
        FHE.makePubliclyDecryptable(isKing);
        g.pendingKind = KIND_KING;
        g.pendingVictimPlayer = victimPlayer;
        g.pendingVictimUnit = victimUnit;
        g.pendingActor = killer;
        g.phase = Phase.Resolving;
    }

    /// @notice Anyone submits the decrypted answer and the KMS proof. It settles either a trap check or a King check.
    function resolve(uint256 gameId, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Resolving, "nothing to resolve");

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(g.pendingBit);
        FHE.checkSignatures(handles, abiEncodedClearValues, decryptionProof);
        bool answer = abi.decode(abiEncodedClearValues, (bool));

        if (g.pendingKind == KIND_TRAP) {
            if (!answer) {
                emit TrapResult(gameId, g.pendingActor, g.pendingTrap, g.pendingVictimUnit, false, 0, 0);
                _backToPlay(g);
                return;
            }
            bool killed = _applyTrap(gameId, g);
            if (killed) {
                _startKingCheck(g, g.pendingVictimPlayer, g.pendingVictimUnit, g.pendingActor);
            } else {
                _backToPlay(g);
            }
            return;
        }

        emit KillResolved(gameId, g.pendingVictimPlayer, g.pendingVictimUnit, answer);
        if (answer) {
            _finish(gameId, g, g.players[g.pendingActor], 1);
        } else if (g.kills[0] >= KILL_LIMIT && g.kills[1] >= KILL_LIMIT) {
            _finishByHp(gameId, g, 4); // nobody can kill a King any more
        } else {
            _backToPlay(g);
        }
    }

    function _backToPlay(Game storage g) internal {
        g.phase = Phase.Playing;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
    }

    // ---------------------------------------------------------------- the ring
    function _ringLevel(Game storage g) internal view returns (uint8) {
        uint16 total = uint16(g.turnsUsed[0]) + uint16(g.turnsUsed[1]);
        if (total < RING_START) return 0;
        uint16 level = 1 + (total - RING_START) / RING_STEP;
        return level > MAX_RING ? MAX_RING : uint8(level);
    }

    /// @dev Distance from the nearest edge: 0 on the outer ring, 3 in the centre 2x2.
    function _edge(uint8 x, uint8 y) internal pure returns (uint8) {
        uint8 a = x < BOARD_MAX - x ? x : BOARD_MAX - x;
        uint8 b = y < BOARD_MAX - y ? y : BOARD_MAX - y;
        return a < b ? a : b;
    }

    function _closed(uint8 x, uint8 y, uint8 level) internal pure returns (bool) {
        return _edge(x, y) < level;
    }

    /// @dev Each time the storm surges, every unit standing in its zone loses 1 HP, but never drops below 1.
    ///      The ring can therefore never kill, so it never needs an encrypted King check.
    function _advanceRing(uint256 gameId, Game storage g) internal {
        uint8 level = _ringLevel(g);
        while (g.ringApplied < level) {
            g.ringApplied++;
            for (uint8 p = 0; p < 2; p++) {
                for (uint8 i = 0; i < UNITS; i++) {
                    Unit storage u = g.units[p][i];
                    if (u.hp > 1 && _closed(u.x, u.y, g.ringApplied)) u.hp -= 1;
                }
            }
            emit RingClosed(gameId, g.ringApplied);
        }
    }

    // ---------------------------------------------------------------- stalling, limit, concession
    /// @notice The waiting player can skip an idle opponent once the clock runs out. The skipped turn is used up.
    function claimTimeout(uint256 gameId) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing, "not playing");
        require(block.timestamp > g.deadline, "too early");
        uint8 idle = g.turn;
        require(msg.sender == g.players[1 - idle], "only the waiting player");

        g.turnsUsed[idle]++;
        g.turn = 1 - idle;
        g.sprung = false;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        emit TimedOut(gameId, idle);
    }

    /// @notice Once both players have used all their turns, the player with more total HP left wins.
    function endByLimit(uint256 gameId) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing, "not playing");
        require(g.turnsUsed[0] >= TURN_LIMIT && g.turnsUsed[1] >= TURN_LIMIT, "turns remain");
        _finishByHp(gameId, g, 2);
    }

    function _finishByHp(uint256 gameId, Game storage g, uint8 reason) internal {
        _advanceRing(gameId, g);
        uint16 hp0 = _totalHp(g, 0);
        uint16 hp1 = _totalHp(g, 1);
        address w = hp0 > hp1 ? g.players[0] : (hp1 > hp0 ? g.players[1] : address(0));
        _finish(gameId, g, w, reason);
    }

    function concede(uint256 gameId) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing || g.phase == Phase.Resolving, "not in progress");
        require(msg.sender == g.players[0] || msg.sender == g.players[1], "not a player");
        address other = msg.sender == g.players[0] ? g.players[1] : g.players[0];
        _finish(gameId, g, other, 3);
    }

    function _finish(uint256 gameId, Game storage g, address winner, uint8 reason) internal {
        g.phase = Phase.Finished;
        g.winner = winner;
        g.reason = reason;
        // the game is over, so both Kings become public: anyone can decrypt them and check the result was honest
        FHE.makePubliclyDecryptable(g.king[0]);
        FHE.makePubliclyDecryptable(g.king[1]);
        emit Finished(gameId, winner, reason);
    }

    // ---------------------------------------------------------------- views
    function getInfo(
        uint256 gameId
    )
        external
        view
        returns (
            address player0,
            address player1,
            Phase phase,
            uint8 turn,
            uint8 turns0,
            uint8 turns1,
            uint64 deadline,
            uint8 ringLevel,
            bool sprungThisTurn
        )
    {
        Game storage g = _games[gameId];
        return (
            g.players[0],
            g.players[1],
            g.phase,
            g.turn,
            g.turnsUsed[0],
            g.turnsUsed[1],
            g.deadline,
            _ringLevel(g),
            g.sprung
        );
    }

    /// @notice All 16 units, index = player * 8 + unit id. Public on purpose.
    ///         HP does not yet include a storm surge that nobody has triggered; the UI can compute it from ringLevel.
    function getUnits(
        uint256 gameId
    ) external view returns (uint8[16] memory xs, uint8[16] memory ys, uint8[16] memory hps) {
        Game storage g = _games[gameId];
        for (uint8 p = 0; p < 2; p++) {
            for (uint8 i = 0; i < UNITS; i++) {
                Unit storage u = g.units[p][i];
                xs[p * 8 + i] = u.x;
                ys[p * 8 + i] = u.y;
                hps[p * 8 + i] = u.hp;
            }
        }
    }

    /// @notice Public status effects and which traps are already spent (spent traps are public anyway).
    function getStatus(
        uint256 gameId
    ) external view returns (uint8[16] memory rootedUntil, bool[16] memory weak, bool[6] memory trapUsed) {
        Game storage g = _games[gameId];
        for (uint8 p = 0; p < 2; p++) {
            for (uint8 i = 0; i < UNITS; i++) {
                rootedUntil[p * 8 + i] = g.units[p][i].rootedUntil;
                weak[p * 8 + i] = g.units[p][i].weak;
            }
            for (uint8 t = 0; t < TRAPS; t++) trapUsed[p * 3 + t] = g.trapUsed[p][t];
        }
    }

    /// @notice Kills each player has used up, out of KILL_LIMIT.
    function getKills(uint256 gameId) external view returns (uint8 kills0, uint8 kills1) {
        Game storage g = _games[gameId];
        return (g.kills[0], g.kills[1]);
    }

    function getResult(uint256 gameId) external view returns (bool finished, address winner, bool draw, uint8 reason) {
        Game storage g = _games[gameId];
        finished = g.phase == Phase.Finished;
        return (finished, g.winner, finished && g.winner == address(0), g.reason);
    }

    function getPending(
        uint256 gameId
    )
        external
        view
        returns (uint8 kind, uint8 victimPlayer, uint8 victimUnit, uint8 actor, uint8 trap, ebool bit)
    {
        Game storage g = _games[gameId];
        return (g.pendingKind, g.pendingVictimPlayer, g.pendingVictimUnit, g.pendingActor, g.pendingTrap, g.pendingBit);
    }

    function getKingHandle(uint256 gameId, uint8 player) external view returns (euint8) {
        return _games[gameId].king[player];
    }

    /// @notice The owner decrypts these client-side to see where his own traps are.
    function getTrapHandles(uint256 gameId, uint8 player) external view returns (euint8[3] memory tiles) {
        Game storage g = _games[gameId];
        for (uint8 i = 0; i < TRAPS; i++) tiles[i] = g.trapTile[player][i];
    }

    /// @notice What each unit is (index = player * 8 + slot): 0 Knight .. 4 Shield, 5 Pawn.
    function getKinds(uint256 gameId) external view returns (uint8[16] memory kinds) {
        Game storage g = _games[gameId];
        for (uint8 p = 0; p < 2; p++) for (uint8 i = 0; i < UNITS; i++) kinds[p * UNITS + i] = g.units[p][i].kind;
    }

    function getFirstMoverHandle(uint256 gameId) external view returns (ebool) {
        return _games[gameId].firstIsJoiner;
    }

    // ---------------------------------------------------------------- rules (all public, plain math)
    function _maxHp(uint8 unit) internal pure returns (uint8) {
        if (unit == KNIGHT) return 4;
        if (unit == ROOK) return 5;
        if (unit == BISHOP) return 4;
        if (unit == QUEEN) return 3;
        if (unit == SHIELD) return 7;
        return 2; // PAWN
    }

    function _attack(uint8 unit, bool weak) internal pure returns (uint8) {
        uint8 base = unit == KNIGHT ? 3 : ((unit == SHIELD || unit >= PAWN) ? 1 : 2);
        return (weak && base > 1) ? base - 1 : base;
    }

    function _abs(uint8 a, uint8 b) internal pure returns (uint8) {
        return a >= b ? a - b : b - a;
    }

    function _occupied(Game storage g, uint8 x, uint8 y) internal view returns (bool) {
        for (uint8 p = 0; p < 2; p++) {
            for (uint8 i = 0; i < UNITS; i++) {
                Unit storage u = g.units[p][i];
                if (u.hp > 0 && u.x == x && u.y == y) return true;
            }
        }
        return false;
    }

    /// @dev Movement: the destination must be empty and on the unit's pattern.
    function _canMove(Game storage g, uint8 unit, uint8 fx, uint8 fy, uint8 gx, uint8 gy) internal view returns (bool) {
        return !_occupied(g, gx, gy) && _pattern(g, unit, fx, fy, gx, gy);
    }

    /// @dev The squares a unit can move to or strike. Sliders need every tile on the way to be empty; Knights jump.
    function _pattern(Game storage g, uint8 unit, uint8 fx, uint8 fy, uint8 gx, uint8 gy) internal view returns (bool) {
        if (!_inReach(unit, fx, fy, gx, gy)) return false;
        if (unit == KNIGHT) return true;
        int8 sx = gx > fx ? int8(1) : (gx < fx ? int8(-1) : int8(0));
        int8 sy = gy > fy ? int8(1) : (gy < fy ? int8(-1) : int8(0));
        uint8 dx = _abs(fx, gx);
        uint8 dy = _abs(fy, gy);
        uint8 steps = dx > dy ? dx : dy;
        for (uint8 k = 1; k < steps; k++) {
            if (_occupied(g, uint8(int8(fx) + sx * int8(k)), uint8(int8(fy) + sy * int8(k)))) return false;
        }
        return true;
    }

    /// @dev The shape of each unit's pattern, ignoring anything in the way.
    function _inReach(uint8 unit, uint8 ax, uint8 ay, uint8 ex, uint8 ey) internal pure returns (bool) {
        uint8 dx = _abs(ax, ex);
        uint8 dy = _abs(ay, ey);
        uint8 cheb = dx > dy ? dx : dy;
        if (cheb == 0) return false;
        if (unit == KNIGHT) return (dx == 1 && dy == 2) || (dx == 2 && dy == 1);
        if (unit == ROOK) return (dx == 0 || dy == 0) && cheb <= MAX_SLIDE;
        if (unit == BISHOP) return dx == dy && cheb <= MAX_SLIDE;
        if (unit == QUEEN) return (dx == 0 || dy == 0 || dx == dy) && cheb <= QUEEN_SLIDE;
        return cheb == 1; // Shield and Pawns: one step in any direction
    }

    /// @notice The pattern shape as a pure view, so the UI and the tests can ask it directly.
    function inReach(uint8 unit, uint8 ax, uint8 ay, uint8 ex, uint8 ey) external pure returns (bool) {
        return _inReach(unit, ax, ay, ex, ey);
    }

    function _totalHp(Game storage g, uint8 p) internal view returns (uint16 sum) {
        for (uint8 i = 0; i < UNITS; i++) sum += g.units[p][i].hp;
    }
}