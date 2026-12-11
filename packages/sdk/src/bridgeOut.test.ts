import { decodeFunctionData, keccak256, toBytes, type Address } from 'viem'
import { describe, expect, it } from 'vitest'

import { ACROSS_SPOKE_POOLS } from './across.js'
import { CCTP_CHAINS, CCTP_TOKEN_MESSENGER } from './cctp.js'
import { describeRecipe } from './describe.js'
import { BRIDGE_STEPS_ABI } from './generated/artifacts.js'
import { buildHookOrder, hookAppDataTemplate, postHookAppDataDocument } from './hookOrder.js'
import { compileRecipe, type DropRecipeJson } from './recipe.js'
import { bridgeOnArrival, swapThenBridge, type BridgeRoute } from './templates.js'
import { buildActivateTx } from './tx.js'

const OWNER: Address = '0x1111111111111111111111111111111111111111'
const RECIPIENT: Address = '0x4444444444444444444444444444444444444444'
const USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const WETH: Address = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'
const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

const ACROSS: BridgeRoute = {
  protocol: 'across',
  inputToken: USDC,
  outputToken: BASE_USDC,
  destinationChainId: 8453,
  recipient: RECIPIENT,
  limitPrice: { price: '0.995', sellDecimals: 6, buyDecimals: 6 },
}

type Step = DropRecipeJson['steps'][number]

function recipeOf(step: Record<string, unknown>): DropRecipeJson {
  return { version: 1, generation: 2, label: 'bridge', chainId: 42161, owner: OWNER, steps: [step as Step] }
}

function acrossRecipe(overrides: Record<string, unknown> = {}): DropRecipeJson {
  return recipeOf({
    type: 'bridgeAcross',
    spokePool: ACROSS_SPOKE_POOLS[42161]!,
    inputToken: USDC,
    outputToken: BASE_USDC,
    destinationChainId: 8453,
    recipient: RECIPIENT,
    limitPrice: { numerator: '995', denominator: '1000' },
    ...overrides,
  })
}

describe('bridgeAcross', () => {
  it('compiles to a delegatecall into BridgeSteps, with the deadline defaulting to six hours', () => {
    const compiled = compileRecipe(acrossRecipe())
    const call = compiled.recipe.calls[0]!

    expect(call.target).toBe(compiled.deployment.bridgeSteps)
    expect(call.isDelegateCall).toBe(true)
    const decoded = decodeFunctionData({ abi: BRIDGE_STEPS_ABI, data: call.callData })
    expect(decoded.functionName).toBe('bridgeAcross')
    expect(decoded.args).toEqual([ACROSS_SPOKE_POOLS[42161], USDC, BASE_USDC, 8453n, RECIPIENT, 995n, 1000n, 21_600])
  })

  it('refuses its own chain, a deadline Across would refuse, and no recipient', () => {
    expect(() => compileRecipe(acrossRecipe({ destinationChainId: 42161 }))).toThrow(/other than/)
    expect(() => compileRecipe(acrossRecipe({ fillDeadlineSeconds: 21_601 }))).toThrow(/fillDeadlineSeconds/)
    expect(() => compileRecipe(acrossRecipe({ recipient: '0x0000000000000000000000000000000000000000' }))).toThrow(
      /recipient/,
    )
  })

  it('is named when described', () => {
    const compiled = compileRecipe(acrossRecipe())
    const [step] = describeRecipe(compiled.setupData, compiled.deployment).steps
    expect(step!.known?.contract).toBe('BridgeSteps')
    expect(step!.known?.functionName).toBe('bridgeAcross')
    expect(step!.warnings).toEqual([])
  })
})

describe('bridgeCctp', () => {
  it('takes the domain and USDC from the route, at standard finality by default', () => {
    const json = bridgeOnArrival({
      chainId: 42161,
      owner: OWNER,
      route: { protocol: 'cctp', destinationChainId: 8453, recipient: RECIPIENT },
    })
    const decoded = decodeFunctionData({ abi: BRIDGE_STEPS_ABI, data: compileRecipe(json).recipe.calls[0]!.callData })
    expect(decoded.functionName).toBe('bridgeCctp')
    expect(decoded.args).toEqual([CCTP_TOKEN_MESSENGER, CCTP_CHAINS[42161]!.usdc, 6, RECIPIENT, 0n, 0n, 2000])
  })

  it('pays Circle to forward the mint when given a forwarding fee', () => {
    const json = bridgeOnArrival({
      chainId: 42161,
      owner: OWNER,
      route: { protocol: 'cctp', destinationChainId: 8453, recipient: RECIPIENT, maxForwardFee: 100_000n },
    })
    const decoded = decodeFunctionData({ abi: BRIDGE_STEPS_ABI, data: compileRecipe(json).recipe.calls[0]!.callData })
    expect(decoded.args.slice(4)).toEqual([0n, 100_000n, 2000])
  })

  it('takes a fast transfer with its fee cap', () => {
    const json = bridgeOnArrival({
      chainId: 1,
      owner: OWNER,
      route: { protocol: 'cctp', destinationChainId: 8453, recipient: RECIPIENT, fast: true, maxFeeBps: 2 },
    })
    const decoded = decodeFunctionData({ abi: BRIDGE_STEPS_ABI, data: compileRecipe(json).recipe.calls[0]!.callData })
    expect(decoded.args.slice(4)).toEqual([2n, 0n, 1000])
  })

  it('refuses a fast transfer without a fee cap, and a fee cap on a standard one', () => {
    const route = { protocol: 'cctp', destinationChainId: 8453, recipient: RECIPIENT } as const
    const fast = bridgeOnArrival({ chainId: 1, owner: OWNER, route: { ...route, fast: true } })
    expect(() => compileRecipe(fast)).toThrow(/fast transfer needs maxFeeBps/)
    const standard = bridgeOnArrival({ chainId: 1, owner: OWNER, route: { ...route, maxFeeBps: 2 } })
    expect(() => compileRecipe(standard)).toThrow(/only pays for a fast transfer/)
  })

  it('refuses a 100% fee cap, a negative forwarding fee and an unknown finality', () => {
    const cctp = (overrides: Record<string, unknown>) =>
      recipeOf({
        type: 'bridgeCctp',
        tokenMessenger: CCTP_TOKEN_MESSENGER,
        usdc: USDC,
        destinationDomain: 6,
        recipient: RECIPIENT,
        ...overrides,
      })
    expect(() => compileRecipe(cctp({ maxFeeBps: 10_000, minFinalityThreshold: 1000 }))).toThrow(/below 10000/)
    expect(() => compileRecipe(cctp({ maxForwardFee: '-1' }))).toThrow(/maxForwardFee/)
    expect(() => compileRecipe(cctp({ minFinalityThreshold: 1500 }))).toThrow(/minFinalityThreshold/)
  })
})

