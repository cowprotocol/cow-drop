// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {LocalUsdc} from "src/lib/LocalUsdc.sol";
import {BridgeSteps} from "src/steps/BridgeSteps.sol";
import {CctpSteps} from "src/steps/CctpSteps.sol";
import {HookPaymentSteps} from "src/steps/HookPaymentSteps.sol";
import {PaymentSteps} from "src/steps/PaymentSteps.sol";

import {MockCctp, MockERC20} from "../mocks/Mocks.sol";
import {StepsBase} from "./StepsBase.sol";

contract CctpStepsTest is StepsBase {
    uint32 internal constant POLYGON = 7;
    uint32 internal constant ETHEREUM = 0;

    /// @dev Ethereum's USDC, the key every chain resolves its own from.
    address internal keyUsdc = makeAddr("ethereumUsdc");

    CctpSteps internal cctpSteps;
    MockCctp internal cctp;
    /// @dev This chain's USDC.
    MockERC20 internal usdc;

    function setUp() public override {
        super.setUp();
        cctpSteps = new CctpSteps(new HookPaymentSteps(VAULT_RELAYER, payments), new BridgeSteps());
        cctp = new MockCctp(POLYGON);
        usdc = new MockERC20();
        cctp.link(ETHEREUM, keyUsdc, address(usdc));
    }

    function _bridgeRecipe(uint256 maxForwardFee) internal view returns (bytes memory) {
        return _recipe(
            "bridge",
            address(cctpSteps),
            abi.encodeCall(
                CctpSteps.bridgeLocalUsdc,
                (address(cctp), ETHEREUM, keyUsdc, ETHEREUM, recipient, 0, maxForwardFee, 2000)
            )
        );
    }

    function _approveRecipe() internal view returns (bytes memory) {
        return _recipe(
            "approve",
            address(cctpSteps),
            abi.encodeCall(
                CctpSteps.approvePaymentInLocalUsdc, (address(cctp), ETHEREUM, keyUsdc, recipient, address(0))
            )
        );
    }

    function test_bridgeLocalUsdc_burnsTheUsdcCctpLinksToTheKey() external {
        bytes memory recipe = _bridgeRecipe(0.1e6);
        address drop = executor.dropOf(owner, recipe);
        usdc.mint(drop, 50e6);

        executor.activate(owner, recipe);

        assertEq(usdc.balanceOf(drop), 0, "balance left in the drop");
        assertEq(usdc.balanceOf(address(cctp)), 50e6, "not burned through CCTP");
        assertEq(cctp.destinationDomain(), ETHEREUM);
        assertEq(cctp.mintRecipient(), bytes32(uint256(uint160(recipient))));
        assertEq(cctp.maxFee(), 0.1e6);
    }

    /// @dev On the key's own chain there is no link to look up: the key is the local USDC.
    function test_bridgeLocalUsdc_usesTheKeyOnItsOwnChain() external {
        MockERC20 ethereumUsdc = new MockERC20();
        MockCctp ethereum = new MockCctp(ETHEREUM);
        bytes memory recipe = _recipe(
            "bridge",
            address(cctpSteps),
            abi.encodeCall(
                CctpSteps.bridgeLocalUsdc,
                (address(ethereum), ETHEREUM, address(ethereumUsdc), POLYGON, recipient, 0, 0, 2000)
            )
        );
        ethereumUsdc.mint(executor.dropOf(owner, recipe), 5e6);

        executor.activate(owner, recipe);

        assertEq(ethereumUsdc.balanceOf(address(ethereum)), 5e6);
    }

    function test_bridgeLocalUsdc_refusesAChainWithNoLinkedUsdc() external {
        cctp.link(ETHEREUM, keyUsdc, address(0));
        bytes memory recipe = _bridgeRecipe(0);
        usdc.mint(executor.dropOf(owner, recipe), 5e6);

        vm.expectRevert(LocalUsdc.NoLocalUsdc.selector);
        executor.activate(owner, recipe);
    }

    /// @dev `BridgeSteps`' own errors come through unchanged.
    function test_bridgeLocalUsdc_bubblesTheBridgeStepsError() external {
        bytes memory recipe = _bridgeRecipe(1e6);
        usdc.mint(executor.dropOf(owner, recipe), 1e6);

        vm.expectRevert(BridgeSteps.FeeTooHigh.selector);
        executor.activate(owner, recipe);
    }

    function test_approvePaymentInLocalUsdc_forwardsAnArrivalInUsdc() external {
        bytes memory recipe = _approveRecipe();
        address drop = executor.dropOf(owner, recipe);
        usdc.mint(drop, 7e6);

        payments.activatePayment(owner, recipe, address(usdc));

        assertEq(usdc.balanceOf(recipient), 7e6);
        assertEq(usdc.balanceOf(drop), 0);
    }

    function test_approvePaymentInLocalUsdc_approvesTheRelayerForAnythingElse() external {
        bytes memory recipe = _approveRecipe();
        address drop = executor.dropOf(owner, recipe);
        sellToken.mint(drop, 1e18);

        payments.activatePayment(owner, recipe, address(sellToken));

        assertEq(sellToken.allowance(drop, VAULT_RELAYER), type(uint256).max);
        assertEq(sellToken.balanceOf(drop), 1e18, "sold before an order settled");
    }

    function test_approvePaymentInLocalUsdc_bubblesTheStepsError() external {
        bytes memory recipe = _approveRecipe();
        sellToken.mint(executor.dropOf(owner, recipe), 1e18);

        vm.expectRevert(PaymentSteps.NoPaymentToken.selector);
        executor.activate(owner, recipe);
    }
}
