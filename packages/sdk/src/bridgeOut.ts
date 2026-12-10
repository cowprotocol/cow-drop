import type { Address, Hex } from 'viem'

import { DEFAULT_POST_HOOK_GAS_LIMIT, type AppDataHook } from './hookOrder.js'
import { buildActivateTx } from './tx.js'
import type { DropDeployment } from './types.js'

/**
 * Across's `SpokePool` per chain, each checked against its own chain. A recipe names the pool, so
 * these are only what templates fill in; changing one moves no existing drop.
 */
export const ACROSS_SPOKE_POOLS: Readonly<Record<number, Address>> = {
  1: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5',
  56: '0x4e8E101924eDE233C13e2D8622DC8aED2872d505',
  137: '0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096',
  8453: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64',
  42161: '0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A',
  11155111: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662',
}

/** The furthest out Across accepts a fill deadline (`fillDeadlineBuffer`) on the chains above. */
export const ACROSS_MAX_FILL_DEADLINE_SECONDS = 6 * 60 * 60

/** CCTP v2's `TokenMessengerV2`, at the same address on every chain it serves. */
export const CCTP_TOKEN_MESSENGER: Address = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'

/** CCTP's domain id and burnable USDC per chain, each checked against its own chain. */
export const CCTP_CHAINS: Readonly<Record<number, { domain: number; usdc: Address }>> = {
  1: { domain: 0, usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  43114: { domain: 1, usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E' },
  42161: { domain: 3, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  8453: { domain: 6, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  137: { domain: 7, usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
}

/** CCTP v2 finality thresholds: fast is attested before finality, for a fee; standard is free. */
export const CCTP_FAST = 1000
export const CCTP_STANDARD = 2000

/**
 * The post-hook that activates a bridge drop, for an order paying that drop.
 *
 * `activate` is permissionless, so the hook needs no signature. If a solver skips it, the tokens wait
 * in the bridge drop for whoever activates it next.
 */
export function bridgeActivationHook(params: {
  deployment: Pick<DropDeployment, 'executor'>
  owner: Address
  setupData: Hex
  gasLimit?: bigint
}): AppDataHook {
  const call = buildActivateTx(params)
  return { target: call.to, callData: call.data, gasLimit: params.gasLimit ?? DEFAULT_POST_HOOK_GAS_LIMIT }
}
