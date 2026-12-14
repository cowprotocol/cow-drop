import type { Address } from 'viem'

import { DEFAULT_POST_HOOK_GAS_LIMIT, type AppDataHook } from './hookOrder.js'
import { compileRecipe, type DropRecipeJson } from './recipe.js'
import { buildActivatePaymentTx, buildActivateTx } from './tx.js'

/**
 * Why an order's post-hook cannot activate `receiver`, or `null` when it can.
 *
 * The hook is fixed when the paying drop is built and runs again on every fill. So the receiver must
 * take another activation after its first, and must need nothing decided at activation time.
 */
export function hookActivationBlocker(receiver: DropRecipeJson): string | null {
  if (receiver.once) return 'it runs once, so every fill after the first would leave the tokens waiting there'
  if (receiver.steps.some((step) => step.type === 'convert')) {
    return 'a convert drop is priced by whoever activates it, which a hook fixed in advance cannot do'
  }
  return null
}

/**
 * The post-hook that activates `receiver` when an order paying it settles.
 *
 * Activation is permissionless, so the hook needs no signature. A payment drop is told which token
 * paid it, which is the paying order's buy token. If a solver skips the hook, or it reverts, the
 * settlement still goes through and the tokens wait in `receiver` for its next activation.
 */
export function dropActivationHook(params: {
  receiver: DropRecipeJson
  /** The token the paying order buys, and so the one `receiver` is paid in. */
  paidIn: Address
  gasLimit?: bigint
}): AppDataHook {
  const blocker = hookActivationBlocker(params.receiver)
  if (blocker) throw new Error(`an order cannot activate this drop: ${blocker}`)

  const { deployment, setupData } = compileRecipe(params.receiver)
  const owner = params.receiver.owner
  // A gasless convert activates like a payment: the hook names the token the drop approves, and the
  // keeper then posts its priced order without a hook.
  const payment = params.receiver.steps.some(
    (step) => step.type === 'payment' || step.type === 'paymentViaHook' || step.type === 'convertViaHook',
  )
  const call = payment
    ? buildActivatePaymentTx({ deployment, owner, setupData, sellToken: params.paidIn })
    : buildActivateTx({ deployment, owner, setupData })
  return { target: call.to, callData: call.data, gasLimit: params.gasLimit ?? DEFAULT_POST_HOOK_GAS_LIMIT }
}
