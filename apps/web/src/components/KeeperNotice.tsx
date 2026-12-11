import { getDropChain, type DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { useEffect, useState } from 'react'

import { readKeeperHealth, type KeeperHealth } from '../lib/keeper.js'

/** Often enough to notice an outage before funding into it, rarely enough to cost nothing. */
const REFRESH_MS = 60_000

/** What each problem means for someone about to fund a drop. */
const SENTENCES: Record<string, string> = {
  'keeper-stalled':
    'has stopped activating drops. A drop funded now will sit untouched until it recovers, unless you activate it yourself.',
  'watch-tower-stalled':
    'has stopped posting orders. A drop can still activate, but its order will not reach the order book until this recovers.',
  unreachable: 'cannot be reached, so nothing is watching drops there. You can still activate a drop yourself.',
}

/**
 * `payer-below-floor`, for the recipe on screen. A gasless drop's order costs the keeper no gas, so
 * an empty payer only matters to the rest — and to a payment made in the token it asks for, which
 * is forwarded by transaction.
 */
function payerSentence(recipe: DropRecipeJson | undefined): string | null {
  if (recipe?.steps.some((step) => step.type === 'sellBalanceViaHook')) return null
  if (recipe?.steps.some((step) => step.type === 'paymentViaHook')) {
    return 'is out of gas money. A payment in another token still settles gaslessly, but one in the token asked for waits until you forward it yourself.'
  }
  if (recipe?.steps.some((step) => step.type === 'convertViaHook')) {
    return 'is out of gas money. Arrivals still convert gaslessly, but one already in the token asked for waits until you forward it yourself.'
  }
  return 'is out of gas money, so it is not paying for activations. Gasless drops still go through, and you can activate any other drop yourself.'
}

/**
 * Says so when the keeper for `chainId` is not doing its job.
 *
 * A keeper that fails every pass still answers every request, so without this the page went on
 * offering "hand to keeper" and showing drops as watched while nothing was being activated. Silent
 * while the keeper is healthy, and absent when none is configured.
 */
export function KeeperNotice({ chainId, recipe }: { chainId: number; recipe?: DropRecipeJson }) {
  const [health, setHealth] = useState<KeeperHealth | null>(null)

  useEffect(() => {
    let live = true
    const refresh = () =>
      void readKeeperHealth(chainId).then((next) => {
        if (live) setHealth(next)
      })

    setHealth(null)
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [chainId])

  const notes = (health?.problems ?? []).flatMap((problem) => {
    const sentence =
      problem === 'payer-below-floor' ? payerSentence(recipe) : (SENTENCES[problem] ?? `reports a problem: ${problem}.`)
    return sentence ? [{ problem, sentence }] : []
  })
  if (notes.length === 0) return null
  const chain = getDropChain(chainId)?.name ?? `chain ${chainId}`

  return (
    <div className="keeper-notice" role="alert">
      {notes.map(({ problem, sentence }) => (
        <p key={problem}>
          <strong>The keeper on {chain}</strong> {sentence}
        </p>
      ))}
    </div>
  )
}
