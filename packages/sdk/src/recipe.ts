import { isAddress, type Address, type Hex } from 'viem'

import { ZERO_SALT, deriveDropAddress, encodeRecipe } from './encoding.js'
import { getDeployment } from './generated/deployments.js'
import { limitPriceToFraction } from './price.js'
import { steps, type Comparison } from './steps.js'
import type { DropCall, DropDeployment, LimitPriceFraction, Recipe } from './types.js'

/** A limit price, either as the exact atomic fraction or as a human price plus token decimals. */
export type LimitPriceJson =
  | { numerator: string; denominator: string }
  | { price: string; sellDecimals: number; buyDecimals: number }

export type DropStepJson =
  | {
      type: 'presignSellAll'
      sellToken: Address
      buyToken: Address
      receiver?: Address
      limitPrice: LimitPriceJson
      validitySeconds: number | string
      appData?: Hex
      allowFailure?: boolean
    }
  | {
      /** Posted before activation; the order's own pre-hook activates the drop. */
      type: 'sellBalanceViaHook'
      sellToken: Address
      buyToken: Address
      receiver?: Address
      limitPrice: LimitPriceJson
      validitySeconds: number | string
      hookGasLimit?: number | string
      appDataTemplate?: { prefix: string; suffix: string }
      /** Required when the recipe has a guard, `once` or a cooldown. See `steps.sellBalanceViaHook`. */
      strict?: boolean
      /** The appData of an order posted with no hook. Unused when strict. */
      appData?: Hex
      orderSalt?: Hex
    }
  | {
      type: 'twapFromBalance'
      sellToken: Address
      buyToken: Address
      receiver?: Address
      parts: number | string
      partDuration: number | string
      span?: number | string
      limitPrice: LimitPriceJson
      appData?: Hex
      orderSalt?: Hex
      allowFailure?: boolean
    }
  | {
      type: 'stopLossFromBalance'
      sellToken: Address
      buyToken: Address
      receiver?: Address
      /** The minimum output. Distinct from `strike`, which decides *when* to sell. */
      limitPrice: LimitPriceJson
      /** Order lifetime from activation, not an absolute deadline. */
      validitySeconds: number | string
      trigger: {
        sellTokenPriceOracle: Address
        /** Must quote the same currency as the sell-token feed. */
        buyTokenPriceOracle: Address
        /** Fires when `sellPrice / buyPrice <= strike`, scaled to 18 decimals. */
        strike: number | string
        maxTimeSinceLastOracleUpdate: number | string
      }
      partiallyFillable?: boolean
      appData?: Hex
      orderSalt?: Hex
      allowFailure?: boolean
    }
  | {
      type: 'presignSellAllAtOracle'
      sellToken: Address
      buyToken: Address
      receiver?: Address
      /** The limit if the oracle cannot beat it. The oracle may only improve on it. */
      floorPrice: LimitPriceJson
      oracle: {
        sellTokenPriceOracle: Address
        buyTokenPriceOracle: Address
        maxAge: number | string
        haircutBps: number | string
      }
      validitySeconds: number | string
      appData?: Hex
      allowFailure?: boolean
    }
  /**
   * "Pay me `buyAmount` of `buyToken`, in any ERC20." No sell token: the activator names it, through
   * `buildActivatePaymentTx`. `receiver` defaults to the recipe's owner — not to the drop, as the other
   * order steps do, because a payment that lands in the drop has paid nobody.
   */
  /**
   * "Sell whatever lands here for `buyToken`." No price: the activator names the minimum through
   * `buildActivateConvertTx`, which is why `pricer` says who may activate. Zero opens it to anyone.
   */
  | {
      type: 'convert'
      buyToken: Address
      receiver?: Address
      pricer?: Address
      validitySeconds: number | string
      appData?: Hex
    }
  | {
      /**
       * `convert`, posted before activation; the order's own pre-hook activates the drop, and the
       * pricer signs each order's minimum instead of activating with it.
       */
      type: 'convertViaHook'
      buyToken: Address
      receiver?: Address
      pricer?: Address
      validitySeconds: number | string
      hookGasLimit?: number | string
      appDataTemplate?: { prefix: string; suffix: string }
      /** Required when the recipe has a guard, `once` or a cooldown. */
      strict?: boolean
      /** The appData of an order posted with no hook. Unused when strict. */
      appData?: Hex
      orderSalt?: Hex
      /** Take the chain's own currency too, wrapped by the hook. Changes the address. */
      native?: boolean
    }
  | {
      type: 'payment'
      buyToken: Address
      /** In `buyToken` atoms. */
      buyAmount: number | string
      receiver?: Address
      validitySeconds: number | string
      appData?: Hex
    }
  | {
      /** `payment`, posted before activation; the order's own pre-hook activates the drop. */
      type: 'paymentViaHook'
      buyToken: Address
      /** In `buyToken` atoms. */
      buyAmount: number | string
      receiver?: Address
      validitySeconds: number | string
      hookGasLimit?: number | string
      appDataTemplate?: { prefix: string; suffix: string }
      /** Required when the recipe has a guard, `once` or a cooldown. */
      strict?: boolean
      /** The appData of an order posted with no hook. Unused when strict. */
      appData?: Hex
      orderSalt?: Hex
    }
  | {
      type: 'requireCallResult'
      target: Address
      callData: Hex
      /** Which 32-byte word of the return data to compare. Defaults to 0. */
      wordIndex?: number | string
      comparison: Comparison
      threshold: number | string
    }
  | { type: 'requireMinBalance'; token: Address; minAmount: number | string }
  | { type: 'requireTimeWindow'; notBefore?: number | string; notAfter?: number | string }
  /**
   * Record a deadline in the drop and refuse to run again before it — the middle setting between a
   * `once` recipe and a freely reusable one. Belongs after the balance guard and before the order
   * step it paces.
   */
  | { type: 'claimCooldown'; cooldownSeconds: number | string }
  | { type: 'wrapNative'; wrappedNative: Address; allowFailure?: boolean }
  /** Send the whole balance of `inputToken` to `recipient` on another chain, through Across. */
  | {
      type: 'bridgeAcross'
      spokePool: Address
      inputToken: Address
      outputToken: Address
      destinationChainId: number | string
      recipient: Address
      /** What `recipient` gets per unit of input; the relayer keeps the rest: 0.999 pays it 0.1%. */
      limitPrice: LimitPriceJson
      fillDeadlineSeconds?: number | string
    }
  /** Burn the whole USDC balance through CCTP v2. `maxForwardFee` pays Circle to submit the mint. */
  | {
      type: 'bridgeCctp'
      tokenMessenger: Address
      usdc: Address
      destinationDomain: number | string
      recipient: Address
      maxFeeBps?: number | string
      maxForwardFee?: number | string
      minFinalityThreshold?: number | string
    }
  | { type: 'approveMax'; token: Address; spender: Address; allowFailure?: boolean }
  /**
   * Approve exactly the balance that arrived. The allowance counterpart of the other amount-dependent
   * steps — an allowance for a fixed number is a `raw` call to the token and needs nothing from here.
   */
  | { type: 'approveBalance'; token: Address; spender: Address; allowFailure?: boolean }
  /**
   * Mostly a rescue primitive, reached through the `build*` helpers in `rescue.ts` rather than from a
   * file. Reachable from a recipe too, though: an escape branch that pays the balance back to the owner
   * once a deadline has passed is a legitimate recipe, and refusing to express it would push the author
   * to `raw` — which the UI cannot describe. Pass the zero address as `token` to sweep the native
   * balance.
   */
  | { type: 'sweep'; token: Address; to: Address }
  | {
      type: 'raw'
      target: Address
      callData: Hex
      value?: number | string
      allowFailure?: boolean
      isDelegateCall?: boolean
    }

