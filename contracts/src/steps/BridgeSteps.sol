// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";

import {IAcrossSpokePool} from "../interfaces/IAcrossSpokePool.sol";
import {ICctpTokenMessengerV2} from "../interfaces/ICctpTokenMessengerV2.sol";
import {IERC20Like} from "../interfaces/IDropExternal.sol";
import {NothingToSell} from "../lib/Errors.sol";
import {Orders} from "../lib/Orders.sol";

/// @title BridgeSteps
/// @notice Send the drop's whole balance to another chain.
/// @dev Delegatecalled by the drop, like every step. No constructor arguments: bridge contracts sit at
///      different addresses per chain, so the recipe names them and this address stays the same
///      everywhere.
contract BridgeSteps {
    using SafeERC20 for IERC20;

    /// @notice `address(0)` as the destination recipient.
    error InvalidRecipient();

    /// @notice CCTP fee caps that would take the whole balance, which CCTP refuses anyway.
    error FeeTooHigh();

    /// @dev Asks Circle's Forwarding Service to submit the mint: "cctp-forward", version 0, no data.
    bytes private constant CCTP_FORWARD = hex"636374702d666f72776172640000000000000000000000000000000000000000";

    /// @notice Deposit the whole balance of `inputToken` into Across, paid to `recipient` on
    ///         `destinationChainId` in `outputToken`.
    /// @dev The recipient gets exactly `balance * outputNumerator / outputDenominator` and the relayer
    ///      keeps the rest: the ratio is the fee paid, not a cap. Unfilled by `fillDeadlineSeconds`,
    ///      Across refunds the drop, which can then run again.
    function bridgeAcross(
        address spokePool,
        address inputToken,
        address outputToken,
        uint256 destinationChainId,
        address recipient,
        uint256 outputNumerator,
        uint256 outputDenominator,
        uint32 fillDeadlineSeconds
    ) external {
        if (recipient == address(0)) revert InvalidRecipient();
        uint256 balance = _wholeBalance(inputToken);
        uint256 outputAmount = Orders.applyLimitPrice(balance, outputNumerator, outputDenominator);

        // `forceApprove`: USDT and its kind refuse to change a non-zero allowance.
        IERC20(inputToken).forceApprove(spokePool, balance);
        IAcrossSpokePool(spokePool)
            .depositV3Now(
                address(this),
                recipient,
                inputToken,
                outputToken,
                balance,
                outputAmount,
                destinationChainId,
                address(0),
                fillDeadlineSeconds,
                0,
                ""
            );
    }

    /// @notice Burn the whole balance of `usdc` through CCTP v2, minted to `recipient` in
    ///         `destinationDomain`.
    /// @dev Circle gets one cap, `balance * maxFeeBps / 10_000 + maxForwardFee`: the first part pays a
    ///      fast transfer (`minFinalityThreshold` 1000), the second asks Circle to submit the mint. With
    ///      the second, Circle keeps the whole cap; at zero nobody is asked to mint, and anyone may.
    function bridgeCctp(
        address tokenMessenger,
        address usdc,
        uint32 destinationDomain,
        address recipient,
        uint256 maxFeeBps,
        uint256 maxForwardFee,
        uint32 minFinalityThreshold
    ) external {
        if (recipient == address(0)) revert InvalidRecipient();
        if (maxFeeBps >= 10_000) revert FeeTooHigh();
        uint256 balance = _wholeBalance(usdc);
        uint256 maxFee = (balance * maxFeeBps) / 10_000 + maxForwardFee;
        if (maxFee >= balance) revert FeeTooHigh();
        bytes32 mintRecipient = bytes32(uint256(uint160(recipient)));

        IERC20(usdc).forceApprove(tokenMessenger, balance);
        ICctpTokenMessengerV2 messenger = ICctpTokenMessengerV2(tokenMessenger);
        if (maxForwardFee == 0) {
            messenger.depositForBurn(
                balance, destinationDomain, mintRecipient, usdc, bytes32(0), maxFee, minFinalityThreshold
            );
        } else {
            messenger.depositForBurnWithHook(
                balance, destinationDomain, mintRecipient, usdc, bytes32(0), maxFee, minFinalityThreshold, CCTP_FORWARD
            );
        }
    }

    function _wholeBalance(address token) private view returns (uint256 balance) {
        balance = IERC20Like(token).balanceOf(address(this));
        if (balance == 0) revert NothingToSell();
    }
}
