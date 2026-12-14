import { encodeFunctionData, type Address, type Hex } from 'viem'

import { COW_DROP_APP_DATA } from './appData.js'
import { ACROSS_MAX_FILL_DEADLINE_SECONDS } from './across.js'
import { CCTP_CHAINS, CCTP_FAST, CCTP_STANDARD } from './cctp.js'
import {
  BRIDGE_STEPS_ABI,
  GUARD_STEPS_ABI,
  CONVERT_STEPS_ABI,
  HOOK_PAYMENT_STEPS_ABI,
  HOOK_WRAP_STEPS_ABI,
  COOLDOWN_STEPS_ABI,
  PAYMENT_STEPS_ABI,
  PRESIGN_STEPS_ABI,
  STOP_LOSS_STEPS_ABI,
  TOKEN_STEPS_ABI,
  TWAP_STEPS_ABI,
} from './generated/artifacts.js'
import {
  COMPOSABLE_COW_CREATE_ABI,
  COW_VAULT_RELAYER,
  MARK_RAN_ABI,
  encodeHookConvertData,
  encodeHookPaymentData,
  encodeSellBalanceData,
  hookAppDataTemplate,
  type AppDataTemplate,
} from './hookOrder.js'
import type { DropCall, DropDeployment, LimitPriceFraction } from './types.js'

const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000'

/**
 * A step always runs as a delegatecall into its step contract, so that `address(this)` is the drop and
 * the step can read the balance that actually arrived. Getting this flag wrong is not a subtle bug: the
 * step would read the step contract's own (always zero) balance.
 *
 * Each builder passes the contract that hosts it. The four are separate deployments because a step's
 * target sits inside the committed bytes and is therefore part of the drop address — see
 * `contracts/src/steps/`. That is also why a builder narrows its `deployment` parameter to the single
 * field it needs: asking for `deployment.twapSteps` in a guard would be a lie about what moves that
 * guard's address.
 */
function stepCall(target: Address, callData: Hex, allowFailure = false): DropCall {
  return {
    target,
    value: 0n,
    callData,
    allowFailure,
    isDelegateCall: true,
  }
}

/**
 * The last call of a *strict* recipe: tell the handler this drop's recipe ran to completion, for
 * the token it sells.
 *
 * A strict handler only accepts an order in a transaction where this happened, which is what makes
 * every guard hold on every order. A hook that reverts is ignored by CoW's trampoline, and the
 * registration from an earlier activation would otherwise still stand.
 */
function markRan(handler: Address, sellToken: Address): DropCall {
  return {
    target: handler,
    value: 0n,
    callData: encodeFunctionData({ abi: MARK_RAN_ABI, functionName: 'markRan', args: [sellToken] }),
    allowFailure: false,
    isDelegateCall: false,
  }
}

export interface PresignSellAllParams {
  sellToken: Address
  buyToken: Address
  /** Where the bought tokens go. Defaults to the drop itself. */
  receiver?: Address
  limitPrice: LimitPriceFraction
  /** Order lifetime from activation, not an absolute deadline. */
  validitySeconds: bigint
  appData?: Hex
  allowFailure?: boolean
}

export interface SellBalanceViaHookParams {
  sellToken: Address
  buyToken: Address
  /** Where the bought tokens go. Defaults to the drop itself. */
  receiver?: Address
  limitPrice: LimitPriceFraction
  /** The furthest an order's deadline may sit from the block it settles in. */
  validitySeconds: bigint
  /** Gas forwarded to the activation hook. Ignored when `appDataTemplate` is given. */
  hookGasLimit?: bigint
  /** The JSON around the hook's calldata. Defaults to a document holding only the hook. */
  appDataTemplate?: AppDataTemplate
  /**
   * Hold every order to its own hook having run the whole recipe. **Set it whenever the recipe has a
   * guard, `once` or a cooldown**, or those only gate the first activation. Left off, the hook is
   * needed once, to deploy the drop, and later orders may be posted with no hook at all.
   */
  strict?: boolean
  /** The appData of an order posted with no hook. Defaults to cow-drop's own. Unused when strict. */
  appData?: Hex
  orderSalt?: Hex
}

export interface PaymentViaHookParams {
  /** The token the receiver is paid in. */
  buyToken: Address
  /** The price, in `buyToken` atoms: the least the receiver gets, whatever is sold. */
  buyAmount: bigint
  receiver: Address
  /** The furthest an order's deadline may sit from the block it settles in. */
  validitySeconds: bigint
  /** Gas forwarded to the activation hook. Ignored when `appDataTemplate` is given. */
  hookGasLimit?: bigint
  appDataTemplate?: AppDataTemplate
  /** As for `sellBalanceViaHook`: set it whenever the recipe has a guard, `once` or a cooldown. */
  strict?: boolean
  /** The appData of an order posted with no hook. Defaults to cow-drop's own. Unused when strict. */
  appData?: Hex
  orderSalt?: Hex
}

