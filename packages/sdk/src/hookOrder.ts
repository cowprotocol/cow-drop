import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hexToString,
  keccak256,
  stringToHex,
  toBytes,
  type Address,
  type Hex,
} from 'viem'

import { knownAppDataDocument } from './appData.js'
import { decodeRecipe, deriveDropAddress } from './encoding.js'
import { cowDomainSeparator, hashCowOrder, orderUidFor, type CowOrderData } from './orderUid.js'
import { buildActivatePaymentTx, buildActivateTx } from './tx.js'
import type { DropDeployment, LimitPriceFraction } from './types.js'

/** `GPv2VaultRelayer`: what a drop approves so the settlement contract can pull the sell token. */
export const COW_VAULT_RELAYER: Address = '0xC92E8bdf79f0507f65a392b0ab4667716BFE0110'

/**
 * Gas the solver must forward to the activation hook.
 *
 * Committed into the recipe, so it is a ceiling picked once: a hook that runs out fails silently and
 * leaves the order unfillable, while a generous limit only costs what the activation really burns.
 */
export const DEFAULT_HOOK_GAS_LIMIT = 800_000n

/** Gas for a post-hook activating a bridge drop, whose first activation measured ~415k at most. */
export const DEFAULT_POST_HOOK_GAS_LIMIT = 600_000n

/** One CoW hook, as an appData document lists it. */
export interface AppDataHook {
  target: Address
  callData: Hex
  gasLimit: bigint
}

const KIND_SELL: Hex = '0xf3b277728b3fee749481eb3e0b3b48980dbbab78658fc419025cb16eee346775'
const BALANCE_ERC20: Hex = '0x5a28e9363bb942b639270062aa6bb295f434bcdfc42c97267bf003f272060dc9'

/** The JSON either side of the activation hook's calldata. The handler rebuilds the document from it. */
export interface AppDataTemplate {
  /** Must end in `0x`: the calldata is appended as bare hex. */
  prefix: string
  suffix: string
}

/** `SellBalanceHandler.Data`: what a recipe commits a whole-balance sell to. */
export interface SellBalanceData {
  sellToken: Address
  buyToken: Address
  receiver: Address
  limitPrice: LimitPriceFraction
  validitySeconds: bigint
  /** Whether every order needs its own hook to have run the recipe. Set it with a guard or a ration. */
  strict: boolean
  /** The appData of an order posted with no hook. */
  appData: Hex
  /** Empty prefix and suffix mean a fixed `appData`. */
  appDataTemplate: AppDataTemplate
}

/** `HookOrderBase.markRan`: how a strict recipe tells its handler it ran, for one sell token. */
export const MARK_RAN_ABI = [
  {
    type: 'function',
    name: 'markRan',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'sellToken', type: 'address' }],
    outputs: [],
  },
] as const

/** Hand-written like the other ComposableCoW ABIs here: composable-cow is not a submodule. */
export const COMPOSABLE_COW_CREATE_ABI = [
  {
    type: 'function',
    name: 'create',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'handler', type: 'address' },
          { name: 'salt', type: 'bytes32' },
          { name: 'staticInput', type: 'bytes' },
        ],
      },
      { name: 'dispatch', type: 'bool' },
    ],
    outputs: [],
  },
] as const

const SELL_BALANCE_DATA_PARAMS = [
  {
    type: 'tuple',
    components: [
      { name: 'sellToken', type: 'address' },
      { name: 'buyToken', type: 'address' },
      { name: 'receiver', type: 'address' },
      { name: 'limitNumerator', type: 'uint256' },
      { name: 'limitDenominator', type: 'uint256' },
      { name: 'validitySeconds', type: 'uint256' },
      { name: 'strict', type: 'bool' },
      { name: 'appData', type: 'bytes32' },
      { name: 'appDataPrefix', type: 'bytes' },
      { name: 'appDataSuffix', type: 'bytes' },
    ],
  },
] as const

