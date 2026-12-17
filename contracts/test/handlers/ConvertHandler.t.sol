// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {ConvertHandler} from "src/handlers/ConvertHandler.sol";
import {IConditionalOrderHandler} from "src/interfaces/IConditionalOrderHandler.sol";
import {IComposableCowLike} from "src/interfaces/IDropExternal.sol";
import {Orders} from "src/lib/Orders.sol";
import {HookPaymentSteps} from "src/steps/HookPaymentSteps.sol";
import {HookWrapSteps} from "src/steps/HookWrapSteps.sol";
import {PaymentSteps} from "src/steps/PaymentSteps.sol";

import {Call} from "cow-shed/ICOWAuthHook.sol";
import {IConditionalOrder} from "cow-shed/IConditionalOrder.sol";
import {LibCowOrder} from "cow-shed/LibCowOrder.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import {MockERC20, MockEthFlow, MockWrappedERC20, SameTransaction} from "../mocks/Mocks.sol";
import {ConditionalOrderParamsMirror, StepsBase} from "../steps/StepsBase.sol";

contract ConvertHandlerTest is StepsBase {
    /// @dev Ends in `0x`: the handler appends the calldata as bare hex.
    string internal constant PREFIX = '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x';

    bytes32 internal constant DOMAIN = keccak256("ccow-domain");
    uint256 internal constant VALIDITY = 30 minutes;
    uint256 internal constant MINIMUM = 100e18;
    uint256 internal constant ARRIVED = 1234.5e18;

    bytes32 internal constant HOOK_FREE_APP_DATA = keccak256("hook-free");

    bool internal strict;
    /// @dev Whether the recipe wraps a native arrival first, as `convertViaHook` with `native` does.
    bool internal native;
    /// @dev The recipe's pricer. Zero in the tests of a drop anyone may price.
    address internal pricer;
    uint256 internal pricerKey;
    uint256 internal ownerKey;

    ConvertHandler internal handler;
    HookPaymentSteps internal hookPayments;
    HookWrapSteps internal wraps;
    MockERC20 internal otherToken;
    SameTransaction internal sameTx;

    function setUp() public virtual override {
        super.setUp();
        handler = new ConvertHandler(executor);
        hookPayments = new HookPaymentSteps(VAULT_RELAYER, payments);
        wraps = new HookWrapSteps(payments);
        otherToken = new MockERC20();
        sameTx = new SameTransaction();
        (pricer, pricerKey) = makeAddrAndKey("pricer");
        (, ownerKey) = makeAddrAndKey("owner");
    }

    // --- helpers ---------------------------------------------------------------------------

    function _suffix() internal view returns (string memory) {
        return
            string.concat(
                '","gasLimit":"900000","target":"', vm.toString(address(payments)), '"}]}},"version":"1.1.0"}'
            );
    }

    function _data() internal view returns (ConvertHandler.Data memory) {
        return ConvertHandler.Data({
            buyToken: address(buyToken),
            receiver: recipient,
            owner: owner,
            pricer: pricer,
            validitySeconds: VALIDITY,
            strict: strict,
            appData: HOOK_FREE_APP_DATA,
            appDataPrefix: bytes(PREFIX),
            appDataSuffix: bytes(_suffix())
        });
    }

    /// @dev The handler the recipe registers, and what it registers it with. Overridden to run this
    ///      suite through a handler that wraps this one.
    function _registered() internal view virtual returns (address) {
        return address(handler);
    }

    function _staticInput() internal view virtual returns (bytes memory) {
        return abi.encode(_data());
    }

    function _approveStep() internal view virtual returns (Call memory) {
        return _step(
            address(hookPayments),
            abi.encodeCall(
                HookPaymentSteps.approvePayment, (address(buyToken), recipient, strict ? address(handler) : address(0))
            )
        );
    }

    /// @dev The whole recipe: let the relayer pull the chosen token, then register with ComposableCoW.
    function _recipe() internal view returns (bytes memory) {
        IConditionalOrder.ConditionalOrderParams memory params = IConditionalOrder.ConditionalOrderParams({
            handler: IConditionalOrder(_registered()), salt: bytes32(0), staticInput: _staticInput()
        });

        uint256 first = native ? 1 : 0;
        Call[] memory calls = new Call[](first + 2);
        if (native) calls[0] = _step(address(wraps), abi.encodeCall(HookWrapSteps.wrapNativeIfSold, ()));
        calls[first] = _approveStep();
        calls[first + 1] = Call({
            target: address(composableCow),
            value: 0,
            callData: abi.encodeCall(IComposableCowLike.create, (params, true)),
            allowFailure: false,
            isDelegateCall: false
        });
        return _recipeOf("convert", false, calls);
    }

    /// @dev The document built the way an off-chain poster builds it, not the way the handler does.
    function _appData(address shedOwner, bytes memory recipe, address token) internal view returns (bytes32) {
        string memory hook = vm.toString(abi.encodeCall(PaymentSteps.activatePayment, (shedOwner, recipe, token)));
        return keccak256(
            bytes(
                string.concat(
                    '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"',
                    hook,
                    '","gasLimit":"900000","target":"',
                    vm.toString(address(payments)),
                    '"}]}},"version":"1.1.0"}'
                )
            )
        );
    }

    function _order(address token, bytes32 appData) internal view returns (LibCowOrder.Data memory) {
        return LibCowOrder.Data({
            sellToken: IERC20(token),
            buyToken: IERC20(address(buyToken)),
            receiver: recipient,
            sellAmount: ARRIVED,
            buyAmount: MINIMUM,
            validTo: uint32(block.timestamp + VALIDITY),
            appData: appData,
            feeAmount: 0,
            kind: Orders.KIND_SELL,
            partiallyFillable: false,
            sellTokenBalance: Orders.BALANCE_ERC20,
            buyTokenBalance: Orders.BALANCE_ERC20 // gitleaks:allow (balance-kind constant, not a secret)
        });
    }

    /// @dev A drop that received `token`, and the order that should pass once priced.
    function _arrived(MockERC20 token)
        internal
        returns (address drop, bytes memory recipe, LibCowOrder.Data memory order)
    {
        recipe = _recipe();
        drop = executor.dropOf(owner, recipe);
        token.mint(drop, ARRIVED);
        order = _order(address(token), _appData(owner, recipe, address(token)));
    }

    function _sign(uint256 key, address drop, LibCowOrder.Data memory order) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, handler.priceDigest(drop, LibCowOrder.hash(order, DOMAIN)));
        return abi.encodePacked(r, s, v);
    }

    function _input(bytes memory recipe, bytes memory signature) internal pure returns (bytes memory) {
        return abi.encode(recipe, signature);
    }

    /// @dev Activates with the order's own sell token and verifies, in one transaction, as a settlement
    ///      does with the hook and the signature check. The activation's revert is swallowed, as the
    ///      trampoline swallows it.
    function _verify(address drop, LibCowOrder.Data memory order, bytes memory offchainInput, bytes memory recipe)
        internal
    {
        sameTx.run(
            address(payments),
            abi.encodeCall(PaymentSteps.activatePayment, (owner, recipe, address(order.sellToken))),
            true,
            _registered(),
            abi.encodeCall(
                ConvertHandler.verify,
                (
                    drop,
                    address(0),
                    LibCowOrder.hash(order, DOMAIN),
                    DOMAIN,
                    bytes32(0),
                    _staticInput(),
                    offchainInput,
                    order
                )
            )
        );
    }

    /// @dev The usual input: the order with its hook, priced by the pricer. Built before any
    ///      `expectRevert`, which would otherwise catch the `priceDigest` call signing makes.
    function _priced(address drop, bytes memory recipe, LibCowOrder.Data memory order)
        internal
        view
        returns (bytes memory)
    {
        return _input(abi.encode(owner, recipe), _sign(pricerKey, drop, order));
    }

    function _verifyPriced(address drop, bytes memory recipe, LibCowOrder.Data memory order) internal {
        _verify(drop, order, _priced(drop, recipe, order), recipe);
    }

    function _expectNotValid(string memory reason) internal {
        vm.expectRevert(abi.encodeWithSelector(IConditionalOrderHandler.OrderNotValid.selector, reason));
    }

    // --- the recipe ------------------------------------------------------------------------

    function test_recipe_approvesTheTokenTheActivatorNamesAndRegisters() external {
        (address drop, bytes memory recipe,) = _arrived(otherToken);

        payments.activatePayment(owner, recipe, address(otherToken));

        bytes32 paramsHash = keccak256(
            abi.encode(
                ConditionalOrderParamsMirror({handler: _registered(), salt: bytes32(0), staticInput: _staticInput()})
            )
        );
        assertTrue(composableCow.singleOrders(drop, paramsHash), "handler not registered for the drop");
        assertEq(otherToken.allowance(drop, VAULT_RELAYER), type(uint256).max, "relayer not approved");
    }

    /// @dev An arrival already in the buy token has no order to place, so it is forwarded.
    function test_recipe_forwardsAnArrivalInTheBuyToken() external {
        (address drop, bytes memory recipe,) = _arrived(buyToken);

        payments.activatePayment(owner, recipe, address(buyToken));

        assertEq(buyToken.balanceOf(recipient), ARRIVED);
        assertEq(buyToken.balanceOf(drop), 0);
    }

    // --- pricing ---------------------------------------------------------------------------

    function test_price_acceptsAnOrderThePricerSigned() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        _verifyPriced(drop, recipe, order);
    }

    /// @dev As `ConvertSteps` admits the owner, so a pricer that disappears cannot strand them.
    function test_price_acceptsAnOrderTheOwnerSigned() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        _verify(drop, order, _input(abi.encode(owner, recipe), _sign(ownerKey, drop, order)), recipe);
    }

    function test_price_rejectsAnOrderSignedBySomeoneElse() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        (, uint256 strangerKey) = makeAddrAndKey("stranger");
        bytes memory input = _input(abi.encode(owner, recipe), _sign(strangerKey, drop, order));

        _expectNotValid("not priced by the pricer");
        _verify(drop, order, input, recipe);
    }

    function test_price_rejectsAnUnsignedOrder() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);

        _expectNotValid("not priced by the pricer");
        _verify(drop, order, _input(abi.encode(owner, recipe), ""), recipe);
    }

    /// @dev The signature covers the minimum: lowering it after signing is another order.
    function test_price_rejectsAMinimumLoweredAfterSigning() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        bytes memory signature = _sign(pricerKey, drop, order);
        order.buyAmount -= 1;

        _expectNotValid("not priced by the pricer");
        _verify(drop, order, _input(abi.encode(owner, recipe), signature), recipe);
    }

    /// @dev The order hash does not name its owner, so a price signed for one drop is not another's.
    function test_price_rejectsASignatureForAnotherDrop() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        bytes memory signature = _sign(pricerKey, makeAddr("another drop"), order);

        _expectNotValid("not priced by the pricer");
        _verify(drop, order, _input(abi.encode(owner, recipe), signature), recipe);
    }

    function test_price_anyoneMayPriceWhenThereIsNoPricer() external {
        pricer = address(0);
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        _verify(drop, order, _input(abi.encode(owner, recipe), ""), recipe);
    }

    function test_price_refusesAZeroMinimumEvenWithoutAPricer() external {
        pricer = address(0);
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        order.buyAmount = 0;

        _expectNotValid("below the minimum");
        _verify(drop, order, _input(abi.encode(owner, recipe), ""), recipe);
    }

    // --- with and without the hook ---------------------------------------------------------

    /// @dev The follow-up order of a recipe that is not strict: no hook, the committed appData.
    function test_verify_acceptsAPricedOrderWithNoHookUnderTheCommittedAppData() external {
        (address drop,,) = _arrived(otherToken);
        LibCowOrder.Data memory order = _order(address(otherToken), HOOK_FREE_APP_DATA);

        IConditionalOrderHandler(_registered())
            .verify(
                drop,
                address(0),
                LibCowOrder.hash(order, DOMAIN),
                DOMAIN,
                bytes32(0),
                _staticInput(),
                _input("", _sign(pricerKey, drop, order)),
                order
            );
    }

    function test_verify_wholyEmptyInputIsAnUnsignedOrderWithNoHook() external {
        pricer = address(0);
        (address drop,,) = _arrived(otherToken);
        LibCowOrder.Data memory order = _order(address(otherToken), HOOK_FREE_APP_DATA);

        IConditionalOrderHandler(_registered())
            .verify(drop, address(0), LibCowOrder.hash(order, DOMAIN), DOMAIN, bytes32(0), _staticInput(), "", order);
    }

    function test_strict_refusesAnOrderWhoseHookDidNotRun() external {
        strict = true;
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        bytes memory input = _priced(drop, recipe, order);

        _expectNotValid("recipe did not run in this transaction");
        IConditionalOrderHandler(_registered())
            .verify(drop, address(0), LibCowOrder.hash(order, DOMAIN), DOMAIN, bytes32(0), _staticInput(), input, order);
    }

    function test_strict_acceptsAnOrderWhoseHookRan() external {
        strict = true;
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        _verifyPriced(drop, recipe, order);
    }

    // --- everything else the recipe fixes ----------------------------------------------------

    function test_verify_rejectsAHookThatNamesADifferentToken() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        order.appData = _appData(owner, recipe, address(sellToken));

        bytes memory input = _priced(drop, recipe, order);

        _expectNotValid("appData");
        _verify(drop, order, input, recipe);
    }

    function test_verify_rejectsLessThanTheWholeBalance() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        order.sellAmount -= 1;

        bytes memory input = _priced(drop, recipe, order);

        _expectNotValid("not the whole balance");
        _verify(drop, order, input, recipe);
    }

    function test_verify_rejectsSellingTheBuyToken() external {
        (address drop, bytes memory recipe,) = _arrived(buyToken);
        LibCowOrder.Data memory order = _order(address(buyToken), _appData(owner, recipe, address(buyToken)));

        bytes memory input = _priced(drop, recipe, order);

        _expectNotValid("already the buy token");
        _verify(drop, order, input, recipe);
    }

    function test_verify_rejectsEveryOtherFieldTheRecipeFixes() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory good) = _arrived(otherToken);

        LibCowOrder.Data memory order = _copy(good);
        bytes memory input;
        order.receiver = keeper;
        input = _priced(drop, recipe, order);
        _expectNotValid("receiver");
        _verify(drop, order, input, recipe);

        order = _copy(good);
        order.partiallyFillable = true;
        input = _priced(drop, recipe, order);
        _expectNotValid("partially fillable");
        _verify(drop, order, input, recipe);

        order = _copy(good);
        order.validTo += 1;
        input = _priced(drop, recipe, order);
        _expectNotValid("valid for too long");
        _verify(drop, order, input, recipe);
    }

    /// @dev A malformed input fails the order rather than reading past its end.
    function test_verify_rejectsATruncatedInput() external {
        (address drop,,) = _arrived(otherToken);
        LibCowOrder.Data memory order = _order(address(otherToken), HOOK_FREE_APP_DATA);
        bytes memory input = _input("", _sign(pricerKey, drop, order));
        assembly ("memory-safe") {
            mstore(input, sub(mload(input), 32))
        }

        vm.expectRevert();
        IConditionalOrderHandler(_registered())
            .verify(drop, address(0), LibCowOrder.hash(order, DOMAIN), DOMAIN, bytes32(0), _staticInput(), input, order);
    }

    function test_getTradeableOrder_tellsAWatchTowerToStop() external {
        vm.expectRevert(
            abi.encodeWithSelector(
                IConditionalOrderHandler.PollNever.selector, "the poster chooses the sell token and the price"
            )
        );
        IConditionalOrderHandler(_registered()).getTradeableOrder(address(0), address(0), bytes32(0), "", "");
    }

    function _copy(LibCowOrder.Data memory order) internal pure returns (LibCowOrder.Data memory) {
        return abi.decode(abi.encode(order), (LibCowOrder.Data));
    }
}

