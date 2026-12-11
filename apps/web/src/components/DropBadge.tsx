import type { DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { useRef, useState } from 'react'
import type { Address } from 'viem'

import { CopyAddressButton, ShareLink } from './DropActions.js'
import { DropCard } from './DropCard.js'
import { DropPicker } from './DropPicker.js'
import { QrZoom } from './QrZoom.js'

/**
 * The drop on the bench, in the header: a QR to hold up, the address in full, the two ways it leaves
 * this page, and everything about it behind Details.
 *
 * Deliberately not a second copy of step 3: no "keep the recipe" warning and no download, which belong
 * where the address is first produced.
 */
export function DropBadge({
  recipe,
  address,
  onRemember,
  onLoad,
  onViewAll,
}: {
  recipe: DropRecipeJson
  address: Address
  /** Copying or sharing hands the address to someone else — a moment the recipe has to survive. */
  onRemember: () => void
  /** Switch the builder to another drop. */
  onLoad: (recipe: DropRecipeJson) => void
  /** Leave for the full list, which can do things this cannot — forget, rescue, read keeper state. */
  onViewAll: () => void
}) {
  const [picking, setPicking] = useState(false)
  const changeRef = useRef<HTMLButtonElement>(null)
  const close = () => {
    setPicking(false)
    changeRef.current?.focus()
  }

  return (
    <>
      <DropCard
        drop={{ address, recipe }}
        variant="bench"
        className="drop-badge"
        leading={<QrZoom value={address} label={recipe.label} />}
        actions={
          <>
            <button ref={changeRef} type="button" aria-haspopup="dialog" onClick={() => setPicking(true)}>
              Change
            </button>
            <CopyAddressButton address={address} onRemember={onRemember} />
            <ShareLink recipe={recipe} onRemember={onRemember} />
          </>
        }
      />
      {picking && (
        <DropPicker
          title="Open another drop"
          action="Load"
          current={address}
          onClose={close}
          onPick={(drop) => {
            close()
            const same = drop.recipe.chainId === recipe.chainId && drop.address.toLowerCase() === address.toLowerCase()
            if (!same) onLoad(drop.recipe)
          }}
          onViewAll={() => {
            setPicking(false)
            onViewAll()
          }}
        />
      )}
    </>
  )
}
