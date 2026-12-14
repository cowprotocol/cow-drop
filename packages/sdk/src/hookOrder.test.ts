import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  keccak256,
  recoverTypedDataAddress,
  toBytes,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'

import { describeRecipe, hasWarnings } from './describe.js'
import { HOOK_PAYMENT_STEPS_ABI, TOKEN_STEPS_ABI } from './generated/artifacts.js'
import { getDeployment } from './generated/deployments.js'
import {
  COW_VAULT_RELAYER,
  buildHookConvertOrder,
  buildHookOrder,
  buildHookPaymentOrder,
  convertPriceTypedData,
  decodeHookSignature,
  encodeHookConvertData,
  findHookConvert,
  encodeHookPaymentData,
  findHookPayment,
  decodeSellBalanceData,
  hookNeeded,
  encodeHookSignature,
  encodeSellBalanceData,
  findSellBalanceOrders,
  MARK_RAN_ABI,
  hookAppDataDocument,
  type SellBalanceData,
} from './hookOrder.js'
import { cowDomainSeparator, orderUidFor } from './orderUid.js'
import { COW_DROP_APP_DATA, COW_DROP_APP_DATA_DOCUMENT } from './appData.js'
import { compileRecipe, type DropStepJson } from './recipe.js'
import { convertIntoDrop, convertOnArrival, paymentRequest, swapOnArrival } from './templates.js'
import { buildActivatePaymentTx, buildActivateTx } from './tx.js'
import { dropActivationHook } from './dropActivation.js'

interface HookFixture {
  name: string
  executor: Address
  owner: Address
  setupData: Hex
  drop: Address
  appDataPrefix: string
  appDataSuffix: string
  staticInput: Hex
  offchainInput: Hex
  timestamp: number
  balance: string
  order: Record<string, string | number | boolean>
}

const here = dirname(fileURLToPath(import.meta.url))
const fixtures: {
  hookOrders: HookFixture[]
  hookPayments: (HookFixture & { hookTarget: Address })[]
  hookConverts: (HookFixture & {
    hookTarget: Address
    handler: Address
    chainId: number
    pricer: Address
    orderHash: Hex
    priceDigest: Hex
    priceSignature: Hex
  })[]
} = JSON.parse(
  readFileSync(resolve(here, '../../../contracts/deployments/derivation-fixtures.json'), 'utf8'),
)

const OWNER: Address = '0x1111111111111111111111111111111111111111'
const WXDAI: Address = '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d'
const COW: Address = '0x177127622c4A00F3d409B75571e12cB3c8973d3c'
const NOW = 1_800_000_000

/** The inputs `Fixtures.s.sol` feeds the handler, restated here so the encoding is what is compared. */
function fixtureData(fixture: HookFixture): SellBalanceData {
  const templated = fixture.appDataPrefix.length > 0
  return {
    sellToken: getAddress('0x0000000000000000000000000000000000005e11'),
    buyToken: getAddress('0x000000000000000000000000000000000000b111'),
    receiver: getAddress('0x000000000000000000000000000000000000beef'),
    limitPrice: { numerator: 95n, denominator: 100n },
    validitySeconds: 1800n,
    strict: false,
    appData: keccak256(toBytes('appData')),
    appDataTemplate: { prefix: fixture.appDataPrefix, suffix: fixture.appDataSuffix },
  }
}

/**
 * An order posted before activation is built here and checked by `SellBalanceHandler`. The fixtures
 * come from the compiled handler, so a drift in any of the three encodings fails here rather than as
 * an order the drop refuses to sign.
 */