export interface ConvertViaHookParams {
  /** The token everything is converted into. */
  buyToken: Address
  receiver: Address
  /** The recipe's owner, who may price an order in the pricer's place. */
  owner: Address
  /** Whose signature prices each order. Zero lets anyone name the minimum. */
  pricer: Address
  /** The furthest an order's deadline may sit from the block it settles in. */
  validitySeconds: bigint
  /** Gas forwarded to the activation hook. Ignored when `appDataTemplate` is given. */
  hookGasLimit?: bigint
  appDataTemplate?: AppDataTemplate
  /** As for `sellBalanceViaHook`: set it whenever the recipe has a guard, `once` or a cooldown. */
  strict?: boolean
  /** The appData of an order posted with no hook. Defaults to cow-drop's own. Unused when strict. */
  appData?: Hex
  orderSalt?: Hex
  /**
   * Wrap a native arrival in the hook, so the drop takes the chain's own currency as well as tokens.
   * Its order sells the wrapper, at the wrapped and native balances together. Changes the address.
   */
  native?: boolean
}

export interface TwapFromBalanceParams {
  sellToken: Address
  buyToken: Address
  receiver?: Address
  /** Number of parts. Must be at least 2. */
  parts: bigint
  /** Seconds per part. */
  partDuration: bigint
  /** Trading window within each part; 0 means the whole part. */
  span?: bigint
  limitPrice: LimitPriceFraction
  appData?: Hex
  /**
   * Discriminator for the conditional order itself, if you need two TWAPs with identical params.
   * Unrelated to the drop's own factory salt, which lives on the recipe.
   */
  orderSalt?: Hex
  allowFailure?: boolean
}

const ZERO_BYTES32: Hex = `0x${'00'.repeat(32)}`

/** The oracle pair and threshold a stop-loss fires on. */
export interface StopLossTrigger {
  /** Chainlink-style feed for the sell token. */
  sellTokenPriceOracle: Address
  /** Feed for the buy token. Must quote the same currency as the sell-token feed. */
  buyTokenPriceOracle: Address
  /** Fires when `sellPrice / buyPrice <= strike`, scaled to 18 decimals. */
  strike: bigint
  /** How stale a feed may be before the handler refuses to price the pair. */
  maxTimeSinceLastOracleUpdate: bigint
}

export interface ConvertParams {
  /** The token everything is converted into. */
  buyToken: Address
  /** Who receives it. `compileRecipe` defaults it to the owner. */
  receiver: Address
  /** The owner, admitted alongside the pricer so a dead pricer cannot strand them. */
  owner: Address
  /**
   * The only address allowed to activate, or zero for anyone.
   *
   * Zero is a deliberate opt-out: the activator names the order's minimum, so an open drop is
   * protected by solver competition rather than by anything the order carries.
   */
  pricer: Address
  /** Order lifetime from activation. */
  validitySeconds: bigint
  appData?: Hex
}

export interface PaymentParams {
  /** The token the receiver is paid in. */
  buyToken: Address
  /** The price: the minimum the receiver gets, in `buyToken` atoms. */
  buyAmount: bigint
  /**
   * Who is paid. Required, unlike the other order steps: the zero address there means "the drop", and
   * a payment that lands back in the drop has paid nobody. `compileRecipe` defaults it to the owner.
   */
  receiver: Address
  /** Order lifetime from activation. */
  validitySeconds: bigint
  appData?: Hex
}

export interface BridgeAcrossParams {
  spokePool: Address
  inputToken: Address
  /** The token `recipient` is paid in on the destination chain. */
  outputToken: Address
  destinationChainId: bigint
  /** Explicit, because the owner's address here may be nobody's there: a Safe, say. */
  recipient: Address
  /** The `outputToken` per `inputToken` the recipient gets; the relayer keeps the rest. */
  limitPrice: LimitPriceFraction
  /** Defaults to Across's maximum, which leaves time for a slow fill before a refund. */
  fillDeadlineSeconds?: bigint
}

export interface BridgeCctpParams {
  tokenMessenger: Address
  usdc: Address
  destinationDomain: number
  recipient: Address
  /** Circle's fast fee, in bps of the balance. Required for a fast transfer, refused for a standard one. */
  maxFeeBps?: bigint
  /**
   * In USDC base units, paid to Circle to submit the mint on the destination chain. Circle keeps all of
   * it, so set it near its quote. Zero, the default, asks nobody to: someone has to relay it.
   */
  maxForwardFee?: bigint
  /** `CCTP_FAST` or `CCTP_STANDARD`, the default. */
  minFinalityThreshold?: number
}

/** Comparison operators, in the order `GuardSteps.Comparison` declares them. */
export const COMPARISONS = ['gt', 'gte', 'lt', 'lte', 'eq'] as const
export type Comparison = (typeof COMPARISONS)[number]

export interface RequireCallResultParams {
  target: Address
  /** Full calldata, selector included. */
  callData: Hex
  /** Which 32-byte word of the return data to compare. `0` for a single return value. */
  wordIndex?: bigint
  comparison: Comparison
  /** Signed, so Chainlink answers and plain `uint256` getters both fit. */
  threshold: bigint
}

export interface OraclePrice {
  sellTokenPriceOracle: Address
  /** Must quote the same currency as the sell-token feed. */
  buyTokenPriceOracle: Address
  /** How stale either feed may be before the step reverts. */
  maxAge: bigint
  /** How far below the oracle's own number to set the limit, in basis points. */
  haircutBps: bigint
}

export interface PresignSellAllAtOracleParams {
  sellToken: Address
  buyToken: Address
  receiver?: Address
  /** The limit if the oracle cannot beat it. Set it as though the oracle did not exist. */
  floorPrice: LimitPriceFraction
  oracle: OraclePrice
  validitySeconds: bigint
  appData?: Hex
  allowFailure?: boolean
}

