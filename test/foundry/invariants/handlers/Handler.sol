// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {AintiVirusMixer} from "contracts/AintiVirusMixer.sol";
import {AintiVirusFactory} from "contracts/AintiVirusFactory.sol";
import {AintiVirusStaking} from "contracts/AintiVirusStaking.sol";
import {IAintiVirusFactory} from "contracts/interfaces/IAintiVirusFactory.sol";
import {Token as Token} from "contracts/tokens/Token.sol";
import {WETH9Mock} from "contracts/mock/WETH9Mock.sol";
import {WETHGateway} from "contracts/WETHGateway.sol";
import {IWETH} from "contracts/interfaces/IWETH.sol";
import {VerifierMock} from "contracts/mock/VerifierMock.sol";
import {IVerifier} from "contracts/interfaces/IVerifier.sol";
import {Poseidon} from "contracts/libraries/Poseidon.sol";

contract Handler is Test {
    AintiVirusFactory public factory;
    AintiVirusStaking public staking;
    WETH9Mock public weth;
    WETHGateway public gateway;
    address[] public tokens;
    IVerifier public verifier;

    address public deployer;
    address public operator;
    address[] public stakers;

    uint256 public constant FEE_RATE = 25; // 0.25% in bps
    uint256 public constant SEASON_PERIOD = 30 days;
    uint256 public constant NUM_STAKERS = 10;
    uint256 public constant NUM_TOKENS = 3; // 2 ERC20 + 1 WETH

    // Ghost variables for tracking per token
    mapping(address => uint256) public ghost_totalStaked;
    mapping(address => uint256) public ghost_totalRewards;
    mapping(address => uint256) public ghost_totalClaimed;
    mapping(address => mapping(address => bool)) public ghost_hasStaked; // token => staker => hasStaked
    mapping(address => uint256[]) public ghost_activeDeposits; // token => deposits[]

    // Call counters for coverage
    uint256 public numDeposits;
    uint256 public numStakes;
    uint256 public numClaims;
    uint256 public numUnstakes;
    uint256 public numSeasonStarts;

    uint256 public nextCommitment = 1;
    uint256 public nextNullifier = 1;

    function setUp() public virtual {
        // Deploy core contracts
        deployer = address(this);
        operator = makeAddr("operator");

        // Create stakers
        for (uint256 i = 0; i < NUM_STAKERS; i++) {
            stakers.push(makeAddr(string.concat("staker", vm.toString(i))));
        }

        // Deploy contracts
        verifier = new VerifierMock();

        // Deploy ERC20 tokens
        for (uint256 i = 0; i < NUM_TOKENS - 1; i++) {
            Token token = new Token(
                string.concat("Token", vm.toString(i)),
                string.concat("TKN", vm.toString(i))
            );
            tokens.push(address(token));
        }

        // Deploy WETH
        weth = new WETH9Mock();
        tokens.push(address(weth));

        factory = new AintiVirusFactory(
            IWETH(address(weth)),
            address(verifier),
            address(Poseidon),
            FEE_RATE,
            operator, // admin wallet
            5000 // 50% to reward pool, 50% to admin
        );

        // Deploy WETHGateway
        gateway = new WETHGateway(IAintiVirusFactory(address(factory)), IWETH(address(weth)));

        staking = AintiVirusStaking(address(factory.staking()));

        // Grant operator role
        factory.grantRole(factory.OPERATOR_ROLE(), operator);

        // Fund stakers with tokens
        for (uint256 i = 0; i < stakers.length; i++) {
            vm.deal(stakers[i], 2e9 ether);
            for (uint256 j = 0; j < tokens.length; j++) {
                if (tokens[j] == address(weth)) {
                    vm.prank(stakers[i]);
                    weth.deposit{value: 1e9 ether}();
                } else {
                    require(
                        Token(tokens[j]).transfer(stakers[i], 1e9 ether),
                        "Token transfer failed"
                    );
                }
            }
        }

        // Deploy mixers for common amounts for each token
        vm.startPrank(operator);
        for (uint256 i = 0; i < tokens.length; i++) {
            factory.deployMixer(tokens[i], 1 ether);
            factory.deployMixer(tokens[i], 10 ether);
        }
        vm.stopPrank();
    }

    function deposit(uint256 amount, uint256 tokenIndex) public {
        // Bound parameters
        amount = bound(amount, 0.1 ether, 100 ether);
        tokenIndex = bound(tokenIndex, 0, NUM_TOKENS - 1);

        address token = tokens[tokenIndex];

        // Find matching mixer - randomly select between available mixers for better coverage
        AintiVirusMixer mixer1 = factory.mixers(token, 1 ether);
        AintiVirusMixer mixer10 = factory.mixers(token, 10 ether);

        if (address(mixer1) != address(0) && address(mixer10) != address(0)) {
            // Both mixers exist, randomly select one
            amount = (amount % 2 == 0) ? 1 ether : 10 ether;
        } else if (address(mixer1) != address(0)) {
            amount = 1 ether;
        } else if (address(mixer10) != address(0)) {
            amount = 10 ether;
        } else {
            // TODO: Return or create new mixer?
            return; // No mixer for this amount
        }

        // Generate commitment
        uint256 c = nextCommitment++;
        bytes32 commitment = bytes32(c);

        uint256 fee = (amount * factory.feeBps()) / 10_000;

        // Execute deposit
        if (token == address(weth)) {
            deal(address(this), amount + fee);
            gateway.deposit{value: amount + fee}(amount, commitment);
        } else {
            deal(token, address(this), amount + fee);
            Token(token).approve(address(factory), amount + fee);
            factory.deposit(token, amount, commitment, address(0));
        }

        // Update ghost variables (only reward pool share counts as staking rewards)
        ghost_totalRewards[token] += (fee * factory.rewardsShareBps()) / 10_000;
        ghost_activeDeposits[token].push(amount);
        numDeposits++;
    }

    function withdraw(uint256 tokenIndex) public {
        tokenIndex = bound(tokenIndex, 0, NUM_TOKENS - 1);

        address token = address(tokens[tokenIndex]);
        uint256[] storage deposits = ghost_activeDeposits[token];

        if (deposits.length == 0) return;

        uint256 amount = deposits[deposits.length - 1];
        deposits.pop();

        bytes32 root = AintiVirusMixer(factory.mixers(token, amount)).getLastRoot();

        AintiVirusMixer.WithdrawalProof memory _proof = AintiVirusMixer.WithdrawalProof({
            pA: [uint256(0), uint256(0)],
            pB: [[uint256(0), uint256(0)], [uint256(0), uint256(0)]],
            pC: [uint256(0), uint256(0)],
            pubSignals: [
                nextNullifier++,
                uint256(uint160(address(this))),
                uint256(root),
                uint256(0),
                uint256(0)
            ]
        });

        factory.withdraw(_proof, 0, amount, token);
    }

    function stake(uint256 stakerIndex, uint256 amount, uint256 tokenIndex) public {
        // Bound parameters
        stakerIndex = bound(stakerIndex, 0, NUM_STAKERS - 1);
        amount = bound(amount, 1 wei, 100 ether);
        tokenIndex = bound(tokenIndex, 0, NUM_TOKENS - 1);

        address token = address(tokens[tokenIndex]);
        address staker = stakers[stakerIndex];

        // Skip if already staked
        if (ghost_hasStaked[token][staker]) return;

        (, , uint256 end, ) = staking.seasons(staking.currentSeasonId());

        // Skip if expired
        if (end < block.timestamp) return;

        // Execute stake (all tokens including WETH are ERC20)
        vm.startPrank(staker);
        Token(token).approve(address(factory), amount);
        factory.stake(token, amount);
        vm.stopPrank();

        // Update ghost variables
        ghost_totalStaked[token] += amount;
        ghost_hasStaked[token][staker] = true;
        numStakes++;
    }

    function claim(uint256 stakerIndex, uint256 seasonId, uint256 tokenIndex) public {
        // Bound parameters
        stakerIndex = bound(stakerIndex, 0, NUM_STAKERS - 1);
        tokenIndex = bound(tokenIndex, 0, NUM_TOKENS - 1);
        seasonId = bound(seasonId, 1, factory.currentStakeSeasonId());

        address token = address(tokens[tokenIndex]);
        address staker = stakers[stakerIndex];

        _claim(staker, seasonId, token);
    }

    function _claim(address staker, uint256 seasonId, address token) private {
        // Cannot claim current season - must wait for next season
        if (seasonId == factory.currentStakeSeasonId()) return;

        // Skip if season still active
        (, , uint256 end, ) = staking.seasons(seasonId);
        if (block.timestamp <= end) return;

        // Skip if already claimed
        if (staking.wasSeasonClaimed(staker, seasonId, token)) return;

        // Skip if not staked
        (uint256 stakedSeasonId, , , , uint256 weight) = staking.records(staker, token);
        if (weight == 0) return;
        if (seasonId < stakedSeasonId) return;

        // Execute claim
        vm.startPrank(staker);
        uint256 _claimed = factory.claim(token, seasonId);
        vm.stopPrank();

        ghost_totalClaimed[token] += _claimed;
        numClaims++;
    }

    function _claimAll(address staker, address token) private {
        uint seasonId = factory.currentStakeSeasonId();

        (uint256 stakedSeasonId, , , , ) = staking.records(staker, token);

        for (uint256 id = stakedSeasonId; id <= seasonId; id++) {
            _claim(staker, id, token);
        }
    }

    function unstake(uint256 stakerIndex, uint256 tokenIndex) public {
        stakerIndex = bound(stakerIndex, 0, NUM_STAKERS - 1);
        tokenIndex = bound(tokenIndex, 0, NUM_TOKENS - 1);

        address token = address(tokens[tokenIndex]);
        address staker = stakers[stakerIndex];

        // Get stake record for this asset
        (uint256 stakedSeasonId, , uint256 claimedCount, uint256 staked, ) = staking.records(
            staker,
            token
        );

        // Skip if not staked
        if (staked == 0) return;

        // Check if all eligible seasons have been claimed
        uint256 currentSeason = factory.currentStakeSeasonId();
        uint256 expectedClaimedCount = currentSeason - stakedSeasonId;
        if (claimedCount != expectedClaimedCount) return; // Must claim all eligible seasons

        // Execute unstake
        vm.startPrank(staker);
        factory.unstake(token);
        vm.stopPrank();

        // Update ghost variables
        ghost_totalStaked[token] -= staked;
        ghost_hasStaked[token][staker] = false;
        numUnstakes++;
    }

    function advanceTime(uint256 duration) public {
        duration = bound(duration, 6 hours, 60 days);
        vm.warp(block.timestamp + duration);
    }

    function startNewSeason() public {
        // Get current season end (using first token as default for checking end time)
        uint256 currentSeason = factory.currentStakeSeasonId();
        if (tokens.length > 0) {
            (, , uint256 end, ) = staking.seasons(currentSeason);

            // Skip if season not expired
            if (block.timestamp <= end) {
                advanceTime(end - block.timestamp + 1);
            }
        }

        // Factory.startNewSeason() now automatically handles active assets internally
        vm.prank(operator);
        factory.startNewSeason();

        numSeasonStarts++;
    }

    receive() external payable {}
}