describe('hook orders match the contract', () => {
  for (const fixture of fixtures.hookOrders) {
    describe(fixture.name, () => {
      const data = fixtureData(fixture)

      it('encodes the static input the handler decodes', () => {
        expect(encodeSellBalanceData(data)).toBe(fixture.staticInput)
        expect(decodeSellBalanceData(fixture.staticInput)).toEqual(data)
      })

      it('carries the recipe as the offchain input the handler decodes', () => {
        const signature = encodeHookSignature(
          {
            sellToken: data.sellToken,
            buyToken: data.buyToken,
            receiver: data.receiver,
            sellAmount: BigInt(fixture.balance),
            buyAmount: BigInt(fixture.order.buyAmount as string),
            validTo: Number(fixture.order.validTo),
            appData: fixture.order.appData as Hex,
            feeAmount: 0n,
            kind: fixture.order.kind as Hex,
            partiallyFillable: false,
            sellTokenBalance: fixture.order.sellTokenBalance as Hex,
            buyTokenBalance: fixture.order.buyTokenBalance as Hex,
          },
          { handler: OWNER, salt: `0x${'00'.repeat(32)}`, staticInput: fixture.staticInput },
          { owner: fixture.owner, setupData: fixture.setupData },
        )
        expect(signature).toContain(fixture.offchainInput.slice(2))
      })

      if (fixture.appDataPrefix.length > 0) {
        it('builds the document the handler hashes', () => {
          const document = hookAppDataDocument(data.appDataTemplate, {
            deployment: { executor: fixture.executor },
            owner: fixture.owner,
            setupData: fixture.setupData,
          })
          expect(keccak256(toBytes(document))).toBe(fixture.order.appData)
        })
      }

      it('prices the balance the way the handler does', () => {
        expect((BigInt(fixture.balance) * 95n) / 100n).toBe(BigInt(fixture.order.buyAmount as string))
      })
    })
  }
})

const swapParams = {
  chainId: 100,
  owner: OWNER,
  sellToken: WXDAI,
  buyToken: COW,
  limitPrice: { numerator: '95', denominator: '100' },
  activation: 'hook',
} as const

describe('sellBalanceViaHook', () => {
  const json = swapOnArrival(swapParams)
  const compiled = compileRecipe(json)
  const { deployment } = compiled

  it('compiles to an approval as the drop and a plain registration', () => {
    const [approve, register] = compiled.recipe.calls

    expect(approve!.target).toBe(deployment.tokenSteps)
    expect(approve!.isDelegateCall).toBe(true)
    expect(decodeFunctionData({ abi: TOKEN_STEPS_ABI, data: approve!.callData }).args).toEqual([
      WXDAI,
      COW_VAULT_RELAYER,
    ])

    expect(register!.target).toBe(deployment.composableCow)
    expect(register!.isDelegateCall).toBe(false)

    // No guard, so not strict: nothing to mark, and a later order may go out with no hook.
    expect(compiled.recipe.calls).toHaveLength(2)

    const [found] = findSellBalanceOrders(deployment, compiled.setupData)
    expect(found!.params.handler).toBe(deployment.sellBalanceHandler)
    expect(found!.data.receiver).toBe(OWNER)
    expect(found!.data.validitySeconds).toBe(1800n)
    expect(found!.data.strict).toBe(false)
    expect(found!.data.appData).toBe(COW_DROP_APP_DATA)
  })

  it('is strict when the recipe has a guard, and then ends by marking the run for its token', () => {
    const guarded = compileRecipe({ ...json, steps: [...swapOnArrival({ ...swapParams, minAmount: 1n }).steps] })
    const mark = guarded.recipe.calls.at(-1)!

    expect(findSellBalanceOrders(guarded.deployment, guarded.setupData)[0]!.data.strict).toBe(true)
    // A plain call, and last: the handler keys the mark by who called it.
    expect(mark).toMatchObject({ target: deployment.sellBalanceHandler, isDelegateCall: false, allowFailure: false })
    expect(decodeFunctionData({ abi: MARK_RAN_ABI, data: mark.callData }).args).toEqual([WXDAI])
    expect(hasWarnings(describeRecipe(guarded.setupData, guarded.deployment))).toBe(false)
  })

  it('refuses a guard next to a step that is not strict, since it would only gate the first activation', () => {
    const [guard] = swapOnArrival({ ...swapParams, minAmount: 1n }).steps
    expect(() => compileRecipe({ ...json, steps: [guard!, ...json.steps] })).toThrow(/not strict/)
    expect(() => compileRecipe({ ...json, once: true })).toThrow(/not strict/)
  })

  it('reads as a recipe with nothing to warn about', () => {
    const described = describeRecipe(compiled.setupData, deployment)
    expect(described.steps.map((step) => step.known?.contract)).toEqual(['TokenSteps', 'ComposableCoW'])
    expect(hasWarnings(described)).toBe(false)
  })

  it('is refused on a generation without the handler', () => {
    expect(() => compileRecipe({ ...json, generation: 1 })).toThrow(/SellBalanceHandler/)
  })

  it('is refused together with an oracle limit', () => {
    expect(() =>
      swapOnArrival({
        chainId: 100,
        owner: OWNER,
        sellToken: WXDAI,
        buyToken: COW,
        limitPrice: { numerator: '95', denominator: '100' },
        activation: 'hook',
        oracle: { sellTokenPriceOracle: OWNER, buyTokenPriceOracle: OWNER },
      }),
    ).toThrow(/oracle/)
  })
})

