import type { Address, Hex } from 'viem'

import { DEFAULT_POST_HOOK_GAS_LIMIT, type AppDataHook } from './hookOrder.js'
import { buildActivateTx } from './tx.js'
import type { DropDeployment } from './types.js'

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
