// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {Test} from "forge-std/Test.sol";

import {DropExecutor} from "src/DropExecutor.sol";
import {CctpConvertHandler} from "src/handlers/CctpConvertHandler.sol";
import {ConvertHandler} from "src/handlers/ConvertHandler.sol";
import {IConditionalOrderHandler} from "src/interfaces/IConditionalOrderHandler.sol";
import {IComposableCowLike} from "src/interfaces/IDropExternal.sol";
import {Orders} from "src/lib/Orders.sol";
import {BridgeSteps} from "src/steps/BridgeSteps.sol";
import {CctpSteps} from "src/steps/CctpSteps.sol";
import {HookPaymentSteps} from "src/steps/HookPaymentSteps.sol";
import {HookWrapSteps} from "src/steps/HookWrapSteps.sol";
import {PaymentSteps} from "src/steps/PaymentSteps.sol";

import {Call} from "cow-shed/ICOWAuthHook.sol";
import {IConditionalOrder} from "cow-shed/IConditionalOrder.sol";
import {LibCowOrder} from "cow-shed/LibCowOrder.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

/// @notice A drop that swaps whatever arrives to USDC and one that bridges USDC to Ethereum, built from
///         `CctpSteps` and `CctpConvertHandler`: the same two addresses on every chain, and both run.
///
/// @dev Deploys the two new contracts on each fork exactly as `Deploy.s.sol` would, through the canonical
///      CREATE2 deployer, against the live generation 2.
///
///      Run with:  POLYGON_RPC_URL=… ARBITRUM_RPC_URL=… BASE_RPC_URL=… forge test --match-path 'test/CctpAnyChainFork.t.sol'
///      Chains whose URL is unset are left out; skipped when fewer than two are set.
contract CctpAnyChainForkTest is Test {
    DropExecutor internal constant EXECUTOR = DropExecutor(0xB61071638BE341F8959492838899907FDA1dA817);
    PaymentSteps internal constant PAYMENT_STEPS = PaymentSteps(0x8BA52FAcbeFCC97CB93ccfCB53e3f2204543EEe8);
    address internal constant HOOK_PAYMENT_STEPS = 0x640F2f235610FfE0832eD65524AbA1768496f457;
    address internal constant HOOK_WRAP_STEPS = 0xfedc89C5Dc31c20BF3663923DF7345e834CF6873;
    address internal constant BRIDGE_STEPS = 0x045ffB474f1F596189CADA6aBdd4a7B62579A4B0;
    address internal constant CONVERT_HANDLER = 0xd14835Ce11c59a38F26FF377a46Fd2142FF3D774;
    address internal constant COMPOSABLE_COW = 0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74;
    address internal constant VAULT_RELAYER = 0xC92E8bdf79f0507f65a392b0ab4667716BFE0110;
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    address internal constant CCTP_MESSENGER = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    uint32 internal constant ETHEREUM = 0;
    /// @dev The key every chain resolves its own USDC from.
    address internal constant ETHEREUM_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;

    bytes32 internal constant HOOK_FREE_APP_DATA = keccak256("hook-free");

    struct Network {
        string rpcEnv;
        address usdc;
        address wrappedNative;
    }

    address internal owner = makeAddr("owner");
    address internal recipient = makeAddr("recipient");

    function _chains() internal pure returns (Network[3] memory) {
        return [
            Network(
                "POLYGON_RPC_URL",
                0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359,
                0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270
            ),
            Network(
                "ARBITRUM_RPC_URL",
                0xaf88d065e77c8cC2239327C5EDb3A432268e5831,
                0x82aF49447D8a07e3bd95BD0d56f35241523fBab1
            ),
            Network(
                "BASE_RPC_URL", 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913, 0x4200000000000000000000000000000000000006
            )
        ];
    }

    function test_sameDropsOnEveryChain_andBothRun() external {
        Network[3] memory chains = _chains();
        address bridgeDrop;
        address swapDrop;
        uint256 ran;

        for (uint256 i; i < chains.length; i++) {
            string memory rpc = vm.envOr(chains[i].rpcEnv, string(""));
            if (bytes(rpc).length == 0) continue;
            vm.createSelectFork(rpc);

            (CctpSteps cctpSteps, CctpConvertHandler cctpHandler) = _deploy();
            bytes memory bridgeRecipe = _bridgeRecipe(cctpSteps);
            address thisBridgeDrop = EXECUTOR.dropOf(owner, bridgeRecipe);
            bytes memory swapRecipe = _swapRecipe(cctpSteps, cctpHandler, thisBridgeDrop);
            address thisSwapDrop = EXECUTOR.dropOf(owner, swapRecipe);

            if (ran == 0) {
                (bridgeDrop, swapDrop) = (thisBridgeDrop, thisSwapDrop);
            } else {
                assertEq(thisBridgeDrop, bridgeDrop, string.concat("bridge drop moved on ", chains[i].rpcEnv));
                assertEq(thisSwapDrop, swapDrop, string.concat("swap drop moved on ", chains[i].rpcEnv));
            }

            _swapRuns(chains[i], cctpHandler, swapRecipe, thisSwapDrop, thisBridgeDrop);
            _bridgeRuns(chains[i], bridgeRecipe, thisBridgeDrop);
            ran++;
        }

        if (ran < 2) vm.skip(true);
    }

    /// @dev USDC arriving is forwarded to the bridge drop. Anything else is approved, and an order selling
    ///      it for this chain's USDC verifies, while one buying another chain's USDC does not.
    function _swapRuns(
        Network memory chain,
        CctpConvertHandler cctpHandler,
        bytes memory swapRecipe,
        address swapDrop,
        address bridgeDrop
    ) internal {
        deal(chain.usdc, swapDrop, 25e6);
        PAYMENT_STEPS.activatePayment(owner, swapRecipe, chain.usdc);
        assertEq(IERC20(chain.usdc).balanceOf(bridgeDrop), 25e6, "USDC not forwarded to the bridge drop");

        deal(chain.wrappedNative, swapDrop, 1e18);
        PAYMENT_STEPS.activatePayment(owner, swapRecipe, chain.wrappedNative);
        assertEq(IERC20(chain.wrappedNative).allowance(swapDrop, VAULT_RELAYER), type(uint256).max);

        bytes memory staticInput = _convertInput(bridgeDrop);
        bytes32 domainSeparator = IComposableCowLike(COMPOSABLE_COW).domainSeparator();
        LibCowOrder.Data memory order = _order(chain.wrappedNative, chain.usdc, bridgeDrop);
        cctpHandler.verify(
            swapDrop, address(0), LibCowOrder.hash(order, domainSeparator), domainSeparator, 0, staticInput, "", order
        );

        if (chain.usdc != ETHEREUM_USDC) {
            order.buyToken = IERC20(ETHEREUM_USDC);
            bytes32 hash = LibCowOrder.hash(order, domainSeparator);
            vm.expectRevert(abi.encodeWithSelector(IConditionalOrderHandler.OrderNotValid.selector, "buy token"));
            cctpHandler.verify(swapDrop, address(0), hash, domainSeparator, 0, staticInput, "", order);
        }
    }

    /// @dev Everything the bridge drop holds is burned through the real CCTP.
    function _bridgeRuns(Network memory chain, bytes memory bridgeRecipe, address bridgeDrop) internal {
        uint256 held = IERC20(chain.usdc).balanceOf(bridgeDrop);
        assertGt(held, 0);
        uint256 supply = IERC20(chain.usdc).totalSupply();

        EXECUTOR.activate(owner, bridgeRecipe);

        assertEq(IERC20(chain.usdc).balanceOf(bridgeDrop), 0, "USDC left in the bridge drop");
        assertEq(IERC20(chain.usdc).totalSupply(), supply - held, "USDC not burned");
    }

    function _deploy() internal returns (CctpSteps cctpSteps, CctpConvertHandler cctpHandler) {
        cctpSteps = CctpSteps(
            _create2(abi.encodePacked(type(CctpSteps).creationCode, abi.encode(HOOK_PAYMENT_STEPS, BRIDGE_STEPS)))
        );
        cctpHandler = CctpConvertHandler(
            _create2(abi.encodePacked(type(CctpConvertHandler).creationCode, abi.encode(CONVERT_HANDLER)))
        );
    }

    function _create2(bytes memory initCode) internal returns (address deployed) {
        deployed = vm.computeCreate2Address(bytes32(0), keccak256(initCode), CREATE2_DEPLOYER);
        if (deployed.code.length != 0) return deployed;
        (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(bytes32(0), initCode));
        require(ok && deployed.code.length != 0, "CREATE2 deploy failed");
    }

    function _bridgeRecipe(CctpSteps cctpSteps) internal view returns (bytes memory) {
        Call[] memory calls = new Call[](1);
        calls[0] = _step(
            address(cctpSteps),
            abi.encodeCall(
                CctpSteps.bridgeLocalUsdc,
                (CCTP_MESSENGER, ETHEREUM, ETHEREUM_USDC, ETHEREUM, recipient, 0, 0.93e6, 2000)
            )
        );
        return abi.encode(DropExecutor.Recipe({label: "bridge USDC", salt: 0, once: false, calls: calls}));
    }

    /// @dev As the SDK compiles `convertViaHook` with `native`: wrap, approve, register.
    function _swapRecipe(CctpSteps cctpSteps, CctpConvertHandler cctpHandler, address bridgeDrop)
        internal
        view
        returns (bytes memory)
    {
        IConditionalOrder.ConditionalOrderParams memory params = IConditionalOrder.ConditionalOrderParams({
            handler: IConditionalOrder(address(cctpHandler)), salt: 0, staticInput: _convertInput(bridgeDrop)
        });
        Call[] memory calls = new Call[](3);
        calls[0] = _step(HOOK_WRAP_STEPS, abi.encodeCall(HookWrapSteps.wrapNativeIfSold, ()));
        calls[1] = _step(
            address(cctpSteps),
            abi.encodeCall(
                CctpSteps.approvePaymentInLocalUsdc, (CCTP_MESSENGER, ETHEREUM, ETHEREUM_USDC, bridgeDrop, address(0))
            )
        );
        calls[2] = Call({
            target: COMPOSABLE_COW,
            value: 0,
            callData: abi.encodeCall(IComposableCowLike.create, (params, true)),
            allowFailure: false,
            isDelegateCall: false
        });
        return abi.encode(DropExecutor.Recipe({label: "swap to USDC", salt: 0, once: false, calls: calls}));
    }

    function _convertInput(address bridgeDrop) internal view returns (bytes memory) {
        return abi.encode(
            CctpConvertHandler.Data({
                tokenMessenger: CCTP_MESSENGER,
                keyDomain: ETHEREUM,
                keyUsdc: ETHEREUM_USDC,
                convert: ConvertHandler.Data({
                    buyToken: address(0),
                    receiver: bridgeDrop,
                    owner: owner,
                    pricer: address(0),
                    validitySeconds: 30 minutes,
                    strict: false,
                    appData: HOOK_FREE_APP_DATA,
                    appDataPrefix: bytes('{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x'),
                    appDataSuffix: bytes(
                        string.concat('","gasLimit":"800000","target":"', vm.toString(address(PAYMENT_STEPS)), '"}]}}}')
                    )
                })
            })
        );
    }

    function _order(address sellToken, address usdc, address bridgeDrop)
        internal
        view
        returns (LibCowOrder.Data memory)
    {
        return LibCowOrder.Data({
            sellToken: IERC20(sellToken),
            buyToken: IERC20(usdc),
            receiver: bridgeDrop,
            sellAmount: 1e18,
            buyAmount: 1e6,
            validTo: uint32(block.timestamp + 10 minutes),
            appData: HOOK_FREE_APP_DATA,
            feeAmount: 0,
            kind: Orders.KIND_SELL,
            partiallyFillable: false,
            sellTokenBalance: Orders.BALANCE_ERC20,
            buyTokenBalance: Orders.BALANCE_ERC20 // gitleaks:allow (balance-kind constant, not a secret)
        });
    }

    function _step(address target, bytes memory callData) internal pure returns (Call memory) {
        return Call({target: target, value: 0, callData: callData, allowFailure: false, isDelegateCall: true});
    }
}
