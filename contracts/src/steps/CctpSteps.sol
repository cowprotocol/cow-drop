// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {LocalUsdc} from "../lib/LocalUsdc.sol";
import {BridgeSteps} from "./BridgeSteps.sol";
import {HookPaymentSteps} from "./HookPaymentSteps.sol";

/// @title CctpSteps
/// @notice `HookPaymentSteps.approvePayment` and `BridgeSteps.bridgeCctp` with USDC looked up on-chain,
///         so a recipe using them has the same drop address on every chain.
///
/// @dev Each step resolves the local USDC with `LocalUsdc` and delegatecalls the existing step with it.
///      Delegatecalled by the drop, like every step, so that delegatecall runs in the drop too.
contract CctpSteps {
    HookPaymentSteps public immutable HOOK_PAYMENT_STEPS;
    BridgeSteps public immutable BRIDGE_STEPS;

    constructor(HookPaymentSteps hookPaymentSteps, BridgeSteps bridgeSteps) {
        HOOK_PAYMENT_STEPS = hookPaymentSteps;
        BRIDGE_STEPS = bridgeSteps;
    }

    /// @notice `HookPaymentSteps.approvePayment`, buying the local USDC.
    function approvePaymentInLocalUsdc(
        address tokenMessenger,
        uint32 keyDomain,
        address keyUsdc,
        address receiver,
        address strictHandler
    ) external {
        address usdc = LocalUsdc.resolve(tokenMessenger, keyDomain, keyUsdc);
        _delegate(
            address(HOOK_PAYMENT_STEPS),
            abi.encodeCall(HookPaymentSteps.approvePayment, (usdc, receiver, strictHandler))
        );
    }

    /// @notice `BridgeSteps.bridgeCctp`, burning the local USDC.
    function bridgeLocalUsdc(
        address tokenMessenger,
        uint32 keyDomain,
        address keyUsdc,
        uint32 destinationDomain,
        address recipient,
        uint256 maxFeeBps,
        uint256 maxForwardFee,
        uint32 minFinalityThreshold
    ) external {
        address usdc = LocalUsdc.resolve(tokenMessenger, keyDomain, keyUsdc);
        _delegate(
            address(BRIDGE_STEPS),
            abi.encodeCall(
                BridgeSteps.bridgeCctp,
                (tokenMessenger, usdc, destinationDomain, recipient, maxFeeBps, maxForwardFee, minFinalityThreshold)
            )
        );
    }

    /// @dev Bubbles the step's revert data unchanged, so a caller sees the same error as without this.
    function _delegate(address target, bytes memory callData) private {
        (bool ok, bytes memory result) = target.delegatecall(callData);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 0x20), mload(result))
            }
        }
    }
}
