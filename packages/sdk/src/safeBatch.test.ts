import type { Address } from 'viem'
import { describe, expect, it } from 'vitest'

import { compileRecipe } from './recipe.js'
import { buildRescueForState } from './rescue.js'
import { safeTxBuilderChecksum, toSafeTxBuilderBatch } from './safeBatch.js'
import { swapOnArrival } from './templates.js'

/** Exported by the Transaction Builder 1.16.5 (DistributedCollective/Sovryn-smart-contracts, safe/bobMainnet). */
const EXPORTED = {
  version: '1.0',
  chainId: '60808',
  createdAt: 1714673189607,
  meta: {
    name: 'Approve real SOV',
    description: '',
    txBuilderVersion: '1.16.5',
    createdFromSafeAddress: '0x23b6225D04d385A5B42e545b38A2642d521eE3b6',
    createdFromOwnerAddress: '',
    checksum: '0xdba572540e2d2c706e8631fcbf5d1a4ee99e45bc7385ae3a7131e4efa2a8d2d5',
  },
  transactions: [
    {
      to: '0xba20a5e63eeEFfFA6fD365E7e540628F8fC61474',
      value: '0',
      data: null,
      contractMethod: {
        inputs: [
          { internalType: 'address', name: '_spender', type: 'address' },
          { internalType: 'uint256', name: '_value', type: 'uint256' },
        ],
        name: 'approve',
        payable: false,
      },
      contractInputsValues: { _spender: '0xe5bc234A484A912A61Aa74501960cFc202e773dA', _value: '1000000000000000000000' },
    },
  ],
}

const SAFE: Address = '0x2222222222222222222222222222222222222222'
const WXDAI: Address = '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d'
const COW: Address = '0x177127622c4A00F3d409B75571e12cB3c8973d3c'

const compiled = compileRecipe(
  swapOnArrival({
    chainId: 100,
    owner: SAFE,
    sellToken: WXDAI,
    buyToken: COW,
    limitPrice: { price: '0.02', sellDecimals: 18, buyDecimals: 18 },
    salt: `0x${'00'.repeat(31)}0a`,
  }),
)

const rescue = buildRescueForState({
  deployment: compiled.deployment,
  owner: compiled.owner,
  setupData: compiled.setupData,
  drop: compiled.address,
  to: SAFE,
  tokens: [WXDAI],
  deployed: false,
}).tx

describe('safeTxBuilderChecksum', () => {
  it('reproduces the checksum of a file the Transaction Builder exported', () => {
    expect(safeTxBuilderChecksum(EXPORTED)).toBe(EXPORTED.meta.checksum)
  })

  it('ignores the name, as the Transaction Builder does', () => {
    expect(safeTxBuilderChecksum({ ...EXPORTED, meta: { ...EXPORTED.meta, name: 'renamed' } })).toBe(
      EXPORTED.meta.checksum,
    )
  })
})

describe('toSafeTxBuilderBatch', () => {
  const batch = toSafeTxBuilderBatch({
    chainId: 100,
    safe: SAFE,
    name: 'Recover drop',
    txs: [rescue],
    createdAt: 1_700_000_000_000,
  })

  it('carries the rescue transaction unchanged', () => {
    expect(batch.chainId).toBe('100')
    expect(batch.transactions).toEqual([
      { to: rescue.to, value: '0', data: rescue.data, contractMethod: null, contractInputsValues: null },
    ])
  })

  it('signs itself with a checksum the Transaction Builder accepts', () => {
    expect(safeTxBuilderChecksum(batch)).toBe(batch.meta.checksum)
    // What the Transaction Builder actually checks: the file after a JSON round trip.
    expect(safeTxBuilderChecksum(JSON.parse(JSON.stringify(batch)))).toBe(batch.meta.checksum)
  })

  it('detects an edited transaction', () => {
    const edited = { ...batch, transactions: [{ ...batch.transactions[0]!, to: SAFE }] }
    expect(safeTxBuilderChecksum(edited)).not.toBe(batch.meta.checksum)
  })

  it('writes value as a decimal string', () => {
    const paying = toSafeTxBuilderBatch({ chainId: 1, safe: SAFE, name: 'x', txs: [{ ...rescue, value: 10n ** 18n }] })
    expect(paying.transactions[0]!.value).toBe('1000000000000000000')
  })

  it('refuses an empty batch', () => {
    expect(() => toSafeTxBuilderBatch({ chainId: 1, safe: SAFE, name: 'x', txs: [] })).toThrow()
  })
})