describe('buildHookOrder', () => {
  const compiled = compileRecipe(
    swapOnArrival({
      chainId: 100,
      owner: OWNER,
      sellToken: WXDAI,
      buyToken: COW,
      limitPrice: { numerator: '95', denominator: '100' },
      activation: 'hook',
    }),
  )
  const { deployment, setupData } = compiled
  const built = buildHookOrder({ deployment, owner: OWNER, setupData, balance: 10n ** 19n, now: NOW })

  it('sells the whole balance at the committed limit, from the drop', () => {
    expect(built.drop).toBe(compiled.address)
    expect(built.payload).toMatchObject({
      sellToken: WXDAI,
      buyToken: COW,
      receiver: OWNER,
      sellAmount: (10n ** 19n).toString(),
      buyAmount: ((10n ** 19n * 95n) / 100n).toString(),
      feeAmount: '0',
      kind: 'sell',
      partiallyFillable: false,
      signingScheme: 'eip1271',
      from: compiled.address,
    })
  })

  it('stops short of the furthest deadline the handler allows', () => {
    expect(built.order.validTo).toBe(NOW + 1800 - 60)
  })

  it('carries the activation as the only pre-hook of its appData', () => {
    const document = JSON.parse(built.appDataDocument!)
    expect(document.metadata.hooks.pre).toEqual([
      {
        callData: buildActivateTx({ deployment, owner: OWNER, setupData }).data,
        gasLimit: '800000',
        target: deployment.executor,
      },
    ])
    expect(built.order.appData).toBe(keccak256(toBytes(built.appDataDocument!)))
  })

  it('computes the uid the settlement contract will key the fill by', () => {
    expect(built.orderUid).toBe(
      orderUidFor(built.order, compiled.address, cowDomainSeparator(100, deployment.settlement)),
    )
  })

  it('signs with the recipe, so the handler can rebuild the appData', () => {
    const offchainInput = encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [OWNER, setupData])
    expect(built.signature).toContain(offchainInput.slice(2))
  })

  it('builds the follow-up order with no hook and no recipe in its signature', () => {
    const followUp = buildHookOrder({ deployment, owner: OWNER, setupData, balance: 10n ** 19n, now: NOW, hook: false })

    expect(followUp.order.appData).toBe(COW_DROP_APP_DATA)
    expect(followUp.appDataDocument).toBe(COW_DROP_APP_DATA_DOCUMENT)
    expect(followUp.signature.length).toBeLessThan(built.signature.length)
    expect(followUp.signature).not.toContain(setupData.slice(2))
    // Same order otherwise, so a different uid only because of the appData.
    expect({ ...followUp.order, appData: built.order.appData }).toEqual(built.order)
  })

  it('refuses a hook-free order for a strict recipe', () => {
    const guarded = compileRecipe(swapOnArrival({ ...swapParams, minAmount: 1n }))
    expect(() =>
      buildHookOrder({
        deployment,
        owner: OWNER,
        setupData: guarded.setupData,
        balance: 10n ** 19n,
        now: NOW,
        hook: false,
      }),
    ).toThrow(/strict/)
  })

  it('needs the hook until the relayer can pull the balance, and always when strict', () => {
    expect(hookNeeded({ strict: false, allowance: 0n, balance: 5n })).toBe(true)
    expect(hookNeeded({ strict: false, allowance: 4n, balance: 5n })).toBe(true)
    expect(hookNeeded({ strict: false, allowance: 5n, balance: 5n })).toBe(false)
    expect(hookNeeded({ strict: true, allowance: 2n ** 256n - 1n, balance: 5n })).toBe(true)
  })

  it('refuses an empty drop and a recipe with nothing to post', () => {
    expect(() => buildHookOrder({ deployment, owner: OWNER, setupData, balance: 0n, now: NOW })).toThrow(
      /nothing to sell/,
    )

    const presigned = compileRecipe(
      swapOnArrival({
        chainId: 100,
        owner: OWNER,
        sellToken: WXDAI,
        buyToken: COW,
        limitPrice: { numerator: '95', denominator: '100' },
      }),
    )
    expect(() =>
      buildHookOrder({ deployment, owner: OWNER, setupData: presigned.setupData, balance: 1n, now: NOW }),
    ).toThrow(/no SellBalanceHandler order/)
  })

  it('uses the latest generation, which is the one with the handler', () => {
    expect(getDeployment(100).sellBalanceHandler).toBe(deployment.sellBalanceHandler)
  })
})

