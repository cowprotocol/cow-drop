import {
  ACROSS_SPOKE_POOLS,
  CCTP_CHAINS,
  CCTP_FAST,
  CCTP_TOKEN_MESSENGER,
  DropChainId,
  bridgeActivationHook,
  compileRecipe,
  getDropChain,
  postHookAppDataDocument,
  type BridgeRoute,
  type DropRecipeJson,
  type DropStepJson,
} from '@cowprotocol/cow-drop-sdk'
import { formatUnits, isAddress, keccak256, parseUnits, toBytes, type Address } from 'viem'

import { listDrops } from './storage.js'

/**
 * Bridging a drop's balance out to another chain: a bridge drop, and the swap drop that may feed it.
 *
 * Not the Bridge tab, which funds a drop *from* another chain.
 */

export type BridgeProtocol = 'across' | 'cctp'

export type BridgeStep = Extract<DropStepJson, { type: 'bridgeAcross' | 'bridgeCctp' }>

/** The step that bridges, when this recipe is a bridge drop. */
export function bridgeStepOf(recipe: DropRecipeJson): BridgeStep | undefined {
  return recipe.steps.find(
    (step): step is BridgeStep => step.type === 'bridgeAcross' || step.type === 'bridgeCctp',
  )
}

/** The token a bridge drop sends. */
export function bridgedToken(step: BridgeStep): Address {
  return step.type === 'bridgeAcross' ? step.inputToken : step.usdc
}

const TESTNETS: ReadonlySet<number> = new Set([DropChainId.SEPOLIA])

export function isTestnet(chainId: number): boolean {
  return TESTNETS.has(chainId)
}

/** The chains a protocol takes funds to from `chainId`: none when it does not run there. */
export function bridgeDestinations(protocol: BridgeProtocol, chainId: number): number[] {
  const table: Readonly<Record<number, unknown>> = protocol === 'across' ? ACROSS_SPOKE_POOLS : CCTP_CHAINS
  if (!(chainId in table)) return []
  return Object.keys(table)
    .map(Number)
    .filter((id) => id !== chainId && isTestnet(id) === isTestnet(chainId))
}

/** The chain a CCTP domain is, among the ones the SDK knows. */
export function cctpChainOfDomain(domain: number): number | undefined {
  const found = Object.entries(CCTP_CHAINS).find(([, chain]) => chain.domain === domain)
  return found ? Number(found[0]) : undefined
}

/**
 * Bridge drops this page has built or been handed, by address.
 *
 * A swap drop names its bridge drop only by address, so a swap recipe alone cannot say what happens to
 * its proceeds. This is how it is found again: from the URL that carried both, or the saved list.
 */