export interface StopLossFromBalanceParams {
  sellToken: Address
  buyToken: Address
  receiver?: Address
  /** The minimum output, applied to whatever arrived. Distinct from the strike. */
  limitPrice: LimitPriceFraction
  /** Order lifetime from activation, not an absolute deadline. */
  validitySeconds: bigint
  trigger: StopLossTrigger
  partiallyFillable?: boolean
  appData?: Hex
  orderSalt?: Hex
  allowFailure?: boolean
}

/**
 * An order selling a token for itself only moves it, which is worth a solver's gas only when the order
 * carries hooks, and TWAP's own `validate` rejects it. So every order step refuses it except
 * `sellBalanceViaHook`, whose orders always carry hooks. Caught here so it fails while authoring rather
 * than at activation, which for a committed recipe means a drop address that can never run.
 */
function assertDistinctTokens(sellToken: Address, buyToken: Address): void {
  if (sellToken.toLowerCase() === buyToken.toLowerCase()) {
    throw new Error(`sellToken and buyToken are the same (${sellToken}); an order cannot trade a token for itself`)
  }
}

function requireBridgeSteps(deployment: Pick<DropDeployment, 'bridgeSteps'>): Address {
  if (!deployment.bridgeSteps) {
    throw new Error('this generation has no BridgeSteps deployment; compile against generation 2 or later')
  }
  return deployment.bridgeSteps
}

function requireRecipient(recipient: Address): void {
  if (recipient.toLowerCase() === ZERO_ADDRESS) throw new Error('a bridge step needs a non-zero recipient')
}

/**
 * The step registry. Each entry compiles a recipe step into one `DropCall`.
 *
 * This is the extension point: a new capability is a new function here plus a matching primitive in one
 * of the contracts under `contracts/src/steps/`. `raw` is the escape hatch the ABI-builder UI emits for
 * anything not covered.
 */