const ORDER_COMPONENTS = [
  { name: 'sellToken', type: 'address' },
  { name: 'buyToken', type: 'address' },
  { name: 'receiver', type: 'address' },
  { name: 'sellAmount', type: 'uint256' },
  { name: 'buyAmount', type: 'uint256' },
  { name: 'validTo', type: 'uint32' },
  { name: 'appData', type: 'bytes32' },
  { name: 'feeAmount', type: 'uint256' },
  { name: 'kind', type: 'bytes32' },
  { name: 'partiallyFillable', type: 'bool' },
  { name: 'sellTokenBalance', type: 'bytes32' },
  { name: 'buyTokenBalance', type: 'bytes32' },
] as const

/** `(GPv2Order.Data, ComposableCoW.PayloadStruct)`: what `DropExecutor.isValidSignature` decodes. */
const SIGNATURE_PARAMS = [
  { type: 'tuple', components: ORDER_COMPONENTS },
  {
    type: 'tuple',
    components: [
      { name: 'proof', type: 'bytes32[]' },
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'handler', type: 'address' },
          { name: 'salt', type: 'bytes32' },
          { name: 'staticInput', type: 'bytes' },
        ],
      },
      { name: 'offchainInput', type: 'bytes' },
    ],
  },
] as const

/**
 * The default appData template: a document whose only content is the activation hook.
 *
 * Write your own to add a partner fee or anything else, keeping the hook's `callData` as the one
 * place the prefix ends and the suffix begins.
 */
export function hookAppDataTemplate(params: {
  deployment: Pick<DropDeployment, 'executor'>
  gasLimit?: bigint
  /** The contract the hook calls. Defaults to the executor; a payment's hook calls `PaymentSteps`. */
  target?: Address
  /** Run after the trade, e.g. `dropActivationHook` for an order paying another drop. */
  postHooks?: readonly AppDataHook[]
}): AppDataTemplate {
  const gasLimit = params.gasLimit ?? DEFAULT_HOOK_GAS_LIMIT
  const target = getAddress(params.target ?? params.deployment.executor)
  return {
    prefix: '{"appCode":"cow-drop","metadata":{"hooks":{"pre":[{"callData":"0x',
    suffix: `","gasLimit":"${gasLimit}","target":"${target}"}]${postHooksJson(params.postHooks)}}},"version":"1.1.0"}`,
  }
}

/**
 * The appData document of an order with post-hooks and no pre-hook: a hook-free follow-up order, or a
 * pre-signed one. Commit its hash as the step's `appData`, and hand the document to the keeper.
 */
export function postHookAppDataDocument(postHooks: readonly AppDataHook[]): string {
  if (postHooks.length === 0) throw new Error('no post-hooks: use COW_DROP_APP_DATA_DOCUMENT')
  return `{"appCode":"cow-drop","metadata":{"hooks":{${postHooksJson(postHooks).slice(1)}}},"version":"1.1.0"}`
}

/** `,"post":[…]`, or nothing. Keys sorted like the pre-hook's, so both read the same. */
function postHooksJson(hooks: readonly AppDataHook[] | undefined): string {
  if (!hooks || hooks.length === 0) return ''
  const entries = hooks.map(
    (hook) => `{"callData":"${hook.callData}","gasLimit":"${hook.gasLimit}","target":"${getAddress(hook.target)}"}`,
  )
  return `,"post":[${entries.join(',')}]`
}

/**
 * The appData document for one drop: the template around its own activation call.
 *
 * With `sellToken` the call is `PaymentSteps.activatePayment`, which is how a payment's hook tells
 * the drop which token to approve.
 */
export function hookAppDataDocument(
  template: AppDataTemplate,
  params: {
    deployment: Pick<DropDeployment, 'executor' | 'paymentSteps'>
    owner: Address
    setupData: Hex
    sellToken?: Address
  },
): string {
  const { sellToken } = params
  const call = sellToken ? buildActivatePaymentTx({ ...params, sellToken }) : buildActivateTx(params)
  return template.prefix + call.data.slice(2) + template.suffix
}

/** `abi.encode(SellBalanceHandler.Data)`, the handler's `staticInput`. */
export function encodeSellBalanceData(data: SellBalanceData): Hex {
  return encodeAbiParameters(SELL_BALANCE_DATA_PARAMS, [
    {
      sellToken: data.sellToken,
      buyToken: data.buyToken,
      receiver: data.receiver,
      limitNumerator: data.limitPrice.numerator,
      limitDenominator: data.limitPrice.denominator,
      validitySeconds: data.validitySeconds,
      strict: data.strict,
      appData: data.appData,
      appDataPrefix: stringToHex(data.appDataTemplate.prefix),
      appDataSuffix: stringToHex(data.appDataTemplate.suffix),
    },
  ])
}

