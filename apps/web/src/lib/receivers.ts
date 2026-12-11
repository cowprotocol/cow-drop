import {
  CCTP_CHAINS,
  compileRecipe,
  dropActivationHook,
  hookActivationBlocker,
  postHookAppDataDocument,
  type DropRecipeJson,
  type DropStepJson,
} from '@cowprotocol/cow-drop-sdk'
import { formatUnits, isAddress, keccak256, parseUnits, toBytes, zeroAddress, type Address } from 'viem'

import { bridgeStepOf, bridgedToken, cctpChainOfDomain, describeBridge } from './bridgeOut.js'
import { listDrops, type SavedDrop } from './storage.js'
import { findToken, type TokenInfo } from './tokenList.js'

/**
 * Drops another drop's orders can pay and activate.
 *
 * A paying recipe names its receiver only by address, but the post-hook that activates it carries the
 * receiver's whole recipe. So a drop can only be paid this way when its recipe is here: built on this
 * page, carried by the URL beside the paying one, or saved.
 */
const noted = new Map<string, DropRecipeJson>()
const key = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`

export function noteDrop(recipe: DropRecipeJson | null | undefined): void {
  if (!recipe) return
  try {
    noted.set(key(recipe.chainId, compileRecipe(recipe).address), recipe)
  } catch {
    // Not a recipe that compiles, so not one anything can pay.
  }
}

export interface KnownDrop {
  address: Address
  recipe: DropRecipeJson
  /** When it was first saved, for one that was. */
  savedAt?: number
}

/** Whether a saved record's recipe derives its address, cached per version of the record. */
const checked = new Map<string, boolean>()
function verified(drop: SavedDrop): boolean {
  const id = `${key(drop.chainId, drop.address)}:${drop.updatedAt ?? drop.savedAt}`
  let ok = checked.get(id)
  if (ok === undefined) {
    try {
      ok = compileRecipe(drop.recipe).address.toLowerCase() === drop.address.toLowerCase()
    } catch {
      ok = false
    }
    checked.set(id, ok)
  }
  return ok
}

/** Every drop this page has the recipe of, on any chain: this page's first, then the saved ones, newest first. */
export function knownDrops(): KnownDrop[] {
  const found = new Map<string, KnownDrop>()
  for (const [id, recipe] of noted) {
    try {
      found.set(id, { address: compileRecipe(recipe).address, recipe })
    } catch {
      // Noted only once it compiled.
    }
  }
  for (const drop of listDrops()) {
    const id = key(drop.chainId, drop.address)
    const seen = found.get(id)
    if (seen) seen.savedAt = drop.savedAt
    else if (verified(drop)) found.set(id, { address: drop.address, recipe: drop.recipe, savedAt: drop.savedAt })
  }
  return [...found.values()]
}

/** The recipe of the drop at `address`, when this page has it. */
export function findKnownDrop(chainId: number, address: string): DropRecipeJson | null {
  if (!isAddress(address)) return null
  const noted_ = noted.get(key(chainId, address))
  if (noted_) return noted_
  const saved = listDrops().find((drop) => drop.chainId === chainId && drop.address.toLowerCase() === address.toLowerCase())
  return saved && verified(saved) ? saved.recipe : null
}

/** The drop at `address`, when an order paying it can also activate it. */
export function findPayableDrop(chainId: number, address: Address): DropRecipeJson | null {
  const recipe = findKnownDrop(chainId, address)
  return recipe && hookActivationBlocker(recipe) === null ? recipe : null
}

/** Where a recipe sends what it ends up with: a chain, an address on it, and the token that arrives. */
export interface Delivery {
  chainId: number
  address: Address
  token?: Address
}

export function deliveryOf(recipe: DropRecipeJson): Delivery | null {
  const bridge = bridgeStepOf(recipe)
  if (bridge) {
    if (bridge.type === 'bridgeAcross') {
      return { chainId: Number(bridge.destinationChainId), address: bridge.recipient, token: bridge.outputToken }
    }
    const chainId = cctpChainOfDomain(Number(bridge.destinationDomain))
    return chainId === undefined ? null : { chainId, address: bridge.recipient, token: CCTP_CHAINS[chainId]?.usdc }
  }
  const trade = [...recipe.steps].reverse().find((step) => 'receiver' in step && 'buyToken' in step)
  if (!trade || !('buyToken' in trade)) return null
  const address = ('receiver' in trade && trade.receiver) || recipe.owner
  // The zero address leaves the proceeds in the drop.
  return address.toLowerCase() === zeroAddress ? null : { chainId: recipe.chainId, address, token: trade.buyToken }
}

/** A drop down the line from another, whose recipe this page has. */
export interface Hop extends KnownDrop {
  /** Activated by the order that pays it, rather than by the keeper or by hand. */
  hooked: boolean
  /** The token that arrives there. */
  arrives?: Address
  /** The appData documents its own orders commit to, which the keeper needs. */
  appDataDocuments: string[]
}

/** The drops `recipe`'s proceeds pass through, on any chain, as far as this page knows them. */
export function downstreamOf(recipe: DropRecipeJson): Hop[] {
  const hops: Hop[] = []
  const seen = new Set<string>()
  let current = recipe
  // Addresses commit to what they pay, so a loop is impossible; the bound is for a corrupt store.
  for (let depth = 0; depth < 8; depth++) {
    const delivery = deliveryOf(current)
    if (!delivery) break
    const id = key(delivery.chainId, delivery.address)
    if (seen.has(id)) break
    seen.add(id)
    const payee = payeeOf(current).receiver
    const next = payee ?? findKnownDrop(delivery.chainId, delivery.address)
    if (!next) break
    hops.push({
      address: compileRecipe(next).address,
      recipe: next,
      hooked: payee !== null,
      arrives: delivery.token,
      appDataDocuments: payeeOf(next).appDataDocuments,
    })
    current = next
  }
  return hops
}

type Trade = Extract<
  DropStepJson,
  { type: 'presignSellAll' | 'presignSellAllAtOracle' | 'sellBalanceViaHook' | 'convert' | 'convertViaHook' }
>

/** The gas a hook order's post-hook was given, read from its appData template. */
export function postHookGasOf(step: DropStepJson): bigint | undefined {
  if ((step.type !== 'sellBalanceViaHook' && step.type !== 'convertViaHook') || !step.appDataTemplate) return undefined
  try {
    const document = JSON.parse(step.appDataTemplate.prefix + step.appDataTemplate.suffix)
    const gasLimit = document.metadata?.hooks?.post?.[0]?.gasLimit
    return gasLimit === undefined ? undefined : BigInt(gasLimit)
  } catch {
    return undefined
  }
}

export interface Payee {
  /** The drop `recipe`'s orders pay and activate, when it is one this page knows. */
  receiver: DropRecipeJson | null
  /** The appData documents `recipe` commits to, for the order book and the keeper. */
  appDataDocuments: string[]
}

const NO_PAYEE: Payee = { receiver: null, appDataDocuments: [] }

/** What a recipe built elsewhere pays and activates, read back from the hook it commits to. */
export function payeeOf(recipe: DropRecipeJson): Payee {
  const trade = [...recipe.steps]
    .reverse()
    .find(
      (step): step is Trade =>
        step.type === 'presignSellAll' ||
        step.type === 'presignSellAllAtOracle' ||
        step.type === 'sellBalanceViaHook' ||
        step.type === 'convert' ||
        step.type === 'convertViaHook',
    )
  if (!trade?.receiver) return NO_PAYEE
  const receiver = findPayableDrop(recipe.chainId, trade.receiver)
  if (!receiver) return NO_PAYEE

  // The document `swapIntoDrop` and `convertIntoDrop` commit to. An order that pays the drop under any other appData does
  // not activate it, so it is only a payment to an address.
  const document = postHookAppDataDocument([
    dropActivationHook({ receiver, paidIn: trade.buyToken, gasLimit: postHookGasOf(trade) }),
  ])
  return trade.appData?.toLowerCase() === keccak256(toBytes(document))
    ? { receiver, appDataDocuments: [document] }
    : NO_PAYEE
}

/** The token a drop acts on, which is what paying it should deliver. None for one that takes any. */
export function consumedToken(recipe: DropRecipeJson): Address | undefined {
  const bridge = bridgeStepOf(recipe)
  if (bridge) return bridgedToken(bridge)
  for (const step of recipe.steps) {
    if ('sellToken' in step && typeof step.sellToken === 'string') return step.sellToken as Address
  }
  return undefined
}

/** A word for what a drop is, for lists. */
export function dropKind(recipe: DropRecipeJson): string {
  if (bridgeStepOf(recipe)) return 'Bridge'
  for (const step of recipe.steps) {
    switch (step.type) {
      case 'payment':
      case 'paymentViaHook':
        return 'Payment'
      case 'convert':
      case 'convertViaHook':
        return 'Convert'
      case 'twapFromBalance':
        return 'TWAP'
      case 'stopLossFromBalance':
        return 'Stop-loss'
      case 'presignSellAll':
      case 'presignSellAllAtOracle':
      case 'sellBalanceViaHook':
        return step.sellToken.toLowerCase() === step.buyToken.toLowerCase() ? 'Relay' : 'Swap'
    }
  }
  return 'Custom'
}

/** One line on what a drop does with what it is paid. */
export function describeDrop(recipe: DropRecipeJson, tokens: TokenInfo[]): string {
  const symbol = (address: Address) => findToken(tokens, address)?.symbol ?? `${address.slice(0, 8)}…`
  const bridge = bridgeStepOf(recipe)
  if (bridge) return `sends ${symbol(bridgedToken(bridge))} ${describeBridge(bridge)}`

  for (const step of recipe.steps) {
    switch (step.type) {
      case 'payment':
      case 'paymentViaHook': {
        const decimals = findToken(tokens, step.buyToken)?.decimals ?? 18
        return `asks ${formatUnits(BigInt(step.buyAmount), decimals)} ${symbol(step.buyToken)} per payment`
      }
      case 'twapFromBalance':
        return `sells ${symbol(step.sellToken)} for ${symbol(step.buyToken)} in ${step.parts} parts`
      case 'presignSellAll':
      case 'presignSellAllAtOracle':
      case 'sellBalanceViaHook':
      case 'stopLossFromBalance':
        // A same-token order only moves the token on, for the hooks it carries.
        return step.sellToken.toLowerCase() === step.buyToken.toLowerCase()
          ? `moves ${symbol(step.sellToken)} on to ${(step.receiver ?? recipe.owner).slice(0, 10)}…`
          : `sells ${symbol(step.sellToken)} for ${symbol(step.buyToken)}`
    }
  }
  return recipe.label
}

/** A solver fee cap typed in percent, as the whole bps a recipe commits to. */
export function feeBps(percent: string): number {
  const typed = percent.trim()
  if (!/^[0-9]*\.?[0-9]{0,2}$/.test(typed) || typed === '' || typed === '.') {
    throw new Error('The solver fee cap is a percentage with at most two decimals.')
  }
  const bps = Number(parseUnits(typed, 2))
  if (bps <= 0 || bps >= 10_000) throw new Error('The solver fee cap must be above 0% and below 100%.')
  return bps
}

/** The fee cap a same-token order's limit price leaves, in percent; null for one that is not whole bps. */
export function feePercentOfPrice(price: string): string | null {
  if (!/^0?\.[0-9]{1,4}$/.test(price.trim())) return null
  const bps = 10_000n - parseUnits(price.trim(), 4)
  return bps > 0n && bps < 10_000n ? formatUnits(bps, 2) : null
}
