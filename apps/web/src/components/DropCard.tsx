import { compileRecipe } from '@cowprotocol/cow-drop-sdk'
import { useMemo, useState, type ReactNode } from 'react'
import { isAddress, type Address } from 'viem'

import { chainLabel, explorerAddressUrl } from '../lib/chain.js'
import { consumedToken, deliveryOf, describeDrop, dropKind, findKnownDrop, type KnownDrop } from '../lib/receivers.js'
import { routeHash } from '../lib/route.js'
import { findToken } from '../lib/tokenList.js'
import { useTokenList } from '../lib/useTokenList.js'
import { ChainLogo } from './ChainLogo.js'
import { StepTable } from './StepTable.js'

/**
 * One drop, drawn the same way everywhere: a summary, a details panel behind one toggle, and the
 * actions the place it is shown in offers.
 */

/** What kind of drop it is, as a small badge. */
export function DropKindBadge({ drop }: { drop: KnownDrop }) {
  return <span className="drop-kind">{dropKind(drop.recipe)}</span>
}

/** The address line: the chain's mark, then the address, linked to the explorer when shown in full. */
/**
 * The whole address, linked to the explorer: a shortened one cannot be checked against anything.
 * `link={false}` inside a card you pick from, whose summary is a button a link cannot sit in.
 */
export function AddressLine({
  chainId,
  address,
  link = true,
  bench = false,
}: {
  chainId: number
  address: string
  link?: boolean
  /** The drop on the bench, which names its chain elsewhere. */
  bench?: boolean
}) {
  const explorer = link ? explorerAddressUrl(chainId, address) : null
  return (
    <span className="drop-card-address" title={`${chainLabel(chainId)} · ${address}`}>
      <ChainLogo chainId={chainId} size={bench ? 16 : 13} />
      {explorer ? (
        <a href={explorer} target="_blank" rel="noreferrer" title={`View on ${chainLabel(chainId)}`}>
          <code>{address}</code>
        </a>
      ) : (
        <code>{address}</code>
      )}
      {!bench && <span className="drop-card-chain">{chainLabel(chainId)}</span>}
    </span>
  )
}

/** Everything about a drop, for checking it is the one you mean. */
export function DropDetails({
  drop,
  owner,
  openable = true,
  children,
}: {
  drop: KnownDrop
  owner?: string
  /** Offer to open it in the builder: not for the drop already open there. */
  openable?: boolean
  children?: ReactNode
}) {
  const recipe = drop.recipe
  const explorer = explorerAddressUrl(recipe.chainId, drop.address)
  const tokens = useTokenList(recipe.chainId)
  const compiled = useMemo(() => compileRecipe(recipe), [recipe])
  const symbol = (address: Address) => findToken(tokens, address)?.symbol ?? address
  const wants = consumedToken(recipe)
  const delivery = deliveryOf(recipe)
  const next = delivery ? findKnownDrop(delivery.chainId, delivery.address) : null
  const otherOwner = owner && isAddress(owner) && owner.toLowerCase() !== recipe.owner.toLowerCase()

  return (
    <div className="drop-details">
      <dl className="facts">
        <dt>Network</dt>
        <dd>{chainLabel(recipe.chainId)}</dd>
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
        <dt>Owner</dt>
        <dd>
          <code>{recipe.owner}</code>
          {otherOwner && (
            <span className="drop-card-note">
              {' '}
              Not the owner of the drop you are building. Whoever it is can rescue what lands there.
            </span>
          )}
        </dd>
        <dt>Runs</dt>
        <dd>{recipe.once ? 'Once: later arrivals wait there' : 'Again on every arrival'}</dd>
        <dt>Acts on</dt>
        <dd>{wants ? symbol(wants) : 'Any token'}</dd>
        {delivery && (
          <>
            <dt>Then sends to</dt>
            <dd>
              {delivery.address.toLowerCase() === recipe.owner.toLowerCase() ? (
                'Its owner'
              ) : next ? (
                <>
                  <strong>{next.label}</strong>, <code>{delivery.address}</code>
                </>
              ) : (
                <code>{delivery.address}</code>
              )}
              {delivery.chainId !== recipe.chainId && ` on ${chainLabel(delivery.chainId)}`}
            </dd>
          </>
        )}
        {drop.savedAt && (
          <>
            <dt>Saved</dt>
            <dd>{new Date(drop.savedAt).toLocaleString()}</dd>
          </>
        )}
      </dl>
      <StepTable setupData={compiled.setupData} deployment={compiled.deployment} />
      {(children || openable) && (
        <div className="drop-details-actions">
          {children}
          {openable && (
            <a href={routeHash({ tab: 'recipes', recipe })} target="_blank" rel="noreferrer">
              Open it in a new tab ↗
            </a>
          )}
        </div>
      )}
    </div>
  )
}

