import {
  convertOnArrival,
  convertPriceTypedData,
  decodeHookSignature,
  getDeployment,
  type DropStepJson,
  PAYMENT_STEPS_ABI,
} from '@cowprotocol/cow-drop-sdk'
import {
  decodeAbiParameters,
  decodeFunctionData,
  keccak256,
  recoverTypedDataAddress,
  toBytes,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'

import { createEventBus } from './events.js'
import { COW, fakeChain, fakeSubmitter, manualClock, OWNER, registered, WXDAI } from './fixtures.js'
import { deriveHints, hookPosted } from './hints.js'
import { createKeeper } from './keeper.js'
import { DEFAULT_POLICY } from './policy.js'
import { registerDrop } from './registry.js'
import type { PaymentQuoter } from './revenue.js'
import { memoryStore } from './store.js'

const ARRIVED = 60n * 10n ** 18n
/** What the quoter says `ARRIVED` WXDAI fetches. The keeper's minimum sits 1% under it. */
const QUOTED = 200n * 10n ** 18n
const wxdai = WXDAI.toLowerCase() as Address
const cow = COW.toLowerCase() as Address
const deployment = getDeployment(100, 2)

/** The keeper's payer, which a convert drop names as its pricer. */
const PAYER = privateKeyToAccount(keccak256(toBytes('keeper payer for these tests')))

const recipe = convertOnArrival({
  chainId: 100,
  owner: OWNER,
  buyToken: COW,
  pricer: PAYER.address,
  activation: 'hook',
})

const quoter: PaymentQuoter = {
  quoteBuy: async () => undefined,
  quoteSell: async () => ({ buyAmount: QUOTED, feeAmount: 0n }),
}

function harness(setup: { balances: bigint[]; token?: Address; native?: bigint; signs?: boolean }) {
  const drop = registered({ recipe, generation: 2 })
  const store = memoryStore([drop])
  const chain = fakeChain({
    // Native is poll target zero, as for any convert drop that takes it; the tokens follow in order.
    balances: [setup.native ?? 0n, ...setup.balances],
    head: 20_000n,
    transfers: setup.token ? [{ token: setup.token, to: drop.address, blockNumber: 19_990n }] : [],
  })
  const submitter = fakeSubmitter(chain.calls)
  const clock = manualClock()
  const orders: Record<string, unknown>[] = []
  const documents: string[] = []

  const keeper = createKeeper({
    chain: chain.chain,
    submitter: submitter.submitter,
    store,
    deployment,
    policy: DEFAULT_POLICY,
    events: createEventBus({ now: clock.now }),
    now: clock.now,
    quoter,
    ...(setup.signs === false ? {} : { signPrice: (typedData) => PAYER.signTypedData(typedData) }),
    orderBook: {
      uploadAppData: async (_hash: string, document: string) => {
        documents.push(document)
        return {} as never
      },
      sendOrder: async (order: unknown) => {
        orders.push(order as Record<string, unknown>)
        return 'uid'
      },
    },
  })

  return { keeper, store, chain, drop, orders, documents }
}

describe('a convert drop activated by its own order', () => {
  it('is read as a convert that is posted, polling native, which its hook wraps', () => {
    expect(hookPosted(recipe)).toBe(true)
    expect(deriveHints(recipe).convert).toEqual({ buyToken: cow, pricer: PAYER.address.toLowerCase() })
    expect(deriveHints(recipe).native).toBe(true)
  })

  it('polls no native for a recipe saved before the hook could wrap it', () => {
    const { native: _, ...step } = recipe.steps[0] as Extract<DropStepJson, { type: 'convertViaHook' }>
    expect(deriveHints({ ...recipe, steps: [step] }).native).toBe(false)
  })

  it('is refused by a keeper that is not its pricer, which could never sign its orders', async () => {
    const result = await registerDrop({
      recipe,
      store: memoryStore([]),
      deployment,
      maxDrops: 10,
      now: 0,
      keeper: '0x000000000000000000000000000000000000dEaD',
    })
    expect(result).toMatchObject({ ok: false, error: 'cannot-price' })
  })

  it('gets an order at the quote less the haircut, priced by the payer, with no transaction', async () => {
    const h = harness({ balances: [ARRIVED], token: wxdai })

    await h.keeper.tick()

    expect(h.chain.calls).not.toContain('broadcast')
    expect(h.orders).toHaveLength(1)
    expect(h.orders[0]).toMatchObject({
      sellToken: wxdai,
      buyToken: COW,
      sellAmount: ARRIVED.toString(),
      buyAmount: ((QUOTED * 99n) / 100n).toString(),
      signingScheme: 'eip1271',
    })

    const [hook] = JSON.parse(h.documents[0]!).metadata.hooks.pre
    expect(hook.target).toBe(deployment.paymentSteps)
    const { args } = decodeFunctionData({ abi: PAYMENT_STEPS_ABI, data: hook.callData })
    expect((args![2] as Address).toLowerCase()).toBe(wxdai)

    // The price signature is the payer's, over this order: its hash is the head of the uid recorded.
    const { offchainInput } = decodeHookSignature(h.orders[0]!.signature as Hex)
    const [, priceSignature] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], offchainInput)
    const stored = await h.store.get(100, h.drop.address)
    const orderUid = stored!.activations.at(-1)!.orderUids![0]!
    const orderHash = orderUid.slice(0, 66) as Hex
    const signer = await recoverTypedDataAddress({
      ...convertPriceTypedData({ deployment, drop: h.drop.address, orderHash }),
      signature: priceSignature,
    })
    expect(signer).toBe(PAYER.address)
  })

  it('posts nothing when it cannot sign, rather than an order the handler refuses', async () => {
    const h = harness({ balances: [ARRIVED], token: wxdai, signs: false })

    await h.keeper.tick()

    expect(h.orders).toHaveLength(0)
    expect(h.chain.calls).not.toContain('broadcast')
  })

  it('forwards an arrival already in the buy token with a transaction, since no order can carry it', async () => {
    const h = harness({ balances: [ARRIVED], token: cow })

    await h.keeper.tick()

    expect(h.orders).toHaveLength(0)
    expect(h.chain.calls).toContain('broadcast')
  })

  it('sells native as the wrapper, with the hook that wraps it, though the relayer is already approved', async () => {
    const h = harness({ balances: [], native: ARRIVED })
    h.chain.state.allowance = 2n ** 256n - 1n

    await h.keeper.tick()

    expect(h.chain.calls).not.toContain('broadcast')
    expect(h.orders[0]).toMatchObject({ sellToken: wxdai, buyToken: COW, sellAmount: ARRIVED.toString() })
    const [hook] = JSON.parse(h.documents[0]!).metadata.hooks.pre
    const { args } = decodeFunctionData({ abi: PAYMENT_STEPS_ABI, data: hook.callData })
    expect((args![2] as Address).toLowerCase()).toBe(wxdai)
  })

  it('sells native and wrapped together, since the hook wraps before the order settles', async () => {
    const h = harness({ balances: [ARRIVED], native: 5n * 10n ** 18n, token: wxdai })

    await h.keeper.tick()

    expect(h.orders[0]).toMatchObject({ sellToken: wxdai, sellAmount: (ARRIVED + 5n * 10n ** 18n).toString() })
  })
})