export function decodeSellBalanceData(staticInput: Hex): SellBalanceData {
  const [raw] = decodeAbiParameters(SELL_BALANCE_DATA_PARAMS, staticInput)
  return {
    sellToken: raw.sellToken,
    buyToken: raw.buyToken,
    receiver: raw.receiver,
    limitPrice: { numerator: raw.limitNumerator, denominator: raw.limitDenominator },
    validitySeconds: raw.validitySeconds,
    strict: raw.strict,
    appData: raw.appData,
    appDataTemplate: { prefix: hexToString(raw.appDataPrefix), suffix: hexToString(raw.appDataSuffix) },
  }
}

/** A `SellBalanceHandler` registration found in a recipe. */
export interface SellBalanceRegistration {
  params: { handler: Address; salt: Hex; staticInput: Hex }
  data: SellBalanceData
}

/**
 * Every whole-balance sell a recipe registers, read back out of its committed bytes.
 *
 * From `setupData` rather than the recipe file, so whoever posts the order works from exactly what
 * the drop address commits to.
 */
export function findSellBalanceOrders(
  deployment: Pick<DropDeployment, 'composableCow' | 'sellBalanceHandler'>,
  setupData: Hex,
): SellBalanceRegistration[] {
  return registrationsOf(deployment.composableCow, deployment.sellBalanceHandler, setupData).map((params) => ({
    params,
    data: decodeSellBalanceData(params.staticInput),
  }))
}

/** Every plain `ComposableCoW.create` in a recipe that registers `handler`. */
function registrationsOf(
  composableCow: Address,
  handler: Address | undefined,
  setupData: Hex,
): SellBalanceRegistration['params'][] {
  if (!handler) return []

  const found: SellBalanceRegistration['params'][] = []
  for (const call of decodeRecipe(setupData).calls) {
    if (call.isDelegateCall || call.target.toLowerCase() !== composableCow.toLowerCase()) continue
    try {
      const { args } = decodeFunctionData({ abi: COMPOSABLE_COW_CREATE_ABI, data: call.callData })
      if (args[0].handler.toLowerCase() === handler.toLowerCase()) found.push(args[0])
    } catch {
      // Some other call to ComposableCoW.
    }
  }
  return found
}

export interface HookOrder {
  drop: Address
  order: CowOrderData
  orderUid: Hex
  /** What the drop's `isValidSignature` is handed. No owner prefix: the order book adds it. */
  signature: Hex
  /** Upload this before posting. Undefined when the appData is fixed and the document is not known. */
  appDataDocument: string | undefined
  /** The `POST /api/v1/orders` body. */
  payload: ReturnType<typeof toHookOrderPayload>
}

/**
 * The order to post for a funded drop, whether or not the drop is deployed yet.
 *
 * Built from the recipe and the balance alone. Its appData carries the activation as a pre-hook, so
 * the solver that fills it deploys the drop in the same transaction and nobody pays for an
 * activation up front.
 *
 * @param params.balance The drop's balance of the sell token. The handler accepts nothing else.
 * @param params.now     Unix seconds. `validTo` is set `clockSkewSeconds` short of the furthest the
 *                       handler allows, because the chain's clock decides and may run behind this one.
 */
export function buildHookOrder(params: {
  deployment: DropDeployment
  owner: Address
  setupData: Hex
  balance: bigint
  now: number
  /** Which registration to use when a recipe has several. Defaults to the first. */
  sellToken?: Address
  clockSkewSeconds?: number
  /** `false` for a follow-up order with no hook. See `hookNeeded`. */
  hook?: boolean
}): HookOrder {
  const { deployment, owner, setupData, balance } = params

  const registrations = findSellBalanceOrders(deployment, setupData)
  const registration = params.sellToken
    ? registrations.find((r) => r.data.sellToken.toLowerCase() === params.sellToken!.toLowerCase())
    : registrations[0]
  if (!registration) {
    throw new Error('this recipe registers no SellBalanceHandler order to post')
  }
  const { data } = registration

  if (balance <= 0n) throw new Error('nothing to sell: the drop holds none of the sell token')
  const buyAmount = (balance * data.limitPrice.numerator) / data.limitPrice.denominator
  if (buyAmount === 0n) throw new Error('the limit price rounds this balance down to a zero minimum')

  return assembleHookOrder({ ...params, registration: registration.params, terms: { ...data, buyAmount } })
}