/** Shared by every card: what the frame around a summary takes. */
interface FrameProps {
  /** `row` for lists; `bench` for the drop being built. */
  variant?: 'row' | 'bench'
  /** Before the summary, such as a QR. */
  leading?: ReactNode
  /** Beside the summary: a date, a balance, a state. */
  meta?: ReactNode
  /** The buttons this place offers, before the details toggle. */
  actions?: ReactNode
  /** Makes the summary a button, for a list you pick from. */
  onSelect?: () => void
  selectDisabled?: boolean
  /** What selecting does, for a screen reader: "Pick", "Load". */
  selectLabel?: string
  /** Highlighted, as the keyboard's place in a list. */
  active?: boolean
  defaultOpen?: boolean
  className?: string
  /** Under everything, inside the card: a confirmation, say. */
  children?: ReactNode
}

/** The card around a summary: its actions, the details toggle, and the details, built only when open. */
export function CardFrame({
  label,
  summary,
  details,
  variant = 'row',
  leading,
  meta,
  actions,
  onSelect,
  selectDisabled = false,
  selectLabel,
  active = false,
  defaultOpen = false,
  className,
  children,
}: FrameProps & { label: string; summary: ReactNode; details: () => ReactNode }) {
  const [open, setOpen] = useState(defaultOpen)
  const classes = [
    'drop-card',
    `drop-card-${variant}`,
    active && 'is-active',
    selectDisabled && 'is-disabled',
    open && 'is-open',
    className,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={classes}>
      <div className="drop-card-head">
        {leading}
        {onSelect ? (
          <button
            type="button"
            className="drop-card-main drop-card-select"
            disabled={selectDisabled}
            onClick={onSelect}
            aria-label={selectLabel ? `${selectLabel} ${label}` : undefined}
          >
            {summary}
          </button>
        ) : (
          <div className="drop-card-main">{summary}</div>
        )}
        {meta && <div className="drop-card-meta">{meta}</div>}
        <div className="drop-card-actions">
          {actions}
          <button
            type="button"
            className="drop-card-toggle"
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} the details of ${label}`}
            onClick={() => setOpen((previous) => !previous)}
          >
            {open ? 'Hide' : 'Details'} <span aria-hidden="true">{open ? '▴' : '▾'}</span>
          </button>
        </div>
      </div>
      {open && details()}
      {children}
    </div>
  )
}

/** A drop whose recipe this page has. */
export function DropCard({
  drop,
  note,
  current = false,
  owner,
  detailsActions,
  ...frame
}: FrameProps & {
  drop: KnownDrop
  /** A line under the summary, such as why it cannot be picked. */
  note?: ReactNode
  /** The one already chosen. */
  current?: boolean
  /** The owner of the drop being built, which the details compare this drop's owner against. */
  owner?: string
  /** At the foot of the details, so a long step table does not have to be scrolled back up. */
  detailsActions?: ReactNode
}) {
  // Cached per chain, so a list of cards loads it once.
  const tokens = useTokenList(drop.recipe.chainId)
  const label = drop.recipe.label

  return (
    <CardFrame
      {...frame}
      label={label}
      summary={
        <>
          <span className="drop-card-title">
            <DropKindBadge drop={drop} />
            <strong>{label}</strong>
            {current && <span className="drop-card-tick"> ✓</span>}
          </span>
          <AddressLine
            chainId={drop.recipe.chainId}
            address={drop.address}
            link={!frame.onSelect}
            bench={frame.variant === 'bench'}
          />
          <span className="drop-card-does">{describeDrop(drop.recipe, tokens)}</span>
          {note && <span className="drop-card-note">{note}</span>}
        </>
      }
      details={() => (
        <DropDetails drop={drop} owner={owner} openable={frame.variant !== 'bench'}>
          {detailsActions}
        </DropDetails>
      )}
    />
  )
}
