// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {LibCowOrder} from "cow-shed/LibCowOrder.sol";

import {IConditionalOrderHandler} from "../interfaces/IConditionalOrderHandler.sol";
import {LocalUsdc} from "../lib/LocalUsdc.sol";
import {ConvertHandler} from "./ConvertHandler.sol";

/// @title CctpConvertHandler
/// @notice `ConvertHandler` buying the local USDC, so a recipe registering it has the same drop address
///         on every chain.
///
/// @dev Resolves the USDC with `LocalUsdc`, writes it into the `ConvertHandler.Data` it carries, and asks
///      `ConvertHandler` to verify. So the checks are `ConvertHandler`'s, and so is the price digest: a
///      pricer signs for `CONVERT_HANDLER`, and a strict recipe marks `CONVERT_HANDLER` as having run.
contract CctpConvertHandler is IConditionalOrderHandler {
    /// @dev `staticInput`. `convert.buyToken` is overwritten with the local USDC, so a recipe leaves it zero.
    struct Data {
        address tokenMessenger;
        uint32 keyDomain;
        address keyUsdc;
        ConvertHandler.Data convert;
    }

    ConvertHandler public immutable CONVERT_HANDLER;

    constructor(ConvertHandler convertHandler) {
        CONVERT_HANDLER = convertHandler;
    }

    /// @inheritdoc IConditionalOrderHandler
    function verify(
        address owner,
        address sender,
        bytes32 hash,
        bytes32 domainSeparator,
        bytes32 ctx,
        bytes calldata staticInput,
        bytes calldata offchainInput,
        LibCowOrder.Data calldata order
    ) external view override {
        Data memory data = abi.decode(staticInput, (Data));
        data.convert.buyToken = LocalUsdc.resolve(data.tokenMessenger, data.keyDomain, data.keyUsdc);
        CONVERT_HANDLER.verify(
            owner, sender, hash, domainSeparator, ctx, abi.encode(data.convert), offchainInput, order
        );
    }

    /// @inheritdoc IConditionalOrderHandler
    /// @dev Never answers, like `ConvertHandler`: the poster names the sell token and the price.
    function getTradeableOrder(address, address, bytes32, bytes calldata, bytes calldata)
        external
        pure
        override
        returns (LibCowOrder.Data memory)
    {
        revert PollNever("the poster chooses the sell token and the price");
    }

    /// @inheritdoc IConditionalOrderHandler
    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return interfaceId == this.getTradeableOrder.selector || interfaceId == this.supportsInterface.selector;
    }
}
