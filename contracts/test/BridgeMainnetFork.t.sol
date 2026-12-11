// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {Test, Vm} from "forge-std/Test.sol";

import {DropExecutor} from "src/DropExecutor.sol";
import {SellBalanceHandler} from "src/handlers/SellBalanceHandler.sol";
import {ICctpTokenMessengerV2} from "src/interfaces/ICctpTokenMessengerV2.sol";
import {IComposableCowLike, IERC20Like} from "src/interfaces/IDropExternal.sol";
import {HookOrderBase} from "src/lib/HookOrderBase.sol";
import {Orders} from "src/lib/Orders.sol";
import {BridgeSteps} from "src/steps/BridgeSteps.sol";
import {TokenSteps} from "src/steps/TokenSteps.sol";

import {Call} from "cow-shed/ICOWAuthHook.sol";
import {IComposableCow} from "cow-shed/IComposableCow.sol";
import {IConditionalOrder} from "cow-shed/IConditionalOrder.sol";
import {LibCowOrder} from "cow-shed/LibCowOrder.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import {IHooksTrampoline} from "./DropGnosisFork.t.sol";
import {SameTransaction} from "./mocks/Mocks.sol";

interface IERC1271Like {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

interface ITotalSupply {
    function totalSupply() external view returns (uint256);
}

/// @notice Bridging out of a drop, against the live generation 2 on Ethereum and the real bridges.
///
/// @dev Run with:  MAINNET_RPC_URL=… forge test --match-path 'test/BridgeMainnetFork.t.sol'
///      Skipped when `MAINNET_RPC_URL` is unset.
contract BridgeMainnetForkTest is Test {
    DropExecutor internal constant EXECUTOR = DropExecutor(0xB61071638BE341F8959492838899907FDA1dA817);
    address internal constant SELL_BALANCE_HANDLER = 0x61CBDa9a385a57fb684C5789A9276Eefc2CFcC3D;
    TokenSteps internal constant TOKEN_STEPS = TokenSteps(0xEc4DC95baFceE0703f5aFFb4BdFc2cFF35b2781c);
    address internal constant COMPOSABLE_COW = 0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74;
    address internal constant SETTLEMENT = 0x9008D19f58AAbD9eD0D60971565AA8510560ab41;
    address internal constant VAULT_RELAYER = 0xC92E8bdf79f0507f65a392b0ab4667716BFE0110;
    address internal constant HOOKS_TRAMPOLINE = 0x60Bf78233f48eC42eE3F101b9a05eC7878728006;

    address internal constant SPOKE_POOL = 0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5;
    ICctpTokenMessengerV2 internal constant TOKEN_MESSENGER =
        ICctpTokenMessengerV2(0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d);

    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    uint256 internal constant BASE = 8453;
    uint32 internal constant BASE_CCTP_DOMAIN = 6;

    /// @dev Gas forwarded to the post-hook that activates the bridge drop. The default in the SDK.
    uint256 internal constant POST_HOOK_GAS = 600_000;

    BridgeSteps internal bridges;

    address internal owner = makeAddr("owner");
    address internal recipient = makeAddr("recipient");

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        bridges = new BridgeSteps();
    }