/** The any-token handler: same three encodings, with the sell token inside the hook as well. */
describe('hook payments match the contract', () => {
  for (const fixture of fixtures.hookPayments) {
    const template = { prefix: fixture.appDataPrefix, suffix: fixture.appDataSuffix }

    it(`${fixture.name}: encodes the static input the handler decodes`, () => {
      expect(
        encodeHookPaymentData({
          buyToken: getAddress('0x000000000000000000000000000000000000b111'),
          buyAmount: 100n * 10n ** 18n,
          receiver: getAddress('0x000000000000000000000000000000000000beef'),
          validitySeconds: 1800n,
          strict: false,
          appData: keccak256(toBytes('appData')),
          appDataTemplate: template,
        }),
      ).toBe(fixture.staticInput)
    })

    it(`${fixture.name}: builds the document the handler accepted`, () => {
      const document = hookAppDataDocument(template, {
        deployment: { executor: fixture.executor, paymentSteps: fixture.hookTarget },
        owner: fixture.owner,
        setupData: fixture.setupData,
        sellToken: getAddress(fixture.order.sellToken as string),
      })
      expect(keccak256(toBytes(document))).toBe(fixture.order.appData)
    })
  }
})

describe('paymentViaHook', () => {
  const compiled = compileRecipe(
    paymentRequest({ chainId: 100, owner: OWNER, buyToken: COW, buyAmount: 100n * 10n ** 18n, activation: 'hook' }),
  )
  const { deployment, setupData } = compiled

  it('compiles to an approval step and a plain registration, naming no sell token', () => {
    const [approve, register] = compiled.recipe.calls
    expect(compiled.recipe.calls).toHaveLength(2)
    expect(approve!.target).toBe(deployment.hookPaymentSteps)
    expect(approve!.isDelegateCall).toBe(true)
    expect(register!.target).toBe(deployment.composableCow)

    const found = findHookPayment(deployment, setupData)!
    expect(found.params.handler).toBe(deployment.paymentHandler)
    expect(found.data).toMatchObject({ buyToken: COW, buyAmount: 100n * 10n ** 18n, receiver: OWNER })
    expect(setupData.toLowerCase()).not.toContain(WXDAI.slice(2).toLowerCase())
  })

  it('reads as a recipe with nothing to warn about', () => {
    const described = describeRecipe(setupData, deployment)
    expect(described.steps.map((step) => step.known?.contract)).toEqual(['HookPaymentSteps', 'ComposableCoW'])
    expect(hasWarnings(described)).toBe(false)
  })

  it('builds an order in whichever token paid, with a hook that names it', () => {
    const built = buildHookPaymentOrder({
      deployment,
      owner: OWNER,
      setupData,
      sellToken: WXDAI,
      balance: 10n ** 21n,
      now: NOW,
    })

    expect(built.payload).toMatchObject({
      sellToken: WXDAI,
      buyToken: COW,
      receiver: OWNER,
      sellAmount: (10n ** 21n).toString(),
      buyAmount: (100n * 10n ** 18n).toString(),
      signingScheme: 'eip1271',
      from: compiled.address,
    })
    expect(JSON.parse(built.appDataDocument!).metadata.hooks.pre).toEqual([
      {
        callData: buildActivatePaymentTx({ deployment, owner: OWNER, setupData, sellToken: WXDAI }).data,
        gasLimit: '800000',
        target: deployment.paymentSteps,
      },
    ])
  })

  it('hands the handler to the approval step when strict, so the step marks the token it approved', () => {
    const windowed = compileRecipe(
      paymentRequest({
        chainId: 100,
        owner: OWNER,
        buyToken: COW,
        buyAmount: 100n * 10n ** 18n,
        activation: 'hook',
        notAfter: 2_000_000_000n,
      }),
    )
    const approve = windowed.recipe.calls.find((call) => call.target === deployment.hookPaymentSteps)!

    expect(findHookPayment(deployment, windowed.setupData)!.data.strict).toBe(true)
    expect(decodeFunctionData({ abi: HOOK_PAYMENT_STEPS_ABI, data: approve.callData }).args![2]).toBe(
      deployment.paymentHandler,
    )
  })

  it('builds the follow-up order in a token with no hook', () => {
    const followUp = buildHookPaymentOrder({
      deployment,
      owner: OWNER,
      setupData,
      sellToken: WXDAI,
      balance: 10n ** 21n,
      now: NOW,
      hook: false,
    })
    expect(followUp.order.appData).toBe(COW_DROP_APP_DATA)
    expect(followUp.payload.sellToken).toBe(WXDAI)
  })

  it('refuses an order for a payment already in the buy token', () => {
    expect(() =>
      buildHookPaymentOrder({ deployment, owner: OWNER, setupData, sellToken: COW, balance: 1n, now: NOW }),
    ).toThrow(/needs no order/)
  })

  it('cannot share a recipe with another order step', () => {
    const json = paymentRequest({ chainId: 100, owner: OWNER, buyToken: COW, buyAmount: 1n, activation: 'hook' })
    expect(() =>
      compileRecipe({
        ...json,
        steps: [
          ...json.steps,
          {
            type: 'sellBalanceViaHook',
            sellToken: WXDAI,
            buyToken: COW,
            limitPrice: { numerator: '1', denominator: '1' },
            validitySeconds: 1800,
          },
        ],
      }),
    ).toThrow(/cannot share a recipe/)
  })
})

