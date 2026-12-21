import type { Address, Hex } from 'viem'

import type { DropAddresses } from './types.js'

/** `bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1)` */
export const SHED_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
/** `keccak256('COWShed.State')`: `initialized` in the low byte, `trustedExecutor` in the next 20. */
export const SHED_STATE_SLOT: Hex = '0x68df44b1011761f481358c0f49a711192727fb02c377d697bcb0ea8ff8393ac0'
/** `State.preSignStorage`, two slots on: `State.nonces` takes the one in between. */
export const SHED_PRESIGN_STORAGE_SLOT: Hex = '0x68df44b1011761f481358c0f49a711192727fb02c377d697bcb0ea8ff8393ac2'

/** What `eth_getCode` and `eth_getStorageAt` return for a shed. */
export interface ShedSlots {
  code: Hex | undefined
  implementation: Hex | undefined
  state: Hex | undefined
  preSignStorage: Hex | undefined
}

export type ShedProblem = 'implementation' | 'uninitialized' | 'trustedExecutor' | 'preSignStorage'

export const SHED_PROBLEM_TEXT: Record<ShedProblem, string> = {
  implementation: 'implementation replaced',
  uninitialized: 'initialization cleared, so anyone can take it over',
  trustedExecutor: 'trusted executor replaced',
  preSignStorage: 'pre-sign storage set, which can let anyone run calls',
}

/** What a drop of `deployment` must hold: the shed implementation, with `DropExecutor` trusted. */
export function expectedDropShed(deployment: Pick<DropAddresses, 'executor' | 'shedImplementation'>) {
  return { implementation: deployment.shedImplementation, trustedExecutor: deployment.executor }
}

/**
 * Whether a deployed cow-shed — every drop is one — still has the configuration its address commits
 * to, so that funds sent there now are as safe as the address promises.
 *
 * Only the admin is fixed: it is an immutable of the proxy, and the address commits to it.
 * Everything else is storage, and one signed hook with a delegatecall can rewrite any of it, leaving
 * a backdoor for whatever arrives next. So every lasting authority in storage is read:
 *
 * - the implementation, which every call runs;
 * - `initialized`: once cleared, anyone may call `initialize` and name their own trusted executor;
 * - the trusted executor, which may run any calls as the shed;
 * - the pre-sign storage (cow-shed 2.x), which `executePreSignedHooks` consults for anyone.
 *
 * Raw storage, not view calls: a view call runs the very implementation being checked. An
 * undeployed address needs none of this, as the factory deploys and initializes it in one call.
 *
 * Takes the slots from {@link readShedSlots}. An empty list means safe to fund, provided the address
 * itself was derived locally (`deriveDropAddress`). Strict on purpose: any unexpected value counts.
 */
export function shedProblems(
  expected: { implementation: Address; trustedExecutor: Address },
  slots: ShedSlots,
): ShedProblem[] {
  if (!slots.code || slots.code === '0x') return []
  const state = word(slots.state)
  const problems: ShedProblem[] = []
  if (word(slots.implementation) !== BigInt(expected.implementation)) problems.push('implementation')
  if ((state & 0xffn) !== 1n) problems.push('uninitialized')
  if (((state >> 8n) & ADDRESS_MASK) !== BigInt(expected.trustedExecutor)) problems.push('trustedExecutor')
  if (word(slots.preSignStorage) !== 0n) problems.push('preSignStorage')
  return problems
}

/**
 * The four reads {@link shedProblems} needs, sent together. Takes a viem `PublicClient`. Throws if a
 * read fails: treat that as unknown, never as safe.
 */
export async function readShedSlots(
  client: {
    getCode(args: { address: Address }): Promise<Hex | undefined>
    getStorageAt(args: { address: Address; slot: Hex }): Promise<Hex | undefined>
  },
  address: Address,
): Promise<ShedSlots> {
  const [code, implementation, state, preSignStorage] = await Promise.all([
    client.getCode({ address }),
    client.getStorageAt({ address, slot: SHED_IMPLEMENTATION_SLOT }),
    client.getStorageAt({ address, slot: SHED_STATE_SLOT }),
    client.getStorageAt({ address, slot: SHED_PRESIGN_STORAGE_SLOT }),
  ])
  return { code, implementation, state, preSignStorage }
}

const ADDRESS_MASK = (1n << 160n) - 1n

const word = (value: Hex | undefined): bigint => (value && value !== '0x' ? BigInt(value) : 0n)
