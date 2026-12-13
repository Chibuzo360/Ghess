// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8, externalEbool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Ghess: a hidden-information duel on a 7x7 board (v2: one round with alternating turns)
/// @notice One round. The defender hides a flag on an edge tile and deploys hidden traps during play.
///         The attacker slides across the board like a rook or bishop and tries to capture the flag.
///         Flag, traps, attacker position and HP are all encrypted.
///         Who moves first is decided by verifiable onchain randomness.
///         Turns strictly alternate. Every defender turn has the SAME shape (one `defend` call with
///         encrypted inputs), so nobody watching the chain can tell a real trap placement or flag move
///         from a bluff.
contract Ghess is ZamaEthereumConfig {
    // ---------------------------------------------------------------- constants
    uint8 public constant BOARD_MAX = 6; // tiles are 0..6
    uint8 public constant MAX_SLIDE = 4;
    uint8 public constant START_HP = 9;
    uint8 public constant TRAP_DAMAGE = 3;
    uint8 public constant TURN_LIMIT = 15; // attacker turns per round
    uint8 public constant START_X = 3;
    uint8 public constant START_Y = 3;
    uint8 public constant TRAP_COUNT = 3; // trap slots in the defender's hand
    uint8 public constant RUMBLE_RANGE = 2;

    /// @notice seconds a player has to act before the other may call `claimTimeout`
    uint64 public immutable TURN_SECONDS;
    /// @notice traps already on the board when the round starts (0..3). The rest are deployed by `defend`.
    uint8 public immutable START_TRAPS;

    enum Phase {
        Open, // defender has created the game, waiting for an attacker
        Seeding, // attacker joined, waiting for the random first mover to be revealed
        Playing,
        Ending, // round over, results marked publicly decryptable
        Finished // results verified onchain
    }

    enum Turn {
        Attacker,
        Defender
    }

    struct Game {
        address defender;
        address attacker;
        address invited; // if set, only this address may join as the attacker (0 = anyone)
        Phase phase;
        Turn turn;
        bool bishop; // attacker's piece for this round
        uint8 turnsUsed; // attacker turns used, including skipped ones
        uint8 defenderTurns;
        uint64 deadline;
        // --- encrypted, defender only ---
        euint8 flagX;
        euint8 flagY;
        euint8[3] trapX;
        euint8[3] trapY;
        ebool[3] trapLive;
        // --- encrypted, both players ---
        euint8 posX;
        euint8 posY;
        euint8 hp;
        ebool captured;
        euint8 captureTurn; // 0 = not captured
        ebool lastGuessHit;
        ebool lastRumble; // true if the defender's last turn put a trap within RUMBLE_RANGE of the attacker
        // --- random first mover ---
        ebool firstIsDefender;
        // --- public results, filled in by finalize ---
        bool resultCaptured;
        uint8 resultScore; // turns to capture, or TURN_LIMIT if the flag was not captured
        uint8 resultHp;
    }

    mapping(uint256 => Game) private _games;
    uint256 public nextGameId;

    // ---------------------------------------------------------------- events
    event GameCreated(uint256 indexed gameId, address indexed defender);
    event GameJoined(uint256 indexed gameId, address indexed attacker, bool bishop);
    event FirstMover(uint256 indexed gameId, bool defenderStarts);
    event Moved(uint256 indexed gameId, uint8 turn, euint8 posX, euint8 posY, euint8 hp);
    event Guessed(uint256 indexed gameId, uint8 turn, uint8 gx, uint8 gy, ebool hit);
    event Defended(uint256 indexed gameId, uint8 defenderTurn, ebool rumble);
    event TimedOut(uint256 indexed gameId, bool attackerSkipped);
    event RoundEnded(uint256 indexed gameId);
    event Finalized(uint256 indexed gameId, bool captured, uint8 score, uint8 hpLeft);
    event Revealed(
        uint256 indexed gameId,
        uint8 flagX,
        uint8 flagY,
        uint8[3] trapX,
        uint8[3] trapY,
        uint8[3] trapLive
    );

    constructor(uint64 turnSeconds, uint8 startTraps) {
        require(turnSeconds > 0, "turn time must be positive");
        require(startTraps <= TRAP_COUNT, "too many starting traps");
        TURN_SECONDS = turnSeconds;
        START_TRAPS = startTraps;
    }

    // ---------------------------------------------------------------- setup
    /// @notice Defender creates a game: encrypted flag tile and encrypted tiles for the starting traps.
    /// @dev A contract cannot revert on an encrypted condition, so illegal input is repaired instead:
    ///      every coordinate is clamped to 0..6, and a flag that is not on an edge falls back to (0,0).
    ///      Only the first START_TRAPS trap tiles are used; the UI passes dummies for the rest.
    ///      `invited` locks the attacker seat to one address (used by GhessMatch so a stranger cannot
    ///      sit in a match game). Pass address(0) for an open game.
    function createGame(
        externalEuint8 flagXIn,
        externalEuint8 flagYIn,
        externalEuint8[3] calldata trapXIn,
        externalEuint8[3] calldata trapYIn,
        address invited,
        bytes calldata inputProof
    ) external returns (uint256 gameId) {
        gameId = nextGameId++;
        Game storage g = _games[gameId];
        g.defender = msg.sender;
        g.invited = invited;
        g.phase = Phase.Open;

        // flag: clamp, then require an edge tile (else fall back to the corner)
        euint8 fx = FHE.min(FHE.fromExternal(flagXIn, inputProof), BOARD_MAX);
        euint8 fy = FHE.min(FHE.fromExternal(flagYIn, inputProof), BOARD_MAX);
        ebool onEdge = _onEdge(fx, fy);
        g.flagX = FHE.select(onEdge, fx, FHE.asEuint8(0));
        g.flagY = FHE.select(onEdge, fy, FHE.asEuint8(0));
        _allowDefender(g, g.flagX);
        _allowDefender(g, g.flagY);

        // trap hand: slots below START_TRAPS start live on the board, the others are empty
        for (uint256 i = 0; i < TRAP_COUNT; i++) {
            g.trapX[i] = FHE.min(FHE.fromExternal(trapXIn[i], inputProof), BOARD_MAX);
            g.trapY[i] = FHE.min(FHE.fromExternal(trapYIn[i], inputProof), BOARD_MAX);
            g.trapLive[i] = FHE.asEbool(i < START_TRAPS);
            _allowDefender(g, g.trapX[i]);
            _allowDefender(g, g.trapY[i]);
            _allowDefender(g, g.trapLive[i]);
        }

        // attacker state, created now so the handles exist; the attacker gets access in join()
        g.posX = FHE.asEuint8(START_X);
        g.posY = FHE.asEuint8(START_Y);
        g.hp = FHE.asEuint8(START_HP);
        g.captured = FHE.asEbool(false);
        g.captureTurn = FHE.asEuint8(0);
        g.lastGuessHit = FHE.asEbool(false);
        g.lastRumble = FHE.asEbool(false);
        _allowDefender(g, g.posX);
        _allowDefender(g, g.posY);
        _allowDefender(g, g.hp);
        _allowDefender(g, g.captured);
        _allowDefender(g, g.captureTurn);
        _allowDefender(g, g.lastGuessHit);
        _allowDefender(g, g.lastRumble);

        emit GameCreated(gameId, msg.sender);
    }

    /// @notice Attacker joins and picks rook or bishop for this round. This also draws the random first mover.
    function join(uint256 gameId, bool bishop) external {
        Game storage g = _games[gameId];
        require(g.defender != address(0), "no such game");
        require(g.phase == Phase.Open, "not open");
        require(msg.sender != g.defender, "defender cannot attack");
        require(g.invited == address(0) || msg.sender == g.invited, "not invited");

        g.attacker = msg.sender;
        g.bishop = bishop;
        g.phase = Phase.Seeding;

        FHE.allow(g.posX, msg.sender);
        FHE.allow(g.posY, msg.sender);
        FHE.allow(g.hp, msg.sender);
        FHE.allow(g.captured, msg.sender);
        FHE.allow(g.captureTurn, msg.sender);
        FHE.allow(g.lastGuessHit, msg.sender);
        FHE.allow(g.lastRumble, msg.sender);

        // Verifiable fairness: the coin is drawn from Zama's onchain encrypted randomness and then
        // decrypted publicly with a KMS proof. Neither player can pick or predict it.
        g.firstIsDefender = FHE.randEbool();
        FHE.allowThis(g.firstIsDefender);
        FHE.makePubliclyDecryptable(g.firstIsDefender);

        emit GameJoined(gameId, msg.sender, bishop);
    }

    /// @notice Anyone submits the decrypted coin and the KMS proof. The proof is checked onchain.
    function revealFirst(uint256 gameId, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Seeding, "not seeding");

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(g.firstIsDefender);
        FHE.checkSignatures(handles, abiEncodedClearValues, decryptionProof);

        bool defenderStarts = abi.decode(abiEncodedClearValues, (bool));
        g.turn = defenderStarts ? Turn.Defender : Turn.Attacker;
        g.phase = Phase.Playing;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;

        emit FirstMover(gameId, defenderStarts);
    }

    // ---------------------------------------------------------------- attacker turns
    /// @notice Attacker slides up to 4 tiles. A hidden trap on the path catches the attacker on the
    ///         trap's tile, ends the slide and deals 3 damage. Sliding past the board edge stops at the edge.
    /// @param dx horizontal direction: -1, 0 or 1
    /// @param dy vertical direction: -1, 0 or 1
    /// @param distance tiles to slide, 1..4
    function move(uint256 gameId, int8 dx, int8 dy, uint8 distance) external {
        Game storage g = _games[gameId];
        _requireAttackerTurn(g);
        require(dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1, "bad direction");
        require(distance >= 1 && distance <= MAX_SLIDE, "bad distance");
        bool diagonal = dx != 0 && dy != 0;
        bool straight = (dx != 0) != (dy != 0);
        require(g.bishop ? diagonal : straight, "illegal for this piece");

        euint8 startX = g.posX;
        euint8 startY = g.posY;
        euint8 px = startX;
        euint8 py = startY;
        euint8 loss = FHE.asEuint8(0);
        // a finished attacker (dead or already captured) cannot move: the slide is blocked from the start
        ebool blocked = FHE.not(_attackerAlive(g));

        for (uint8 i = 1; i <= distance; i++) {
            euint8 tileX = _shift(startX, dx, i);
            euint8 tileY = _shift(startY, dy, i);
            // wraparound from underflow lands above 6, so this also catches "off the left/top edge"
            ebool inBounds = FHE.and(FHE.le(tileX, BOARD_MAX), FHE.le(tileY, BOARD_MAX));
            ebool step = FHE.and(FHE.not(blocked), inBounds);
            ebool trap = _trapAt(g, tileX, tileY);

            px = FHE.select(step, tileX, px);
            py = FHE.select(step, tileY, py);
            loss = FHE.select(FHE.and(step, trap), FHE.add(loss, TRAP_DAMAGE), loss);
            blocked = FHE.or(blocked, FHE.or(FHE.not(inBounds), trap));
        }

        g.posX = px;
        g.posY = py;
        g.hp = FHE.select(FHE.ge(g.hp, loss), FHE.sub(g.hp, loss), FHE.asEuint8(0));
        _allowBoth(g, g.posX);
        _allowBoth(g, g.posY);
        _allowBoth(g, g.hp);

        _endAttackerTurn(g);
        emit Moved(gameId, g.turnsUsed, g.posX, g.posY, g.hp);
    }

    /// @notice Attacker names the flag's tile. Counts only if the attacker is standing beside it.
    ///         A wrong guess costs the turn. The attacker (and defender) can decrypt `lastGuessHit`.
    function guess(uint256 gameId, uint8 gx, uint8 gy) external {
        Game storage g = _games[gameId];
        _requireAttackerTurn(g);
        require(gx <= BOARD_MAX && gy <= BOARD_MAX, "off board");

        ebool beside = FHE.and(_within(g.posX, FHE.asEuint8(gx), 1), _within(g.posY, FHE.asEuint8(gy), 1));
        ebool right = FHE.and(FHE.eq(g.flagX, gx), FHE.eq(g.flagY, gy));
        ebool hit = FHE.and(FHE.and(beside, right), _attackerAlive(g));

        g.lastGuessHit = hit;
        g.captured = FHE.or(g.captured, hit);
        g.captureTurn = FHE.select(hit, FHE.asEuint8(g.turnsUsed + 1), g.captureTurn);
        _allowBoth(g, g.lastGuessHit);
        _allowBoth(g, g.captured);
        _allowBoth(g, g.captureTurn);

        _endAttackerTurn(g);
        emit Guessed(gameId, g.turnsUsed, gx, gy, g.lastGuessHit);
    }

    // ---------------------------------------------------------------- defender turn
    /// @notice The defender's whole turn: one hidden action bundle that always has the same shape.
    /// @dev All six inputs are encrypted and always sent, so the call looks identical whether the defender
    ///      places a trap, moves the flag, does both, or only bluffs.
    ///      - placeIn: 1 to deploy a trap on (trapXIn, trapYIn), 0 to skip
    ///      - shiftIn: 1 to move the flag to (flagXIn, flagYIn), 0 to keep it
    ///      Invalid actions silently do nothing: a trap on the attacker's tile or on an existing trap,
    ///      a trap with an empty hand, a flag move that is not one step along the edge.
    ///      The attacker gets a "rumble" bit that is true only if a trap was really deployed within
    ///      RUMBLE_RANGE tiles of him this turn.
    function defend(
        uint256 gameId,
        externalEuint8 trapXIn,
        externalEuint8 trapYIn,
        externalEbool placeIn,
        externalEuint8 flagXIn,
        externalEuint8 flagYIn,
        externalEbool shiftIn,
        bytes calldata inputProof
    ) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing, "not playing");
        require(msg.sender == g.defender, "only the defender");
        require(g.turn == Turn.Defender, "not your turn");

        _placeTrap(
            g,
            FHE.fromExternal(trapXIn, inputProof),
            FHE.fromExternal(trapYIn, inputProof),
            FHE.fromExternal(placeIn, inputProof)
        );
        _shiftFlag(
            g,
            FHE.fromExternal(flagXIn, inputProof),
            FHE.fromExternal(flagYIn, inputProof),
            FHE.fromExternal(shiftIn, inputProof)
        );

        g.defenderTurns++;
        g.turn = Turn.Attacker;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        emit Defended(gameId, g.defenderTurns, g.lastRumble);
    }

    function _placeTrap(Game storage g, euint8 xIn, euint8 yIn, ebool placeIn) internal {
        euint8 x = FHE.min(xIn, BOARD_MAX);
        euint8 y = FHE.min(yIn, BOARD_MAX);

        ebool onAttacker = FHE.and(FHE.eq(x, g.posX), FHE.eq(y, g.posY));
        ebool onTrap = _trapAt(g, x, y);
        ebool ok = FHE.and(placeIn, FHE.and(FHE.not(onAttacker), FHE.not(onTrap)));

        // fill the first empty slot, if any
        ebool placed = FHE.asEbool(false);
        for (uint256 i = 0; i < TRAP_COUNT; i++) {
            ebool take = FHE.and(FHE.and(ok, FHE.not(g.trapLive[i])), FHE.not(placed));
            g.trapX[i] = FHE.select(take, x, g.trapX[i]);
            g.trapY[i] = FHE.select(take, y, g.trapY[i]);
            g.trapLive[i] = FHE.or(g.trapLive[i], take);
            placed = FHE.or(placed, take);
            _allowDefender(g, g.trapX[i]);
            _allowDefender(g, g.trapY[i]);
            _allowDefender(g, g.trapLive[i]);
        }

        // rumble: the attacker learns that something was really placed close to him, nothing more
        ebool near = FHE.and(_within(g.posX, x, RUMBLE_RANGE), _within(g.posY, y, RUMBLE_RANGE));
        g.lastRumble = FHE.and(placed, near);
        _allowBoth(g, g.lastRumble);
    }

    function _shiftFlag(Game storage g, euint8 xIn, euint8 yIn, ebool shiftIn) internal {
        euint8 x = FHE.min(xIn, BOARD_MAX);
        euint8 y = FHE.min(yIn, BOARD_MAX);

        // valid only if the new tile is on an edge and exactly one orthogonal step from the old one
        euint8 steps = FHE.add(_absDiff(x, g.flagX), _absDiff(y, g.flagY));
        ebool ok = FHE.and(shiftIn, FHE.and(_onEdge(x, y), FHE.eq(steps, 1)));

        g.flagX = FHE.select(ok, x, g.flagX);
        g.flagY = FHE.select(ok, y, g.flagY);
        _allowDefender(g, g.flagX);
        _allowDefender(g, g.flagY);
    }

    // ---------------------------------------------------------------- stalling
    /// @notice The player who is waiting can skip an idle opponent once the turn clock has run out.
    ///         An idle attacker also loses a turn from his 15-turn budget.
    function claimTimeout(uint256 gameId) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing, "not playing");
        require(block.timestamp > g.deadline, "too early");

        bool attackerIdle = g.turn == Turn.Attacker;
        require(msg.sender == (attackerIdle ? g.defender : g.attacker), "only the waiting player");

        if (attackerIdle) {
            g.turnsUsed++;
            g.turn = Turn.Defender;
        } else {
            g.turn = Turn.Attacker;
        }
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        emit TimedOut(gameId, attackerIdle);
    }

    // ---------------------------------------------------------------- end of round + audit
    /// @notice Ends the round. The attacker can end it any time (for example right after capturing).
    ///         The defender can end it once the attacker has used all his turns.
    ///         Result and the defender's hidden state are marked publicly decryptable for the audit.
    function endRound(uint256 gameId) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Playing, "not playing");
        require(
            msg.sender == g.attacker || (msg.sender == g.defender && g.turnsUsed >= TURN_LIMIT),
            "not allowed to end the round"
        );
        g.phase = Phase.Ending;

        FHE.makePubliclyDecryptable(g.captured);
        FHE.makePubliclyDecryptable(g.captureTurn);
        FHE.makePubliclyDecryptable(g.hp);
        FHE.makePubliclyDecryptable(g.flagX);
        FHE.makePubliclyDecryptable(g.flagY);
        for (uint256 i = 0; i < TRAP_COUNT; i++) {
            FHE.makePubliclyDecryptable(g.trapX[i]);
            FHE.makePubliclyDecryptable(g.trapY[i]);
            FHE.makePubliclyDecryptable(g.trapLive[i]);
        }
        emit RoundEnded(gameId);
    }

    /// @notice Anyone can finalize with the decrypted values and the KMS proof from the relayer.
    ///         Handle order: captured, captureTurn, hp, flagX, flagY, trapX[0..2], trapY[0..2], trapLive[0..2].
    function finalize(uint256 gameId, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        require(g.phase == Phase.Ending, "round not ended");

        bytes32[] memory handles = new bytes32[](14);
        handles[0] = FHE.toBytes32(g.captured);
        handles[1] = FHE.toBytes32(g.captureTurn);
        handles[2] = FHE.toBytes32(g.hp);
        handles[3] = FHE.toBytes32(g.flagX);
        handles[4] = FHE.toBytes32(g.flagY);
        for (uint256 i = 0; i < TRAP_COUNT; i++) {
            handles[5 + i] = FHE.toBytes32(g.trapX[i]);
            handles[8 + i] = FHE.toBytes32(g.trapY[i]);
            handles[11 + i] = FHE.toBytes32(g.trapLive[i]);
        }
        FHE.checkSignatures(handles, abiEncodedClearValues, decryptionProof);

        // Each clear value is one 32-byte word, so the whole payload decodes as a fixed array.
        uint256[14] memory v = abi.decode(abiEncodedClearValues, (uint256[14]));

        g.resultCaptured = v[0] == 1;
        g.resultScore = g.resultCaptured ? uint8(v[1]) : TURN_LIMIT;
        g.resultHp = uint8(v[2]);
        g.phase = Phase.Finished;

        emit Finalized(gameId, g.resultCaptured, g.resultScore, g.resultHp);
        emit Revealed(
            gameId,
            uint8(v[3]),
            uint8(v[4]),
            [uint8(v[5]), uint8(v[6]), uint8(v[7])],
            [uint8(v[8]), uint8(v[9]), uint8(v[10])],
            [uint8(v[11]), uint8(v[12]), uint8(v[13])]
        );
    }

    // ---------------------------------------------------------------- views
    function getInfo(
        uint256 gameId
    )
        external
        view
        returns (address defender, address attacker, Phase phase, Turn turn, bool bishop, uint8 turnsUsed, uint64 deadline)
    {
        Game storage g = _games[gameId];
        return (g.defender, g.attacker, g.phase, g.turn, g.bishop, g.turnsUsed, g.deadline);
    }

    function getInvited(uint256 gameId) external view returns (address) {
        return _games[gameId].invited;
    }

    function getResult(
        uint256 gameId
    ) external view returns (bool captured, uint8 score, uint8 hpLeft, bool finished) {
        Game storage g = _games[gameId];
        return (g.resultCaptured, g.resultScore, g.resultHp, g.phase == Phase.Finished);
    }

    function getFirstMoverHandle(uint256 gameId) external view returns (ebool) {
        return _games[gameId].firstIsDefender;
    }

    function getPosition(uint256 gameId) external view returns (euint8, euint8) {
        return (_games[gameId].posX, _games[gameId].posY);
    }

    function getHp(uint256 gameId) external view returns (euint8) {
        return _games[gameId].hp;
    }

    function getLastGuessHit(uint256 gameId) external view returns (ebool) {
        return _games[gameId].lastGuessHit;
    }

    function getLastRumble(uint256 gameId) external view returns (ebool) {
        return _games[gameId].lastRumble;
    }

    function getCaptured(uint256 gameId) external view returns (ebool) {
        return _games[gameId].captured;
    }

    function getCaptureTurn(uint256 gameId) external view returns (euint8) {
        return _games[gameId].captureTurn;
    }

    function getFlag(uint256 gameId) external view returns (euint8, euint8) {
        return (_games[gameId].flagX, _games[gameId].flagY);
    }

    function getTrap(uint256 gameId, uint256 index) external view returns (euint8, euint8, ebool) {
        Game storage g = _games[gameId];
        return (g.trapX[index], g.trapY[index], g.trapLive[index]);
    }

    // ---------------------------------------------------------------- internals
    function _requireAttackerTurn(Game storage g) internal view {
        require(g.phase == Phase.Playing, "not playing");
        require(msg.sender == g.attacker, "only the attacker");
        require(g.turnsUsed < TURN_LIMIT, "turn limit reached");
        require(g.turn == Turn.Attacker, "not your turn");
    }

    function _endAttackerTurn(Game storage g) internal {
        g.turnsUsed++;
        g.turn = Turn.Defender;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
    }

    /// @dev alive = HP above zero and flag not yet captured
    function _attackerAlive(Game storage g) internal returns (ebool) {
        return FHE.and(FHE.gt(g.hp, 0), FHE.not(g.captured));
    }

    /// @dev start + d * i for a plaintext direction; underflow wraps above 6 and is caught by the bounds check
    function _shift(euint8 base, int8 d, uint8 i) internal returns (euint8) {
        if (d > 0) return FHE.add(base, i);
        if (d < 0) return FHE.sub(base, i);
        return base;
    }

    /// @dev true if a LIVE trap sits on (tileX, tileY)
    function _trapAt(Game storage g, euint8 tileX, euint8 tileY) internal returns (ebool hit) {
        hit = FHE.asEbool(false);
        for (uint256 j = 0; j < TRAP_COUNT; j++) {
            ebool same = FHE.and(FHE.eq(g.trapX[j], tileX), FHE.eq(g.trapY[j], tileY));
            hit = FHE.or(hit, FHE.and(g.trapLive[j], same));
        }
    }

    function _onEdge(euint8 x, euint8 y) internal returns (ebool) {
        return FHE.or(FHE.or(FHE.eq(x, 0), FHE.eq(x, BOARD_MAX)), FHE.or(FHE.eq(y, 0), FHE.eq(y, BOARD_MAX)));
    }

    /// @dev |a - b| for two encrypted values
    function _absDiff(euint8 a, euint8 b) internal returns (euint8) {
        return FHE.select(FHE.ge(a, b), FHE.sub(a, b), FHE.sub(b, a));
    }

    /// @dev |a - b| <= d for two encrypted values
    function _within(euint8 a, euint8 b, uint8 d) internal returns (ebool) {
        return FHE.le(_absDiff(a, b), d);
    }

    function _allowDefender(Game storage g, euint8 v) internal {
        FHE.allowThis(v);
        FHE.allow(v, g.defender);
    }

    function _allowDefender(Game storage g, ebool v) internal {
        FHE.allowThis(v);
        FHE.allow(v, g.defender);
    }

    function _allowBoth(Game storage g, euint8 v) internal {
        FHE.allowThis(v);
        FHE.allow(v, g.defender);
        FHE.allow(v, g.attacker);
    }

    function _allowBoth(Game storage g, ebool v) internal {
        FHE.allowThis(v);
        FHE.allow(v, g.defender);
        FHE.allow(v, g.attacker);
    }
}