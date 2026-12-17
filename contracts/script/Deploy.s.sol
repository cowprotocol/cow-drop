// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {CowOrderPoster} from "src/CowOrderPoster.sol";
import {DropExecutor} from "src/DropExecutor.sol";
import {DropBungeeReceiver} from "src/bridge/DropBungeeReceiver.sol";
import {CctpConvertHandler} from "src/handlers/CctpConvertHandler.sol";
import {ConvertHandler} from "src/handlers/ConvertHandler.sol";
import {PaymentHandler} from "src/handlers/PaymentHandler.sol";
import {SellBalanceHandler} from "src/handlers/SellBalanceHandler.sol";
import {IComposableCowLike, ISettlementLike} from "src/interfaces/IDropExternal.sol";
import {BridgeSteps} from "src/steps/BridgeSteps.sol";
import {CctpSteps} from "src/steps/CctpSteps.sol";
import {ConvertSteps} from "src/steps/ConvertSteps.sol";
import {CooldownSteps} from "src/steps/CooldownSteps.sol";
import {GuardSteps} from "src/steps/GuardSteps.sol";
import {HookPaymentSteps} from "src/steps/HookPaymentSteps.sol";
import {HookWrapSteps} from "src/steps/HookWrapSteps.sol";
import {PaymentSteps} from "src/steps/PaymentSteps.sol";
import {PresignSteps} from "src/steps/PresignSteps.sol";
import {StopLossSteps} from "src/steps/StopLossSteps.sol";
import {TokenSteps} from "src/steps/TokenSteps.sol";
import {TwapSteps} from "src/steps/TwapSteps.sol";

import {COWShedExecutorFactory} from "cow-shed/COWShedExecutorFactory.sol";
import {COWShedWithExecutorSigner} from "cow-shed/COWShedWithExecutorSigner.sol";
import {IComposableCow} from "cow-shed/IComposableCow.sol";

import {DropConfig} from "./DropConfig.sol";