const known = new Map<string, DropRecipeJson>()
const key = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`

export function noteBridgeDrop(recipe: DropRecipeJson | null | undefined): void {
  if (!recipe || !bridgeStepOf(recipe)) return
  try {
    known.set(key(recipe.chainId, compileRecipe(recipe).address), recipe)
  } catch {
    // Not a recipe that compiles, so not one to pair with anything.
  }
}

export function findBridgeDrop(chainId: number, address: Address): DropRecipeJson | null {
  const hit = known.get(key(chainId, address))
  if (hit) return hit
  const saved = listDrops().find(
    (drop) => drop.chainId === chainId && drop.address.toLowerCase() === address.toLowerCase(),
  )
  if (!saved || !bridgeStepOf(saved.recipe)) return null
  try {
    return compileRecipe(saved.recipe).address.toLowerCase() === address.toLowerCase() ? saved.recipe : null
  } catch {
    return null
  }
}

export interface BridgePair {
  /** The bridge drop `recipe` pays, when `recipe` is a swap in front of one. */
  bridge: DropRecipeJson | null
  /** The appData documents `recipe` commits to, for the order book and the keeper. */
  appDataDocuments: string[]
}

const UNPAIRED: BridgePair = { bridge: null, appDataDocuments: [] }

/** What a recipe built elsewhere pays into, when that is a bridge drop this page knows. */
export function pairOf(recipe: DropRecipeJson): BridgePair {
  const trade = [...recipe.steps]
    .reverse()
    .find(
      (step): step is Extract<DropStepJson, { type: 'presignSellAll' | 'sellBalanceViaHook' }> =>
        step.type === 'presignSellAll' || step.type === 'sellBalanceViaHook',
    )
  if (!trade?.receiver) return UNPAIRED
  const bridge = findBridgeDrop(recipe.chainId, trade.receiver)
  if (!bridge) return UNPAIRED

  // The document `swapThenBridge` commits to. Anything else still pays the bridge drop, but its hook
  // is not one this page can name.
  const compiled = compileRecipe(bridge)
  const document = postHookAppDataDocument([
    bridgeActivationHook({ deployment: compiled.deployment, owner: bridge.owner, setupData: compiled.setupData }),
  ])
  const committed = trade.appData?.toLowerCase() === keccak256(toBytes(document))
  return { bridge, appDataDocuments: committed ? [document] : [] }
}

/** USDC's decimals on every chain CCTP serves here. */
const USDC_DECIMALS = 6

/** The bridge half of the recipe form. Strings where the user types, so a half-typed value is kept. */
export interface BridgeForm {
  protocol: BridgeProtocol
  destinationChainId: number
  /** Blank means the owner. */
  recipient: string
  /** Across: the token paid out on the destination chain, and its decimals there. */
  outputToken: string
  outputDecimals: number
  /** Across: what the recipient gets per unit sent. The relayer keeps the rest. */
  acrossPrice: string
  cctpFast: boolean
  cctpMaxFeeBps: string
  /** In USDC. Blank or zero: nobody is paid to submit the mint. */
  cctpForwardFee: string
  /** The bridge drop's floor, in whole bridged tokens. */
  minAmount: string
}

export const INITIAL_BRIDGE: BridgeForm = {
  protocol: 'across',
  destinationChainId: DropChainId.BASE,
  recipient: '',
  outputToken: '',
  outputDecimals: 18,
  acrossPrice: '0.999',
  cctpFast: false,
  cctpMaxFeeBps: '',
  cctpForwardFee: '',
  minAmount: '',
}

export function chainName(chainId: number): string {
  return getDropChain(chainId)?.name ?? `chain ${chainId}`
}

/** The typed forwarding cap in USDC atoms, or zero while it is blank or unreadable. */
export function forwardFeeAtoms(typed: string): bigint {
  try {
    return parseUnits(typed.trim() || '0', USDC_DECIMALS)
  } catch {
    return 0n
  }
}

/**
 * The SDK's route for the form. Throws a message naming the field, which the form shows in place of
 * the address.
 */
export function toBridgeRoute(
  form: BridgeForm,
  params: { owner: Address; bridgedToken: Address; bridgedDecimals: number },
): BridgeRoute {
  const recipient = form.recipient.trim() === '' ? params.owner : form.recipient.trim()
  if (!isAddress(recipient)) throw new Error('The recipient is not a valid address.')

  if (form.protocol === 'cctp') {
    const maxForwardFee = forwardFeeAtoms(form.cctpForwardFee)
    if (form.cctpFast && !/^[1-9][0-9]*$/.test(form.cctpMaxFeeBps.trim())) {
      throw new Error('A fast transfer needs a fee cap in whole bps, at least Circle\u2019s rate.')
    }
    return {
      protocol: 'cctp',
      destinationChainId: form.destinationChainId,
      recipient,
      ...(form.cctpFast ? { fast: true, maxFeeBps: Number(form.cctpMaxFeeBps.trim()) } : {}),
      ...(maxForwardFee > 0n ? { maxForwardFee } : {}),
    }
  }

  if (!isAddress(form.outputToken)) {
    throw new Error(`Pick the token the recipient gets on ${chainName(form.destinationChainId)}.`)
  }
  return {
    protocol: 'across',
    inputToken: params.bridgedToken,
    outputToken: form.outputToken,
    destinationChainId: form.destinationChainId,
    recipient,
    limitPrice: { price: form.acrossPrice.trim(), sellDecimals: params.bridgedDecimals, buyDecimals: form.outputDecimals },
  }
}

/**
 * The reverse, for the step a template writes; null for one the form has no box for. `minAmount` is
 * left blank for the caller, which knows the guard.
 */
export function bridgeFormOf(step: BridgeStep, owner: Address, chainId: number): BridgeForm | null {
  const recipient = step.recipient.toLowerCase() === owner.toLowerCase() ? '' : step.recipient

  if (step.type === 'bridgeCctp') {
    const destinationChainId = cctpChainOfDomain(Number(step.destinationDomain))
    if (destinationChainId === undefined) return null
    if (step.tokenMessenger.toLowerCase() !== CCTP_TOKEN_MESSENGER.toLowerCase()) return null
    const fast = Number(step.minFinalityThreshold) === CCTP_FAST
    const forward = BigInt(step.maxForwardFee ?? 0)
    return {
      ...INITIAL_BRIDGE,
      protocol: 'cctp',
      destinationChainId,
      recipient,
      cctpFast: fast,
      cctpMaxFeeBps: fast ? String(step.maxFeeBps ?? '') : '',
      cctpForwardFee: forward > 0n ? formatUnits(forward, USDC_DECIMALS) : '',
    }
  }

  if (step.spokePool.toLowerCase() !== ACROSS_SPOKE_POOLS[chainId]?.toLowerCase()) return null
  if (step.fillDeadlineSeconds !== undefined || !('price' in step.limitPrice)) return null
  return {
    ...INITIAL_BRIDGE,
    protocol: 'across',
    destinationChainId: Number(step.destinationChainId),
    recipient,
    outputToken: step.outputToken,
    outputDecimals: step.limitPrice.buyDecimals,
    acrossPrice: step.limitPrice.price,
  }
}

/** One line on where a bridge drop sends its balance. */
export function describeBridge(step: BridgeStep): string {
  if (step.type === 'bridgeAcross') {
    return `through Across to ${chainName(Number(step.destinationChainId))}`
  }
  const destination = cctpChainOfDomain(Number(step.destinationDomain))
  const speed = Number(step.minFinalityThreshold) === CCTP_FAST ? 'fast' : 'standard'
  return `through CCTP (${speed}) to ${destination === undefined ? `domain ${step.destinationDomain}` : chainName(destination)}`
}

export interface CctpFees {
  /** Circle's fast-transfer fee, rounded up to the whole bps a recipe commits to. */
  fastBps: number
  /** The top of Circle's forwarding quote, rounded up to the cent, in USDC atoms. */
  forwardFee: bigint
}

/**
 * What Circle charges between two chains right now.
 *
 * The top of the forwarding quote, not the middle: Circle keeps the whole cap whatever the gas, and
 * the cap is fixed for as long as the drop lives.
 */
export async function fetchCctpFees(source: number, destination: number): Promise<CctpFees> {
  const from = CCTP_CHAINS[source]
  const to = CCTP_CHAINS[destination]
  if (!from || !to) throw new Error('CCTP does not run between these chains')

  const response = await fetch(
    `https://iris-api.circle.com/v2/burn/USDC/fees/${from.domain}/${to.domain}?forward=true`,
  )
  if (!response.ok) throw new Error(`Circle answered ${response.status}`)
  const quotes = (await response.json()) as {
    finalityThreshold: number
    minimumFee: number
    forwardFee?: { high: number }
  }[]
  const fast = quotes.find((quote) => quote.finalityThreshold === CCTP_FAST)
  const forward = quotes.find((quote) => quote.forwardFee)?.forwardFee
  if (!fast || !forward) throw new Error('Circle quoted no fees for this route')

  const cent = 10_000n
  return {
    fastBps: Math.ceil(fast.minimumFee),
    forwardFee: ((BigInt(Math.ceil(forward.high)) + cent - 1n) / cent) * cent,
  }
}
