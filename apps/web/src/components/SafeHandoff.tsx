import { toSafeTxBuilderBatch, type EvmCall } from '@cowprotocol/cow-drop-sdk'
import type { Address } from 'viem'
import { useEffect, useState } from 'react'

import { simulateAs, txBuilderLink, type OwnerWallet } from '../lib/safe.js'
import { CopyBlock } from './CopyBlock.js'

/**
 * Hands an owner-only transaction to the Safe that has to send it: checked as the Safe would run it, then
 * given as a Transaction Builder file, or as raw fields for any other multisig.
 */
export function SafeHandoff({
  chainId,
  owner,
  wallet,
  name,
  description,
  fileName,
  tx,
}: {
  chainId: number
  owner: Address
  wallet: Exclude<OwnerWallet, { kind: 'account' }>
  /** Shown in the Transaction Builder's batch list. */
  name: string
  description: string
  fileName: string
  /** The transaction, or why it cannot be built yet. */
  tx: { ok: true; value: EvmCall } | { ok: false; reason: string }
}) {
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null)
  const [checking, setChecking] = useState(false)

  // A check is about one transaction; any change to it makes the old answer wrong.
  const key = tx.ok ? `${tx.value.to}:${tx.value.value}:${tx.value.data}` : tx.reason
  useEffect(() => setCheck(null), [key])

  const runCheck = async () => {
    if (!tx.ok) return
    setChecking(true)
    const failure = await simulateAs(chainId, owner, tx.value)
    setCheck(failure === null ? { ok: true, text: 'It succeeds when the Safe sends it.' } : { ok: false, text: failure })
    setChecking(false)
  }

  const download = () => {
    if (!tx.ok) return
    const batch = toSafeTxBuilderBatch({ chainId, safe: owner, name, description, txs: [tx.value] })
    const url = URL.createObjectURL(new Blob([JSON.stringify(batch, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.click()
    URL.revokeObjectURL(url)
  }

  const builder = txBuilderLink(chainId, owner)

  return (
    <div>
      <p className="hint">
        {wallet.kind === 'safe'
          ? `The owner is a Safe (${wallet.threshold} of ${wallet.owners}), so it sends this itself.`
          : 'The owner is a contract wallet, so it sends this itself.'}{' '}
        Download the file and drop it into the Safe’s Transaction Builder, then confirm it with the
        Safe’s owners. Once it has executed, refresh balances here.
      </p>

      <div className="actions">
        <button onClick={() => void runCheck()} disabled={!tx.ok || checking}>
          {checking ? 'Checking…' : 'Check'}
        </button>
        <button onClick={download} disabled={!tx.ok}>
          Download for Transaction Builder
        </button>
        {builder && (
          <a className="button" href={builder} target="_blank" rel="noreferrer">
            Open Transaction Builder ↗
          </a>
        )}
      </div>

      {!tx.ok && <p className="hint">{tx.reason}</p>}
      {check && (
        <p className={check.ok ? 'ok' : 'error'} role={check.ok ? undefined : 'alert'}>
          {check.text}
        </p>
      )}

      {tx.ok && (
        <details className="subsection">
          <summary>Raw transaction, for another multisig</summary>
          <CopyBlock
            label="Transaction"
            hint="Sent from the owner. Value is in wei."
            command={JSON.stringify({ to: tx.value.to, value: tx.value.value.toString(), data: tx.value.data }, null, 2)}
          />
        </details>
      )}
    </div>
  )
}