describe('post-hooks', () => {
  const deployment = compileRecipe(acrossRecipe()).deployment
  const hook = { target: deployment.executor, callData: '0xabcdef' as const, gasLimit: 600_000n }

  it('follow the pre-hook in the template, and stand alone in the hook-free document', () => {
    const template = hookAppDataTemplate({ deployment, postHooks: [hook] })
    const document = JSON.parse(template.prefix + '1234' + template.suffix)
    expect(document.metadata.hooks.pre[0].callData).toBe('0x1234')
    expect(document.metadata.hooks.post).toEqual([
      { callData: '0xabcdef', gasLimit: '600000', target: deployment.executor },
    ])

    const hookFree = JSON.parse(postHookAppDataDocument([hook]))
    expect(hookFree.metadata.hooks).toEqual({ post: document.metadata.hooks.post })
  })

  it('leave a template without any unchanged', () => {
    expect(hookAppDataTemplate({ deployment, postHooks: [] })).toEqual(hookAppDataTemplate({ deployment }))
  })
})

describe('swapThenBridge', () => {
  const params = {
    chainId: 42161,
    owner: OWNER,
    sellToken: WETH,
    limitPrice: { price: '2000', sellDecimals: 18, buyDecimals: 6 },
    route: ACROSS,
  }

  it('pays the bridge drop and activates it from every order’s post-hook', () => {
    const { swap, bridge, appDataDocuments } = swapThenBridge({ ...params, activation: 'hook' })
    const bridgeDrop = compileRecipe(bridge)
    const swapDrop = compileRecipe(swap!)
    const step = swap!.steps.at(-1) as Extract<Step, { type: 'sellBalanceViaHook' }>

    expect(step.receiver).toBe(bridgeDrop.address)
    expect(step.buyToken).toBe(USDC)

    const activation = buildActivateTx({ deployment: bridgeDrop.deployment, owner: OWNER, setupData: bridgeDrop.setupData })
    const order = (hook: boolean) =>
      buildHookOrder({
        deployment: swapDrop.deployment,
        owner: OWNER,
        setupData: swapDrop.setupData,
        balance: 10n ** 18n,
        now: 1_800_000_000,
        hook,
      })
    expect(JSON.parse(order(true).appDataDocument!).metadata.hooks.post[0].callData).toBe(activation.data)

    // A follow-up with no pre-hook still bridges, under the document handed to the keeper.
    expect(appDataDocuments).toHaveLength(1)
    expect(order(false).order.appData).toBe(keccak256(toBytes(appDataDocuments[0]!)))
    expect(JSON.parse(appDataDocuments[0]!).metadata.hooks.post[0].callData).toBe(activation.data)
  })

  it('commits the post-hook document as a pre-signed order’s appData', () => {
    const { swap, appDataDocuments } = swapThenBridge(params)
    const step = swap!.steps.at(-1) as Extract<Step, { type: 'presignSellAll' }>
    expect(step.type).toBe('presignSellAll')
    expect(step.appData).toBe(keccak256(toBytes(appDataDocuments[0]!)))
  })

  it('only bridges when the sell token is already the bridged one', () => {
    const result = swapThenBridge({ ...params, sellToken: USDC, minAmount: 50_000_000n })
    expect(result.swap).toBeUndefined()
    expect(result.appDataDocuments).toEqual([])
    expect(result.bridge.steps[0]).toEqual({ type: 'requireMinBalance', token: USDC, minAmount: '50000000' })
  })

  it('gives an only-bridging drop the name and time guards, and leaves them to the swap otherwise', () => {
    const guards = { label: 'to base', notAfter: 1_900_000_000n }
    const only = swapThenBridge({ ...params, ...guards, sellToken: USDC }).bridge
    expect(only.label).toBe('to base')
    expect(only.steps[0]).toEqual({ type: 'requireTimeWindow', notBefore: undefined, notAfter: '1900000000' })

    const both = swapThenBridge({ ...params, ...guards })
    expect(both.swap!.label).toBe('to base')
    expect(both.swap!.steps[0]!.type).toBe('requireTimeWindow')
    expect(both.bridge.label).not.toBe('to base')
    expect(both.bridge.steps.some((step) => step.type === 'requireTimeWindow')).toBe(false)
  })
})