/** `PaymentHandler.Data`: what a recipe commits an any-token payment to. */
export interface HookPaymentData {
  buyToken: Address
  /** The price: the least the receiver gets, whatever is sold. */
  buyAmount: bigint
  receiver: Address
  validitySeconds: bigint
  /** Whether every order needs its own hook to have run the recipe. */
  strict: boolean
  /** The appData of an order posted with no hook. */
  appData: Hex
  appDataTemplate: AppDataTemplate
}

const HOOK_PAYMENT_DATA_PARAMS = [
  {
    type: 'tuple',
    components: [
      { name: 'buyToken', type: 'address' },
      { name: 'buyAmount', type: 'uint256' },
      { name: 'receiver', type: 'address' },
      { name: 'validitySeconds', type: 'uint256' },
      { name: 'strict', type: 'bool' },
      { name: 'appData', type: 'bytes32' },
      { name: 'appDataPrefix', type: 'bytes' },
      { name: 'appDataSuffix', type: 'bytes' },
    ],
  },
] as const

/** `abi.encode(PaymentHandler.Data)`, the handler's `staticInput`. */
export function encodeHookPaymentData(data: HookPaymentData): Hex {
  return encodeAbiParameters(HOOK_PAYMENT_DATA_PARAMS, [
    {
      buyToken: data.buyToken,
      buyAmount: data.buyAmount,
      receiver: data.receiver,
      validitySeconds: data.validitySeconds,
      strict: data.strict,
      appData: data.appData,
      appDataPrefix: stringToHex(data.appDataTemplate.prefix),
      appDataSuffix: stringToHex(data.appDataTemplate.suffix),
    },
  ])
}

export function decodeHookPaymentData(staticInput: Hex): HookPaymentData {
  const [raw] = decodeAbiParameters(HOOK_PAYMENT_DATA_PARAMS, staticInput)
  return {
    buyToken: raw.buyToken,
    buyAmount: raw.buyAmount,
    receiver: raw.receiver,
    validitySeconds: raw.validitySeconds,
    strict: raw.strict,
    appData: raw.appData,
    appDataTemplate: { prefix: hexToString(raw.appDataPrefix), suffix: hexToString(raw.appDataSuffix) },
  }
}

/** A `PaymentHandler` registration found in a recipe. */
export interface HookPaymentRegistration {
  params: SellBalanceRegistration['params']
  data: HookPaymentData
}

/** The any-token payment a recipe registers, read back out of its committed bytes. */
export function findHookPayment(
  deployment: Pick<DropDeployment, 'composableCow' | 'paymentHandler'>,
  setupData: Hex,
): HookPaymentRegistration | undefined {
  const params = registrationsOf(deployment.composableCow, deployment.paymentHandler, setupData)[0]
  return params && { params, data: decodeHookPaymentData(params.staticInput) }
}

/**
 * The order to post for a payment drop that was paid in `sellToken`.
 *
 * The recipe names no sell token, so the caller does: the drop's whole balance of it, for at least
 * the committed `buyAmount`. Its pre-hook names the same token, which is what makes the drop approve
 * it. A payment made in `buyToken` itself has no order: activate with that token instead.
 */
export function buildHookPaymentOrder(params: {
  deployment: DropDeployment
  owner: Address
  setupData: Hex
  sellToken: Address
  balance: bigint
  now: number
  clockSkewSeconds?: number
  /** `false` for a follow-up order with no hook. See `hookNeeded`. */
  hook?: boolean
}): HookOrder {
  const registration = findHookPayment(params.deployment, params.setupData)
  if (!registration) throw new Error('this recipe registers no PaymentHandler order to post')
  const { data } = registration

  if (params.balance <= 0n) throw new Error('nothing to sell: the drop holds none of the sell token')
  if (params.sellToken.toLowerCase() === data.buyToken.toLowerCase()) {
    throw new Error('a payment already in the buy token needs no order; activate with that token to forward it')
  }

  return assembleHookOrder({
    ...params,
    registration: registration.params,
    terms: { ...data, sellToken: params.sellToken },
    hookSellToken: params.sellToken,
  })
}

