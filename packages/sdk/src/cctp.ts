import type { Address } from 'viem'

import type { DropStepJson } from './recipe.js'

/**
 * CCTP v2's `TokenMessengerV2`, at the same address on every chain it serves.
 *
 * Source: https://developers.circle.com/cctp/references/contract-addresses
 */
export const CCTP_TOKEN_MESSENGER: Address = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'

/**
 * CCTP's domain and native USDC per chain.
 *
 * Sources: https://developers.circle.com/cctp/concepts/supported-chains-and-domains for the domains,
 * https://developers.circle.com/stablecoins/usdc-contract-addresses for USDC.
 */
export const CCTP_CHAINS: Readonly<Record<number, { domain: number; usdc: Address }>> = {
  1: { domain: 0, usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  43114: { domain: 1, usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E' },
  42161: { domain: 3, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  8453: { domain: 6, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  137: { domain: 7, usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
}

/**
 * CCTP v2 finality thresholds: fast is attested before finality, for a fee; standard is free.
 *
 * Source: https://developers.circle.com/cctp/concepts/finality-and-block-confirmations
 */
export const CCTP_FAST = 1000
export const CCTP_STANDARD = 2000

/** Burn whatever USDC arrives through CCTP. */
export interface CctpRoute {
  protocol: 'cctp'
  destinationChainId: number
  recipient: Address
  /** Attest before finality. Needs `maxFeeBps` covering Circle's fast fee. */
  fast?: boolean
  maxFeeBps?: number
  /** Pay Circle this much USDC to submit the mint; it keeps all of it. Without it, someone has to relay. */
  maxForwardFee?: bigint
}

/** Native USDC on `chainId`, the only token a CCTP route burns. */
export function cctpUsdc(chainId: number): Address {
  const source = CCTP_CHAINS[chainId]
  if (!source) throw new Error(`CCTP is not configured for chain ${chainId}`)
  return source.usdc
}

/** The `bridgeCctp` step a route compiles to on `chainId`. */
export function cctpStep(chainId: number, route: CctpRoute): DropStepJson {
  const destination = CCTP_CHAINS[route.destinationChainId]
  if (!destination) throw new Error(`CCTP is not configured for chain ${route.destinationChainId}`)
  return {
    type: 'bridgeCctp',
    tokenMessenger: CCTP_TOKEN_MESSENGER,
    usdc: cctpUsdc(chainId),
    destinationDomain: destination.domain,
    recipient: route.recipient,
    maxFeeBps: route.maxFeeBps ?? 0,
    ...(route.maxForwardFee ? { maxForwardFee: route.maxForwardFee.toString() } : {}),
    minFinalityThreshold: route.fast ? CCTP_FAST : CCTP_STANDARD,
  }
}