/**
 * The portable recipe format — what the UI imports and exports, and the closest thing this project
 * has to a document. Note that the file is not itself the commitment: the compiled `setupData` is.
 * The file is a reproducible way to get back to those bytes, which is why compilation reads fields
 * by name in a fixed order and never depends on key order or formatting.
 */
export interface DropRecipeJson {
  version: 1
  label: string
  chainId: number
  /**
   * Which generation of the contracts to compile against. Defaults to **1**, not to the latest.
   *
   * The step contracts' addresses are inputs to the drop's CREATE2 derivation, so a file compiled
   * against a later generation resolves to a *different* address. Defaulting to the latest would mean
   * that upgrading the SDK silently repoints every file written before this field existed — and since
   * a drop is funded before it exists, and the file is the only way back to the funds, that is the
   * difference between recovering them and not. Anything this SDK exports pins the field explicitly.
   */
  generation?: number
  owner: Address
  /**
   * The factory's user salt, as a 32-byte hex string. Defaults to zero.
   *
   * Use it when you want the *same* recipe at more than one address — several independent payroll
   * drops, say — without making the human-readable label artificially unique, or as a grinding space
   * for a vanity address.
   */
  salt?: Hex
  once?: boolean
  steps: DropStepJson[]
}

export interface CompiledRecipe {
  recipe: Recipe
  setupData: Hex
  /** The drop address. Send funds here. */
  address: Address
  /** The owner the address was derived for — it is half the derivation, so it travels with it. */
  owner: Address
  deployment: DropDeployment
}