/** `ConvertHandler.Data`: what a recipe commits a gasless convert to. No price: each order names one. */
export interface HookConvertData {
  buyToken: Address
  receiver: Address
  /** The recipe's owner, who may price an order in the pricer's place. */
  owner: Address
  /** Whose signature prices an order, or zero for anyone. */
  pricer: Address
  validitySeconds: bigint
  /** Whether every order needs its own hook to have run the recipe. */
  strict: boolean
  /** The appData of an order posted with no hook. */
  appData: Hex
  appDataTemplate: AppDataTemplate
}

const HOOK_CONVERT_DATA_PARAMS = [
  {
    type: 'tuple',
    components: [
      { name: 'buyToken', type: 'address' },
      { name: 'receiver', type: 'address' },
      { name: 'owner', type: 'address' },
      { name: 'pricer', type: 'address' },
      { name: 'validitySeconds', type: 'uint256' },
      { name: 'strict', type: 'bool' },
      { name: 'appData', type: 'bytes32' },
      { name: 'appDataPrefix', type: 'bytes' },
      { name: 'appDataSuffix', type: 'bytes' },
    ],
  },
] as const

/** `abi.encode(ConvertHandler.Data)`, the handler's `staticInput`. */
export function encodeHookConvertData(data: HookConvertData): Hex {
  return encodeAbiParameters(HOOK_CONVERT_DATA_PARAMS, [
    {
      buyToken: data.buyToken,
      receiver: data.receiver,
      owner: data.owner,
      pricer: data.pricer,
      validitySeconds: data.validitySeconds,
      strict: data.strict,
      appData: data.appData,
      appDataPrefix: stringToHex(data.appDataTemplate.prefix),
      appDataSuffix: stringToHex(data.appDataTemplate.suffix),
    },
  ])
}

export function decodeHookConvertData(staticInput: Hex): HookConvertData {
  const [raw] = decodeAbiParameters(HOOK_CONVERT_DATA_PARAMS, staticInput)
  return {
    buyToken: raw.buyToken,
    receiver: raw.receiver,
    owner: raw.owner,
    pricer: raw.pricer,
    validitySeconds: raw.validitySeconds,
    strict: raw.strict,
    appData: raw.appData,
    appDataTemplate: { prefix: hexToString(raw.appDataPrefix), suffix: hexToString(raw.appDataSuffix) },
  }
}

/** A `ConvertHandler` registration found in a recipe. */
export interface HookConvertRegistration {
  params: SellBalanceRegistration['params']
  data: HookConvertData
}

/** The gasless convert a recipe registers, read back out of its committed bytes. */
export function findHookConvert(
  deployment: Pick<DropDeployment, 'composableCow' | 'convertHandler'>,
  setupData: Hex,
): HookConvertRegistration | undefined {
  const params = registrationsOf(deployment.composableCow, deployment.convertHandler, setupData)[0]
  return params && { params, data: decodeHookConvertData(params.staticInput) }
}

/**
 * What a convert drop's pricer signs to vouch for one order's minimum: `ConvertHandler.priceDigest`.
 *
 * The handler's own domain, not the settlement's, and naming the drop: a signature over the bare order
 * hash would also be a CoW signature for the same order placed from the pricer's own account.
 */
export function convertPriceTypedData(params: {
  deployment: Pick<DropDeployment, 'chainId' | 'convertHandler'>
  drop: Address
  /** The order's EIP-712 hash under the settlement's domain, as `isValidSignature` receives it. */
  orderHash: Hex
}) {
  const { convertHandler } = params.deployment
  if (!convertHandler) throw new Error('this generation has no ConvertHandler')
  return {
    domain: {
      name: 'cow-drop ConvertHandler',
      version: '1',
      chainId: params.deployment.chainId,
      verifyingContract: convertHandler,
    },
    types: {
      ConvertPrice: [
        { name: 'drop', type: 'address' },
        { name: 'order', type: 'bytes32' },
      ],
    },
    primaryType: 'ConvertPrice' as const,
    message: { drop: params.drop, order: params.orderHash },
  }
}

