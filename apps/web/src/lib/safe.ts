import type { SupportedDropChainId } from '@cowprotocol/cow-drop-sdk'
import { BaseError, decodeErrorResult, getAddress, parseAbi, type Address, type Hex } from 'viem'

import { getPublicClient } from './chain.js'

/**
 * Drops owned by a Safe or another contract wallet. Rescue accepts them as owner, but the page cannot send
 * as one, so the Recover tab hands the transaction over instead.
 */

/** What owns a drop, as far as sending a transaction goes. */
export type OwnerWallet =
  | { kind: 'account' }
  | { kind: 'safe'; threshold: number; owners: number }
  | { kind: 'contract' }

const SAFE_ABI = parseAbi(['function getThreshold() view returns (uint256)', 'function getOwners() view returns (address[])'])

/**
 * Whether `owner` can send its own transactions.
 *
 * Code alone does not decide it: an EIP-7702 account carries a delegation designator (`0xef0100…`) and
 * still signs and sends like any other account.
 */
export async function readOwnerWallet(chainId: number, owner: Address): Promise<OwnerWallet> {
  const client = getPublicClient(chainId)
  const code = await client.getCode({ address: owner })
  if (!code || code === '0x' || code.toLowerCase().startsWith('0xef0100')) return { kind: 'account' }

  try {
    const [threshold, owners] = await Promise.all([
      client.readContract({ address: owner, abi: SAFE_ABI, functionName: 'getThreshold' }),
      client.readContract({ address: owner, abi: SAFE_ABI, functionName: 'getOwners' }),
    ])
    return { kind: 'safe', threshold: Number(threshold), owners: owners.length }
  } catch {
    return { kind: 'contract' }
  }
}

/** Safe's EIP-3770 short names, as Safe's config service lists them. Every chain in `DROP_CHAINS` needs one. */
const SAFE_SHORT_NAMES: Partial<Record<number, string>> = {
  1: 'eth',
  56: 'bnb',
  100: 'gno',
  137: 'matic',
  8453: 'base',
  9745: 'plasma',
  42161: 'arb1',
  43114: 'avax',
  59144: 'linea',
  11155111: 'sep',
} satisfies Record<SupportedDropChainId, string>

const TX_BUILDER_URL = 'https://apps-portal.safe.global/tx-builder/'

/** A page of Safe{Wallet} opened on `safe`. */
function safeAppLink(chainId: number, safe: Address, path: string, extra: Record<string, string> = {}): string | null {
  const shortName = SAFE_SHORT_NAMES[chainId]
  if (!shortName) return null
  const query = new URLSearchParams({ safe: `${shortName}:${getAddress(safe)}`, ...extra })
  return `https://app.safe.global/${path}?${query}`
}

/** The Transaction Builder, opened on `safe`. */
export function txBuilderLink(chainId: number, safe: Address): string | null {
  return safeAppLink(chainId, safe, 'apps/open', { appUrl: TX_BUILDER_URL })
}

/** The Safe's signers and threshold. */
export function safeSetupLink(chainId: number, safe: Address): string | null {
  return safeAppLink(chainId, safe, 'settings/setup')
}

const RESCUE_ERRORS = parseAbi(['error OnlyOwner()', 'error OnlyTrustedRole()'])

const RESCUE_ERROR_TEXT: Record<string, string> = {
  OnlyOwner: 'Only the drop’s owner can send this, and the owner shown is not the one the recipe names.',
  OnlyTrustedRole: 'The owner shown is not this drop’s admin, so it cannot sweep it.',
}

/**
 * Run `tx` as `from` without sending it, which is what a Safe's own simulation will do.
 *
 * Returns null when it would succeed, or why it would not.
 */
export async function simulateAs(
  chainId: number,
  from: Address,
  tx: { to: Address; data: Hex; value: bigint },
): Promise<string | null> {
  try {
    await getPublicClient(chainId).call({ account: from, ...tx })
    return null
  } catch (cause) {
    return describeRevert(cause)
  }
}

/** The revert bytes, wherever viem put them: on the RPC error for a plain `call`. */
function revertData(error: unknown): Hex | undefined {
  const data = (error as { data?: unknown }).data
  const hex = typeof data === 'object' && data !== null ? (data as { data?: unknown }).data : data
  return typeof hex === 'string' && /^0x[0-9a-f]+$/i.test(hex) ? (hex as Hex) : undefined
}

function describeRevert(cause: unknown): string {
  if (!(cause instanceof BaseError)) return String(cause)
  const data = revertData(cause.walk((error) => revertData(error) !== undefined))
  if (data) {
    try {
      const { errorName } = decodeErrorResult({ abi: RESCUE_ERRORS, data })
      return RESCUE_ERROR_TEXT[errorName] ?? errorName
    } catch {
      // Not one of ours: viem's own summary says more than the raw bytes would.
    }
  }
  return cause.shortMessage
}
