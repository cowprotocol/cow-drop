import { hookActivationBlocker, type DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { Address } from 'viem'

import { chainLabel } from '../lib/chain.js'
import { consumedToken, describeDrop, dropKind, findKnownDrop, knownDrops, type KnownDrop } from '../lib/receivers.js'
import { findToken, type TokenInfo } from '../lib/tokenList.js'
import { useTokenList, useTokenLists } from '../lib/useTokenList.js'
import { ChainLogo } from './ChainLogo.js'
import { DropCard } from './DropCard.js'

/** What a drop must be to take a recipient's place. */
export interface DropConstraints {
  /** The chain it must be on: the recipe's own, or a bridge's destination. */
  chainId: number
  /** The token that arrives. A drop acting on another one is listed, but cannot be picked. */
  token?: Address
  /**
   * Who activates it. `hook`: the order that pays it, so it must run again on every arrival and price
   * nothing itself. `keeper`: what arrives waits there until the keeper, or you, activates it.
   */
  activation: 'hook' | 'keeper'
}

/** Why a drop cannot take this place, or null when it can. */
export function dropMismatch(recipe: DropRecipeJson, constraints: DropConstraints, tokens: TokenInfo[]): string | null {
  if (constraints.activation === 'hook') {
    const blocker = hookActivationBlocker(recipe)
    if (blocker) return `An order cannot activate it: ${blocker}.`
  }
  const wants = consumedToken(recipe)
  if (constraints.token && wants && wants.toLowerCase() !== constraints.token.toLowerCase()) {
    const symbol = (address: Address) => findToken(tokens, address)?.symbol ?? `${address.slice(0, 8)}…`
    return `It acts on ${symbol(wants)}, so ${symbol(constraints.token)} sent there would wait.`
  }
  return null
}

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`

const NO_TOKENS: TokenInfo[] = []

interface Row {
  drop: KnownDrop
  /** Everything a search can match, lowercased. */
  text: string
  why: string | null
}

/**
 * A dialog listing your drops, searchable, each one expandable to everything about it.
 *
 * With `constraints`, those that cannot take a recipient's place are greyed out with the reason. Without,
 * every drop on every chain is listed, with a chain filter.
 */
export function DropPicker({
  title,
  constraints,
  current,
  owner,
  action = 'Pick',
  onPick,
  onClose,
  onViewAll,
}: {
  title: ReactNode
  constraints?: DropConstraints
  /** The address already chosen, ticked when it is listed. */
  current?: string
  /** The owner of the drop being built, to flag a drop someone else owns. */
  owner?: string
  /** What picking does, as a verb: "Pick", "Load". */
  action?: string
  onPick: (drop: KnownDrop) => void
  onClose: () => void
  /** The way to the full list, for what this cannot do. */
  onViewAll?: () => void
}) {
  const [query, setQuery] = useState('')
  const [chainFilter, setChainFilter] = useState<number | null>(null)
  const [active, setActive] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const titleId = useId()

  // Read once per opening: the store does not change while the dialog is up.
  const all = useMemo(() => knownDrops(), [])
  const chains = useMemo(() => [...new Set(all.map((drop) => drop.recipe.chainId))], [all])
  const scope = constraints ? constraints.chainId : chainFilter
  const listed = useMemo(
    () => (scope === null ? all : all.filter((drop) => drop.recipe.chainId === scope)),
    [all, scope],
  )
  const lists = useTokenLists(constraints ? [constraints.chainId] : chains)
  const elsewhere = constraints ? all.length - listed.length : 0

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const built: Row[] = listed.map((drop) => {
      const tokens = lists.get(drop.recipe.chainId) ?? NO_TOKENS
      const text = [
        drop.recipe.label,
        drop.address,
        dropKind(drop.recipe),
        describeDrop(drop.recipe, tokens),
        chainLabel(drop.recipe.chainId),
      ]
      return {
        drop,
        text: text.join(' ').toLowerCase(),
        why: constraints ? dropMismatch(drop.recipe, constraints, tokens) : null,
      }
    })
    const found = needle ? built.filter((row) => row.text.includes(needle)) : built
    // What can be picked first, each half keeping its newest-first order.
    return [...found.filter((row) => !row.why), ...found.filter((row) => row.why)]
  }, [listed, lists, query, constraints?.chainId, constraints?.token, constraints?.activation])
  const pickable = rows.filter((row) => !row.why)

  useEffect(() => {
    searchRef.current?.focus()
  }, [])
  useEffect(() => {
    setActive((index) => Math.min(index, Math.max(0, pickable.length - 1)))
  }, [pickable.length])
  useEffect(() => {
    listRef.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
      return
    }
    // Only from the search box: Enter on a focused Details button toggles it, it does not pick.
    if (event.target !== searchRef.current) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((index) => Math.min(index + 1, pickable.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((index) => Math.max(index - 1, 0))
    } else if (event.key === 'Enter' && pickable[active]) {
      event.preventDefault()
      onPick(pickable[active].drop)
    }
  }

  const chain = constraints ? chainLabel(constraints.chainId) : null
  const tokens = constraints ? (lists.get(constraints.chainId) ?? NO_TOKENS) : NO_TOKENS
  const arriving = constraints?.token ? findToken(tokens, constraints.token)?.symbol : undefined

  return (
    <div className="picker-overlay" onClick={onClose}>
      <div
        className="picker-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <header className="picker-head">
          <h3 id={titleId}>{title}</h3>
          <button type="button" className="picker-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        {constraints ? (
          <p className="picker-terms">
            <span className="picker-term">
              <ChainLogo chainId={constraints.chainId} size={14} /> On {chain}
            </span>
            {constraints.token && (
              <span className="picker-term">Receives {arriving ?? short(constraints.token)}</span>
            )}
            <span className="picker-term">
              {constraints.activation === 'hook' ? 'Activated by the paying order' : 'Activated by the keeper or you'}
            </span>
          </p>
        ) : (
          chains.length > 1 && (
            <p className="picker-terms" role="group" aria-label="Network">
              <button
                type="button"
                className="picker-term"
                aria-pressed={chainFilter === null}
                onClick={() => setChainFilter(null)}
              >
                All networks
              </button>
              {chains.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="picker-term"
                  aria-pressed={chainFilter === id}
                  onClick={() => setChainFilter(id)}
                >
                  <ChainLogo chainId={id} size={14} /> {chainLabel(id)}
                </button>
              ))}
            </p>
          )
        )}
        <input
          ref={searchRef}
          className="picker-search"
          placeholder="Search by name, address, network or what it does"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-describedby={`${titleId}-keys`}
        />
        <span id={`${titleId}-keys`} hidden>
          Arrow keys move through the drops that can be picked, and Enter picks one.
        </span>
        {rows.length === 0 ? (
          <p className="picker-empty">
            {listed.length > 0
              ? 'Nothing matches.'
              : chain
                ? `No drops on ${chain} yet. Build one with any recipe, or your own steps, and save it: it is listed here.`
                : 'No saved drops yet. Build one with any recipe and save it: it is listed here.'}
          </p>
        ) : (
          <ul className="picker-list" ref={listRef}>
            {rows.map((row) => {
              const pick = () => onPick(row.drop)
              return (
                <li
                  key={`${row.drop.recipe.chainId}:${row.drop.address}`}
                  onMouseEnter={() => !row.why && setActive(pickable.indexOf(row))}
                >
                  <DropCard
                    drop={row.drop}
                    onSelect={pick}
                    selectDisabled={row.why !== null}
                    selectLabel={action}
                    active={!row.why && pickable[active] === row}
                    current={current?.toLowerCase() === row.drop.address.toLowerCase()}
                    note={row.why}
                    owner={owner}
                    meta={row.drop.savedAt ? <SavedOn at={row.drop.savedAt} /> : null}
                    detailsActions={
                      <button type="button" disabled={row.why !== null} onClick={pick}>
                        {action} this drop
                      </button>
                    }
                  />
                </li>
              )
            })}
          </ul>
        )}
        <p className="picker-foot">
          Drops whose recipe this browser has: saved, or opened from a link.
          {elsewhere > 0 && ` ${elsewhere} on other networks ${elsewhere === 1 ? 'is' : 'are'} not listed.`}
          {onViewAll && (
            <>
              {' '}
              <button type="button" className="link" onClick={onViewAll}>
                All drops, the keeper's included →
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  )
}

function SavedOn({ at }: { at: number }) {
  return (
    <time className="drop-card-date" dateTime={new Date(at).toISOString()}>
      {new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
    </time>
  )
}

/**
 * An address field that can also take one of your drops, picked from a dialog under `constraints`.
 * The drop it names, when this page knows it, is shown under it.
 */
export function RecipientField({
  label,
  value,
  onChange,
  placeholder = '0x…',
  constraints,
  pickerTitle,
  owner,
  onPick,
}: {
  label: ReactNode
  value: string
  onChange: (value: string) => void
  placeholder?: string
  constraints: DropConstraints
  pickerTitle: ReactNode
  /** The owner of the drop being built, to flag a drop someone else owns. */
  owner?: string
  /** What picking a drop does. Defaults to putting its address in the field. */
  onPick?: (drop: KnownDrop) => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const tokens = useTokenList(constraints.chainId)
  // `open`: a drop picked from the dialog was just noted.
  const known = useMemo(
    () => (value.trim() ? findKnownDrop(constraints.chainId, value.trim()) : null),
    [value, constraints.chainId, open],
  )
  const why = known ? dropMismatch(known, constraints, tokens) : null

  const close = () => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  return (
    <div className="recipient-field">
      <label>
        <span className="label-text">{label}</span>
        <span className="recipient-input">
          <input placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
          <button
            ref={triggerRef}
            type="button"
            className="recipient-pick"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
          >
            My drops
          </button>
        </span>
      </label>
      {known && (
        <DropCard
          drop={{ address: value.trim() as Address, recipe: known }}
          note={why}
          owner={owner}
          className="recipient-card"
        />
      )}
      {open && (
        <DropPicker
          title={pickerTitle}
          constraints={constraints}
          current={value}
          owner={owner}
          onClose={close}
          onPick={(drop) => {
            close()
            if (onPick) onPick(drop)
            else onChange(drop.address)
          }}
        />
      )}
    </div>
  )
}
