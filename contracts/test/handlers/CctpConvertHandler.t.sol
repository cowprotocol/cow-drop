// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {CctpConvertHandler} from "src/handlers/CctpConvertHandler.sol";
import {ConvertHandler} from "src/handlers/ConvertHandler.sol";
import {LocalUsdc} from "src/lib/LocalUsdc.sol";
import {BridgeSteps} from "src/steps/BridgeSteps.sol";
import {CctpSteps} from "src/steps/CctpSteps.sol";

import {Call} from "cow-shed/ICOWAuthHook.sol";
import {LibCowOrder} from "cow-shed/LibCowOrder.sol";

import {MockCctp} from "../mocks/Mocks.sol";
import {ConvertHandlerTest} from "./ConvertHandler.t.sol";

/// @notice The whole `ConvertHandler` suite again, through `CctpConvertHandler` and `CctpSteps`, with
///         the suite's `buyToken` as the USDC CCTP links to the key.
contract CctpConvertHandlerTest is ConvertHandlerTest {
    uint32 internal constant ETHEREUM = 0;
    address internal keyUsdc = makeAddr("ethereumUsdc");

    CctpConvertHandler internal cctpHandler;
    CctpSteps internal cctpSteps;
    MockCctp internal cctp;

    function setUp() public override {
        super.setUp();
        cctpHandler = new CctpConvertHandler(handler);
        cctpSteps = new CctpSteps(hookPayments, new BridgeSteps());
        cctp = new MockCctp(7);
        cctp.link(ETHEREUM, keyUsdc, address(buyToken));
    }

    function _registered() internal view override returns (address) {
        return address(cctpHandler);
    }

    function _staticInput() internal view override returns (bytes memory) {
        ConvertHandler.Data memory convert = _data();
        convert.buyToken = address(0);
        return abi.encode(
            CctpConvertHandler.Data({
                tokenMessenger: address(cctp), keyDomain: ETHEREUM, keyUsdc: keyUsdc, convert: convert
            })
        );
    }

    function _approveStep() internal view override returns (Call memory) {
        return _step(
            address(cctpSteps),
            abi.encodeCall(
                CctpSteps.approvePaymentInLocalUsdc,
                (address(cctp), ETHEREUM, keyUsdc, recipient, strict ? address(handler) : address(0))
            )
        );
    }

    function test_cctp_refusesAnOrderWhereNoUsdcIsLinked() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        payments.activatePayment(owner, recipe, address(otherToken));
        bytes memory input = _priced(drop, recipe, order);
        cctp.link(ETHEREUM, keyUsdc, address(0));

        vm.expectRevert(LocalUsdc.NoLocalUsdc.selector);
        cctpHandler.verify(
            drop, address(0), LibCowOrder.hash(order, DOMAIN), DOMAIN, bytes32(0), _staticInput(), input, order
        );
    }
}
