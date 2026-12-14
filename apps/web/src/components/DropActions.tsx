import type { DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { useState } from 'react'

import { routeHash } from '../lib/route.js'

/**
 * Actions on a drop, each written once so every place that offers one behaves the same.
 *
 * Copy and Share hand the address to someone else, the moment its recipe has to survive: both call
 * `onRemember` first, and unconditionally.
 */

export function CopyAddressButton({ address, onRemember }: { address: string; onRemember?: () => void }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    // Remembered before the clipboard, which can refuse for reasons unrelated to the drop.
    onRemember?.()
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Nothing useful to say: the address is on screen in full, and selectable.
    }
  }
  return (
    <button type="button" onClick={() => void copy()}>
      {copied ? 'Copied' : 'Copy'}
    </button>
  )
}

/** The share card, in a new tab so whatever list it was opened from stays where it is. */
export function ShareLink({ recipe, onRemember }: { recipe: DropRecipeJson; onRemember?: () => void }) {
  return (
    <a className="button" href={routeHash({ tab: 'share', recipe })} target="_blank" rel="noreferrer" onClick={onRemember}>
      Share ↗
    </a>
  )
}

/**
 * Forget asks first, inline rather than with `confirm()`: the reason to hesitate is specific to the
 * drop, whether a keeper holds it and which address is about to go, and a browser dialog shows none of
 * that. The most safety-critical copy in the app, so there is one copy of it.
 */
export function ForgetConfirm({
  label,
  keeperKeeps,
  onCancel,
  onConfirm,
}: {
  label: string
  /** The keeper also holds it, and telling it to stop needs the recipe. */
  keeperKeeps: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div className="saved-confirm warn-box" role="alertdialog" aria-label={`Forget ${label}?`}>
      <p>
        <strong>This can cost you the drop.</strong> Forgetting only deletes the recipe from this
        browser — nothing on-chain changes and any funds stay where they are. But the recipe is what
        activates the drop and the only record of its address here, so unless you kept the
        downloaded <code>.drop.json</code>, whatever the drop holds now or receives later is out of
        reach for good.
      </p>
      {keeperKeeps ? (
        <p>
          The keeper also keeps this drop, and telling it to stop needs the recipe you are about to
          delete.
        </p>
      ) : null}
      <div className="saved-actions">
        {/* Cancel first and focused: the safe choice is where a second click already is. */}
        <button type="button" autoFocus onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="danger" onClick={onConfirm}>
          Forget anyway
        </button>
      </div>
    </div>
  )
}
