import { SHED_PROBLEM_TEXT, type CompiledRecipe, type DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { formatUnits, type Address } from 'viem'
import { useCallback, useEffect, useState } from 'react'

import { activateDrop, readDropStatus, type DropStatus } from '../lib/drop.js'
import { consumedToken } from '../lib/receivers.js'
import { findToken } from '../lib/tokenList.js'
import { useTokenList } from '../lib/useTokenList.js'
import { DropCard } from './DropCard.js'
import { Tooltip } from './Tooltip.js'

/**
 * A drop this one's proceeds reach: what it holds, and a way to activate it by hand, for when a
 * post-hook did not run or nothing activates it on arrival.
 */
export function ReceiverDropPanel({
  recipe,
  compiled,
  paidIn,
  hooked,
  account,
  onMessage,
  onError,
}: {
  recipe: DropRecipeJson
  compiled: CompiledRecipe
  /** The token that arrives there, for a drop that takes any. */
  paidIn: Address
  /** Activated by the order that pays it, rather than only by the keeper or by hand. */
  hooked: boolean
  account: Address | null
  onMessage: (message: string | null) => void
  onError: (message: string | null) => void
}) {
  const tokens = useTokenList(compiled.deployment.chainId)
  const token = consumedToken(recipe) ?? paidIn
  const info = findToken(tokens, token)
  // A payment drop is activated with the token that paid it, which its own page does.
  const plain = !recipe.steps.some((step) => step.type === 'payment' || step.type === 'paymentViaHook')
  const [status, setStatus] = useState<DropStatus | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    try {
      setStatus(await readDropStatus(compiled, token))
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [compiled, token, onError])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const onActivate = async () => {
    if (!account) return
    setBusy(true)
    onError(null)
    onMessage(null)
    try {
      const { hash } = await activateDrop({ account, recipe })
      onMessage(`${recipe.label} was activated in ${hash}`)
      await refresh()
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const holds = !status
    ? 'Reading…'
    : status.changed.length > 0
      ? `Do not fund: ${status.changed.map((problem) => SHED_PROBLEM_TEXT[problem]).join('; ')}`
      : `Holds ${formatUnits(status.balance, info?.decimals ?? 18)} ${info?.symbol ?? ''}`

  return (
    <DropCard
      drop={{ address: compiled.address, recipe }}
      meta={holds}
      actions={
        plain && (
          <Tooltip
            title={`Activate ${recipe.label}`}
            trigger={
              <button
                type="button"
                onClick={() => void onActivate()}
                disabled={!account || busy || !status || status.balance === 0n || status.missing.length > 0}
              >
                {busy ? 'Activating…' : 'Activate'}
              </button>
            }
          >
            {hooked ? (
              <span>
                Each order activates this drop from its post-hook, so it should not hold anything for long.
                If a solver skipped the hook, this activates it by hand.
              </span>
            ) : (
              <span>Nothing activates this drop when tokens arrive. This does, from your wallet.</span>
            )}
            <span>The keeper does the same, if it is watching.</span>
          </Tooltip>
        )
      }
    />
  )
}
