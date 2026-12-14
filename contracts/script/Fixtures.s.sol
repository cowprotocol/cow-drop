// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {Script} from "forge-std/Script.sol";

import {DropExecutor} from "src/DropExecutor.sol";
import {DropDelivery} from "src/bridge/DropDelivery.sol";
import {ConvertHandler} from "src/handlers/ConvertHandler.sol";
import {PaymentHandler} from "src/handlers/PaymentHandler.sol";
import {SellBalanceHandler} from "src/handlers/SellBalanceHandler.sol";
import {IERC20Like} from "src/interfaces/IDropExternal.sol";
import {Orders} from "src/lib/Orders.sol";
import {PaymentSteps} from "src/steps/PaymentSteps.sol";

import {COWShed} from "cow-shed/COWShed.sol";
import {COWShedExecutorFactory} from "cow-shed/COWShedExecutorFactory.sol";
import {Call} from "cow-shed/ICOWAuthHook.sol";
import {IComposableCow} from "cow-shed/IComposableCow.sol";
import {IConditionalOrder} from "cow-shed/IConditionalOrder.sol";
import {LibCowOrder} from "cow-shed/LibCowOrder.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

/// @notice Generates address-derivation fixtures for the SDK to check itself against.
///
/// @dev The SDK reimplements the CREATE2 derivation off-chain so a UI can quote a drop address
///      without an RPC round trip. Two implementations of the same formula is exactly the kind of
///      duplication that silently drifts, and drift here means quoting an address that funds are
///      then sent to and stranded at. So the contract emits the ground truth and the SDK's test
///      suite asserts against it.
///
///      Every input the SDK needs is included, so the fixtures validate the formula rather than
///      one particular deployment's addresses.
///
///      Regenerate with:  forge script script/Fixtures.s.sol
contract FixturesScript is Script {
    function run() external {
        COWShed implementation = new COWShed();
        COWShedExecutorFactory factory = new COWShedExecutorFactory(address(implementation));
        DropExecutor executor = new DropExecutor(factory, IComposableCow(address(0)));

        string memory root = "fixtures";
        vm.serializeAddress(root, "implementation", address(implementation));
        vm.serializeAddress(root, "factory", address(factory));
        vm.serializeAddress(root, "executor", address(executor));
        vm.serializeBytes(root, "proxyCreationCode", factory.PROXY_CREATION_CODE());

        string[] memory cases = new string[](_caseCount());
        for (uint256 i; i < _caseCount(); i++) {
            (address owner, bytes memory setupData, string memory name) = _case(i);

            string memory obj = string.concat("case", vm.toString(i));
            vm.serializeString(obj, "name", name);
            vm.serializeAddress(obj, "owner", owner);
            vm.serializeBytes(obj, "setupData", setupData);
            cases[i] = vm.serializeAddress(obj, "expected", executor.dropOf(owner, setupData));
        }

        vm.serializeString(root, "cases", cases);

        // ComposableCoW keys an authorisation by `keccak256(abi.encode(params))`, and a rescue that
        // retires an order has to reproduce that hash off-chain. Same reasoning as the drop-address
        // cases above: two implementations of one formula drift silently, and here the failure mode is
        // a rescue that looks like it retired an order and did not.
        string[] memory orders = new string[](_orderCaseCount());
        for (uint256 i; i < _orderCaseCount(); i++) {
            (IConditionalOrder.ConditionalOrderParams memory params, string memory name) = _orderCase(i);

            string memory obj = string.concat("order", vm.toString(i));
            vm.serializeString(obj, "name", name);
            vm.serializeAddress(obj, "handler", address(params.handler));
            vm.serializeBytes32(obj, "salt", params.salt);
            vm.serializeBytes(obj, "staticInput", params.staticInput);
            orders[i] = vm.serializeBytes32(obj, "expected", keccak256(abi.encode(params)));
        }

        vm.serializeString(root, "conditionalOrders", orders);

        // `OrderPlacement` carries no order uid — the owner travels in `sender` and the digest is
        // recomputed by whoever reads the log. So the SDK now hashes GPv2 orders itself, and that is a
        // second implementation of `LibCowOrder.hash` plus `Orders.packUid`. Drift here means a watch
        // tower that checks the pre-signature of a uid no order ever had, and therefore posts nothing.
        string[] memory uids = new string[](_orderUidCaseCount());
        for (uint256 i; i < _orderUidCaseCount(); i++) {
            (LibCowOrder.Data memory order, bytes32 domainSeparator, address owner, string memory name) =
                _orderUidCase(i);

            bytes32 digest = LibCowOrder.hash(order, domainSeparator);

            string memory obj = string.concat("uid", vm.toString(i));
            vm.serializeString(obj, "name", name);
            vm.serializeBytes32(obj, "domainSeparator", domainSeparator);
            vm.serializeAddress(obj, "owner", owner);
            vm.serializeString(obj, "order", _serializeOrder(string.concat(obj, "order"), order));
            vm.serializeBytes32(obj, "digest", digest);
            uids[i] = vm.serializeBytes(obj, "expected", Orders.packUid(digest, owner, order.validTo));
        }

        vm.serializeString(root, "orderUids", uids);

        // The bridge delivery payload. Trivial to encode and easy to get subtly wrong: `onFailure` is
        // a Solidity enum, so its meaning is its *declaration order*, and nothing in the ABI carries
        // that. Reordering `DropDelivery.OnFailure` would leave the SDK cheerfully encoding a 1 that
        // now means something else — a refund where the recipe wanted patience, on a bridge that has
        // already paid out. These cases pin the numbering across the two languages.
        string[] memory payloads = new string[](_payloadCaseCount());
        for (uint256 i; i < _payloadCaseCount(); i++) {
            (address owner, bytes memory setupData, DropDelivery.OnFailure onFailure, string memory name) =
                _payloadCase(i);

            string memory obj = string.concat("payload", vm.toString(i));
            vm.serializeString(obj, "name", name);
            vm.serializeAddress(obj, "owner", owner);
            vm.serializeBytes(obj, "setupData", setupData);
            vm.serializeString(obj, "onFailure", _onFailureName(onFailure));
            payloads[i] = vm.serializeBytes(obj, "expected", abi.encode(owner, setupData, onFailure));
        }

        vm.serializeString(root, "deliveryPayloads", payloads);

        // An order posted before its drop is activated is built entirely off-chain: the handler's
        // `staticInput`, the recipe as offchain input, and an appData document the handler rebuilds
        // byte for byte. Any of the three drifting means an order the drop refuses to sign.
        SellBalanceHandler handler = new SellBalanceHandler(executor);
        vm.warp(HOOK_TIMESTAMP);
        string[] memory hookOrders = new string[](2);
        for (uint256 i; i < 2; i++) {
            hookOrders[i] = _hookOrder(i, executor, handler);
        }

        vm.serializeString(root, "hookOrders", hookOrders);

        // The same three encodings for the any-token handler, whose hook also names the sell token.
        string[] memory hookPayments = new string[](1);
        hookPayments[0] = _hookPayment(executor, new PaymentHandler(executor));

        vm.serializeString(root, "hookPayments", hookPayments);

        // And for the convert handler, whose orders also carry the pricer's signature over the price.
        string[] memory hookConverts = new string[](1);
        hookConverts[0] = _hookConvert(executor, new ConvertHandler(executor));

        string memory json = vm.serializeString(root, "hookConverts", hookConverts);
        vm.writeJson(json, "./deployments/derivation-fixtures.json");
    }

    /// @dev A fixed key, so the SDK can sign the same digest and compare the bytes. Derived there from
    ///      the same seed rather than written to the fixture, which would read as a leaked key.
    uint256 internal constant PRICER_KEY = uint256(keccak256("cow-drop fixture pricer"));

    /// @dev What one convert fixture carries between its helpers, which keeps each within the stack.
    struct ConvertCase {
        address owner;
        bytes setupData;
        address drop;
        string prefix;
        string suffix;
        bytes staticInput;
        bytes32 orderHash;
        bytes32 digest;
        bytes signature;
        bytes offchainInput;
    }

    /// @dev An order the handler accepts, priced by the pricer's signature.
    function _hookConvert(DropExecutor executor, ConvertHandler handler) internal returns (string memory) {
        ConvertCase memory c;
        (c.owner, c.setupData,) = _case(3);
        c.drop = executor.dropOf(c.owner, c.setupData);
        c.prefix = '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x';
        c.suffix = string.concat(
            '","gasLimit":"900000","target":"', vm.toString(HOOK_PAYMENT_TARGET), '"}]}},"version":"1.1.0"}'
        );
        c.staticInput = _convertStaticInput(c);
        LibCowOrder.Data memory order = _convertOrder(c);

        bytes32 domain = keccak256("domain");
        c.orderHash = LibCowOrder.hash(order, domain);
        c.digest = handler.priceDigest(c.drop, c.orderHash);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRICER_KEY, c.digest);
        c.signature = abi.encodePacked(r, s, v);
        c.offchainInput = abi.encode(abi.encode(c.owner, c.setupData), c.signature);

        vm.mockCall(HOOK_SELL_TOKEN, abi.encodeCall(IERC20Like.balanceOf, (c.drop)), abi.encode(HOOK_BALANCE));
        handler.verify(c.drop, address(0), c.orderHash, domain, bytes32(0), c.staticInput, c.offchainInput, order);

        return _serializeConvert(c, executor, handler, order);
    }

    function _convertStaticInput(ConvertCase memory c) internal pure returns (bytes memory) {
        return abi.encode(
            ConvertHandler.Data({
                buyToken: address(0xB111),
                receiver: address(0xBEEF),
                owner: c.owner,
                pricer: vm.addr(PRICER_KEY),
                validitySeconds: 1800,
                strict: false,
                appData: keccak256("appData"),
                appDataPrefix: bytes(c.prefix),
                appDataSuffix: bytes(c.suffix)
            })
        );
    }

    function _convertOrder(ConvertCase memory c) internal pure returns (LibCowOrder.Data memory) {
        string memory hook =
            vm.toString(abi.encodeCall(PaymentSteps.activatePayment, (c.owner, c.setupData, HOOK_SELL_TOKEN)));
        return LibCowOrder.Data({
            sellToken: IERC20(HOOK_SELL_TOKEN),
            buyToken: IERC20(address(0xB111)),
            receiver: address(0xBEEF),
            sellAmount: HOOK_BALANCE,
            buyAmount: 97e18,
            validTo: uint32(HOOK_TIMESTAMP + 1800),
            appData: keccak256(
                bytes(string.concat('{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"', hook, c.suffix))
            ),
            feeAmount: 0,
            kind: Orders.KIND_SELL,
            partiallyFillable: false,
            sellTokenBalance: Orders.BALANCE_ERC20,
            buyTokenBalance: Orders.BALANCE_ERC20 // gitleaks:allow (balance-kind constant, not a secret)
        });
    }

    function _serializeConvert(
        ConvertCase memory c,
        DropExecutor executor,
        ConvertHandler handler,
        LibCowOrder.Data memory order
    ) internal returns (string memory) {
        string memory obj = "hookConvert0";
        vm.serializeString(obj, "name", "any token, priced by the pricer");
        vm.serializeAddress(obj, "executor", address(executor));
        vm.serializeAddress(obj, "handler", address(handler));
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "hookTarget", HOOK_PAYMENT_TARGET);
        vm.serializeAddress(obj, "owner", c.owner);
        vm.serializeBytes(obj, "setupData", c.setupData);
        vm.serializeAddress(obj, "drop", c.drop);
        vm.serializeAddress(obj, "pricer", vm.addr(PRICER_KEY));
        vm.serializeString(obj, "appDataPrefix", c.prefix);
        vm.serializeString(obj, "appDataSuffix", c.suffix);
        vm.serializeBytes(obj, "staticInput", c.staticInput);
        vm.serializeBytes32(obj, "orderHash", c.orderHash);
        vm.serializeBytes32(obj, "priceDigest", c.digest);
        vm.serializeBytes(obj, "priceSignature", c.signature);
        vm.serializeBytes(obj, "offchainInput", c.offchainInput);
        vm.serializeUint(obj, "timestamp", HOOK_TIMESTAMP);
        vm.serializeUint(obj, "balance", HOOK_BALANCE);
        return vm.serializeString(obj, "order", _serializeOrder(string.concat(obj, "order"), order));
    }

    uint256 internal constant HOOK_TIMESTAMP = 1_800_000_123;
    uint256 internal constant HOOK_BALANCE = 1234.5e18;
    address internal constant HOOK_SELL_TOKEN = address(0x5E11);

    /// @dev Case 0 rebuilds the appData from a template; case 1 uses a fixed one.
    function _hookOrder(uint256 i, DropExecutor executor, SellBalanceHandler handler) internal returns (string memory) {
        (address owner, bytes memory setupData,) = _case(3);
        address drop = executor.dropOf(owner, setupData);
        bool template = i == 0;

        string memory prefix = template ? '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x' : "";
        string memory suffix = template
            ? string.concat(
                '","gasLimit":"900000","target":"', vm.toString(address(executor)), '"}]}},"version":"1.1.0"}'
            )
            : "";

        bytes memory staticInput = abi.encode(
            SellBalanceHandler.Data({
                sellToken: HOOK_SELL_TOKEN,
                buyToken: address(0xB111),
                receiver: address(0xBEEF),
                limitNumerator: 95,
                limitDenominator: 100,
                validitySeconds: 1800,
                strict: false,
                appData: keccak256("appData"),
                appDataPrefix: bytes(prefix),
                appDataSuffix: bytes(suffix)
            })
        );
        bytes memory offchainInput = abi.encode(owner, setupData);

        vm.mockCall(HOOK_SELL_TOKEN, abi.encodeCall(IERC20Like.balanceOf, (drop)), abi.encode(HOOK_BALANCE));
        LibCowOrder.Data memory order =
            handler.getTradeableOrder(drop, address(0), bytes32(0), staticInput, template ? offchainInput : bytes(""));

        string memory obj = string.concat("hookOrder", vm.toString(i));
        vm.serializeString(obj, "name", template ? "appData from a template" : "fixed appData");
        vm.serializeAddress(obj, "executor", address(executor));
        vm.serializeAddress(obj, "owner", owner);
        vm.serializeBytes(obj, "setupData", setupData);
        vm.serializeAddress(obj, "drop", drop);
        vm.serializeString(obj, "appDataPrefix", prefix);
        vm.serializeString(obj, "appDataSuffix", suffix);
        vm.serializeBytes(obj, "staticInput", staticInput);
        vm.serializeBytes(obj, "offchainInput", offchainInput);
        vm.serializeUint(obj, "timestamp", HOOK_TIMESTAMP);
        vm.serializeUint(obj, "balance", HOOK_BALANCE);
        return vm.serializeString(obj, "order", _serializeOrder(string.concat(obj, "order"), order));
    }

    /// @dev Stands in for the deployed `PaymentSteps`: only its address reaches the document.
    address internal constant HOOK_PAYMENT_TARGET = address(0x9A1D);

    /// @dev An order the handler accepts, so the fixture is proof and not just a transcription.
    function _hookPayment(DropExecutor executor, PaymentHandler handler) internal returns (string memory) {
        (address owner, bytes memory setupData,) = _case(3);
        address drop = executor.dropOf(owner, setupData);

        string memory prefix = '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x';
        string memory suffix = string.concat(
            '","gasLimit":"900000","target":"', vm.toString(HOOK_PAYMENT_TARGET), '"}]}},"version":"1.1.0"}'
        );
        bytes memory staticInput = abi.encode(
            PaymentHandler.Data({
                buyToken: address(0xB111),
                buyAmount: 100e18,
                receiver: address(0xBEEF),
                validitySeconds: 1800,
                strict: false,
                appData: keccak256("appData"),
                appDataPrefix: bytes(prefix),
                appDataSuffix: bytes(suffix)
            })
        );
        bytes memory offchainInput = abi.encode(owner, setupData);

        string memory hook =
            vm.toString(abi.encodeCall(PaymentSteps.activatePayment, (owner, setupData, HOOK_SELL_TOKEN)));
        LibCowOrder.Data memory order = LibCowOrder.Data({
            sellToken: IERC20(HOOK_SELL_TOKEN),
            buyToken: IERC20(address(0xB111)),
            receiver: address(0xBEEF),
            sellAmount: HOOK_BALANCE,
            buyAmount: 100e18,
            validTo: uint32(HOOK_TIMESTAMP + 1800),
            // `prefix` ends in the `0x` that `vm.toString` also writes, so drop one of the two.
            appData: keccak256(
                bytes(string.concat('{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"', hook, suffix))
            ),
            feeAmount: 0,
            kind: Orders.KIND_SELL,
            partiallyFillable: false,
            sellTokenBalance: Orders.BALANCE_ERC20,
            buyTokenBalance: Orders.BALANCE_ERC20 // gitleaks:allow (balance-kind constant, not a secret)
        });

        vm.mockCall(HOOK_SELL_TOKEN, abi.encodeCall(IERC20Like.balanceOf, (drop)), abi.encode(HOOK_BALANCE));
        bytes32 domain = keccak256("domain");
        handler.verify(
            drop, address(0), LibCowOrder.hash(order, domain), domain, bytes32(0), staticInput, offchainInput, order
        );

        string memory obj = "hookPayment0";
        vm.serializeString(obj, "name", "any token, fixed price");
        vm.serializeAddress(obj, "executor", address(executor));
        vm.serializeAddress(obj, "hookTarget", HOOK_PAYMENT_TARGET);
        vm.serializeAddress(obj, "owner", owner);
        vm.serializeBytes(obj, "setupData", setupData);
        vm.serializeAddress(obj, "drop", drop);
        vm.serializeString(obj, "appDataPrefix", prefix);
        vm.serializeString(obj, "appDataSuffix", suffix);
        vm.serializeBytes(obj, "staticInput", staticInput);
        vm.serializeBytes(obj, "offchainInput", offchainInput);
        vm.serializeUint(obj, "timestamp", HOOK_TIMESTAMP);
        vm.serializeUint(obj, "balance", HOOK_BALANCE);
        return vm.serializeString(obj, "order", _serializeOrder(string.concat(obj, "order"), order));
    }

    function _serializeOrder(string memory obj, LibCowOrder.Data memory order) internal returns (string memory) {
        vm.serializeAddress(obj, "sellToken", address(order.sellToken));
        vm.serializeAddress(obj, "buyToken", address(order.buyToken));
        vm.serializeAddress(obj, "receiver", order.receiver);
        vm.serializeUint(obj, "sellAmount", order.sellAmount);
        vm.serializeUint(obj, "buyAmount", order.buyAmount);
        vm.serializeUint(obj, "validTo", order.validTo);
        vm.serializeBytes32(obj, "appData", order.appData);
        vm.serializeUint(obj, "feeAmount", order.feeAmount);
        vm.serializeBytes32(obj, "kind", order.kind);
        vm.serializeBool(obj, "partiallyFillable", order.partiallyFillable);
        vm.serializeBytes32(obj, "sellTokenBalance", order.sellTokenBalance);
        return vm.serializeBytes32(obj, "buyTokenBalance", order.buyTokenBalance);
    }

    function _orderUidCaseCount() internal pure returns (uint256) {
        return 4;
    }

    /// @dev Spans what the EIP-712 encoding and the uid packing can get wrong: a zero receiver (which
    ///      GPv2 reads as "same as owner"), both order kinds, both balance sources, a `validTo` at the
    ///      uint32 boundary, and amounts above 2^128 so a 64-bit slip shows up.
    function _orderUidCase(uint256 i)
        internal
        pure
        returns (LibCowOrder.Data memory order, bytes32 domainSeparator, address owner, string memory name)
    {
        order = LibCowOrder.Data({
            sellToken: IERC20(address(0x5E11)),
            buyToken: IERC20(address(0xB111)),
            receiver: address(0xBEEF),
            sellAmount: 100e18,
            buyAmount: 95e18,
            validTo: 1_800_003_600,
            appData: keccak256("appData"),
            feeAmount: 0,
            kind: Orders.KIND_SELL,
            partiallyFillable: false,
            sellTokenBalance: Orders.BALANCE_ERC20,
            buyTokenBalance: Orders.BALANCE_ERC20
        });

        if (i == 0) {
            return (order, keccak256("domain"), address(0xA11CE), "sell order, plain");
        }
        if (i == 1) {
            order.receiver = address(0);
            order.kind = Orders.KIND_BUY;
            order.partiallyFillable = true;
            return (order, keccak256("domain"), address(0xA11CE), "buy order, zero receiver, partial");
        }
        if (i == 2) {
            order.sellAmount = type(uint128).max;
            order.buyAmount = uint256(type(uint128).max) + 1;
            order.validTo = type(uint32).max;
            order.feeAmount = 12_345;
            return (order, keccak256("another domain"), address(0xD00D), "large amounts, max validTo, non-zero fee");
        }
        order.appData = bytes32(0);
        order.validTo = 0;
        return (order, bytes32(0), address(type(uint160).max), "zero appData, zero validTo, max owner");
    }

    function _caseCount() internal pure returns (uint256) {
        return 8;
    }

    function _payloadCaseCount() internal pure returns (uint256) {
        return 3;
    }

    /// @dev The names the SDK uses, so the fixture pins the mapping rather than the number alone.
    function _onFailureName(DropDelivery.OnFailure onFailure) internal pure returns (string memory) {
        return onFailure == DropDelivery.OnFailure.LeaveAtDrop ? "leave-at-drop" : "refund-owner";
    }

    /// @dev Both modes over a real recipe, plus the zero owner — which is a legitimate recipe (a drop
    ///      nobody can interfere with) and therefore has to encode, even though pairing it with a
    ///      refund is what the SDK refuses.
    function _payloadCase(uint256 i)
        internal
        pure
        returns (address owner, bytes memory setupData, DropDelivery.OnFailure onFailure, string memory name)
    {
        (address caseOwner, bytes memory caseSetupData,) = _case(i == 2 ? 1 : 0);

        if (i == 0) return (caseOwner, caseSetupData, DropDelivery.OnFailure.LeaveAtDrop, "leave at drop");
        if (i == 1) return (caseOwner, caseSetupData, DropDelivery.OnFailure.RefundOwner, "refund owner");
        return (address(0), caseSetupData, DropDelivery.OnFailure.LeaveAtDrop, "zero owner, leave at drop");
    }

    function _orderCaseCount() internal pure returns (uint256) {
        return 4;
    }

    /// @dev Spans the shapes that matter to the encoding: empty `staticInput`, a short one, one that
    ///      crosses a word boundary (so the length prefix and padding both matter), and a non-zero salt.
    function _orderCase(uint256 i)
        internal
        pure
        returns (IConditionalOrder.ConditionalOrderParams memory params, string memory name)
    {
        if (i == 0) {
            return (
                IConditionalOrder.ConditionalOrderParams({
                    handler: IConditionalOrder(address(0x7A9F)), salt: bytes32(0), staticInput: ""
                }),
                "empty static input"
            );
        }
        if (i == 1) {
            return (
                IConditionalOrder.ConditionalOrderParams({
                    handler: IConditionalOrder(address(0x7A9F)), salt: bytes32(0), staticInput: hex"deadbeef"
                }),
                "short static input"
            );
        }
        if (i == 2) {
            return (
                IConditionalOrder.ConditionalOrderParams({
                    handler: IConditionalOrder(address(0x570F)),
                    salt: bytes32(uint256(1)),
                    staticInput: abi.encode(uint256(1), uint256(2), address(0xB0B))
                }),
                "multi-word static input, non-zero salt"
            );
        }
        return (
            IConditionalOrder.ConditionalOrderParams({
                handler: IConditionalOrder(address(0x570F)),
                salt: bytes32(type(uint256).max),
                staticInput: hex"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff11"
            }),
            "static input crossing a word boundary, max salt"
        );
    }

    /// @dev Deliberately spans the encoding edge cases: no calls, one call, several calls, empty
    ///      calldata, long calldata, non-zero value, both booleans, and the `once` flag.
    function _case(uint256 i) internal pure returns (address owner, bytes memory setupData, string memory name) {
        if (i == 0) {
            return (address(0xA11CE), _encode("empty", false, new Call[](0)), "no calls");
        }
        if (i == 1) {
            Call[] memory calls = new Call[](1);
            calls[0] = Call({
                target: address(0xB0B), value: 0, callData: hex"deadbeef", allowFailure: false, isDelegateCall: false
            });
            return (address(0xA11CE), _encode("single", false, calls), "one plain call");
        }
        if (i == 2) {
            Call[] memory calls = new Call[](1);
            calls[0] =
                Call({target: address(0xB0B), value: 1 ether, callData: "", allowFailure: true, isDelegateCall: true});
            return (address(0xA11CE), _encode("flags", true, calls), "empty calldata, both flags, once");
        }
        if (i == 3) {
            Call[] memory calls = new Call[](3);
            for (uint256 j; j < 3; j++) {
                // both casts are safe because `j < 3`
                // forge-lint: disable-start(unsafe-typecast)
                calls[j] = Call({
                    target: address(uint160(0xC0FFEE + j)),
                    value: j,
                    callData: abi.encodePacked(bytes4(uint32(j)), new bytes(j * 40)),
                    allowFailure: j % 2 == 0,
                    isDelegateCall: j % 2 == 1
                });
                // forge-lint: disable-end(unsafe-typecast)
            }
            return (address(0xA11CE), _encode("multi", false, calls), "three calls, varying lengths");
        }
        if (i == 4) {
            // Same recipe as case 1, different owner: must give a different address.
            Call[] memory calls = new Call[](1);
            calls[0] = Call({
                target: address(0xB0B), value: 0, callData: hex"deadbeef", allowFailure: false, isDelegateCall: false
            });
            return (address(0xD00D), _encode("single", false, calls), "different owner, same recipe");
        }
        if (i == 6) {
            // Same recipe as case 1 but with a non-zero salt: exercises the salt being read back out
            // of the encoding and fed to the factory, in both implementations.
            Call[] memory calls = new Call[](1);
            calls[0] = Call({
                target: address(0xB0B), value: 0, callData: hex"deadbeef", allowFailure: false, isDelegateCall: false
            });
            return (address(0xA11CE), _encodeSalted("single", bytes32(uint256(1)), false, calls), "non-zero salt");
        }
        if (i == 7) {
            // A high-bit salt, so the SDK cannot get away with treating it as a small number.
            Call[] memory calls = new Call[](1);
            calls[0] = Call({
                target: address(0xB0B), value: 0, callData: hex"deadbeef", allowFailure: false, isDelegateCall: false
            });
            return (address(0xA11CE), _encodeSalted("single", bytes32(type(uint256).max), false, calls), "max salt");
        }
        // Same recipe as case 1, different label: must give a different address.
        Call[] memory relabelled = new Call[](1);
        relabelled[0] = Call({
            target: address(0xB0B), value: 0, callData: hex"deadbeef", allowFailure: false, isDelegateCall: false
        });
        return (address(0xA11CE), _encode("relabelled", false, relabelled), "different label, same calls");
    }

    function _encode(bytes32 label, bool once, Call[] memory calls) internal pure returns (bytes memory) {
        return _encodeSalted(label, bytes32(0), once, calls);
    }

    function _encodeSalted(bytes32 label, bytes32 salt, bool once, Call[] memory calls)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(DropExecutor.Recipe({label: label, salt: salt, once: once, calls: calls}));
    }
}
