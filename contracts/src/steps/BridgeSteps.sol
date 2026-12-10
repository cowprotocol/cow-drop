// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";

import {IAcrossSpokePool, ICctpTokenMessengerV2} from "../interfaces/IBridges.sol";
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

    /// @notice A CCTP fee cap of 100% or more, which CCTP refuses anyway.
    error FeeTooHigh();

    /// @notice Deposit the whole balance of `inputToken` into Across, paid to `recipient` on
    ///         `destinationChainId` in `outputToken`.
    /// @dev The relayer must deliver at least `balance * outputNumerator / outputDenominator`; the rest
    ///      is the most the bridge may keep. Unfilled by `fillDeadlineSeconds`, Across refunds the drop,
    ///      which can then run again.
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
    /// @dev The mint still has to be relayed on the destination chain, by anyone. `maxFeeBps` caps a
    ///      fast transfer's fee (`minFinalityThreshold` 1000); a standard one (2000) charges none.
    function bridgeCctp(
        address tokenMessenger,
        address usdc,
        uint32 destinationDomain,
        address recipient,
        uint256 maxFeeBps,
        uint32 minFinalityThreshold
    ) external {
        if (recipient == address(0)) revert InvalidRecipient();
        if (maxFeeBps >= 10_000) revert FeeTooHigh();
        uint256 balance = _wholeBalance(usdc);

        IERC20(usdc).forceApprove(tokenMessenger, balance);
        ICctpTokenMessengerV2(tokenMessenger)
            .depositForBurn(
                balance,
                destinationDomain,
                bytes32(uint256(uint160(recipient))),
                usdc,
                bytes32(0),
                (balance * maxFeeBps) / 10_000,
                minFinalityThreshold
            );
    }

    function _wholeBalance(address token) private view returns (uint256 balance) {
        balance = IERC20Like(token).balanceOf(address(this));
        if (balance == 0) revert NothingToSell();
    }
}