export type ConvertPriceTypedData = ReturnType<typeof convertPriceTypedData>

/**
 * The order to post for a gasless convert drop that received `sellToken`, priced at `minBuyAmount`.
 *
 * The recipe names neither the token nor the price, so the caller does, and the recipe's pricer signs
 * the result: pass `signPrice`, which is handed the typed data to sign. Not needed when the recipe has
 * no pricer. An arrival already in the buy token has no order: activate with that token instead.
 */
export async function buildHookConvertOrder(params: {
  deployment: DropDeployment
  owner: Address
  setupData: Hex
  sellToken: Address
  balance: bigint
  minBuyAmount: bigint
  now: number
  clockSkewSeconds?: number
  /** `false` for a follow-up order with no hook. See `hookNeeded`. */
  hook?: boolean
  signPrice?: (typedData: ConvertPriceTypedData) => Promise<Hex>
}): Promise<HookOrder> {
  const registration = findHookConvert(params.deployment, params.setupData)
  if (!registration) throw new Error('this recipe registers no ConvertHandler order to post')
  const { data } = registration

  if (params.balance <= 0n) throw new Error('nothing to sell: the drop holds none of the sell token')
  if (params.minBuyAmount <= 0n) throw new Error('a convert order needs a positive minimum')
  if (params.sellToken.toLowerCase() === data.buyToken.toLowerCase()) {
    throw new Error('an arrival already in the buy token needs no order; activate with that token to forward it')
  }

  const priced = data.pricer.toLowerCase() !== ZERO_ADDRESS
  if (priced && !params.signPrice) throw new Error('this recipe names a pricer, so its orders need its signature')

  const prepared = prepareHookOrder({
    ...params,
    terms: { ...data, sellToken: params.sellToken, buyAmount: params.minBuyAmount },
    hookSellToken: params.sellToken,
  })
  const { deployment } = params
  const orderHash = hashCowOrder(prepared.order, cowDomainSeparator(deployment.chainId, deployment.settlement))
  const signature = priced
    ? await params.signPrice!(convertPriceTypedData({ deployment, drop: prepared.drop, orderHash }))
    : '0x'
  // `ConvertHandler` reads `abi.encode(recipe, priceSignature)`, and wholly empty as both empty.
  const offchainInput =
    prepared.recipeInput === '0x' && signature === '0x'
      ? '0x'
      : encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [prepared.recipeInput, signature])
  return finishHookOrder(prepared, registration.params, offchainInput)
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

/** Everything after the terms are settled: deadline, appData, signature, uid, payload. */
function assembleHookOrder(
  params: Parameters<typeof prepareHookOrder>[0] & { registration: SellBalanceRegistration['params'] },
): HookOrder {
  const prepared = prepareHookOrder(params)
  return finishHookOrder(prepared, params.registration, prepared.recipeInput)
}

interface PreparedHookOrder {
  drop: Address
  order: CowOrderData
  orderUid: Hex
  appDataDocument: string | undefined
  /** `abi.encode(owner, setupData)` for an order with the hook, `0x` for one without. */
  recipeInput: Hex
}