/** The key `Fixtures.s.sol` signs with, from the same seed. A fixture's, never a real one. */
const FIXTURE_PRICER = privateKeyToAccount(keccak256(toBytes('cow-drop fixture pricer')))

describe('hook converts match the contract', () => {
  for (const fixture of fixtures.hookConverts) {
    const template = { prefix: fixture.appDataPrefix, suffix: fixture.appDataSuffix }
    const deployment = { chainId: fixture.chainId, convertHandler: fixture.handler }

    it(`${fixture.name}: encodes the static input the handler decodes`, () => {
      expect(FIXTURE_PRICER.address).toBe(fixture.pricer)
      expect(
        encodeHookConvertData({
          buyToken: getAddress('0x000000000000000000000000000000000000b111'),
          receiver: getAddress('0x000000000000000000000000000000000000beef'),
          owner: fixture.owner,
          pricer: fixture.pricer,
          validitySeconds: 1800n,
          strict: false,
          appData: keccak256(toBytes('appData')),
          appDataTemplate: template,
        }),
      ).toBe(fixture.staticInput)
    })

    it(`${fixture.name}: asks the pricer to sign the digest the handler checks`, async () => {
      const typedData = convertPriceTypedData({ deployment, drop: fixture.drop, orderHash: fixture.orderHash })
      expect(hashTypedData(typedData)).toBe(fixture.priceDigest)
      expect(await FIXTURE_PRICER.signTypedData(typedData)).toBe(fixture.priceSignature)
    })

    it(`${fixture.name}: carries the recipe and the price signature as the handler reads them`, () => {
      expect(
        encodeAbiParameters(
          [{ type: 'bytes' }, { type: 'bytes' }],
          [
            encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [fixture.owner, fixture.setupData]),
            fixture.priceSignature,
          ],
        ),
      ).toBe(fixture.offchainInput)
    })
  }
})