export const steps = {
  /** Sell the drop's whole balance as one pre-signed order (path P). */
  presignSellAll(deployment: Pick<DropDeployment, 'presignSteps'>, params: PresignSellAllParams): DropCall {
    assertDistinctTokens(params.sellToken, params.buyToken)
    return stepCall(
      deployment.presignSteps,
      encodeFunctionData({
        abi: PRESIGN_STEPS_ABI,
        functionName: 'presignSellAll',
        args: [
          params.sellToken,
          params.buyToken,
          params.receiver ?? ZERO_ADDRESS,
          params.limitPrice.numerator,
          params.limitPrice.denominator,
          params.validitySeconds,
          params.appData ?? ZERO_BYTES32,
        ],
      }),
      params.allowFailure,
    )
  },

  /**
   * Sell the drop's whole balance through an order that is posted *before* activation and activates
   * the drop from its own pre-hook, so nobody sends an activation transaction.
   *
   * No step contract of its own: approve the relayer and register `SellBalanceHandler` with
   * ComposableCoW, plus, when `strict`, a last call telling the handler the recipe ran. Build the
   * order to post with `buildHookOrder`.
   */
  sellBalanceViaHook(
    deployment: Pick<DropDeployment, 'tokenSteps' | 'composableCow' | 'sellBalanceHandler' | 'executor'>,
    params: SellBalanceViaHookParams,
  ): DropCall[] {
    if (!deployment.sellBalanceHandler) {
      throw new Error('this generation has no SellBalanceHandler; sellBalanceViaHook needs generation 2 or later')
    }
    if (params.validitySeconds <= 0n) throw new Error('validitySeconds must be greater than zero')

    const appDataTemplate =
      params.appDataTemplate ?? hookAppDataTemplate({ deployment, gasLimit: params.hookGasLimit })
    if (!appDataTemplate.prefix.endsWith('0x')) {
      throw new Error('the appData template prefix must end in "0x", where the hook calldata begins')
    }

    const strict = params.strict ?? false
    const staticInput = encodeSellBalanceData({
      sellToken: params.sellToken,
      buyToken: params.buyToken,
      receiver: params.receiver ?? ZERO_ADDRESS,
      limitPrice: params.limitPrice,
      validitySeconds: params.validitySeconds,
      strict,
      appData: params.appData ?? COW_DROP_APP_DATA,
      appDataTemplate,
    })

    return [
      steps.approveMax(deployment, { token: params.sellToken, spender: COW_VAULT_RELAYER }),
      steps.raw({
        target: deployment.composableCow,
        callData: encodeFunctionData({
          abi: COMPOSABLE_COW_CREATE_ABI,
          functionName: 'create',
          args: [
            {
              handler: deployment.sellBalanceHandler,
              salt: params.orderSalt ?? ZERO_BYTES32,
              staticInput,
            },
            true,
          ],
        }),
      }),
      // Last, so it is only reached when everything before it held.
      ...(strict ? [markRan(deployment.sellBalanceHandler, params.sellToken)] : []),
    ]
  },

  /**
   * `payment`, with the order posted before activation: "pay me `buyAmount` of `buyToken`, in any
   * token", and nobody sends an activation transaction.
   *
   * Two calls: approve the relayer for whichever token the order's hook names, and register
   * `PaymentHandler`. Build the order to post with `buildHookPaymentOrder`.
   */
  paymentViaHook(
    deployment: Pick<DropDeployment, 'hookPaymentSteps' | 'paymentHandler' | 'paymentSteps' | 'composableCow' | 'executor'>,
    params: PaymentViaHookParams,
  ): DropCall[] {
    const { hookPaymentSteps, paymentHandler, paymentSteps } = deployment
    if (!hookPaymentSteps || !paymentHandler || !paymentSteps) {
      throw new Error('this generation has no PaymentHandler; paymentViaHook needs generation 2 or later')
    }
    if (params.buyAmount <= 0n) throw new Error('a payment needs a positive buyAmount')
    if (params.validitySeconds <= 0n) throw new Error('validitySeconds must be greater than zero')
    if (params.receiver.toLowerCase() === ZERO_ADDRESS) {
      throw new Error('a payment needs a receiver; the zero address would leave the money in the drop')
    }

    // The hook goes through `PaymentSteps.activatePayment`, which is what carries the sell token.
    const appDataTemplate =
      params.appDataTemplate ??
      hookAppDataTemplate({ deployment, gasLimit: params.hookGasLimit, target: paymentSteps })
    if (!appDataTemplate.prefix.endsWith('0x')) {
      throw new Error('the appData template prefix must end in "0x", where the hook calldata begins')
    }

    const strict = params.strict ?? false
    const staticInput = encodeHookPaymentData({
      buyToken: params.buyToken,
      buyAmount: params.buyAmount,
      receiver: params.receiver,
      validitySeconds: params.validitySeconds,
      strict,
      appData: params.appData ?? COW_DROP_APP_DATA,
      appDataTemplate,
    })

    return [
      stepCall(
        hookPaymentSteps,
        encodeFunctionData({
          abi: HOOK_PAYMENT_STEPS_ABI,
          functionName: 'approvePayment',
          // A strict recipe has the step record the run: only it knows which token was named.
          args: [params.buyToken, params.receiver, strict ? paymentHandler : ZERO_ADDRESS],
        }),
      ),
      steps.raw({
        target: deployment.composableCow,
        callData: encodeFunctionData({
          abi: COMPOSABLE_COW_CREATE_ABI,
          functionName: 'create',
          args: [{ handler: paymentHandler, salt: params.orderSalt ?? ZERO_BYTES32, staticInput }, true],
        }),
      }),
    ]
  },

  /**
   * `convert`, with the order posted before activation: "sell whatever lands here for `buyToken`", and
   * nobody sends an activation transaction.
   *
   * The same two calls as `paymentViaHook`, registering `ConvertHandler` instead: approve the relayer
   * for whichever token the order's hook names, and register the handler, which takes each order's
   * minimum from the pricer's signature. Build the order to post with `buildHookConvertOrder`.
   */
  convertViaHook(
    deployment: Pick<
      DropDeployment,
      'hookPaymentSteps' | 'convertHandler' | 'hookWrapSteps' | 'paymentSteps' | 'composableCow' | 'executor'
    >,
    params: ConvertViaHookParams,
  ): DropCall[] {
    const { hookPaymentSteps, convertHandler, paymentSteps, hookWrapSteps } = deployment
    if (!hookPaymentSteps || !convertHandler || !paymentSteps) {
      throw new Error('this generation has no ConvertHandler; convertViaHook needs it deployed')
    }
    if (params.native && !hookWrapSteps) {
      throw new Error('this generation has no HookWrapSteps; a gasless convert cannot take native')
    }
    if (params.validitySeconds <= 0n) throw new Error('validitySeconds must be greater than zero')
    if (params.receiver.toLowerCase() === ZERO_ADDRESS) {
      throw new Error('a convert needs a receiver; the zero address would leave the tokens in the drop')
    }

    // The hook goes through `PaymentSteps.activatePayment`, which is what carries the sell token.
    const appDataTemplate =
      params.appDataTemplate ??
      hookAppDataTemplate({ deployment, gasLimit: params.hookGasLimit, target: paymentSteps })
    if (!appDataTemplate.prefix.endsWith('0x')) {
      throw new Error('the appData template prefix must end in "0x", where the hook calldata begins')
    }

    const strict = params.strict ?? false
    const staticInput = encodeHookConvertData({
      buyToken: params.buyToken,
      receiver: params.receiver,
      owner: params.owner,
      pricer: params.pricer,
      validitySeconds: params.validitySeconds,
      strict,
      appData: params.appData ?? COW_DROP_APP_DATA,
      appDataTemplate,
    })

    return [
      // First, so `approvePayment` finds the wrapped balance. It does nothing unless the wrapper is sold.
      ...(params.native
        ? [stepCall(hookWrapSteps!, encodeFunctionData({ abi: HOOK_WRAP_STEPS_ABI, functionName: 'wrapNativeIfSold' }))]
        : []),
      stepCall(
        hookPaymentSteps,
        encodeFunctionData({
          abi: HOOK_PAYMENT_STEPS_ABI,
          functionName: 'approvePayment',
          args: [params.buyToken, params.receiver, strict ? convertHandler : ZERO_ADDRESS],
        }),
      ),
      steps.raw({
        target: deployment.composableCow,
        callData: encodeFunctionData({
          abi: COMPOSABLE_COW_CREATE_ABI,
          functionName: 'create',
          args: [{ handler: convertHandler, salt: params.orderSalt ?? ZERO_BYTES32, staticInput }, true],
        }),
      }),
    ]
  },

  /** Split the drop's whole balance into parts and register a TWAP (path C). */
  twapFromBalance(deployment: Pick<DropDeployment, 'twapSteps'>, params: TwapFromBalanceParams): DropCall {
    assertDistinctTokens(params.sellToken, params.buyToken)
    if (params.parts < 2n) {
      throw new Error('a TWAP needs at least 2 parts; use presignSellAll for a single swap')
    }
    if (params.partDuration <= 0n) {
      throw new Error('partDuration must be greater than zero')
    }
    const span = params.span ?? 0n
    if (span > params.partDuration) {
      throw new Error('span cannot exceed partDuration')
    }
    return stepCall(
      deployment.twapSteps,
      encodeFunctionData({
        abi: TWAP_STEPS_ABI,
        functionName: 'twapFromBalance',
        args: [
          params.sellToken,
          params.buyToken,
          params.receiver ?? ZERO_ADDRESS,
          params.parts,
          params.partDuration,
          span,
          params.limitPrice.numerator,
          params.limitPrice.denominator,
          params.appData ?? ZERO_BYTES32,
          params.orderSalt ?? ZERO_BYTES32,
        ],
      }),
      params.allowFailure,
    )
  },

  /**
   * Sell the whole balance at whichever is stricter: an oracle-derived limit, or a floor you commit.
   *
   * Solves a stale committed price without handing the price away. Activation is permissionless, so an
   * activator picks the moment and therefore the oracle reading — the floor is what stops them picking
   * a bad one. The oracle may only ever *improve* on it, so the worst an activator can do is give you
   * the price you already agreed to. Set `floorPrice` as though the oracle did not exist.
   */
  presignSellAllAtOracle(
    deployment: Pick<DropDeployment, 'presignSteps'>,
    params: PresignSellAllAtOracleParams,
  ): DropCall {
    assertDistinctTokens(params.sellToken, params.buyToken)
    if (params.oracle.haircutBps > 10_000n) {
      throw new Error('haircutBps cannot exceed 10000 (100%)')
    }
    if (params.oracle.maxAge <= 0n) {
      throw new Error('maxAge must be positive, or every oracle read counts as stale')
    }
    if (params.oracle.sellTokenPriceOracle.toLowerCase() === params.oracle.buyTokenPriceOracle.toLowerCase()) {
      throw new Error('the two price feeds are the same address, so the derived price is always 1')
    }
    return stepCall(
      deployment.presignSteps,
      encodeFunctionData({
        abi: PRESIGN_STEPS_ABI,
        functionName: 'presignSellAllAtOracle',
        args: [
          params.sellToken,
          params.buyToken,
          params.receiver ?? ZERO_ADDRESS,
          params.floorPrice.numerator,
          params.floorPrice.denominator,
          {
            sellTokenPriceOracle: params.oracle.sellTokenPriceOracle,
            buyTokenPriceOracle: params.oracle.buyTokenPriceOracle,
            maxAge: params.oracle.maxAge,
            haircutBps: params.oracle.haircutBps,
          },
          params.validitySeconds,
          params.appData ?? ZERO_BYTES32,
        ],
      }),
      params.allowFailure,
    )
  },

  /**
   * Receive at least `buyAmount` of `buyToken`, paid in whatever token arrives (path P).
   *
   * The recipe does not name a sell token. The activator does, through `PaymentSteps.activatePayment`
   * (`buildActivatePaymentTx`), and the step sells the drop's whole balance of it in a pre-signed sell
   * order whose minimum output is `buyAmount`. Safe to leave to an activator because the buy side is
   * committed: whatever token is chosen, the receiver gets at least the price, and the surplus is
   * theirs. Plain `activate` on a payment recipe reverts with `NoPaymentToken`.
   */
  convert(deployment: Pick<DropDeployment, 'convertSteps'>, params: ConvertParams): DropCall {
    if (!deployment.convertSteps) {
      throw new Error('this generation has no ConvertSteps deployment; compile against generation 2 or later')
    }
    if (params.validitySeconds <= 0n) {
      throw new Error('a convert needs a positive validitySeconds; it is measured from activation')
    }
    if (params.receiver.toLowerCase() === ZERO_ADDRESS) {
      throw new Error('a convert needs a receiver; the zero address would leave the money in the drop')
    }
    return stepCall(
      deployment.convertSteps,
      encodeFunctionData({
        abi: CONVERT_STEPS_ABI,
        functionName: 'presignConvert',
        args: [params.buyToken, params.receiver, params.owner, params.pricer, params.validitySeconds, params.appData ?? ZERO_BYTES32],
      }),
      false,
    )
  },

  payment(deployment: Pick<DropDeployment, 'paymentSteps'>, params: PaymentParams): DropCall {
    if (!deployment.paymentSteps) {
      throw new Error('this generation has no PaymentSteps deployment; compile against generation 2 or later')
    }
    if (params.buyAmount <= 0n) {
      throw new Error('a payment needs a positive buyAmount')
    }
    if (params.validitySeconds <= 0n) {
      throw new Error('a payment needs a positive validitySeconds; it is measured from activation')
    }
    if (params.receiver.toLowerCase() === ZERO_ADDRESS) {
      throw new Error('a payment needs a receiver; the zero address would leave the money in the drop')
    }
    return stepCall(
      deployment.paymentSteps,
      encodeFunctionData({
        abi: PAYMENT_STEPS_ABI,
        functionName: 'presignPayment',
        args: [
          params.buyToken,
          params.buyAmount,
          params.receiver,
          params.validitySeconds,
          params.appData ?? ZERO_BYTES32,
        ],
      }),
      // Never failable: a payment that silently does nothing is a payment the payer made for nothing.
      false,
    )
  },

  /**
   * Refuse to proceed unless a read from another contract satisfies a comparison.
   *
   * The general-purpose guard — an oracle threshold, a balance elsewhere, a protocol's utilisation.
   * It is a `staticcall`, so the worst a malformed one can do is revert or pass wrongly; it can never
   * move a balance.
   *
   * **It is a refusal, not a trigger.** Evaluated once, at activation. Nothing watches for the moment
   * the condition turns true, so "sell when the price crosses X" is `stopLossFromBalance`, not this.
   * Use it to refuse to start on terms you would not accept.
   *
   * `wordIndex` picks which 32-byte word of the return data to compare — `0` for a single return value,
   * `1` for Chainlink's `answer`. An index pointing at the wrong field compares the wrong number and may
   * pass when it should fail, silently, so a UI should show the target and calldata rather than a
   * friendly summary.
   */
  requireCallResult(deployment: Pick<DropDeployment, 'guardSteps'>, params: RequireCallResultParams): DropCall {
    const comparison = COMPARISONS.indexOf(params.comparison)
    if (comparison < 0) {
      throw new Error(`unknown comparison: ${String(params.comparison)}`)
    }
    return stepCall(
      deployment.guardSteps,
      encodeFunctionData({
        abi: GUARD_STEPS_ABI,
        functionName: 'requireCallResult',
        args: [params.target, params.callData, params.wordIndex ?? 0n, comparison, params.threshold],
      }),
      // Never swallow a guard's revert — that would defeat its entire purpose.
      false,
    )
  },

  /**
   * Sell the drop's whole balance, but only once an oracle pair crosses a strike (path C).
   *
   * The condition is evaluated by the watch tower on every poll rather than once at activation, which
   * is what separates this from a guard: a guard can only *refuse* at the wrong moment and needs
   * somebody watching to retry, whereas this sits registered and fires itself.
   *
   * `strike` is the floor, scaled to 18 decimals: the handler sells when
   * `sellTokenPrice / buyTokenPrice <= strike`, both prices taken from the feeds and normalised. So
   * "sell my WXDAI if it drops below 1.8 COW" is `strike = 1_800000000000000000n`. The two feeds
   * **must quote the same currency**, or the comparison is meaningless — that is not checkable
   * on-chain, so it is on the author.
   *
   * `limitPrice` is a separate thing from `strike`: the strike decides *when* to sell, the limit
   * decides how bad a fill you refuse. Setting a strike without a sane limit is how a stop-loss
   * becomes a market order into whatever liquidity happens to exist.
   */
  stopLossFromBalance(
    deployment: Pick<DropDeployment, 'stopLossSteps'>,
    params: StopLossFromBalanceParams,
  ): DropCall {
    assertDistinctTokens(params.sellToken, params.buyToken)
    if (params.validitySeconds <= 0n) {
      throw new Error('a stop-loss needs a positive validitySeconds; it is measured from activation')
    }
    if (params.trigger.maxTimeSinceLastOracleUpdate <= 0n) {
      throw new Error('maxTimeSinceLastOracleUpdate must be positive, or every oracle read counts as stale')
    }
    if (params.trigger.sellTokenPriceOracle.toLowerCase() === params.trigger.buyTokenPriceOracle.toLowerCase()) {
      throw new Error('the two price feeds are the same address, so the strike comparison is always 1')
    }
    return stepCall(
      deployment.stopLossSteps,
      encodeFunctionData({
        abi: STOP_LOSS_STEPS_ABI,
        functionName: 'stopLossFromBalance',
        args: [
          params.sellToken,
          params.buyToken,
          params.receiver ?? ZERO_ADDRESS,
          params.limitPrice.numerator,
          params.limitPrice.denominator,
          params.validitySeconds,
          {
            sellTokenPriceOracle: params.trigger.sellTokenPriceOracle,
            buyTokenPriceOracle: params.trigger.buyTokenPriceOracle,
            strike: params.trigger.strike,
            maxTimeSinceLastOracleUpdate: params.trigger.maxTimeSinceLastOracleUpdate,
          },
          params.partiallyFillable ?? false,
          params.appData ?? ZERO_BYTES32,
          params.orderSalt ?? ZERO_BYTES32,
        ],
      }),
      params.allowFailure,
    )
  },

  /**
   * Refuse to proceed unless the drop holds at least `minAmount`.
   *
   * The guarantee that nobody activates a drop before its funds have landed cannot come from the
   * activator, since anyone may activate. It has to be committed into the address — which is what
   * this does. Put it first in a recipe; it reverts, so a premature activation rolls back entirely
   * and, critically, does not spend a `once` recipe's single run.
   *
   * Pass `token: zero address` to guard the native balance instead.
   */
  requireMinBalance(
    deployment: Pick<DropDeployment, 'guardSteps'>,
    params: { token: Address; minAmount: bigint },
  ): DropCall {
    if (params.minAmount <= 0n) {
      throw new Error('requireMinBalance needs a positive minAmount to guard anything')
    }
    return stepCall(
      deployment.guardSteps,
      encodeFunctionData({
        abi: GUARD_STEPS_ABI,
        functionName: 'requireMinBalance',
        args: [params.token, params.minAmount],
      }),
      // Never swallow a guard's revert — that would defeat its entire purpose.
      false,
    )
  },

  /**
   * Record a deadline in the drop's storage and refuse to run again before it.
   *
   * The third setting between a `once` recipe and a plain reusable one. For a recipe that registers a
   * conditional order neither extreme fits: reusable means a second activation registers a *second*
   * order over the balance the first is still working through, and one-shot throws the address away
   * after a single arrival. Size the cooldown to the length of the schedule it guards —
   * `parts * partDuration` for a TWAP — and the drop keeps taking new arrivals while never holding
   * two live orders at once.
   *
   * **Put it after the recipe's balance guard.** Activation is permissionless, so with no floor on
   * the balance anyone can re-activate on dust the moment the window opens, place a negligible order
   * and push the next honest activation out by another full cooldown. A guard that reverts first
   * takes the claim down with it.
   *
   * Unlike every other step, this one *writes* to the drop. That is why it is its own contract rather
   * than a function on `GuardSteps`, which is deliberately read-only.
   */
  claimCooldown(
    deployment: Pick<DropDeployment, 'cooldownSteps'>,
    params: { cooldownSeconds: bigint },
  ): DropCall {
    if (!deployment.cooldownSteps) {
      throw new Error('this generation has no CooldownSteps deployment; compile against a generation that has one')
    }
    if (params.cooldownSeconds <= 0n) {
      throw new Error('claimCooldown needs a positive cooldownSeconds; zero would gate nothing')
    }
    return stepCall(
      deployment.cooldownSteps,
      encodeFunctionData({
        abi: COOLDOWN_STEPS_ABI,
        functionName: 'claimCooldown',
        args: [params.cooldownSeconds],
      }),
      // Never failable: a swallowed claim lets the recipe run without the gate it was given.
      false,
    )
  },

  /**
   * Refuse to proceed outside an absolute time window. Either bound may be omitted.
   *
   * Timestamps are absolute because they are fixed when the address is computed; a relative delay
   * would have to be measured from activation, which is the thing being constrained.
   */
  requireTimeWindow(
    deployment: Pick<DropDeployment, 'guardSteps'>,
    params: { notBefore?: bigint; notAfter?: bigint },
  ): DropCall {
    const notBefore = params.notBefore ?? 0n
    const notAfter = params.notAfter ?? 0n
    if (notBefore === 0n && notAfter === 0n) {
      throw new Error('requireTimeWindow needs at least one of notBefore or notAfter')
    }
    if (notBefore !== 0n && notAfter !== 0n && notAfter <= notBefore) {
      throw new Error('requireTimeWindow needs notAfter to be later than notBefore')
    }
    return stepCall(
      deployment.guardSteps,
      encodeFunctionData({
        abi: GUARD_STEPS_ABI,
        functionName: 'requireTimeWindow',
        args: [notBefore, notAfter],
      }),
      false,
    )
  },

  /**
   * Send the drop's whole balance of `inputToken` to another chain through Across.
   *
   * Reusable: a deposit nobody fills by the deadline is refunded to the drop, which runs again. Guard
   * it with `requireMinBalance`, or a balance too small to cover the relayer's gas is deposited and
   * refunded over and over.
   */
  bridgeAcross(deployment: Pick<DropDeployment, 'bridgeSteps' | 'chainId'>, params: BridgeAcrossParams): DropCall {
    const bridgeSteps = requireBridgeSteps(deployment)
    requireRecipient(params.recipient)
    if (params.destinationChainId === BigInt(deployment.chainId)) {
      throw new Error("bridgeAcross needs a destination chain other than the drop's own")
    }
    const fillDeadlineSeconds = params.fillDeadlineSeconds ?? BigInt(ACROSS_MAX_FILL_DEADLINE_SECONDS)
    if (fillDeadlineSeconds <= 0n || fillDeadlineSeconds > BigInt(ACROSS_MAX_FILL_DEADLINE_SECONDS)) {
      throw new Error(`fillDeadlineSeconds must be between 1 and ${ACROSS_MAX_FILL_DEADLINE_SECONDS}`)
    }
    return stepCall(
      bridgeSteps,
      encodeFunctionData({
        abi: BRIDGE_STEPS_ABI,
        functionName: 'bridgeAcross',
        args: [
          params.spokePool,
          params.inputToken,
          params.outputToken,
          params.destinationChainId,
          params.recipient,
          params.limitPrice.numerator,
          params.limitPrice.denominator,
          Number(fillDeadlineSeconds),
        ],
      }),
    )
  },

  /**
   * Burn the drop's whole USDC balance through CCTP v2, minted to `recipient` on another chain.
   *
   * **Without `maxForwardFee` the mint is not automatic**: someone has to relay Circle's attestation to
   * the destination chain. Anyone can, and until they do the USDC is burned here and not yet minted there.
   */
  bridgeCctp(deployment: Pick<DropDeployment, 'bridgeSteps' | 'chainId'>, params: BridgeCctpParams): DropCall {
    const bridgeSteps = requireBridgeSteps(deployment)
    requireRecipient(params.recipient)
    if (CCTP_CHAINS[deployment.chainId]?.domain === params.destinationDomain) {
      throw new Error("bridgeCctp needs a destination domain other than the drop's own")
    }
    const maxFeeBps = params.maxFeeBps ?? 0n
    if (maxFeeBps < 0n || maxFeeBps >= 10_000n) throw new Error('maxFeeBps must be below 10000')
    const maxForwardFee = params.maxForwardFee ?? 0n
    if (maxForwardFee < 0n) throw new Error('maxForwardFee must not be negative')
    const threshold = params.minFinalityThreshold ?? CCTP_STANDARD
    if (threshold !== CCTP_FAST && threshold !== CCTP_STANDARD) {
      throw new Error(`minFinalityThreshold must be ${CCTP_FAST} (fast) or ${CCTP_STANDARD} (standard)`)
    }
    // Below Circle's fast fee a fast transfer is quietly made standard; above zero on a standard one,
    // the bps would only add to a forwarding cap Circle keeps whole.
    if ((threshold === CCTP_FAST) !== (maxFeeBps > 0n)) {
      throw new Error(
        threshold === CCTP_FAST
          ? 'a fast transfer needs maxFeeBps, or Circle makes it standard'
          : 'maxFeeBps only pays for a fast transfer; a standard one charges none',
      )
    }
    return stepCall(
      bridgeSteps,
      encodeFunctionData({
        abi: BRIDGE_STEPS_ABI,
        functionName: 'bridgeCctp',
        args: [
          params.tokenMessenger,
          params.usdc,
          params.destinationDomain,
          params.recipient,
          maxFeeBps,
          maxForwardFee,
          threshold,
        ],
      }),
    )
  },

  /** Wrap the drop's whole native balance, so natively-funded drops can trade. */
  wrapNative(
    deployment: Pick<DropDeployment, 'tokenSteps'>,
    params: { wrappedNative: Address; allowFailure?: boolean },
  ): DropCall {
    return stepCall(
      deployment.tokenSteps,
      encodeFunctionData({
        abi: TOKEN_STEPS_ABI,
        functionName: 'wrapNative',
        args: [params.wrappedNative],
      }),
      params.allowFailure,
    )
  },

  /**
   * Send the drop's whole balance of `token` to `to`. Pass the zero address as `token` to sweep the
   * native balance.
   *
   * Mostly used for rescue rather than as a recipe step — see `buildRescueTx` and
   * `buildOwnerSweepTx`. An empty balance is a no-op rather than a revert, so a rescue naming
   * several tokens moves whatever it finds.
   */
  sweep(deployment: Pick<DropDeployment, 'tokenSteps'>, params: { token: Address; to: Address }): DropCall {
    if (params.to === ZERO_ADDRESS) {
      throw new Error('sweep needs a non-zero recipient')
    }
    return stepCall(
      deployment.tokenSteps,
      encodeFunctionData({
        abi: TOKEN_STEPS_ABI,
        functionName: 'sweep',
        args: [params.token, params.to],
      }),
    )
  },

  /**
   * Allow `spender` an unlimited amount, skipping the write if it already can.
   *
   * Note that an allowance for a *literal* amount needs no step at all: `token.approve(spender, n)` is
   * an ordinary call, so it belongs in `raw`. In a recipe it is usually the wrong thing anyway — the
   * amount is committed before anything is funded, so the number will not match what arrives. The two
   * shapes that survive that are this one and `approveBalance`.
   */
  approveMax(
    deployment: Pick<DropDeployment, 'tokenSteps'>,
    params: { token: Address; spender: Address; allowFailure?: boolean },
  ): DropCall {
    return stepCall(
      deployment.tokenSteps,
      encodeFunctionData({
        abi: TOKEN_STEPS_ABI,
        functionName: 'approveMax',
        args: [params.token, params.spender],
      }),
      params.allowFailure,
    )
  },

  /**
   * Allow `spender` exactly the balance that arrived, skipping the write if it already can.
   *
   * The tight alternative to `approveMax`, and the allowance step that genuinely has to be a step: "the
   * amount that arrived" is not a literal, so no `raw` call can express it. Upward-only — a wider
   * allowance already in place is left alone rather than narrowed.
   */
  approveBalance(
    deployment: Pick<DropDeployment, 'tokenSteps'>,
    params: { token: Address; spender: Address; allowFailure?: boolean },
  ): DropCall {
    return stepCall(
      deployment.tokenSteps,
      encodeFunctionData({
        abi: TOKEN_STEPS_ABI,
        functionName: 'approveBalance',
        args: [params.token, params.spender],
      }),
      params.allowFailure,
    )
  },

  /**
   * Anything not covered above. A plain call by default — `isDelegateCall` runs foreign code in the
   * drop's context and can rewrite its storage, so it must be asked for explicitly.
   */
  raw(params: {
    target: Address
    callData: Hex
    value?: bigint
    allowFailure?: boolean
    isDelegateCall?: boolean
  }): DropCall {
    return {
      target: params.target,
      value: params.value ?? 0n,
      callData: params.callData,
      allowFailure: params.allowFailure ?? false,
      isDelegateCall: params.isDelegateCall ?? false,
    }
  },
}
