import { getAddress, keccak256, stringToHex, type Address, type Hex } from 'viem'

import type { EvmCall } from './tx.js'

/**
 * A batch file for Safe's Transaction Builder, for owner-only calls (such as a rescue) whose owner is a
 * Safe: its owners import the file, then confirm and execute it.
 */
export interface SafeTxBuilderBatch {
  version: '1.0'
  /** Decimal string. The Transaction Builder refuses a file for another chain. */
  chainId: string
  createdAt: number
  meta: {
    name: string
    description: string
    createdFromSafeAddress: Address
    createdFromOwnerAddress: ''
    checksum: Hex
  }
  transactions: SafeTxBuilderTransaction[]
}

export interface SafeTxBuilderTransaction {
  to: Address
  /** Wei, as a decimal string: the Transaction Builder rejects numbers. */
  value: string
  data: Hex
  contractMethod: null
  contractInputsValues: null
}

export function toSafeTxBuilderBatch(params: {
  chainId: number
  safe: Address
  name: string
  description?: string
  txs: EvmCall[]
  /** Milliseconds. Defaults to now; pass it for a reproducible file. */
  createdAt?: number
}): SafeTxBuilderBatch {
  if (params.txs.length === 0) throw new Error('a batch needs at least one transaction')

  const unsigned = {
    version: '1.0' as const,
    chainId: String(params.chainId),
    createdAt: params.createdAt ?? Date.now(),
    meta: {
      name: params.name,
      description: params.description ?? '',
      createdFromSafeAddress: getAddress(params.safe),
      createdFromOwnerAddress: '' as const,
    },
    transactions: params.txs.map((tx) => ({
      to: tx.to,
      value: tx.value.toString(),
      data: tx.data,
      contractMethod: null,
      contractInputsValues: null,
    })),
  }
  return { ...unsigned, meta: { ...unsigned.meta, checksum: safeTxBuilderChecksum(unsigned) } }
}

/**
 * The checksum the Transaction Builder checks on import, and warns about when it does not match.
 *
 * Ported from Safe's `apps/tx-builder/src/lib/checksum.ts`: keccak256 of the batch serialised with sorted
 * keys, ignoring `meta.name` and `meta.checksum`. Tested against files the Transaction Builder exported.
 */
export function safeTxBuilderChecksum(batch: { meta: object }): Hex {
  const { checksum: _, ...meta } = batch.meta as { checksum?: unknown }
  return keccak256(stringToHex(serialize({ ...batch, meta: { ...meta, name: null } })))
}

/** Safe's own serialisation: each object becomes its sorted keys, then each value followed by a comma. */
function serialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(serialize).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${JSON.stringify(keys)}${keys.map((key) => `${serialize(record[key])},`).join('')}}`
  }
  return JSON.stringify(value ?? null)
}