describe('convertViaHook', () => {
  const PRICER = privateKeyToAccount(keccak256(toBytes('a pricer for these tests')))
  const compiled = compileRecipe(
    convertOnArrival({ chainId: 100, owner: OWNER, buyToken: COW, pricer: PRICER.address, activation: 'hook' }),
  )
  const { deployment, setupData } = compiled

  const offchainInputOf = (signature: Hex) => decodeHookSignature(signature).offchainInput

  it('compiles to the native wrap, the payment approval and a registration of the convert handler', () => {
    const [wrap, approve, register] = compiled.recipe.calls
    expect(compiled.recipe.calls).toHaveLength(3)
    expect(wrap!.target).toBe(deployment.hookWrapSteps)
    expect(wrap!.isDelegateCall).toBe(true)
    expect(approve!.target).toBe(deployment.hookPaymentSteps)
    expect(approve!.isDelegateCall).toBe(true)
    expect(register!.target).toBe(deployment.composableCow)

    const found = findHookConvert(deployment, setupData)!
    expect(found.params.handler).toBe(deployment.convertHandler)
    expect(found.data).toMatchObject({ buyToken: COW, receiver: OWNER, owner: OWNER, pricer: PRICER.address })
  })

  it('reads as a recipe with nothing to warn about', () => {
    const described = describeRecipe(setupData, deployment)
    expect(described.steps.map((step) => step.known?.contract)).toEqual([
      'HookWrapSteps',
      'HookPaymentSteps',
      'ComposableCoW',
    ])
    expect(hasWarnings(described)).toBe(false)
  })

  it('keeps the address of a recipe saved before it took native', () => {
    const recipe = convertOnArrival({ chainId: 100, owner: OWNER, buyToken: COW, activation: 'hook' })
    const { native: _, ...before } = recipe.steps[0] as Extract<DropStepJson, { type: 'convertViaHook' }>
    const older = compileRecipe({ ...recipe, steps: [before] })

    expect(older.recipe.calls.map((call) => call.target)).toEqual([deployment.hookPaymentSteps, deployment.composableCow])
    expect(older.address).not.toBe(compileRecipe(recipe).address)
  })

  it('builds an order at the minimum it is given, signed by the pricer, with a hook naming the token', async () => {
    const built = await buildHookConvertOrder({
      deployment,
      owner: OWNER,
      setupData,
      sellToken: WXDAI,
      balance: 10n ** 21n,
      minBuyAmount: 42n * 10n ** 18n,
      now: NOW,
      signPrice: (typedData) => PRICER.signTypedData(typedData),
    })

    expect(built.payload).toMatchObject({
      sellToken: WXDAI,
      buyToken: COW,
      receiver: OWNER,
      sellAmount: (10n ** 21n).toString(),
      buyAmount: (42n * 10n ** 18n).toString(),
      signingScheme: 'eip1271',
      from: compiled.address,
    })
    expect(JSON.parse(built.appDataDocument!).metadata.hooks.pre).toEqual([
      {
        callData: buildActivatePaymentTx({ deployment, owner: OWNER, setupData, sellToken: WXDAI }).data,
        gasLimit: '800000',
        target: deployment.paymentSteps,
      },
    ])

    const [recipe, priceSignature] = decodeAbiParameters(
      [{ type: 'bytes' }, { type: 'bytes' }],
      offchainInputOf(built.signature),
    )
    expect(recipe).toBe(encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [OWNER, setupData]))
    const orderHash = `0x${built.orderUid.slice(2, 66)}` as Hex
    expect(
      await recoverTypedDataAddress({
        ...convertPriceTypedData({ deployment, drop: compiled.address, orderHash }),
        signature: priceSignature,
      }),
    ).toBe(PRICER.address)
  })

  it('builds the follow-up order with no hook, still priced', async () => {
    const followUp = await buildHookConvertOrder({
      deployment,
      owner: OWNER,
      setupData,
      sellToken: WXDAI,
      balance: 10n ** 21n,
      minBuyAmount: 1n,
      now: NOW,
      hook: false,
      signPrice: (typedData) => PRICER.signTypedData(typedData),
    })
    expect(followUp.order.appData).toBe(COW_DROP_APP_DATA)
    const [recipe, priceSignature] = decodeAbiParameters(
      [{ type: 'bytes' }, { type: 'bytes' }],
      offchainInputOf(followUp.signature),
    )
    expect(recipe).toBe('0x')
    expect(priceSignature).not.toBe('0x')
  })

  it('needs no signature when anyone may price, and sends none', async () => {
    const open = compileRecipe(convertOnArrival({ chainId: 100, owner: OWNER, buyToken: COW, activation: 'hook' }))
    const built = await buildHookConvertOrder({
      deployment,
      owner: OWNER,
      setupData: open.setupData,
      sellToken: WXDAI,
      balance: 10n ** 21n,
      minBuyAmount: 1n,
      now: NOW,
      hook: false,
    })
    expect(offchainInputOf(built.signature)).toBe('0x')
  })

  it('refuses to build an order its pricer has not signed, one at no price, and one in the buy token', async () => {
    const base = { deployment, owner: OWNER, setupData, balance: 1n, now: NOW }
    await expect(buildHookConvertOrder({ ...base, sellToken: WXDAI, minBuyAmount: 1n })).rejects.toThrow(/pricer/)
    await expect(
      buildHookConvertOrder({ ...base, sellToken: WXDAI, minBuyAmount: 0n, signPrice: PRICER.signTypedData }),
    ).rejects.toThrow(/positive minimum/)
    await expect(
      buildHookConvertOrder({ ...base, sellToken: COW, minBuyAmount: 1n, signPrice: PRICER.signTypedData }),
    ).rejects.toThrow(/needs no order/)
  })

  it('is strict under a time window, and hands the handler to the approval step to mark the run', () => {
    const windowed = compileRecipe(
      convertOnArrival({
        chainId: 100,
        owner: OWNER,
        buyToken: COW,
        pricer: PRICER.address,
        activation: 'hook',
        notAfter: 2_000_000_000n,
      }),
    )
    const approve = windowed.recipe.calls.find((call) => call.target === deployment.hookPaymentSteps)!
    expect(findHookConvert(deployment, windowed.setupData)!.data.strict).toBe(true)
    expect(decodeFunctionData({ abi: HOOK_PAYMENT_STEPS_ABI, data: approve.callData }).args![2]).toBe(
      deployment.convertHandler,
    )
  })

  it('cannot share a recipe with a payment, which reads the same activator-named token', () => {
    const json = paymentRequest({ chainId: 100, owner: OWNER, buyToken: COW, buyAmount: 1n, activation: 'hook' })
    expect(() =>
      compileRecipe({
        ...json,
        steps: [...json.steps, { type: 'convertViaHook', buyToken: COW, validitySeconds: 1800 }],
      }),
    ).toThrow(/cannot share a recipe/)
  })
})

