// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {LibCowOrder} from "cow-shed/LibCowOrder.sol";
import {SignatureCheckerLib} from "solady/utils/SignatureCheckerLib.sol";

import {DropExecutor} from "../DropExecutor.sol";
import {IConditionalOrderHandler} from "../interfaces/IConditionalOrderHandler.sol";
import {HookOrderBase} from "../lib/HookOrderBase.sol";
import {PaymentSteps} from "../steps/PaymentSteps.sol";

/// @title ConvertHandler
/// @notice A ComposableCoW handler for "sell whatever lands here for `buyToken`", posted before the
///         drop exists, so nobody sends an activation transaction.
///
/// @dev `ConvertSteps` with the order checked at settlement instead of signed at activation. The
///      recipe commits no price, so each order names its own minimum, and the drop's `pricer` vouches
///      for it with a signature over the order. The owner may sign in its place, as it may activate a
///      `ConvertSteps` drop, so a pricer that disappears cannot strand them. A zero `pricer` takes any
///      minimum: then, as for `ConvertSteps`, only CoW's solver competition protects the price.
///
///      The token sold is the poster's choice, as for `PaymentHandler`, and the recipe is the same
///      shape: `HookPaymentSteps.approvePayment` approves the token named by the order's pre-hook,
///      `PaymentSteps.activatePayment`.
///
///      `offchainInput` is `abi.encode(bytes recipe, bytes priceSignature)`, where `recipe` is what
///      `HookOrderBase` expects of an order with a hook, `abi.encode(shedOwner, setupData)`, and is
///      empty for one without. Wholly empty means both are.
contract ConvertHandler is HookOrderBase {
    /// @dev `staticInput`. Must not mention the drop, which is derived from it.
    struct Data {
        address buyToken;
        address receiver;
        /// @dev The recipe's owner, who may price an order in the pricer's place.
        address owner;
        /// @dev Whose signature prices an order, or zero for anyone.
        address pricer;
        /// @dev The furthest `validTo` may sit from the block the order settles in.
        uint256 validitySeconds;
        /// @dev Whether every order needs its own hook to have run the recipe. See `HookOrderBase`.
        bool strict;
        /// @dev The appData of an order with no hook. Refused when `strict` and there is a template.
        bytes32 appData;
        /// @dev The JSON around the hook's calldata. Empty means no order carries a hook.
        bytes appDataPrefix;
        bytes appDataSuffix;
    }

    /// @notice What the pricer signs: this order, for this drop. The order hash alone does not name
    ///         its owner, so the same order from another drop needs a signature of its own.
    bytes32 public constant PRICE_TYPEHASH = keccak256("ConvertPrice(address drop,bytes32 order)");

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    constructor(DropExecutor executor) HookOrderBase(executor) {}

    /// @notice The EIP-712 digest a pricer signs to price `orderHash` for `drop`.
    /// @dev Its own domain, not the settlement's: a signature over the bare order hash would also be a
    ///      valid CoW signature for the same order placed from the pricer's own account.
    function priceDigest(address drop, bytes32 orderHash) public view returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("cow-drop ConvertHandler"), keccak256("1"), block.chainid, address(this)
            )
        );
        bytes32 structHash = keccak256(abi.encode(PRICE_TYPEHASH, drop, orderHash));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    /// @inheritdoc IConditionalOrderHandler
    /// @dev `sender` is ignored: by the time a check reaches here through `DropExecutor` it is the
    ///      drop, not the settlement contract.
    function verify(
        address owner,
        address,
        bytes32 hash,
        bytes32 domainSeparator,
        bytes32,
        bytes calldata staticInput,
        bytes calldata offchainInput,
        LibCowOrder.Data calldata order
    ) external view override {
        Data memory data = abi.decode(staticInput, (Data));
        address sellToken = address(order.sellToken);
        if (sellToken == data.buyToken) revert OrderNotValid("already the buy token");

        (bytes calldata recipe, bytes calldata priceSignature) = _split(offchainInput);
        if (data.pricer != address(0)) {
            bytes32 digest = priceDigest(owner, hash);
            if (
                !SignatureCheckerLib.isValidSignatureNowCalldata(data.pricer, digest, priceSignature)
                    && !SignatureCheckerLib.isValidSignatureNowCalldata(data.owner, digest, priceSignature)
            ) revert OrderNotValid("not priced by the pricer");
        }

        _wholeBalance(owner, sellToken, order);
        _check(
            owner,
            hash,
            domainSeparator,
            order,
            Terms({
                sellToken: sellToken,
                buyToken: data.buyToken,
                receiver: data.receiver,
                // The order's own minimum, which the signature above vouched for. `_check` still
                // refuses zero, which would be an order anyone may fill for nothing.
                minBuyAmount: order.buyAmount,
                validitySeconds: data.validitySeconds,
                strict: data.strict,
                appData: data.appData,
                appDataPrefix: data.appDataPrefix,
                appDataSuffix: data.appDataSuffix
            }),
            recipe
        );
    }

    /// @inheritdoc IConditionalOrderHandler
    /// @dev Never answers: the sell token and the price are both the poster's to name.
    function getTradeableOrder(address, address, bytes32, bytes calldata, bytes calldata)
        external
        pure
        override
        returns (LibCowOrder.Data memory)
    {
        revert PollNever("the poster chooses the sell token and the price");
    }

    /// @inheritdoc HookOrderBase
    /// @dev The same hook as `PaymentHandler`'s: it names the token the drop approves.
    function _hook(address shedOwner, bytes memory setupData, address sellToken)
        internal
        pure
        override
        returns (bytes memory)
    {
        return abi.encodeCall(PaymentSteps.activatePayment, (shedOwner, setupData, sellToken));
    }

    /// @notice `abi.decode(input, (bytes, bytes))`, kept in calldata for `HookOrderBase._appData`.
    /// @dev Out-of-range offsets or lengths revert on the slice, which fails the order like any refusal.
    function _split(bytes calldata input) private pure returns (bytes calldata first, bytes calldata second) {
        if (input.length == 0) return (input[0:0], input[0:0]);
        first = _bytesAt(input, uint256(bytes32(input[0:32])));
        second = _bytesAt(input, uint256(bytes32(input[32:64])));
    }

    function _bytesAt(bytes calldata input, uint256 offset) private pure returns (bytes calldata) {
        uint256 length = uint256(bytes32(input[offset:offset + 32]));
        return input[offset + 32:offset + 32 + length];
    }
}