/** The order itself: deadline, appData and uid. Its signature is `finishHookOrder`'s. */
function prepareHookOrder(params: {
  deployment: DropDeployment
  owner: Address
  setupData: Hex
  balance: bigint
  now: number
  clockSkewSeconds?: number
  hook?: boolean
  terms: {
    sellToken: Address
    buyToken: Address
    receiver: Address
    buyAmount: bigint
    validitySeconds: bigint
    strict: boolean
    appData: Hex
    appDataTemplate: AppDataTemplate
  }
  /** Set when the hook must name the token being sold. */
  hookSellToken?: Address
}): PreparedHookOrder {
  const { deployment, owner, setupData, balance, terms } = params

  const validity = Number(terms.validitySeconds)
  const skew = Math.min(params.clockSkewSeconds ?? 60, Math.floor(validity / 2))
  const validTo = params.now + validity - skew
  if (!Number.isInteger(validTo) || validTo > 0xffffffff) throw new Error(`validTo out of range: ${validTo}`)

  // A recipe with no template has only the hook-free form. One with a template takes either, unless
  // it is strict, which is the handler's rule restated here so the refusal is ours and immediate.
  const wantsHook = params.hook ?? true
  if (!wantsHook && terms.strict && terms.appDataTemplate.prefix.length > 0) {
    throw new Error('this recipe is strict: every order needs its hook, so it has no hook-free form')
  }
  const templated = wantsHook && terms.appDataTemplate.prefix.length > 0
  const appDataDocument = templated
    ? hookAppDataDocument(terms.appDataTemplate, { deployment, owner, setupData, sellToken: params.hookSellToken })
    : knownAppDataDocument(terms.appData)
  const appData = templated ? keccak256(toBytes(appDataDocument!)) : terms.appData

  const order: CowOrderData = {
    sellToken: terms.sellToken,
    buyToken: terms.buyToken,
    receiver: terms.receiver,
    sellAmount: balance,
    buyAmount: terms.buyAmount,
    validTo,
    appData,
    feeAmount: 0n,
    kind: KIND_SELL,
    partiallyFillable: false,
    sellTokenBalance: BALANCE_ERC20,
    buyTokenBalance: BALANCE_ERC20, // gitleaks:allow (balance-kind constant, not a secret)
  }

  const drop = deriveDropAddress({ deployment, owner, setupData })
  const orderUid = orderUidFor(order, drop, cowDomainSeparator(deployment.chainId, deployment.settlement))
  const recipeInput = templated
    ? encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [owner, setupData])
    : '0x'
  return { drop, order, orderUid, appDataDocument, recipeInput }
}

/** The signature and the payload, around whatever `offchainInput` the handler reads. */
function finishHookOrder(
  prepared: PreparedHookOrder,
  registration: SellBalanceRegistration['params'],
  offchainInput: Hex,
): HookOrder {
  const { drop, order, orderUid, appDataDocument } = prepared
  const signature = encodeAbiParameters(SIGNATURE_PARAMS, [order, { proof: [], params: registration, offchainInput }])
  return { drop, order, orderUid, signature, appDataDocument, payload: toHookOrderPayload(order, drop, signature) }
}

/**
 * Whether the next order for a drop has to carry the activation hook.
 *
 * It does when the recipe is strict, and otherwise when the relayer cannot yet pull the balance:
 * either the drop is not deployed, or it has never been activated for this token. An allowance can
 * only have come from the drop itself, so a sufficient one answers both. Posting the hook when it was
 * not needed costs the solver a little gas; leaving it off when it was needed gives an order that
 * cannot settle.
 *
 * @param params.allowance The drop's allowance to `COW_VAULT_RELAYER` for the sell token.
 */
export function hookNeeded(params: { strict: boolean; allowance: bigint; balance: bigint }): boolean {
  return params.strict || params.allowance < params.balance
}

/**
 * The ERC-1271 signature for a `SellBalanceHandler` order.
 *
 * @param recipe The recipe the handler rebuilds the appData from. Omit for a fixed appData.
 */
export function encodeHookSignature(
  order: CowOrderData,
  params: SellBalanceRegistration['params'],
  recipe?: { owner: Address; setupData: Hex },
): Hex {
  const offchainInput = recipe
    ? encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [recipe.owner, recipe.setupData])
    : '0x'
  return encodeAbiParameters(SIGNATURE_PARAMS, [order, { proof: [], params, offchainInput }])
}

/** What a hook order's ERC-1271 signature carries: the registration, and the handler's offchain input. */
export function decodeHookSignature(signature: Hex): {
  params: SellBalanceRegistration['params']
  offchainInput: Hex
} {
  const [, payload] = decodeAbiParameters(SIGNATURE_PARAMS, signature)
  return { params: payload.params, offchainInput: payload.offchainInput }
}

function toHookOrderPayload(order: CowOrderData, drop: Address, signature: Hex) {
  return {
    sellToken: order.sellToken,
    buyToken: order.buyToken,
    receiver: order.receiver,
    sellAmount: order.sellAmount.toString(),
    buyAmount: order.buyAmount.toString(),
    validTo: order.validTo,
    appData: order.appData,
    feeAmount: '0',
    kind: 'sell' as const,
    partiallyFillable: false,
    sellTokenBalance: 'erc20' as const,
    buyTokenBalance: 'erc20' as const,
    signingScheme: 'eip1271' as const,
    signature,
    from: drop,
  }
}