/**
 * A limit price as an exact fraction, whether it was written as one or as a decimal with the two
 * tokens' decimals.
 */
export function resolveLimitPrice(json: LimitPriceJson): LimitPriceFraction {
  if ('numerator' in json) {
    const numerator = BigInt(json.numerator)
    const denominator = BigInt(json.denominator)
    if (numerator <= 0n || denominator <= 0n) {
      throw new Error('limit price numerator and denominator must both be positive')
    }
    return { numerator, denominator }
  }
  return limitPriceToFraction(json.price, json.sellDecimals, json.buyDecimals)
}

/** Compile a recipe file into the bytes committed into its drop address, and that address. */
export function compileRecipe(json: DropRecipeJson, deploymentOverride?: DropDeployment): CompiledRecipe {
  if (json.version !== 1) {
    throw new Error(`unsupported recipe version: ${String(json.version)}`)
  }
  if (!isAddress(json.owner)) {
    throw new Error(`recipe owner is not an address: ${String(json.owner)}`)
  }
  if (!Array.isArray(json.steps) || json.steps.length === 0) {
    throw new Error('a recipe needs at least one step')
  }

  // `?? 1` rather than `?? LATEST_GENERATION` — see the field's doc comment. A file that predates the
  // field was compiled against generation 1, and that is what it has to keep meaning.
  const generation = json.generation ?? 1
  const deployment = deploymentOverride ?? getDeployment(json.chainId, generation)
  if (deployment.chainId !== json.chainId) {
    throw new Error(`recipe is for chain ${json.chainId} but the deployment is for ${deployment.chainId}`)
  }
  if (deployment.generation !== generation) {
    throw new Error(
      `recipe asks for generation ${generation} but the deployment is generation ${deployment.generation}`,
    )
  }

  if (json.salt !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(json.salt)) {
    throw new Error(`recipe salt must be a 32-byte hex string, got: ${String(json.salt)}`)
  }

  assertPaymentStandsAlone(json.steps)

  const recipe: Recipe = {
    label: json.label,
    salt: json.salt ?? ZERO_SALT,
    once: json.once ?? false,
    calls: json.steps.flatMap((step) => compileStep(step, deployment, json.owner)),
  }

  const cooldown = json.steps.some((step) => step.type === 'claimCooldown')

  // A hook-activated step registers a rule that outlives the activation, and a hook that reverts is
  // ignored. So anything this recipe wants re-checked per order only binds if the step is strict;
  // otherwise it would gate the first activation and then quietly stop. Refused rather than warned
  // about: the difference is invisible until money is sold that the guard was there to hold back.
  const rechecked =
    recipe.once ||
    cooldown ||
    json.steps.some(
      (step) =>
        step.type === 'requireMinBalance' || step.type === 'requireTimeWindow' || step.type === 'requireCallResult',
    )
  const lax = json.steps.findIndex(
    (step) =>
      (step.type === 'sellBalanceViaHook' || step.type === 'paymentViaHook' || step.type === 'convertViaHook') &&
      !step.strict,
  )
  if (rechecked && lax !== -1) {
    throw new Error(
      `step ${lax + 1} is activated by its order's hook but is not strict, in a recipe with a guard, ` +
        '"once" or a cooldown: those would only gate the first activation. Set strict on the step.',
    )
  }

  // Alternatives, not layers. `once` is checked first and wins outright, so the cooldown would be
  // claimed on the single run and then never consulted — a recipe that looks paced and is not.
  if (recipe.once && cooldown) {
    throw new Error(
      'a "once" recipe cannot also claim a cooldown: the single run is spent either way, so the ' +
        'cooldown never gates anything. Pick one.',
    )
  }

  // `allowFailure` is fine alone and dangerous next to anything that rations activation: a step that
  // fails without reverting lets an activation succeed having done nothing, having consumed the
  // ration anyway. For `once` that leaves the drop permanently inert; for a cooldown it burns the
  // window until the next one opens. Because activation is permissionless, anyone could do that to
  // anyone, at no cost beyond gas. Refused rather than warned about.
  if (recipe.once || cooldown) {
    const index = recipe.calls.findIndex((call) => call.allowFailure)
    if (index !== -1) {
      const kind = recipe.once ? 'a "once" recipe' : 'a recipe with a cooldown'
      const spent = recipe.once ? 'the run' : 'the window'
      throw new Error(
        `step ${index + 1} sets allowFailure in ${kind}: ${spent} could be spent by anyone ` +
          `without the step taking effect. Drop allowFailure, or remove what rations the activation.`,
      )
    }
  }

  const setupData = encodeRecipe(recipe)
  return {
    recipe,
    setupData,
    address: deriveDropAddress({ deployment, owner: json.owner, setupData }),
    owner: json.owner,
    deployment,
  }
}

