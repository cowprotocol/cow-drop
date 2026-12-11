import type { DropRecipeJson } from '@cowprotocol/cow-drop-sdk'

import { isResumable, keeperLabel, keeperTooltip, type MergedDrop } from '../lib/dropList.js'
import { routeHash } from '../lib/route.js'
import { ChainTag } from './ChainTag.js'

/**
 * One drop in a list.
 *
 * Split out of the old saved-drops panel so the builder and the Drops tab render the *same* rows. The
 * Forget confirmation below is the most safety-critical copy in the app; it is deliberately identical
 * in both places, which is only guaranteed by there being one copy of it.
 */
export function DropRow({
  drop,
  currentAddress,
  pendingForget,
  sending,
  onLoad,
  onSend,
  onForget,
  onForgetRequest,
  onForgetCancel,
}: {
  drop: MergedDrop
  currentAddress: string | null
  /** Whether this row's Forget was clicked and is waiting to be confirmed. */
  pendingForget: boolean
  /** Whether this row is being handed to the keeper right now. */
  sending: boolean
  onLoad: (recipe: DropRecipeJson) => void
  onSend: (drop: MergedDrop) => void
  onForget: (drop: MergedDrop) => void
  onForgetRequest: (key: string) => void
  onForgetCancel: () => void
}) {
  /*
   * No recipe, so no controls. Loading, activating and rescuing all need the exact `setupData` bytes,
   * and only their hash is on-chain — so the absence of a button here is not a UI gap, it is the truth
   * about what this browser can do with this row.
   */
  const readOnly = drop.saved === undefined

  return (
    <li>
      <div className="saved-main">
        <strong>{drop.label}</strong>
        <code>{drop.address}</code>
        <span className="saved-meta">
          {/* The chain, and the way out to this drop on its explorer — the same tag every list uses. */}
          <ChainTag chainId={drop.chainId} address={drop.address} />
          {' · '}
          <time dateTime={new Date(drop.at).toISOString()}>{atLabel(drop.at)}</time>
          {drop.address.toLowerCase() === currentAddress?.toLowerCase() ? ' · showing now' : ''}
        </span>
        {/*
         * `title` rather than a custom popover: the tag is a label, not a control, and the sentence
         * behind it is a nicety — a hand-rolled tooltip here would have to solve focus, dismissal and
         * touch for something nobody has to read. `aria-label` carries the same sentence, since the tag
         * text alone is the abbreviation.
         */}
        <span
          className={`keeper-tag ${tagClass(drop)}`}
          title={keeperTooltip(drop.keeperState, drop.keeper?.retiredReason)}
          aria-label={keeperTooltip(drop.keeperState, drop.keeper?.retiredReason)}
        >
          {keeperLabel(drop.keeperState, drop.keeper?.retiredReason)}
        </span>
        {/* Whose it is, so it is obvious why a row is in the other-accounts group. */}
        {readOnly && drop.owner ? <span className="saved-meta">owner {drop.owner}</span> : null}
      </div>

      {readOnly ? null : (
        <div className="saved-actions">
          <button onClick={() => onLoad(drop.saved!.recipe)}>Load</button>
          {drop.canSend ? (
            <button onClick={() => onSend(drop)} disabled={sending}>
              {sending ? 'Sending…' : sendLabel(drop)}
            </button>
          ) : null}
          {/*
            Straight to the card, without loading the drop first. Sharing one of these is a thing you
            do *to* a row — asking someone to pay it — and routing that through Load meant replacing
            whatever was on the bench to send an address you already had.

            A new tab, so the list you were working through stays where it is.
          */}
          <a
            className="button"
            href={routeHash({ tab: 'share', recipe: drop.saved!.recipe })}
            target="_blank"
            rel="noreferrer"
          >
            Share ↗
          </a>
          <button onClick={() => onForgetRequest(drop.key)} disabled={pendingForget} aria-expanded={pendingForget}>
            Forget
          </button>
        </div>
      )}

      {pendingForget ? (
        <div className="saved-confirm warn-box" role="alertdialog" aria-label={`Forget ${drop.label}?`}>
          <p>
            <strong>This can cost you the drop.</strong> Forgetting only deletes the recipe from this
            browser — nothing on-chain changes and any funds stay where they are. But the recipe is what
            activates the drop and the only record of its address here, so unless you kept the
            downloaded <code>.drop.json</code>, whatever the drop holds now or receives later is out of
            reach for good.
          </p>
          {drop.saved?.keeper || drop.keeper ? (
            <p>
              The keeper also keeps this drop, and telling it to stop needs the recipe you are about to
              delete.
            </p>
          ) : null}
          <div className="saved-actions">
            {/* Cancel first and focused: the safe choice is where a second click already is. */}
            <button autoFocus onClick={onForgetCancel}>
              Cancel
            </button>
            <button className="danger" onClick={() => onForget(drop)}>
              Forget anyway
            </button>
          </div>
        </div>
      ) : null}
    </li>
  )
}

/** What the send button says: a drop the keeper lost or you paused goes back, the rest go for the first time. */
function sendLabel(drop: MergedDrop): string {
  if (drop.keeperState === 'held') return 'Resume keeper'
  if (drop.keeperState === 'missing') return 'Send again'
  return 'Send to keeper'
}

/**
 * Green while watched, amber where sending it would help, red where it was sent and lost. Dashed for
 * unreachable, which is not knowing rather than a finding, and muted where there is nothing to do.
 */
function tagClass(drop: MergedDrop): string {
  switch (drop.keeperState) {
    case 'watching':
      return 'ok'
    case 'missing':
      return 'error'
    case 'none':
      return 'warn'
    case 'unreachable':
      return 'unknown'
    case 'held':
      // Paused by you is a door still open; retired for a terminal reason, no re-registering helps.
      return isResumable(drop.keeper?.retiredReason) ? 'warn' : 'muted'
    default:
      return 'muted'
  }
}

/**
 * Date and time, to the minute.
 *
 * The minute matters more than it looks: these addresses differ by a parameter you may not remember
 * changing, and several get created in one sitting. A date alone cannot tell two of them apart.
 */
function atLabel(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
}