describe('convertIntoDrop', () => {
  const PRICER = privateKeyToAccount(keccak256(toBytes('a pricer for these tests')))
  // Any drop that runs on plain activation; a bridge drop is the one this is for.
  const receiver = swapOnArrival({
    chainId: 100,
    owner: OWNER,
    sellToken: WXDAI,
    buyToken: COW,
    limitPrice: { price: '1', sellDecimals: 18, buyDecimals: 18 },
  })
  const postHook = dropActivationHook({ receiver, paidIn: WXDAI })

  it('runs the receiver from every gasless order: the hooked one and the follow-up alike', async () => {
    const { recipe, appDataDocuments } = convertIntoDrop({
      chainId: 100,
      owner: OWNER,
      buyToken: WXDAI,
      pricer: PRICER.address,
      receiver,
      activation: 'hook',
    })
    const { deployment, setupData } = compileRecipe(recipe)
    const order = (hook: boolean) =>
      buildHookConvertOrder({
        deployment,
        owner: OWNER,
        setupData,
        sellToken: COW,
        balance: 10n ** 18n,
        minBuyAmount: 1n,
        now: NOW,
        hook,
        signPrice: (typedData) => PRICER.signTypedData(typedData),
      })

    const hooked = await order(true)
    expect(hooked.payload.receiver).toBe(compileRecipe(receiver).address)
    expect(JSON.parse(hooked.appDataDocument!).metadata.hooks.post).toEqual([
      { callData: postHook.callData, gasLimit: String(postHook.gasLimit), target: postHook.target },
    ])

    const followUp = await order(false)
    expect(followUp.order.appData).toBe(keccak256(toBytes(appDataDocuments[0]!)))
  })

  it('carries the post-hook on a converted order sent by transaction too', () => {
    const { recipe, appDataDocuments } = convertIntoDrop({ chainId: 100, owner: OWNER, buyToken: WXDAI, receiver })
    const step = recipe.steps.find((s) => s.type === 'convert')!
    expect(step.appData).toBe(keccak256(toBytes(appDataDocuments[0]!)))
  })
})
