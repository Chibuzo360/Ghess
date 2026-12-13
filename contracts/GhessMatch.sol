// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @dev The few public Ghess views the match needs. Enums are ABI-encoded as uint8.
interface IGhess {
    function nextGameId() external view returns (uint256);

    function getInfo(
        uint256 gameId
    )
        external
        view
        returns (address defender, address attacker, uint8 phase, uint8 turn, bool bishop, uint8 turnsUsed, uint64 deadline);

    function getInvited(uint256 gameId) external view returns (address);

    function getResult(
        uint256 gameId
    ) external view returns (bool captured, uint8 score, uint8 hpLeft, bool finished);
}

/// @title GhessMatch: two Ghess rounds with swapped roles, scored together
/// @notice A match is two ordinary Ghess games. Whoever defends in round 1 is decided by a coin drawn from
///         Zama's onchain randomness and revealed with a KMS proof, so neither player can choose or predict it.
///         Round 2 swaps the roles. Each player's score is the turns he needed to capture the flag as the
///         attacker (15 if he failed). Lower total wins, equal totals are a draw.
/// @dev    This contract never calls Ghess on a player's behalf. Encrypted inputs are bound to the Ghess address
///         and the sender, so players create and play their Ghess games directly. The match only checks that each
///         linked game has the right defender and is locked to the right opponent, then reads the public result.
contract GhessMatch is ZamaEthereumConfig {
    IGhess public immutable GHESS;

    /// Ghess phase numbers this contract relies on: 0 Open, 1 Seeding, 2 Playing, 3 Ending, 4 Finished
    uint8 private constant GAME_PLAYING = 2;

    enum Phase {
        Open, // creator is waiting for an opponent
        Seeding, // opponent joined, waiting for the coin to be revealed
        Playing, // roles known, the two games are created and played
        Settled // both rounds finished and scored
    }

    struct Match {
        address creator;
        address joiner;
        address defenderRound1; // set by revealOrder
        Phase phase;
        ebool creatorDefendsFirst; // the coin
        uint256 minGameId; // games linked to this match must be created after the order is revealed
        uint256[2] gameIds; // index 0 = round 1, index 1 = round 2
        bool[2] linked;
        // --- results, filled in by settle ---
        uint8 creatorScore;
        uint8 joinerScore;
        address winner; // address(0) on a draw
    }

    mapping(uint256 => Match) private _matches;
    mapping(uint256 => bool) public gameInMatch; // a Ghess game can belong to one match only
    uint256 public nextMatchId;

    event MatchCreated(uint256 indexed matchId, address indexed creator);
    event MatchJoined(uint256 indexed matchId, address indexed joiner);
    event OrderRevealed(uint256 indexed matchId, address defenderRound1, address attackerRound1);
    event RoundLinked(uint256 indexed matchId, uint8 round, uint256 gameId, address defender, address attacker);
    event MatchSettled(
        uint256 indexed matchId,
        uint8 creatorScore,
        uint8 joinerScore,
        address winner,
        bool draw
    );

    constructor(IGhess ghess) {
        GHESS = ghess;
    }

    // ---------------------------------------------------------------- setup
    function createMatch() external returns (uint256 matchId) {
        matchId = nextMatchId++;
        _matches[matchId].creator = msg.sender;
        _matches[matchId].phase = Phase.Open;
        emit MatchCreated(matchId, msg.sender);
    }

    /// @notice The opponent joins. This draws the coin that decides who defends in round 1.
    function joinMatch(uint256 matchId) external {
        Match storage m = _matches[matchId];
        require(m.creator != address(0), "no such match");
        require(m.phase == Phase.Open, "not open");
        require(msg.sender != m.creator, "cannot play yourself");

        m.joiner = msg.sender;
        m.phase = Phase.Seeding;

        m.creatorDefendsFirst = FHE.randEbool();
        FHE.allowThis(m.creatorDefendsFirst);
        FHE.makePubliclyDecryptable(m.creatorDefendsFirst);

        emit MatchJoined(matchId, msg.sender);
    }

    /// @notice Anyone submits the decrypted coin and the KMS proof. The proof is checked onchain.
    function revealOrder(uint256 matchId, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Seeding, "not seeding");

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(m.creatorDefendsFirst);
        FHE.checkSignatures(handles, abiEncodedClearValues, decryptionProof);

        bool creatorFirst = abi.decode(abiEncodedClearValues, (bool));
        m.defenderRound1 = creatorFirst ? m.creator : m.joiner;
        m.minGameId = GHESS.nextGameId();
        m.phase = Phase.Playing;

        emit OrderRevealed(matchId, m.defenderRound1, _other(m, m.defenderRound1));
    }

    // ---------------------------------------------------------------- linking the two games
    /// @notice The round's defender links the Ghess game he created for it.
    ///         The game must be new (created after the order was revealed), have him as defender, be locked
    ///         to his opponent as the only attacker, and not have finished yet.
    function linkRound(uint256 matchId, uint8 round, uint256 gameId) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Playing, "not playing");
        require(round == 1 || round == 2, "round must be 1 or 2");
        uint256 idx = round - 1;
        require(!m.linked[idx], "round already linked");

        address defender = round == 1 ? m.defenderRound1 : _other(m, m.defenderRound1);
        address attacker = _other(m, defender);
        require(msg.sender == defender, "not the defender of this round");

        require(gameId >= m.minGameId && gameId < GHESS.nextGameId(), "game not created after the match began");
        require(!gameInMatch[gameId], "game already in a match");

        (address gDefender, , uint8 phase, , , , ) = GHESS.getInfo(gameId);
        require(gDefender == defender, "wrong defender");
        require(GHESS.getInvited(gameId) == attacker, "game not locked to the opponent");
        require(phase <= GAME_PLAYING, "game already over");

        gameInMatch[gameId] = true;
        m.gameIds[idx] = gameId;
        m.linked[idx] = true;
        emit RoundLinked(matchId, round, gameId, defender, attacker);
    }

    // ---------------------------------------------------------------- scoring
    /// @notice Anyone can settle once both linked games are Finished (verified onchain by Ghess.finalize).
    function settle(uint256 matchId) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Playing, "not playing");
        require(m.linked[0] && m.linked[1], "both rounds must be linked");

        (, uint8 score1, , bool done1) = GHESS.getResult(m.gameIds[0]);
        (, uint8 score2, , bool done2) = GHESS.getResult(m.gameIds[1]);
        require(done1 && done2, "both rounds must be finished");

        // The attacker of a round earns that round's score. The round-1 defender attacks in round 2.
        bool creatorDefended1 = m.defenderRound1 == m.creator;
        m.creatorScore = creatorDefended1 ? score2 : score1;
        m.joinerScore = creatorDefended1 ? score1 : score2;

        if (m.creatorScore < m.joinerScore) m.winner = m.creator;
        else if (m.joinerScore < m.creatorScore) m.winner = m.joiner;
        // equal totals: winner stays address(0), a draw

        m.phase = Phase.Settled;
        emit MatchSettled(matchId, m.creatorScore, m.joinerScore, m.winner, m.winner == address(0));
    }

    // ---------------------------------------------------------------- views
    function getMatch(
        uint256 matchId
    )
        external
        view
        returns (address creator, address joiner, address defenderRound1, Phase phase, uint256 gameRound1, uint256 gameRound2)
    {
        Match storage m = _matches[matchId];
        return (m.creator, m.joiner, m.defenderRound1, m.phase, m.gameIds[0], m.gameIds[1]);
    }

    function getLinked(uint256 matchId) external view returns (bool round1, bool round2) {
        Match storage m = _matches[matchId];
        return (m.linked[0], m.linked[1]);
    }

    function getResult(
        uint256 matchId
    ) external view returns (uint8 creatorScore, uint8 joinerScore, address winner, bool draw, bool settled) {
        Match storage m = _matches[matchId];
        bool done = m.phase == Phase.Settled;
        return (m.creatorScore, m.joinerScore, m.winner, done && m.winner == address(0), done);
    }

    function getOrderHandle(uint256 matchId) external view returns (ebool) {
        return _matches[matchId].creatorDefendsFirst;
    }

    function _other(Match storage m, address who) internal view returns (address) {
        return who == m.creator ? m.joiner : m.creator;
    }
}
