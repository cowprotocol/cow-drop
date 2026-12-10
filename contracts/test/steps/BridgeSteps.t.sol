// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {NothingToSell} from "src/lib/Errors.sol";
import {Orders} from "src/lib/Orders.sol";
import {BridgeSteps} from "src/steps/BridgeSteps.sol";

import {MockSpokePool, MockTokenMessenger} from "../mocks/Mocks.sol";
import {StepsBase} from "./StepsBase.sol";

contract BridgeStepsTest is StepsBase {
    BridgeSteps internal bridges;
    MockSpokePool internal spokePool;
    MockTokenMessenger internal messenger;

    address internal destinationToken = makeAddr("destinationToken");

    function setUp() public override {
        super.setUp();
        bridges = new BridgeSteps();
        spokePool = new MockSpokePool();
        messenger = new MockTokenMessenger();
    }

    function _acrossRecipe(address to, uint256 numerator, uint256 denominator) internal view returns (bytes memory) {
        return _recipe(
            "across",
            address(bridges),
            abi.encodeCall(
                BridgeSteps.bridgeAcross,
                (
                    address(spokePool),
                    address(sellToken),
                    destinationToken,
                    8453,
                    to,
                    numerator,
                    denominator,
                    uint32(6 hours)
                )
            )
        );
    }

    function _cctpRecipe(uint256 maxFeeBps, uint256 maxForwardFee) internal view returns (bytes memory) {
        return _recipe(
            "cctp",
            address(bridges),
            abi.encodeCall(
                BridgeSteps.bridgeCctp,
                (address(messenger), address(sellToken), 6, recipient, maxFeeBps, maxForwardFee, 1000)
            )
        );
    }

    function test_bridgeAcross_depositsWhateverArrived() external {
        bytes memory recipe = _acrossRecipe(recipient, 995, 1000);
        address drop = executor.dropOf(owner, recipe);
        sellToken.mint(drop, 1234e18);

        vm.prank(keeper);
        executor.activate(owner, recipe);

        assertEq(sellToken.balanceOf(drop), 0, "balance left in the drop");
        assertEq(sellToken.balanceOf(address(spokePool)), 1234e18, "not deposited");
        assertEq(spokePool.inputAmount(), 1234e18);
        assertEq(spokePool.outputAmount(), (1234e18 * 995) / 1000, "output floor not applied to the balance");
        assertEq(spokePool.depositor(), drop, "a refund must come back to the drop");
        assertEq(spokePool.recipient(), recipient);
        assertEq(spokePool.outputToken(), destinationToken);
        assertEq(spokePool.destinationChainId(), 8453);
        assertEq(spokePool.fillDeadlineOffset(), 6 hours);
    }

    /// @dev A refund lands back in the drop, so the same recipe bridges it again.
    function test_bridgeAcross_bridgesAgainWhenMoreArrives() external {
        bytes memory recipe = _acrossRecipe(recipient, 1, 1);
        address drop = executor.dropOf(owner, recipe);

        sellToken.mint(drop, 10e18);
        executor.activate(owner, recipe);
        sellToken.mint(drop, 7e18);
        executor.activate(owner, recipe);

        assertEq(sellToken.balanceOf(address(spokePool)), 17e18);
        assertEq(spokePool.inputAmount(), 7e18);
    }

    function test_bridgeAcross_revertsOnAnEmptyBalance() external {
        bytes memory recipe = _acrossRecipe(recipient, 1, 1);
        vm.expectRevert(NothingToSell.selector);
        executor.activate(owner, recipe);
    }

    function test_bridgeAcross_refusesNoRecipient() external {
        bytes memory recipe = _acrossRecipe(address(0), 1, 1);
        sellToken.mint(executor.dropOf(owner, recipe), 1e18);
        vm.expectRevert(BridgeSteps.InvalidRecipient.selector);
        executor.activate(owner, recipe);
    }

    function test_bridgeAcross_refusesAZeroOutput() external {
        bytes memory recipe = _acrossRecipe(recipient, 1, 1e30);
        sellToken.mint(executor.dropOf(owner, recipe), 1e18);
        vm.expectRevert(Orders.LimitPriceTooLow.selector);
        executor.activate(owner, recipe);
    }

    function test_bridgeCctp_burnsWhateverArrived() external {
        bytes memory recipe = _cctpRecipe(5, 0);
        address drop = executor.dropOf(owner, recipe);
        sellToken.mint(drop, 2_000e6);

        executor.activate(owner, recipe);

        assertEq(sellToken.balanceOf(drop), 0, "balance left in the drop");
        assertEq(messenger.amount(), 2_000e6);
        assertEq(messenger.maxFee(), 1e6, "fee cap not applied to the balance");
        assertEq(messenger.mintRecipient(), bytes32(uint256(uint160(recipient))));
        assertEq(messenger.destinationDomain(), 6);
        assertEq(messenger.minFinalityThreshold(), 1000);
        assertEq(messenger.hookData(), "", "asked Circle to forward with no fee for it");
    }

    function test_bridgeCctp_asksCircleToForwardForAFlatFee() external {
        bytes memory recipe = _cctpRecipe(5, 0.1e6);
        sellToken.mint(executor.dropOf(owner, recipe), 2_000e6);

        executor.activate(owner, recipe);

        assertEq(messenger.amount(), 2_000e6);
        assertEq(messenger.maxFee(), 1e6 + 0.1e6, "forwarding fee not added to the cap");
        assertEq(messenger.hookData(), bytes.concat(bytes12("cctp-forward"), bytes20(0)));
    }

    function test_bridgeCctp_refusesAWholeBalanceFee() external {
        bytes memory recipe = _cctpRecipe(10_000, 0);
        sellToken.mint(executor.dropOf(owner, recipe), 1e6);
        vm.expectRevert(BridgeSteps.FeeTooHigh.selector);
        executor.activate(owner, recipe);
    }

    function test_bridgeCctp_waitsForMoreThanTheForwardingFee() external {
        bytes memory recipe = _cctpRecipe(0, 0.1e6);
        address drop = executor.dropOf(owner, recipe);
        sellToken.mint(drop, 0.1e6);
        vm.expectRevert(BridgeSteps.FeeTooHigh.selector);
        executor.activate(owner, recipe);

        sellToken.mint(drop, 1e6);
        executor.activate(owner, recipe);
        assertEq(messenger.amount(), 1.1e6);
    }
}
