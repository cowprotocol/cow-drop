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
