// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "forge-std/Test.sol";
import {Handler} from "./handlers/Handler.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract Invariant_Test is Test {
    Handler public handler;

    function setUp() public {
        handler = new Handler();
        handler.setUp();

        // Target the handler for fuzzing
        targetContract(address(handler));

        // Specify which functions to call
        bytes4[] memory selectors = new bytes4[](7);
        selectors[0] = Handler.deposit.selector;
        selectors[1] = Handler.stake.selector;
        selectors[2] = Handler.claim.selector;
        selectors[3] = Handler.unstake.selector;
        selectors[4] = Handler.startNewSeason.selector;
        selectors[5] = Handler.withdraw.selector;
        selectors[6] = Handler.advanceTime.selector;

        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    // Factory Token balance >= (total staked + total unclaimed rewards) for each token
    function invariant_factoryBalanceCoversAllObligations() public view {
        uint256 currentSeason = handler.factory().currentStakeSeasonId();
        address factory = address(handler.factory());

        // Check obligations for each token
        for (uint256 i = 0; i < handler.NUM_TOKENS(); i++) {
            address token = handler.tokens(i);
            (, , , , uint256 totalStaked, , ) = handler.staking().seasonAndTotals(
                currentSeason,
                token
            );

            uint256 unclaimed = handler.ghost_totalRewards(token) -
                handler.ghost_totalClaimed(token);
            uint256 obligations = totalStaked + unclaimed;

            // Get token balance (all tokens including WETH are ERC20)
            uint256 balance = IERC20(token).balanceOf(factory);

            assertGe(balance, obligations, "Token balance must cover all obligations");
        }
    }

    // Sum of all individual stakes == season's total staked amount for each token
    function invariant_stakeTotalsMatchIndividualSums() public view {
        uint256 currentSeason = handler.factory().currentStakeSeasonId();

        // Check each token
        for (uint256 tokenIdx = 0; tokenIdx < handler.NUM_TOKENS(); tokenIdx++) {
            address token = handler.tokens(tokenIdx);
            (, , , , uint256 totalStaked, , ) = handler.staking().seasonAndTotals(
                currentSeason,
                token
            );

            // Sum up individual stakes
            uint256 sumOfStaked = 0;
            for (uint256 i = 0; i < handler.NUM_STAKERS(); i++) {
                address staker = handler.stakers(i);
                (, , , uint256 stakedAmount, ) = handler.staking().records(staker, token);
                sumOfStaked += stakedAmount;
            }

            assertEq(totalStaked, sumOfStaked, "Total staked must eq sum of stakes");
        }
    }

    // Rewards distributed never exceed total rewards available for each token
    function invariant_rewardsNeverExceedAvailable() public view {
        // Check each token
        for (uint256 i = 0; i < handler.NUM_TOKENS(); i++) {
            address token = handler.tokens(i);
            assertLe(
                handler.ghost_totalClaimed(token),
                handler.ghost_totalRewards(token),
                "Total claimed must not exceed total rewards accumulated"
            );
        }
    }

    // Sum of all staker weights == season's total weight value for each token
    function invariant_weightSumsMatchSeasonTotals() public view {
        uint256 currentSeason = handler.factory().currentStakeSeasonId();

        // Check each token
        for (uint256 tokenIdx = 0; tokenIdx < handler.NUM_TOKENS(); tokenIdx++) {
            address token = handler.tokens(tokenIdx);
            (, , , , , , uint256 totalWeight) = handler.staking().seasonAndTotals(
                currentSeason,
                token
            );

            uint256 sumOfWeight = 0;
            for (uint256 i = 0; i < handler.NUM_STAKERS(); i++) {
                address staker = handler.stakers(i);
                sumOfWeight += handler.staking().getCurrentWeight(staker, token);
            }

            assertEq(totalWeight, sumOfWeight, "Total weight must eq sum of weights");
        }
    }
}
