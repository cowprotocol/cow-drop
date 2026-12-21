import { keccak256, stringToHex, toHex, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'

import { getDeployment } from './generated/deployments.js'
import {
  SHED_IMPLEMENTATION_SLOT,
  SHED_PRESIGN_STORAGE_SLOT,
  SHED_STATE_SLOT,
  expectedDropShed,
  readShedSlots,
  shedProblems,
  type ShedSlots,
} from './shedState.js'

// A canonical cow-shed 2.1.0 on mainnet (0xD6973b71C45819d35bf78E05D60D4311f5cc0778), as read.
const EXPECTED = {
  implementation: '0xF0D586aB0017fDfE2ACf4AB008B3Ddb2CF50bB09' as Address,
  trustedExecutor: '0x0a654985c5856Ab562237286f36d55c0FF637213' as Address,
}
const HEALTHY: ShedSlots = {
  code: '0x6080604052',
  implementation: '0x000000000000000000000000f0d586ab0017fdfe2acf4ab008b3ddb2cf50bb09',
  state: '0x00000000000000000000000a654985c5856ab562237286f36d55c0ff63721301',
  preSignStorage: '0x0000000000000000000000000000000000000000000000000000000000000000',
}
const OTHER = '0x000000000000000000000000000000000000dEaD'

describe('shed slots', () => {
  it('are the ones cow-shed declares', () => {
    expect(SHED_IMPLEMENTATION_SLOT).toBe(
      toHex(BigInt(keccak256(stringToHex('eip1967.proxy.implementation'))) - 1n, { size: 32 }),
    )
    expect(SHED_STATE_SLOT).toBe(keccak256(stringToHex('COWShed.State')))
    expect(SHED_PRESIGN_STORAGE_SLOT).toBe(toHex(BigInt(SHED_STATE_SLOT) + 2n, { size: 32 }))
  })
})

describe('shedProblems', () => {
  it('passes a shed as deployed', () => {
    expect(shedProblems(EXPECTED, HEALTHY)).toEqual([])
  })

  it('passes an undeployed address, whatever its storage reads', () => {
    expect(shedProblems(EXPECTED, { code: undefined, implementation: undefined, state: undefined, preSignStorage: undefined })).toEqual([])
    expect(shedProblems(EXPECTED, { ...HEALTHY, code: '0x', state: '0x00' })).toEqual([])
  })

  it('names each change on its own', () => {
    expect(shedProblems(EXPECTED, { ...HEALTHY, implementation: toHex(BigInt(OTHER), { size: 32 }) })).toEqual(['implementation'])
    expect(shedProblems(EXPECTED, { ...HEALTHY, state: `${HEALTHY.state!.slice(0, -2)}00` as Hex })).toEqual(['uninitialized'])
    expect(shedProblems(EXPECTED, { ...HEALTHY, state: toHex((BigInt(OTHER) << 8n) | 1n, { size: 32 }) })).toEqual(['trustedExecutor'])
    expect(shedProblems(EXPECTED, { ...HEALTHY, preSignStorage: toHex(BigInt(OTHER), { size: 32 }) })).toEqual(['preSignStorage'])
  })

  it('fails a deployed shed whose slots read empty', () => {
    expect(shedProblems(EXPECTED, { code: '0x60', implementation: '0x', state: undefined, preSignStorage: undefined })).toEqual([
      'implementation',
      'uninitialized',
      'trustedExecutor',
    ])
  })

  it('expects DropExecutor as the trusted executor of a drop', () => {
    const deployment = getDeployment(100)
    expect(expectedDropShed(deployment)).toEqual({
      implementation: deployment.shedImplementation,
      trustedExecutor: deployment.executor,
    })
  })
})

describe('readShedSlots', () => {
  it('reads the code and the three slots', async () => {
    const asked: string[] = []
    const client = {
      getCode: async ({ address }: { address: Address }) => (asked.push(`code ${address}`), '0x60' as Hex),
      getStorageAt: async ({ slot }: { address: Address; slot: Hex }) => (asked.push(slot), slot),
    }
    const slots = await readShedSlots(client, OTHER)
    expect(asked).toEqual([`code ${OTHER}`, SHED_IMPLEMENTATION_SLOT, SHED_STATE_SLOT, SHED_PRESIGN_STORAGE_SLOT])
    expect(slots).toEqual({
      code: '0x60',
      implementation: SHED_IMPLEMENTATION_SLOT,
      state: SHED_STATE_SLOT,
      preSignStorage: SHED_PRESIGN_STORAGE_SLOT,
    })
  })
})
