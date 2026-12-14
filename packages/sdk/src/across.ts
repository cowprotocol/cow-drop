import type { Address } from 'viem'

import type { DropStepJson, LimitPriceJson } from './recipe.js'

/**
 * Across's `SpokePool` per chain. A recipe names the pool, so these are only what templates fill in;
 * changing one moves no existing drop.
 *
 * Source: `chains.<chainId>.contracts.SpokePool` in Across's own record,
 * https://github.com/across-protocol/contracts/blob/master/broadcast/deployed-addresses.json. Their docs
 * now call direct SpokePool deposits legacy, and list only what their API deposits through:
 * https://docs.across.to/contracts.
 */
export const ACROSS_SPOKE_POOLS: Readonly<Record<number, Address>> = {
  1: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5',
  56: '0x4e8E101924eDE233C13e2D8622DC8aED2872d505',
  137: '0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096',
  8453: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64',
  42161: '0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A',
  11155111: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662',
}

/** The furthest out a pool accepts a fill deadline: `fillDeadlineBuffer()`, the same on every pool above. */
export const ACROSS_MAX_FILL_DEADLINE_SECONDS = 6 * 60 * 60

/** Send whatever arrives through Across. */
export interface AcrossRoute {
  protocol: 'across'
  inputToken: Address
  /** The token `recipient` is paid in on the destination chain. */
  outputToken: Address
  destinationChainId: number
  recipient: Address
  /** What `recipient` gets per unit of input: `{ price: '0.999', … }` pays the relayer 0.1%. */
  limitPrice: LimitPriceJson
  fillDeadlineSeconds?: number
}

/** The `bridgeAcross` step a route compiles to on `chainId`. */
export function acrossStep(chainId: number, route: AcrossRoute): DropStepJson {
  const spokePool = ACROSS_SPOKE_POOLS[chainId]
  if (!spokePool) throw new Error(`no Across spoke pool known for chain ${chainId}`)
  return {
    type: 'bridgeAcross',
    spokePool,
    inputToken: route.inputToken,
    outputToken: route.outputToken,
    destinationChainId: route.destinationChainId,
    recipient: route.recipient,
    limitPrice: route.limitPrice,
    ...(route.fillDeadlineSeconds === undefined ? {} : { fillDeadlineSeconds: route.fillDeadlineSeconds }),
  }
}