    function _cctpRecipe(uint256 maxForwardFee) internal view returns (bytes memory) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({
            target: address(bridges),
            value: 0,
            callData: abi.encodeCall(
                BridgeSteps.bridgeCctp,
                (address(TOKEN_MESSENGER), USDC, BASE_CCTP_DOMAIN, recipient, 0, maxForwardFee, 2000)
            ),
            allowFailure: false,
            isDelegateCall: true
        });
        return abi.encode(DropExecutor.Recipe({label: "cctp", salt: bytes32(0), once: false, calls: calls}));
    }

    /// @dev The fee cap and hook data of the one `DepositForBurn` the messenger emitted.
    function _burnTerms(Vm.Log[] memory logs) internal pure returns (uint256 maxFee, bytes memory hookData) {
        bytes32 topic =
            keccak256("DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)");
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] != topic) continue;
            (,,,,, maxFee, hookData) =
                abi.decode(logs[i].data, (uint256, bytes32, uint32, bytes32, bytes32, uint256, bytes));
            return (maxFee, hookData);
        }
        revert("no DepositForBurn");
    }

    function _bridgeRecipe() internal view returns (bytes memory) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({
            target: address(bridges),
            value: 0,
            callData: abi.encodeCall(
                BridgeSteps.bridgeAcross, (SPOKE_POOL, USDC, BASE_USDC, BASE, recipient, 995, 1000, uint32(6 hours))
            ),
            allowFailure: false,
            isDelegateCall: true
        });
        return abi.encode(DropExecutor.Recipe({label: "bridge", salt: bytes32(0), once: false, calls: calls}));
    }

    function test_fork_acrossTakesTheWholeBalance() external {
        bytes memory recipe = _bridgeRecipe();
        address drop = EXECUTOR.dropOf(owner, recipe);
        deal(USDC, drop, 1_000e6);
        uint256 pooled = IERC20Like(USDC).balanceOf(SPOKE_POOL);

        vm.recordLogs();
        EXECUTOR.activate(owner, recipe);

        assertEq(IERC20Like(USDC).balanceOf(drop), 0, "balance left in the drop");
        assertEq(IERC20Like(USDC).balanceOf(SPOKE_POOL), pooled + 1_000e6, "not deposited");
        _assertDeposited(vm.getRecordedLogs(), drop);
    }

    function test_fork_cctpBurnsTheWholeBalance() external {
        bytes memory recipe = _cctpRecipe(0);
        address drop = EXECUTOR.dropOf(owner, recipe);
        deal(USDC, drop, 1_000e6);
        uint256 supply = ITotalSupply(USDC).totalSupply();
        vm.recordLogs();

        EXECUTOR.activate(owner, recipe);

        assertEq(IERC20Like(USDC).balanceOf(drop), 0, "balance left in the drop");
        assertEq(ITotalSupply(USDC).totalSupply(), supply - 1_000e6, "not burned");
        (uint256 maxFee, bytes memory hookData) = _burnTerms(vm.getRecordedLogs());
        assertEq(maxFee, 0);
        assertEq(hookData, "", "asked Circle to forward");
    }

    function test_fork_cctpAsksCircleToForward() external {
        bytes memory recipe = _cctpRecipe(0.1e6);
        address drop = EXECUTOR.dropOf(owner, recipe);
        deal(USDC, drop, 1_000e6);
        vm.recordLogs();

        EXECUTOR.activate(owner, recipe);

        assertEq(IERC20Like(USDC).balanceOf(drop), 0, "balance left in the drop");
        (uint256 maxFee, bytes memory hookData) = _burnTerms(vm.getRecordedLogs());
        assertEq(maxFee, 0.1e6);
        assertEq(hookData, hex"636374702d666f72776172640000000000000000000000000000000000000000");
    }

    /// @dev Swap then bridge with no new handler: the swap drop's order pays the bridge drop, and its
    ///      committed appData carries `activate(bridge recipe)` as a post-hook next to the pre-hook.
    function test_fork_postHookBridgesWhatTheSwapBought() external {
        bytes memory bridgeRecipe = _bridgeRecipe();
        address bridgeDrop = EXECUTOR.dropOf(owner, bridgeRecipe);

        bytes memory prefix = '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x';
        bytes memory suffix = bytes(
            string.concat(
                '","gasLimit":"800000","target":"',
                vm.toString(address(EXECUTOR)),
                '"}],"post":[{"callData":"',
                vm.toString(abi.encodeCall(DropExecutor.activate, (owner, bridgeRecipe))),
                '","gasLimit":"',
                vm.toString(POST_HOOK_GAS),
                '","target":"',
                vm.toString(address(EXECUTOR)),
                '"}]}},"version":"1.1.0"}'
            )
        );

        IConditionalOrder.ConditionalOrderParams memory params = IConditionalOrder.ConditionalOrderParams({
            handler: IConditionalOrder(SELL_BALANCE_HANDLER),
            salt: bytes32(0),
            staticInput: abi.encode(
                SellBalanceHandler.Data({
                    sellToken: WETH,
                    buyToken: USDC,
                    receiver: bridgeDrop,
                    limitNumerator: 1_000e6,
                    limitDenominator: 1e18,
                    validitySeconds: 30 minutes,
                    strict: true,
                    appData: bytes32(0),
                    appDataPrefix: prefix,
                    appDataSuffix: suffix
                })
            )
        });

        Call[] memory calls = new Call[](3);
        calls[0] = Call({
            target: address(TOKEN_STEPS),
            value: 0,
            callData: abi.encodeCall(TokenSteps.approveMax, (WETH, VAULT_RELAYER)),
            allowFailure: false,
            isDelegateCall: true
        });
        calls[1] = Call({
            target: COMPOSABLE_COW,
            value: 0,
            callData: abi.encodeCall(IComposableCowLike.create, (params, true)),
            allowFailure: false,
            isDelegateCall: false
        });
        calls[2] = Call({
            target: SELL_BALANCE_HANDLER,
            value: 0,
            callData: abi.encodeCall(HookOrderBase.markRan, (WETH)),
            allowFailure: false,
            isDelegateCall: false
        });
        bytes memory swapRecipe =
            abi.encode(DropExecutor.Recipe({label: "swap", salt: bytes32(0), once: false, calls: calls}));
        address swapDrop = EXECUTOR.dropOf(owner, swapRecipe);
        deal(WETH, swapDrop, 1e18);

        bytes memory preHook = abi.encodeCall(DropExecutor.activate, (owner, swapRecipe));
        LibCowOrder.Data memory order = LibCowOrder.Data({
            sellToken: IERC20(WETH),
            buyToken: IERC20(USDC),
            receiver: bridgeDrop,
            sellAmount: 1e18,
            buyAmount: 1_000e6,
            validTo: uint32(block.timestamp + 30 minutes),
            appData: keccak256(abi.encodePacked(prefix, _hex(preHook), suffix)),
            feeAmount: 0,
            kind: Orders.KIND_SELL,
            partiallyFillable: false,
            sellTokenBalance: Orders.BALANCE_ERC20,
            buyTokenBalance: Orders.BALANCE_ERC20 // gitleaks:allow (balance-kind constant, not a secret)
        });
        bytes memory signature = abi.encode(
            order,
            IComposableCow.PayloadStruct({
                proof: new bytes32[](0), params: params, offchainInput: abi.encode(owner, swapRecipe)
            })
        );
        bytes32 digest = LibCowOrder.hash(order, IComposableCowLike(COMPOSABLE_COW).domainSeparator());

        // Pre-hook and signature check in one transaction, as the settlement runs them.
        IHooksTrampoline.Hook[] memory pre = new IHooksTrampoline.Hook[](1);
        pre[0] = IHooksTrampoline.Hook({target: address(EXECUTOR), callData: preHook, gasLimit: 800_000});
        vm.etch(SETTLEMENT, address(new SameTransaction()).code);
        bytes memory answer = SameTransaction(SETTLEMENT)
            .run(
                HOOKS_TRAMPOLINE,
                abi.encodeCall(IHooksTrampoline.execute, (pre)),
                false,
                swapDrop,
                abi.encodeCall(IERC1271Like.isValidSignature, (digest, signature))
            );
        assertEq(abi.decode(answer, (bytes4)), bytes4(0x1626ba7e), "order with a post-hook not accepted");

        // The trade pays the bridge drop, then the post-hook runs within its gas limit.
        deal(USDC, bridgeDrop, 1_000e6);
        IHooksTrampoline.Hook[] memory post = new IHooksTrampoline.Hook[](1);
        post[0] = IHooksTrampoline.Hook({
            target: address(EXECUTOR),
            callData: abi.encodeCall(DropExecutor.activate, (owner, bridgeRecipe)),
            gasLimit: POST_HOOK_GAS
        });
        vm.recordLogs();
        vm.prank(SETTLEMENT);
        IHooksTrampoline(HOOKS_TRAMPOLINE).execute(post);

        assertEq(IERC20Like(USDC).balanceOf(bridgeDrop), 0, "the post-hook did not bridge");
        _assertDeposited(vm.getRecordedLogs(), bridgeDrop);
    }

    /// @dev Across's `FundsDeposited` indexes the destination chain and the depositor.
    function _assertDeposited(Vm.Log[] memory logs, address depositor) internal pure {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != SPOKE_POOL || logs[i].topics.length != 4) continue;
            if (logs[i].topics[1] == bytes32(BASE) && logs[i].topics[3] == bytes32(uint256(uint160(depositor)))) {
                return;
            }
        }
        revert("no Across deposit from the drop");
    }

    /// @dev `vm.toString(bytes)` without its `0x`.
    function _hex(bytes memory data) internal pure returns (bytes memory out) {
        bytes memory prefixed = bytes(vm.toString(data));
        out = new bytes(prefixed.length - 2);
        for (uint256 i; i < out.length; ++i) {
            out[i] = prefixed[i + 2];
        }
    }
}
