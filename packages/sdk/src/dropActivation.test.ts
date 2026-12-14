import { keccak256, toBytes, type Address } from 'viem'
import { describe, expect, it } from 'vitest'

import { dropActivationHook, hookActivationBlocker } from './dropActivation.js'
import { compileRecipe, type DropRecipeJson } from './recipe.js'
import {
  activateOnArrival,
  bridgeOnArrival,
  convertOnArrival,
  paymentRequest,
  stopLossOnArrival,
  swapIntoDrop,
} from './templates.js'
import { buildActivatePaymentTx, buildActivateTx } from './tx.js'

const OWNER: Address = '0x1111111111111111111111111111111111111111'
const USDC: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const WETH: Address = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'
const FEED: Address = '0x2222222222222222222222222222222222222222'

const bridge = bridgeOnArrival({
  chainId: 42161,
  owner: OWNER,
  route: { protocol: 'cctp', destinationChainId: 8453, recipient: OWNER },
})

type Trade = Extract<DropRecipeJson['steps'][number], { type: 'sellBalanceViaHook' }>

describe('swapIntoDrop', () => {
  it('moves a token into a bridge drop with no swap, and activates it after the trade', () => {
    const { recipe, appDataDocuments } = swapIntoDrop({
      chainId: 42161,
      owner: OWNER,
      sellToken: USDC,
      buyToken: USDC,
      receiver: bridge,
      limitPrice: { price: '0.99', sellDecimals: 6, buyDecimals: 6 },
      activation: 'hook',
    })
    const trade = recipe.steps.at(-1) as Trade
    const target = compileRecipe(bridge)
    expect(() => compileRecipe(recipe)).not.toThrow()

    expect(trade.type).toBe('sellBalanceViaHook')
    expect([trade.sellToken, trade.buyToken]).toEqual([USDC, USDC])
    expect(trade.receiver).toBe(target.address)
    expect(trade.appData).toBe(keccak256(toBytes(appDataDocuments[0]!)))

    const activate = buildActivateTx({ deployment: target.deployment, owner: OWNER, setupData: target.setupData })
    const [hook] = JSON.parse(appDataDocuments[0]!).metadata.hooks.post
    expect([hook.target, hook.callData]).toEqual([activate.to, activate.data])
  })

  it('activates another drop on arrival, keeping the share the fee cap leaves', () => {
    const { recipe } = activateOnArrival({
      chainId: 42161,
      owner: OWNER,
      receiver: bridge,
      token: USDC,
      maxFeeBps: 50,
      postHookGasLimit: 900_000n,
    })
    const trade = recipe.steps.at(-1) as Trade
    expect(trade.limitPrice).toEqual({ price: '0.995', sellDecimals: 0, buyDecimals: 0 })
    expect([trade.sellToken, trade.buyToken, trade.receiver]).toEqual([USDC, USDC, compileRecipe(bridge).address])
    expect(JSON.parse(trade.appDataTemplate!.prefix + trade.appDataTemplate!.suffix).metadata.hooks.post[0].gasLimit).toBe(
      '900000',
    )
    expect(() => compileRecipe(recipe)).not.toThrow()
    expect(() => activateOnArrival({ chainId: 42161, owner: OWNER, receiver: bridge, token: USDC, maxFeeBps: 0 })).toThrow(
      /maxFeeBps/,
    )
  })

  it('tells a payment drop which token paid it', () => {
    const payment = paymentRequest({ chainId: 42161, owner: OWNER, buyToken: USDC, buyAmount: 5_000_000n })
    const target = compileRecipe(payment)
    const hook = dropActivationHook({ receiver: payment, paidIn: WETH })
    const call = buildActivatePaymentTx({
      deployment: target.deployment,
      owner: OWNER,
      setupData: target.setupData,
      sellToken: WETH,
    })
    expect([hook.target, hook.callData]).toEqual([call.to, call.data])
  })

  it('refuses a drop a hook cannot activate on every fill, or one on another chain', () => {
    const once = stopLossOnArrival({
      chainId: 42161,
      owner: OWNER,
      sellToken: WETH,
      buyToken: USDC,
      limitPrice: { price: '2000', sellDecimals: 18, buyDecimals: 6 },
      validitySeconds: 3600,
      sellTokenPriceOracle: FEED,
      buyTokenPriceOracle: FEED,
      strike: 1n,
    })
    const convert = convertOnArrival({ chainId: 42161, owner: OWNER, buyToken: USDC })
    expect(hookActivationBlocker(bridge)).toBeNull()
    expect(hookActivationBlocker(once)).toMatch(/runs once/)
    expect(hookActivationBlocker(convert)).toMatch(/priced/)
    expect(() => dropActivationHook({ receiver: convert, paidIn: USDC })).toThrow(/cannot activate/)

    expect(() =>
      swapIntoDrop({
        chainId: 8453,
        owner: OWNER,
        sellToken: WETH,
        buyToken: USDC,
        receiver: bridge,
        limitPrice: { price: '2000', sellDecimals: 18, buyDecimals: 6 },
      }),
    ).toThrow(/own chain/)
  })
})
