import type { DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import type { ReactNode } from 'react'

import { chainLabel, explorerAddressUrl } from '../lib/chain.js'
import { isResumable, keeperLabel, keeperTooltip, type MergedDrop } from '../lib/dropList.js'
import { ForgetConfirm, ShareLink } from './DropActions.js'
import { AddressLine, CardFrame, DropCard } from './DropCard.js'

/**
 * One drop in the Drops tab: the same card as everywhere else, with this list's actions and the
 * keeper's view of it.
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
  recovering = false,
  canRecover = false,
  onRecover,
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
  /** A recovery is waiting on the wallet. One at a time, so every Recover button waits with it. */
  recovering?: boolean
  /** A wallet is connected to sign the request. */
  canRecover?: boolean
  onRecover?: (drop: MergedDrop) => void
}) {
  const showing = drop.address.toLowerCase() === currentAddress?.toLowerCase()
  const meta = (
    <span className="drop-row-meta">
      <KeeperTag drop={drop} />
      <span>
        <time dateTime={new Date(drop.at).toISOString()}>{atLabel(drop.at)}</time>
        {showing ? ' · showing now' : ''}
      </span>
    </span>
  )

  /*
   * No recipe, so no controls. Loading, activating and rescuing all need the exact `setupData` bytes,
   * and only their hash is on-chain — so the absence of a button here is not a UI gap, it is the truth
   * about what this browser can do with this row.
   */
  if (!drop.saved) {
    return (
      <li>
        <KeeperOnlyCard
          drop={drop}
          meta={meta}
          actions={
            onRecover ? (
              <button
                type="button"
                onClick={() => onRecover(drop)}
                disabled={recovering || !canRecover}
                title={canRecover ? undefined : 'Connect the owner wallet to sign for it'}
              >
                {recovering ? 'Waiting for your signature…' : 'Recover recipe'}
              </button>
            ) : null
          }
        />
      </li>
    )
  }

  const recipe = drop.saved.recipe
  return (
    <li>
      <DropCard
        drop={{ address: drop.address, recipe, savedAt: drop.saved.savedAt }}
        meta={meta}
        actions={
          <>
            <button type="button" onClick={() => onLoad(recipe)}>
              Load
            </button>
            {drop.canSend ? (
              <button type="button" onClick={() => onSend(drop)} disabled={sending}>
                {sending ? 'Sending…' : sendLabel(drop)}
              </button>
            ) : null}
            {/* Straight to the card, without replacing whatever is on the bench to send an address you have. */}
            <ShareLink recipe={recipe} />
            <button
              type="button"
              onClick={() => onForgetRequest(drop.key)}
              disabled={pendingForget}
              aria-expanded={pendingForget}
            >
              Forget
            </button>
          </>
        }
      >
        {pendingForget ? (
          <ForgetConfirm
            label={drop.label}
            keeperKeeps={Boolean(drop.saved.keeper || drop.keeper)}
            onCancel={onForgetCancel}
            onConfirm={() => onForget(drop)}
          />
        ) : null}
      </DropCard>
    </li>
  )
}

/**
 * `title` rather than a custom popover: the tag is a label, not a control. `aria-label` carries the
 * same sentence, since the tag text alone is the abbreviation.
 */
function KeeperTag({ drop }: { drop: MergedDrop }) {
  const tooltip = keeperTooltip(drop.keeperState, drop.keeper?.retiredReason)
  return (
    <span className={`keeper-tag ${tagClass(drop)}`} title={tooltip} aria-label={tooltip}>
      {keeperLabel(drop.keeperState, drop.keeper?.retiredReason)}
    </span>
  )
}

/** A drop only the keeper knows: what it reports, and why there is nothing to do with it here. */
function KeeperOnlyCard({ drop, meta, actions }: { drop: MergedDrop; meta: ReactNode; actions: ReactNode }) {
  const keeper = drop.keeper
  const explorer = explorerAddressUrl(drop.chainId, drop.address)
  return (
    <CardFrame
      label={drop.label}
      meta={meta}
      actions={actions}
      summary={
        <>
          <span className="drop-card-title">
            <span className="drop-kind">No recipe</span>
            <strong>{drop.label}</strong>
          </span>
          <AddressLine chainId={drop.chainId} address={drop.address} />
          {keeper && (
            <span className="drop-card-does">
              {keeper.watching ? 'Watched' : 'Not watched'} · {keeper.everFunded ? 'funded' : 'never funded'} ·{' '}
              {keeper.activations.length} {keeper.activations.length === 1 ? 'activation' : 'activations'}
            </span>
          )}
        </>
      }
      details={() => (
        <div className="drop-details">
          <dl className="facts">
            <dt>Network</dt>
            <dd>{chainLabel(drop.chainId)}</dd>
            <dt>Address</dt>
            <dd>
              {explorer ? (
                <a href={explorer} target="_blank" rel="noreferrer">
                  <code>{drop.address}</code> ↗
                </a>
              ) : (
                <code>{drop.address}</code>
              )}
            </dd>
            {drop.owner && (
              <>
                <dt>Owner</dt>
                <dd>
                  <code>{drop.owner}</code>
                </dd>
              </>
            )}
            {keeper && (
              <>
                <dt>Registered</dt>
                <dd>{new Date(keeper.registeredAt).toLocaleString()}</dd>
                <dt>Keeper status</dt>
                <dd>
                  {keeper.status}
                  {keeper.retiredReason ? `: ${keeper.retiredReason}` : ''}
                  {keeper.blockedReason ? ` (${keeper.blockedReason})` : ''}
                </dd>
                <dt>Funded</dt>
                <dd>{keeper.everFunded ? 'Yes, at least once' : 'Not yet'}</dd>
                <dt>Activations</dt>
                <dd>{keeper.activations.length}</dd>
              </>
            )}
          </dl>
          <p className="hint">
            Loading, activating and rescuing it all need its recipe, which only the keeper has.{' '}
            <strong>Recover recipe</strong> asks your wallet to sign, then brings back this one.
          </p>
        </div>
      )}
    />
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
    case 'checking':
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
