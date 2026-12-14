// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {IEthFlow, IWrappedNative} from "../interfaces/IDropExternal.sol";
import {PaymentSteps} from "./PaymentSteps.sol";

/// @title HookWrapSteps
/// @notice Lets a drop whose order is posted before activation take the chain's own currency.
///
/// @dev Such an order sells the wrapper, sized to the wrapped and native balances together, and its
///      pre-hook activates through `PaymentSteps.activatePayment` naming the wrapper. Run before
///      `HookPaymentSteps.approvePayment`, this wraps the native balance so the order's amount is there
///      to pull. As in `ConvertSteps`, only when the wrapper is the token sold, and nothing without
///      native, so one address takes native and tokens alike.
///
///      Delegatecalled by the drop, like every step.
contract HookWrapSteps {
    /// @notice CoW's ETH Flow, the registry of each chain's wrapper. A constant for the reason
    ///         `ConvertSteps.ETH_FLOW` is one: the same bytecode, and so address, on every chain.
    address internal constant ETH_FLOW = 0xbA3cB449bD2B4ADddBc894D8697F5170800EAdeC;

    PaymentSteps public immutable PAYMENT_STEPS;

    constructor(PaymentSteps paymentSteps) {
        PAYMENT_STEPS = paymentSteps;
    }

    /// @notice Wrap the drop's native balance when the token named at activation is the wrapper.
    function wrapNativeIfSold() external {
        uint256 native = address(this).balance;
        if (native == 0) return;
        address wrapped = IEthFlow(ETH_FLOW).wrappedNativeToken();
        if (PAYMENT_STEPS.paymentToken(address(this)) == wrapped) IWrappedNative(wrapped).deposit{value: native}();
    }
}