const ORDER_STEPS = new Set<DropStepJson['type']>([
  'presignSellAll',
  'sellBalanceViaHook',
  'presignSellAllAtOracle',
  'twapFromBalance',
  'stopLossFromBalance',
  'payment',
  'paymentViaHook',
  // Reads the same activator-named token as a payment, so the two cannot share a recipe.
  'convertViaHook',
])

/**
 * A payment recipe places exactly one order: the one paying the owner. A second payment step would
 * read the same activator-chosen token and sell a balance the first already committed, and another
 * order step would race the payment for the payer's money. Both are refused rather than warned about.
 */
function assertPaymentStandsAlone(steps: DropStepJson[]): void {
  const isPayment = (step: DropStepJson) => step.type === 'payment' || step.type === 'paymentViaHook'
  const payments = steps.filter(isPayment).length
  if (payments === 0) return
  if (payments > 1) {
    throw new Error('a recipe can hold at most one payment step')
  }
  if (steps.some((step) => !isPayment(step) && ORDER_STEPS.has(step.type))) {
    throw new Error('a payment step cannot share a recipe with another order step')
  }
}

/**
 * One recipe step into the call or calls that perform it. The switch is exhaustive over
 * `DropStepJson`, so a new step type fails to compile here until it is handled.
 */
function compileStep(step: DropStepJson, deployment: DropDeployment, owner: Address): DropCall | DropCall[] {
  switch (step.type) {
    case 'sellBalanceViaHook':
      return steps.sellBalanceViaHook(deployment, {
        sellToken: step.sellToken,
        buyToken: step.buyToken,
        receiver: step.receiver,
        limitPrice: resolveLimitPrice(step.limitPrice),
        validitySeconds: BigInt(step.validitySeconds),
        hookGasLimit: step.hookGasLimit === undefined ? undefined : BigInt(step.hookGasLimit),
        appDataTemplate: step.appDataTemplate,
        strict: step.strict,
        appData: step.appData,
        orderSalt: step.orderSalt,
      })
    case 'presignSellAll':
      return steps.presignSellAll(deployment, {
        sellToken: step.sellToken,
        buyToken: step.buyToken,
        receiver: step.receiver,
        limitPrice: resolveLimitPrice(step.limitPrice),
        validitySeconds: BigInt(step.validitySeconds),
        appData: step.appData,
        allowFailure: step.allowFailure,
      })
    case 'twapFromBalance':
      return steps.twapFromBalance(deployment, {
        sellToken: step.sellToken,
        buyToken: step.buyToken,
        receiver: step.receiver,
        parts: BigInt(step.parts),
        partDuration: BigInt(step.partDuration),
        span: step.span === undefined ? undefined : BigInt(step.span),
        limitPrice: resolveLimitPrice(step.limitPrice),
        appData: step.appData,
        orderSalt: step.orderSalt,
        allowFailure: step.allowFailure,
      })
    case 'stopLossFromBalance':
      return steps.stopLossFromBalance(deployment, {
        sellToken: step.sellToken,
        buyToken: step.buyToken,
        receiver: step.receiver,
        limitPrice: resolveLimitPrice(step.limitPrice),
        validitySeconds: BigInt(step.validitySeconds),
        trigger: {
          sellTokenPriceOracle: step.trigger.sellTokenPriceOracle,
          buyTokenPriceOracle: step.trigger.buyTokenPriceOracle,
          strike: BigInt(step.trigger.strike),
          maxTimeSinceLastOracleUpdate: BigInt(step.trigger.maxTimeSinceLastOracleUpdate),
        },
        partiallyFillable: step.partiallyFillable,
        appData: step.appData,
        orderSalt: step.orderSalt,
        allowFailure: step.allowFailure,
      })
    case 'presignSellAllAtOracle':
      return steps.presignSellAllAtOracle(deployment, {
        sellToken: step.sellToken,
        buyToken: step.buyToken,
        receiver: step.receiver,
        floorPrice: resolveLimitPrice(step.floorPrice),
        oracle: {
          sellTokenPriceOracle: step.oracle.sellTokenPriceOracle,
          buyTokenPriceOracle: step.oracle.buyTokenPriceOracle,
          maxAge: BigInt(step.oracle.maxAge),
          haircutBps: BigInt(step.oracle.haircutBps),
        },
        validitySeconds: BigInt(step.validitySeconds),
        appData: step.appData,
        allowFailure: step.allowFailure,
      })
    case 'convert':
      return steps.convert(deployment, {
        buyToken: step.buyToken,
        receiver: step.receiver ?? owner,
        owner,
        // Zero means "anyone may activate" — the contract reads it that way.
        pricer: step.pricer ?? '0x0000000000000000000000000000000000000000',
        validitySeconds: BigInt(step.validitySeconds),
        appData: step.appData,
      })
    case 'convertViaHook':
      return steps.convertViaHook(deployment, {
        buyToken: step.buyToken,
        receiver: step.receiver ?? owner,
        owner,
        pricer: step.pricer ?? '0x0000000000000000000000000000000000000000',
        validitySeconds: BigInt(step.validitySeconds),
        hookGasLimit: step.hookGasLimit === undefined ? undefined : BigInt(step.hookGasLimit),
        appDataTemplate: step.appDataTemplate,
        strict: step.strict,
        appData: step.appData,
        orderSalt: step.orderSalt,
        native: step.native,
      })
    case 'payment':
      return steps.payment(deployment, {
        buyToken: step.buyToken,
        buyAmount: BigInt(step.buyAmount),
        receiver: step.receiver ?? owner,
        validitySeconds: BigInt(step.validitySeconds),
        appData: step.appData,
      })
    case 'paymentViaHook':
      return steps.paymentViaHook(deployment, {
        buyToken: step.buyToken,
        buyAmount: BigInt(step.buyAmount),
        receiver: step.receiver ?? owner,
        validitySeconds: BigInt(step.validitySeconds),
        hookGasLimit: step.hookGasLimit === undefined ? undefined : BigInt(step.hookGasLimit),
        appDataTemplate: step.appDataTemplate,
        strict: step.strict,
        appData: step.appData,
        orderSalt: step.orderSalt,
      })
    case 'requireCallResult':
      return steps.requireCallResult(deployment, {
        target: step.target,
        callData: step.callData,
        wordIndex: step.wordIndex === undefined ? undefined : BigInt(step.wordIndex),
        comparison: step.comparison,
        threshold: BigInt(step.threshold),
      })
    case 'requireMinBalance':
      return steps.requireMinBalance(deployment, {
        token: step.token,
        minAmount: BigInt(step.minAmount),
      })
    case 'claimCooldown':
      return steps.claimCooldown(deployment, { cooldownSeconds: BigInt(step.cooldownSeconds) })
    case 'requireTimeWindow':
      return steps.requireTimeWindow(deployment, {
        notBefore: step.notBefore === undefined ? undefined : BigInt(step.notBefore),
        notAfter: step.notAfter === undefined ? undefined : BigInt(step.notAfter),
      })
    case 'wrapNative':
      return steps.wrapNative(deployment, step)
    case 'bridgeAcross':
      return steps.bridgeAcross(deployment, {
        spokePool: step.spokePool,
        inputToken: step.inputToken,
        outputToken: step.outputToken,
        destinationChainId: BigInt(step.destinationChainId),
        recipient: step.recipient,
        limitPrice: resolveLimitPrice(step.limitPrice),
        fillDeadlineSeconds: step.fillDeadlineSeconds === undefined ? undefined : BigInt(step.fillDeadlineSeconds),
      })
    case 'bridgeCctp':
      return steps.bridgeCctp(deployment, {
        tokenMessenger: step.tokenMessenger,
        usdc: step.usdc,
        destinationDomain: Number(step.destinationDomain),
        recipient: step.recipient,
        maxFeeBps: step.maxFeeBps === undefined ? undefined : BigInt(step.maxFeeBps),
        maxForwardFee: step.maxForwardFee === undefined ? undefined : BigInt(step.maxForwardFee),
        minFinalityThreshold: step.minFinalityThreshold === undefined ? undefined : Number(step.minFinalityThreshold),
      })
    case 'sweep':
      return steps.sweep(deployment, { token: step.token, to: step.to })
    case 'approveMax':
      return steps.approveMax(deployment, step)
    case 'approveBalance':
      return steps.approveBalance(deployment, step)
    case 'raw':
      return steps.raw({
        target: step.target,
        callData: step.callData,
        value: step.value === undefined ? undefined : BigInt(step.value),
        allowFailure: step.allowFailure,
        isDelegateCall: step.isDelegateCall,
      })
    default: {
      const exhaustive: never = step
      throw new Error(`unknown step type: ${JSON.stringify(exhaustive)}`)
    }
  }
}