/// @notice Native arrivals, wrapped by the hook ahead of the approval. The order sells the wrapper at the
///         wrapped and native balances together, which only exist once the hook has run.
contract ConvertHandlerNativeTest is ConvertHandlerTest {
    /// @dev CoW's ETH Flow, at the address `HookWrapSteps` hardcodes. Mocked here, real on every chain.
    address internal constant ETH_FLOW = 0xbA3cB449bD2B4ADddBc894D8697F5170800EAdeC;

    MockWrappedERC20 internal weth;

    function setUp() public override {
        super.setUp();
        native = true;
        weth = new MockWrappedERC20();
        vm.etch(ETH_FLOW, address(new MockEthFlow(address(weth))).code);
    }

    /// @dev A drop holding `nativeAmount` and `wrappedAmount`, and the order selling both as the wrapper.
    function _arrivedNative(uint256 nativeAmount, uint256 wrappedAmount)
        internal
        returns (address drop, bytes memory recipe, LibCowOrder.Data memory order)
    {
        recipe = _recipe();
        drop = executor.dropOf(owner, recipe);
        vm.deal(drop, nativeAmount);
        weth.mint(drop, wrappedAmount);
        order = _order(address(weth), _appData(owner, recipe, address(weth)));
        order.sellAmount = nativeAmount + wrappedAmount;
    }

    function test_native_isWrappedByTheHookAndTheOrderVerifies() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrivedNative(ARRIVED, 0);

        _verifyPriced(drop, recipe, order);

        assertEq(drop.balance, 0, "native should have been wrapped");
        assertEq(weth.balanceOf(drop), ARRIVED, "the drop should hold the wrapped balance");
        assertEq(weth.allowance(drop, VAULT_RELAYER), type(uint256).max, "relayer not approved");
    }

    function test_native_isAddedToAWrappedBalanceAlreadyHeld() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrivedNative(1000e18, 234.5e18);
        _verifyPriced(drop, recipe, order);
        assertEq(weth.balanceOf(drop), ARRIVED);
    }

    /// @dev Selling something else must not quietly convert a native balance nobody asked about.
    function test_native_isLeftAloneWhenAnotherTokenIsSold() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        vm.deal(drop, 3e18);

        _verifyPriced(drop, recipe, order);

        assertEq(drop.balance, 3e18, "native should be untouched by an unrelated sale");
        assertEq(weth.balanceOf(drop), 0, "nothing should have been wrapped");
    }

    /// @dev No native, no lookup: a token arrival must not depend on ETH Flow existing.
    function test_native_aTokenArrivalNeedsNoEthFlow() external {
        vm.etch(ETH_FLOW, "");
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrived(otherToken);
        _verifyPriced(drop, recipe, order);
    }

    /// @dev The order must cover what the hook wraps: one sized to the wrapped balance alone is not
    ///      the whole balance once the native is in.
    function test_native_rejectsAnOrderThatLeavesTheNativeOut() external {
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrivedNative(1000e18, 234.5e18);
        order.sellAmount = 234.5e18;
        bytes memory input = _priced(drop, recipe, order);

        vm.expectRevert();
        _verify(drop, order, input, recipe);
    }

    /// @dev A recipe without the step, as gasless converts were built before it, leaves native alone.
    function test_native_withoutTheStepIsNotSold() external {
        native = false;
        (address drop, bytes memory recipe, LibCowOrder.Data memory order) = _arrivedNative(ARRIVED, 0);
        bytes memory input = _priced(drop, recipe, order);

        vm.expectRevert();
        _verify(drop, order, input, recipe);
    }
}