/// @notice Deploys the cow-drop stack.
///
/// @dev Everything is CREATE2 with a zero salt, so the addresses are reproducible and identical
///      across chains — which matters more here than usual: the shed implementation address is
///      part of every drop's init code and the factory is the CREATE2 deployer, so these four
///      addresses collectively define what every drop address is.
///
///      Both cow-shed contracts are the canonical ones cow-shed#79 records as live on Gnosis, reused
///      rather than redeployed — so the only contracts this deploys are the four step contracts and
///      `DropExecutor`. On a chain where they do not exist yet they land at the same addresses.
///
///      Usage:
///        forge script script/Deploy.s.sol --rpc-url $RPC_URL --broadcast --verify --private-key $PK
contract DeployScript is Script {
    bytes32 internal constant SALT = bytes32(0);

    /// @notice Which generation of the stack this script deploys.
    ///
    /// @dev Every address below is part of the CREATE2 preimage of every drop, so any change to the
    ///      code, the constructor arguments or the compiler settings moves *every* drop address. A
    ///      recipe file therefore cannot mean anything on its own — it has to say which generation it
    ///      was compiled against, or the address it resolves to today is not the address it resolved
    ///      to when someone wrote the file down. That matters more than usual here: a drop is funded
    ///      before it exists, and the recipe is the only way back to the funds.
    ///
    ///      So each generation gets its own output directory and is never overwritten. Bump this
    ///      whenever any input to an address changes, and leave the previous directory alone: the
    ///      contracts it names stay deployed, and the SDK keeps compiling old recipes against them.
    ///
    ///      **2** — `PresignSteps` and `CowOrderPoster` announce a discrete order as CoW's own
    ///      `ICoWSwapOnchainOrders.OrderPlacement` rather than a `CowOrderPlaced` of this repository's
    ///      invention. That changes the bytecode of both, and therefore both addresses; every other
    ///      address in the generation is byte-identical to generation 1, including the already-deployed
    ///      `DropExecutor`, because `SALT` does not depend on the generation and nothing else's code
    ///      changed. Generation 1's two versions were never broadcast on any chain — but a recipe
    ///      compiled against them still resolves to a drop address somebody may have funded, which is
    ///      the case a generation exists to protect.
    uint256 internal constant GENERATION = 2;

    struct Deployment {
        address shedImplementation;
        address factory;
        address guardSteps;
        address tokenSteps;
        address presignSteps;
        address twapSteps;
        address stopLossSteps;
        address paymentSteps;
        address convertSteps;
        address cooldownSteps;
        address bridgeSteps;
        address sellBalanceHandler;
        address paymentHandler;
        address convertHandler;
        address hookPaymentSteps;
        address hookWrapSteps;
        address cctpSteps;
        address cctpConvertHandler;
        address cowOrderPoster;
        address bungeeReceiver;
        address composableCow;
        address executor;
    }

    function run() external returns (Deployment memory deployment) {
        deployment = deploy();
        _report(deployment);
        _write(deployment);
    }

    /// @dev Foundry routes `new X{salt: ...}` under `vm.broadcast()` through this canonical
    ///      CREATE2 deployer, so addresses are chain-independent.
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    function deploy() public returns (Deployment memory) {
        address composableCow = vm.envOr("COMPOSABLE_COW", DropConfig.COMPOSABLE_COW);

        // `COWShedWithExecutorSigner`: its EIP-1271 delegates to the shed's trusted executor, which
        // for a drop is `DropExecutor` — so that is where ComposableCoW forwarding lives, and one
        // implementation serves both order paths (pre-signing needs nothing from it).
        //
        // This is the exact implementation cow-shed#79 records as live on Gnosis, together with the
        // factory below. Reusing them rather than deploying our own variants means a drop address is
        // derived entirely from canonical cow-shed contracts; the only things we deploy are the step
        // contracts and `DropExecutor`. Because a CREATE2 address is derived from the init code,
        // landing on #79's addresses is also proof this build reproduces the deployed bytecode.
        bytes memory implInit = type(COWShedWithExecutorSigner).creationCode;
        address implementation = _create2(implInit);
        if (implementation.code.length == 0) {
            vm.broadcast();
            new COWShedWithExecutorSigner{salt: SALT}();
        } else {
            console.log("reusing canonical cow-shed implementation (cow-shed#79)");
        }

        bytes memory factoryInit =
            abi.encodePacked(type(COWShedExecutorFactory).creationCode, abi.encode(implementation));
        address factory = _create2(factoryInit);
        if (factory.code.length == 0) {
            vm.broadcast();
            new COWShedExecutorFactory{salt: SALT}(implementation);
        } else {
            console.log("reusing canonical executor factory (cow-shed#79)");
        }

        address twapHandler = vm.envOr("TWAP_HANDLER", DropConfig.TWAP_HANDLER);
        address timestampFactory = vm.envOr("TIMESTAMP_FACTORY", DropConfig.CURRENT_BLOCK_TIMESTAMP_FACTORY);

        // The step contracts, deployed separately so that each one's address depends only on what it
        // actually needs. A step's address is committed into every drop address that reaches it, so a
        // single contract would make the guards and the rescue sweep move every time the TWAP handler
        // did. `GuardSteps` and `TokenSteps` take no constructor arguments at all, which is what
        // makes their addresses depend on nothing but their own code. See `src/steps/`.
        address guardSteps = _create2(type(GuardSteps).creationCode);
        if (guardSteps.code.length == 0) {
            vm.broadcast();
            new GuardSteps{salt: SALT}();
        }

        address tokenSteps = _create2(type(TokenSteps).creationCode);
        if (tokenSteps.code.length == 0) {
            vm.broadcast();
            new TokenSteps{salt: SALT}();
        }

        bytes memory presignInit = abi.encodePacked(
            type(PresignSteps).creationCode, abi.encode(DropConfig.SETTLEMENT, DropConfig.VAULT_RELAYER)
        );
        address presignSteps = _create2(presignInit);
        if (presignSteps.code.length == 0) {
            vm.broadcast();
            new PresignSteps{salt: SALT}(ISettlementLike(DropConfig.SETTLEMENT), DropConfig.VAULT_RELAYER);
        }

        bytes memory twapInit = abi.encodePacked(
            type(TwapSteps).creationCode,
            abi.encode(DropConfig.VAULT_RELAYER, composableCow, twapHandler, timestampFactory)
        );
        address twapSteps = _create2(twapInit);
        if (twapSteps.code.length == 0) {
            vm.broadcast();
            new TwapSteps{salt: SALT}(
                DropConfig.VAULT_RELAYER, IComposableCowLike(composableCow), twapHandler, timestampFactory
            );
        }

        bytes memory executorInit =
            abi.encodePacked(type(DropExecutor).creationCode, abi.encode(factory, composableCow));
        address executor = _create2(executorInit);
        if (executor.code.length == 0) {
            vm.broadcast();
            new DropExecutor{salt: SALT}(COWShedExecutorFactory(factory), IComposableCow(composableCow));
        }

        address stopLossHandler = vm.envOr("STOP_LOSS_HANDLER", DropConfig.STOP_LOSS_HANDLER);
        bytes memory stopLossInit = abi.encodePacked(
            type(StopLossSteps).creationCode, abi.encode(DropConfig.VAULT_RELAYER, composableCow, stopLossHandler)
        );
        address stopLossSteps = _create2(stopLossInit);
        if (stopLossSteps.code.length == 0) {
            vm.broadcast();
            new StopLossSteps{salt: SALT}(DropConfig.VAULT_RELAYER, IComposableCowLike(composableCow), stopLossHandler);
        }

        // Depends on the executor, since its `activatePayment` entry point calls `activate`. Joining a
        // generation moves no existing drop: only recipes that name a payment step reach this address.
        bytes memory paymentInit = abi.encodePacked(
            type(PaymentSteps).creationCode, abi.encode(DropConfig.SETTLEMENT, DropConfig.VAULT_RELAYER, executor)
        );
        address paymentSteps = _create2(paymentInit);
        if (paymentSteps.code.length == 0) {
            vm.broadcast();
            new PaymentSteps{salt: SALT}(
                ISettlementLike(DropConfig.SETTLEMENT), DropConfig.VAULT_RELAYER, DropExecutor(executor)
            );
        }

        // Same shape as the payment step: its entry point calls `activate`, and only recipes naming
        // a convert step reach this address, so joining the generation moves nothing.
        bytes memory convertInit = abi.encodePacked(
            type(ConvertSteps).creationCode, abi.encode(DropConfig.SETTLEMENT, DropConfig.VAULT_RELAYER, executor)
        );
        address convertSteps = _create2(convertInit);
        if (convertSteps.code.length == 0) {
            vm.broadcast();
            new ConvertSteps{salt: SALT}(
                ISettlementLike(DropConfig.SETTLEMENT), DropConfig.VAULT_RELAYER, DropExecutor(executor)
            );
        }

        // Takes no constructor arguments, like `GuardSteps`: a cooldown depends on no protocol
        // contract, so this address tracks nothing but its own code. Only recipes naming a cooldown
        // step reach it, so joining the generation moves no existing drop.
        address cooldownSteps = _create2(type(CooldownSteps).creationCode);
        if (cooldownSteps.code.length == 0) {
            vm.broadcast();
            new CooldownSteps{salt: SALT}();
        }

        // No constructor arguments either: the recipe names the bridge contract, whose address differs
        // per chain. Only recipes naming a bridge step reach it, so joining the generation moves nothing.
        address bridgeSteps = _create2(type(BridgeSteps).creationCode);
        if (bridgeSteps.code.length == 0) {
            vm.broadcast();
            new BridgeSteps{salt: SALT}();
        }

        // A ComposableCoW handler rather than a step: a recipe names it inside the params it registers.
        // Takes the executor because it checks a recipe against the drop it is asked about. Only
        // recipes that register it reach this address, so joining the generation moves no drop.
        bytes memory sellBalanceInit = abi.encodePacked(type(SellBalanceHandler).creationCode, abi.encode(executor));
        address sellBalanceHandler = _create2(sellBalanceInit);
        if (sellBalanceHandler.code.length == 0) {
            vm.broadcast();
            new SellBalanceHandler{salt: SALT}(DropExecutor(executor));
        }

        // `SellBalanceHandler` with the sell token left open, and the step that approves whichever
        // token an order names. The step reads that token from `PaymentSteps`, so it takes its address.
        bytes memory paymentHandlerInit = abi.encodePacked(type(PaymentHandler).creationCode, abi.encode(executor));
        address paymentHandler = _create2(paymentHandlerInit);
        if (paymentHandler.code.length == 0) {
            vm.broadcast();
            new PaymentHandler{salt: SALT}(DropExecutor(executor));
        }

        // `PaymentHandler` with the price left open too: each order's minimum is signed by the recipe's
        // pricer. Its recipes approve through `HookPaymentSteps` like a payment's.
        bytes memory convertHandlerInit = abi.encodePacked(type(ConvertHandler).creationCode, abi.encode(executor));
        address convertHandler = _create2(convertHandlerInit);
        if (convertHandler.code.length == 0) {
            vm.broadcast();
            new ConvertHandler{salt: SALT}(DropExecutor(executor));
        }

        bytes memory hookPaymentInit =
            abi.encodePacked(type(HookPaymentSteps).creationCode, abi.encode(DropConfig.VAULT_RELAYER, paymentSteps));
        address hookPaymentSteps = _create2(hookPaymentInit);
        if (hookPaymentSteps.code.length == 0) {
            vm.broadcast();
            new HookPaymentSteps{salt: SALT}(DropConfig.VAULT_RELAYER, PaymentSteps(paymentSteps));
        }

        // Wraps a native arrival ahead of `approvePayment`, for a gasless convert.
        bytes memory hookWrapInit = abi.encodePacked(type(HookWrapSteps).creationCode, abi.encode(paymentSteps));
        address hookWrapSteps = _create2(hookWrapInit);
        if (hookWrapSteps.code.length == 0) {
            vm.broadcast();
            new HookWrapSteps{salt: SALT}(PaymentSteps(paymentSteps));
        }

        // `HookPaymentSteps` and `BridgeSteps` with USDC looked up from CCTP, and `ConvertHandler` buying
        // it, so a USDC recipe has one address on every chain. Only recipes naming them reach these, so
        // joining the generation moves no drop.
        bytes memory cctpStepsInit =
            abi.encodePacked(type(CctpSteps).creationCode, abi.encode(hookPaymentSteps, bridgeSteps));
        address cctpSteps = _create2(cctpStepsInit);
        if (cctpSteps.code.length == 0) {
            vm.broadcast();
            new CctpSteps{salt: SALT}(HookPaymentSteps(hookPaymentSteps), BridgeSteps(bridgeSteps));
        }

        bytes memory cctpConvertInit =
            abi.encodePacked(type(CctpConvertHandler).creationCode, abi.encode(convertHandler));
        address cctpConvertHandler = _create2(cctpConvertInit);
        if (cctpConvertHandler.code.length == 0) {
            vm.broadcast();
            new CctpConvertHandler{salt: SALT}(ConvertHandler(convertHandler));
        }

        // Not part of any drop address: nothing in a recipe reaches it, because the steps inline the
        // `CowOrder` library instead. It ships with the generation because it is the address a
        // third-party contract integrates against, and that address has to be stable and recorded.
        bytes memory posterInit = abi.encodePacked(type(CowOrderPoster).creationCode, abi.encode(DropConfig.SETTLEMENT));
        address cowOrderPoster = _create2(posterInit);
        if (cowOrderPoster.code.length == 0) {
            vm.broadcast();
            new CowOrderPoster{salt: SALT}(ISettlementLike(DropConfig.SETTLEMENT));
        }

        // Also outside every drop address, and for a stronger reason than the poster: nothing in a
        // recipe reaches it *and* nothing in it reaches a recipe — it only ever calls `activate`,
        // which anyone may. So a new bridge receiver, or a fix to this one, costs no drop address and
        // no generation. It ships with the generation because a bridge route is quoted against this
        // address, so it has to be recorded somewhere the SDK can read it.
        bytes memory bungeeInit = abi.encodePacked(type(DropBungeeReceiver).creationCode, abi.encode(executor));
        address bungeeReceiver = _create2(bungeeInit);
        if (bungeeReceiver.code.length == 0) {
            vm.broadcast();
            new DropBungeeReceiver{salt: SALT}(DropExecutor(executor));
        }

        return Deployment({
            shedImplementation: implementation,
            factory: factory,
            guardSteps: guardSteps,
            tokenSteps: tokenSteps,
            presignSteps: presignSteps,
            twapSteps: twapSteps,
            stopLossSteps: stopLossSteps,
            paymentSteps: paymentSteps,
            convertSteps: convertSteps,
            cooldownSteps: cooldownSteps,
            bridgeSteps: bridgeSteps,
            sellBalanceHandler: sellBalanceHandler,
            paymentHandler: paymentHandler,
            convertHandler: convertHandler,
            hookPaymentSteps: hookPaymentSteps,
            hookWrapSteps: hookWrapSteps,
            cctpSteps: cctpSteps,
            cctpConvertHandler: cctpConvertHandler,
            cowOrderPoster: cowOrderPoster,
            bungeeReceiver: bungeeReceiver,
            composableCow: composableCow,
            executor: executor
        });
    }

    function _create2(bytes memory initCode) internal pure returns (address) {
        return vm.computeCreate2Address(SALT, keccak256(initCode), CREATE2_DEPLOYER);
    }

    /// @dev Numbers go through `vm.toString` deliberately. `forge-std/console.sol` encodes its uint
    ///      overload with the legacy `log(string,uint)` signature, which Foundry's decoder does not
    ///      know, so `console.log("chainId ", block.chainid)` prints *nothing at all* — it silently
    ///      dropped the chain id here for as long as this script has existed. The generation is the
    ///      one line an operator most needs to see before broadcasting, so it must not depend on that.
    function _report(Deployment memory d) internal view {
        console.log("generation         ", vm.toString(GENERATION));
        console.log("chainId            ", vm.toString(block.chainid));
        console.log("shedImplementation ", d.shedImplementation);
        console.log("factory            ", d.factory);
        console.log("guardSteps         ", d.guardSteps);
        console.log("tokenSteps         ", d.tokenSteps);
        console.log("presignSteps       ", d.presignSteps);
        console.log("twapSteps          ", d.twapSteps);
        console.log("stopLossSteps      ", d.stopLossSteps);
        console.log("paymentSteps       ", d.paymentSteps);
        console.log("convertSteps       ", d.convertSteps);
        console.log("cooldownSteps      ", d.cooldownSteps);
        console.log("bridgeSteps        ", d.bridgeSteps);
        console.log("sellBalanceHandler ", d.sellBalanceHandler);
        console.log("paymentHandler     ", d.paymentHandler);
        console.log("convertHandler     ", d.convertHandler);
        console.log("hookPaymentSteps   ", d.hookPaymentSteps);
        console.log("hookWrapSteps      ", d.hookWrapSteps);
        console.log("cctpSteps          ", d.cctpSteps);
        console.log("cctpConvertHandler ", d.cctpConvertHandler);
        console.log("cowOrderPoster     ", d.cowOrderPoster);
        console.log("bungeeReceiver     ", d.bungeeReceiver);
        console.log("executor           ", d.executor);
    }

    /// @dev Written to a stable path so the SDK's constants can be generated from it rather than
    ///      transcribed by hand. A hand-copied address here is a wrong drop address everywhere.
    ///
    ///      One file per (generation, chain). Splitting on generation rather than appending to a
    ///      single per-chain file keeps the record append-only with no JSON merging — `vm.serializeX`
    ///      builds one flat object and `vm.writeJson` replaces the file wholesale, so a nested
    ///      `{"generations": {...}}` shape would mean reading the old file back and re-emitting it,
    ///      which is exactly the transcription step this indirection exists to avoid.
    function _write(Deployment memory d) internal {
        string memory obj = "deployment";
        vm.serializeUint(obj, "generation", GENERATION);
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "shedImplementation", d.shedImplementation);
        vm.serializeAddress(obj, "factory", d.factory);
        // Not cow-drop's own contracts, and not inputs to a *drop* address — but they are constructor
        // inputs to the step contracts, so they are part of what defines this generation. Recorded so
        // the SDK can build a rescue that retires live orders without an RPC round-trip.
        vm.serializeAddress(obj, "settlement", DropConfig.SETTLEMENT);
        vm.serializeAddress(obj, "composableCow", d.composableCow);
        vm.serializeAddress(obj, "guardSteps", d.guardSteps);
        vm.serializeAddress(obj, "tokenSteps", d.tokenSteps);
        vm.serializeAddress(obj, "presignSteps", d.presignSteps);
        vm.serializeAddress(obj, "twapSteps", d.twapSteps);
        vm.serializeAddress(obj, "stopLossSteps", d.stopLossSteps);
        vm.serializeAddress(obj, "paymentSteps", d.paymentSteps);
        vm.serializeAddress(obj, "convertSteps", d.convertSteps);
        vm.serializeAddress(obj, "cooldownSteps", d.cooldownSteps);
        vm.serializeAddress(obj, "bridgeSteps", d.bridgeSteps);
        vm.serializeAddress(obj, "sellBalanceHandler", d.sellBalanceHandler);
        vm.serializeAddress(obj, "paymentHandler", d.paymentHandler);
        vm.serializeAddress(obj, "convertHandler", d.convertHandler);
        vm.serializeAddress(obj, "hookPaymentSteps", d.hookPaymentSteps);
        vm.serializeAddress(obj, "hookWrapSteps", d.hookWrapSteps);
        vm.serializeAddress(obj, "cctpSteps", d.cctpSteps);
        vm.serializeAddress(obj, "cctpConvertHandler", d.cctpConvertHandler);
        vm.serializeAddress(obj, "cowOrderPoster", d.cowOrderPoster);
        vm.serializeAddress(obj, "bungeeReceiver", d.bungeeReceiver);
        string memory json = vm.serializeAddress(obj, "executor", d.executor);

        // `vm.writeJson` does not create parent directories, so the first run of a new generation would
        // otherwise fail — at exactly the moment the addresses have already been broadcast.
        string memory dir = string.concat("./deployments/gen", vm.toString(GENERATION));
        vm.createDir(dir, true);
        vm.writeJson(json, string.concat(dir, "/", vm.toString(block.chainid), ".json"));
    }
}
