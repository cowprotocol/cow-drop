import type { CompiledRecipe, DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { formatUnits, type Address } from 'viem'
import { useCallback, useEffect, useState } from 'react'

import { bridgeStepOf, bridgedToken, describeBridge } from '../lib/bridgeOut.js'
import { blockExplorer } from '../lib/chain.js'
import { activateDrop, readDropStatus, type DropStatus } from '../lib/drop.js'
import { findToken, type TokenInfo } from '../lib/tokenList.js'
import { Tooltip } from './Tooltip.js'

/**
 * The bridge drop a swap pays, for when its post-hook did not run: what it holds, and a way to send it
 * on by hand.
 */
export function BridgeDropPanel({
  recipe,
  compiled,
  tokens,
  account,
  onMessage,
  onError,
}: {
  recipe: DropRecipeJson
  compiled: CompiledRecipe
  tokens: TokenInfo[]
  account: Address | null
  onMessage: (message: string | null) => void
  onError: (message: string | null) => void
}) {
  const step = bridgeStepOf(recipe)
  const token = step ? bridgedToken(step) : undefined
  const info = token ? findToken(tokens, token) : undefined
  const [status, setStatus] = useState<DropStatus | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    if (!token) return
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
      onMessage(`Bridge drop activated in ${hash}`)
      await refresh()
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <fieldset className="subsection">
      <legend>Bridge drop</legend>
      <dl className="facts">
        <dt>Address</dt>
        <dd>
          <a
            href={`${blockExplorer(compiled.deployment.chainId).url}/address/${compiled.address}`}
            target="_blank"
            rel="noreferrer"
          >
            <code>{compiled.address}</code> ↗
          </a>
        </dd>
        {step && (
          <>
            <dt>Sends</dt>
            <dd>{describeBridge(step)}</dd>
          </>
        )}
        <dt>Holds</dt>
        <dd>
          {status ? `${formatUnits(status.balance, info?.decimals ?? 18)} ${info?.symbol ?? ''}` : 'reading…'}
        </dd>
      </dl>
      <div className="actions">
        <Tooltip
          title="Activate bridge drop"
          trigger={
            <button
              onClick={() => void onActivate()}
              disabled={!account || busy || !status || status.balance === 0n || status.missing.length > 0}
            >
              {busy ? 'Activating…' : 'Activate bridge drop'}
            </button>
          }
        >
          <span>
            Each swap activates this drop from its post-hook, so it should hold nothing. If a solver
            skipped the hook, this sends what it holds on.
          </span>
          <span>The keeper does the same, if it is watching.</span>
        </Tooltip>
      </div>
    </fieldset>
  )
}
