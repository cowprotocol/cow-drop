import { getDropChain } from '@cowprotocol/cow-drop-sdk'
import type { DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import type { Address } from 'viem'
import { useMemo, useState } from 'react'

import { DropRow } from '../components/DropRow.js'
import {
  ALL,
  ChainFilterSelect,
  OwnerFilterSelect,
  ownerMatches,
  type ChainFilter,
  type OwnerFilter,
} from '../components/ListFilters.js'
import { Section } from '../components/Section.js'
import { Tooltip } from '../components/Tooltip.js'
import { RETRY_MS, useDropList } from '../components/DropList.js'
import { chainLabel, isUserRejection, signTypedDataWith } from '../lib/chain.js'
import type { MergedDrop } from '../lib/dropList.js'
import { exportKeeperRecipes, keeperUrl, registerWithKeeper } from '../lib/keeper.js'
import { markSentToKeeper, saveDrop } from '../lib/storage.js'

/**
 * Every drop associated with the connected account, from both sides that know anything about one.
 *
 * The two sources answer different questions and neither is complete. This browser holds the recipes,
 * which is the only thing that can activate or rescue a drop — but it only knows what *it* saved. The
 * keeper knows what was registered from anywhere, but hands out no recipes. So the tab shows both and
 * says which is which, rather than merging them into a list that implies more than it can do.
 */
export function DropsTab({
  account,
  revision,
  currentAddress,
  onLoad,
  onError,
}: {
  account: Address | null
  /** Bumped by the shell whenever a drop is written, so this re-reads `localStorage`. */
  revision: number
  currentAddress: Address | null
  /** Loads the recipe *and* moves to the Recipes tab — a load that left you here looks like nothing. */
  onLoad: (recipe: DropRecipeJson) => void
  /** The page-level error, shown as a toast, for a keeper refusing a drop sent from here. */
  onError: (message: string | null) => void
}) {
  const { groups, remotes, failedChains, remoteFailed, loading, total, reload, forget } = useDropList(
    account,
    revision,
  )
  /** Key of the drop whose Forget was clicked, waiting to be confirmed. */
  const [pendingForget, setPendingForget] = useState<string | null>(null)
  /** Keys of the drops being handed to the keeper right now. */
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set())
  /** The recipe recovery below: in flight, how many came back, and why it did not. */
  const [recovering, setRecovering] = useState(false)
  const [recovered, setRecovered] = useState<number | null>(null)
  const [recoverError, setRecoverError] = useState<string | null>(null)
  const hasKeeper = keeperUrl() !== null
  /** The chains a keeper answered for, named: "Gnosis, Base and Polygon". */
  const keeperChains = remotes.length > 0 ? listNames(remotes.map((remote) => remote.chainId)) : null

  /*
   * With no wallet connected there is no account to compare an owner against, so nothing is "somebody
   * else's" — every saved recipe is simply one this browser holds. Grouping them under "other accounts"
   * and collapsing it would hide the whole list behind a heading that is not even true yet.
   */
  const primary = account ? groups.mine : groups.otherOwners
  const others = account ? groups.otherOwners : []

  /*
   * The same two filters the activity feed has, over the same kind of list.
   *
   * Applied to the primary group only. "Other accounts" is already an owner filter — it is the rows
   * whose owner is not the connected one — and filtering a filter would be two controls disagreeing
   * about the same question.
   */
  const [chain, setChain] = useState<ChainFilter>(ALL)
  const [owner, setOwner] = useState<OwnerFilter>(ALL)

  const shown = useMemo(
    () =>
      primary.filter(
        (drop) => (chain === ALL || drop.chainId === chain) && ownerMatches(owner, drop.owner),
      ),
    [primary, chain, owner],
  )

  /** The rows on screen that sending would help, for the button that sends them all. */
  const unsent = shown.filter((drop) => drop.canSend)

  /**
   * Hand drops to their chains' keepers, one at a time. A refusal does not stop the rest: each is its
   * own registration, and the toast names every one that failed.
   */
  const send = async (drops: MergedDrop[]) => {
    onError(null)
    setSending(new Set(drops.map((drop) => drop.key)))
    const failures: string[] = []
    for (const drop of drops) {
      const saved = drop.saved!
      try {
        await registerWithKeeper({
          recipe: saved.recipe,
          address: saved.address,
          appDataDocuments: saved.appDataDocuments,
        })
        markSentToKeeper({ address: saved.address, chainId: saved.chainId, url: keeperUrl(saved.chainId) ?? '' })
      } catch (cause) {
        failures.push(`${drop.label}: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
      setSending((current) => new Set([...current].filter((key) => key !== drop.key)))
    }
    if (failures.length > 0) {
      const sent = drops.length - failures.length
      const head = drops.length > 1 ? `Sent ${sent} of ${drops.length} to the keeper. ` : ''
      onError(head + failures.join(' · '))
    }
    reload()
  }

  /**
   * Every keeper-only drop, or just `only`. One signature covers every chain a keeper runs from the
   * same payer, so the wallet is not switched and the prompt comes once.
   */
  const recover = async (only?: MergedDrop) => {
    if (!account) return
    const chains = only ? [only.chainId] : [...new Set(groups.keeperOnly.map((drop) => drop.chainId))]
    if (chains.length === 0) return

    setRecovering(true)
    setRecovered(null)
    setRecoverError(null)
    try {
      const { drops, failures } = await exportKeeperRecipes({
        owner: account,
        chainIds: chains,
        drop: only?.address,
        // The signature names no chain, so whichever the wallet is on signs it.
        sign: (typedData) => signTypedDataWith(chains[0]!, account, typedData),
      })
      // `saveDrop` re-derives the address, so a recipe that does not hash to it never lands.
      for (const drop of drops) saveDrop({ address: drop.address, recipe: drop.recipe })
      setRecovered(drops.length)
      if (drops.length > 0) reload()
      if (failures.length > 0) {
        setRecoverError(
          `Nothing came back from ${failures
            .map((failure) => `${chainLabel(failure.chainId)} (${failure.message})`)
            .join(', ')}.`,
        )
      }
    } catch (cause) {
      setRecoverError(
        isUserRejection(cause)
          ? 'Signature rejected — nothing was fetched.'
          : cause instanceof Error
            ? cause.message
            : String(cause),
      )
    } finally {
      setRecovering(false)
    }
  }

  const rows = (drops: MergedDrop[]) => (
    <ul className="drop-card-list drop-list">
      {drops.map((drop) => (
        <DropRow
          key={drop.key}
          drop={drop}
          currentAddress={currentAddress}
          pendingForget={pendingForget === drop.key}
          sending={sending.has(drop.key)}
          onLoad={onLoad}
          onSend={(target) => void send([target])}
          recovering={recovering}
          canRecover={account !== null}
          onRecover={(target) => void recover(target)}
          onForget={(target) => {
            forget(target)
            setPendingForget(null)
          }}
          onForgetRequest={setPendingForget}
          onForgetCancel={() => setPendingForget(null)}
        />
      ))}
    </ul>
  )

  return (
    <>
      {/*
        Open, unlike the panels below it. This is what the tab is for — the rest are answers to
        questions you arrived with, and they stay folded so this one is not pushed off the screen by
        them. The counts in their headings are what makes that safe: a closed panel still says
        whether there is anything inside it.
      */}
      <Section title={<>Your drops <Count n={primary.length} /></>}>
        <p className="hint">
          Kept in this browser only. Download the <code>.drop.json</code> for anything you care about.
          <Tooltip title="Why it matters">
            A recipe is the only way to activate or recover its drop. Clearing site data loses these,
            and nobody can reconstruct them for you.
          </Tooltip>
        </p>

        <div className="drop-list-toolbar">
          <div className="saved-actions">
            <button onClick={reload} disabled={loading}>
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
            {unsent.length > 1 ? (
              <button onClick={() => void send(unsent)} disabled={sending.size > 0}>
                {sending.size > 0 ? 'Sending…' : `Send ${unsent.length} to keeper`}
              </button>
            ) : null}
          </div>
          {primary.length > 0 && (
            <div className="list-filters">
              <ChainFilterSelect
                chainIds={primary.map((drop) => drop.chainId)}
                value={chain}
                onChange={setChain}
                noun="drop"
                total={primary.length}
              />
              <OwnerFilterSelect
                owners={primary.map((drop) => drop.owner)}
                value={owner}
                onChange={setOwner}
                noun="drop"
                total={primary.length}
                account={account}
              />
            </div>
          )}
        </div>

        {total === 0 ? (
          <p className="hint">{emptyMessage({ hasKeeper, account, keeperChains, remoteFailed })}</p>
        ) : null}

        {/* The endpoint requires an owner, so with no wallet there is nothing to ask it. */}
        {hasKeeper && !account && total > 0 ? (
          <p className="hint">Connect a wallet to also see drops this keeper holds for your account.</p>
        ) : null}

        {shown.length > 0 ? rows(shown) : null}

        {primary.length > 0 && shown.length === 0 ? (
          <p className="hint">No drop matches this filter.</p>
        ) : null}

        {/* Not an empty list: a keeper that did not answer must never read as "you have nothing". */}
        {remoteFailed ? (
          <p className="hint warn-box">
            {failedChains.length > 0
              ? `The keeper for ${listNames(failedChains)} did not answer, so drops there are only what is in this browser.`
              : 'The keeper did not answer, so this list is only what is in this browser.'}{' '}
            Asking again every {RETRY_MS / 1000} seconds.
          </p>
        ) : null}

        {remotes
          .filter((remote) => remote.truncated)
          .map((remote) => (
            <p className="hint" key={remote.chainId}>
              Showing the {remote.drops.length} newest of {remote.total} the keeper holds for this account on{' '}
              {listNames([remote.chainId])}.
            </p>
          ))}
      </Section>

      {groups.keeperOnly.length > 0 ? (
        <Section
          title={
            <>
              The keeper also has <Count n={groups.keeperOnly.length} />
            </>
          }
          open={false}
        >
          <p className="hint">
            This keeper holds recipes naming your account, and this browser does not have them. Prove
            the account is yours to get them back, import the <code>.drop.json</code>, or open this page
            in the browser you made them in.
            <Tooltip title="Why you cannot act on them yet">
              Loading, activating and rescuing all need the recipe bytes, and only the keeper has them.
            </Tooltip>
          </p>

          <div className="saved-actions drop-list-toolbar">
            <button type="button" onClick={() => void recover()} disabled={recovering || !account}>
              {recovering ? 'Waiting for your signature…' : 'Recover these recipes'}
            </button>
          </div>

          {recovered !== null ? (
            <p className="hint">
              Recovered {recovered} {recovered === 1 ? 'recipe' : 'recipes'} into this browser, under{' '}
              <strong>Your drops</strong> above. <strong>Read one before funding it.</strong>
              <Tooltip title="Read it first">
                A signature proves you control this account, not that you wrote the recipe naming it. It
                may pay its surplus to someone else.
              </Tooltip>
            </p>
          ) : null}
          {recoverError ? <p className="hint warn-box">{recoverError}</p> : null}
          <p className="hint warn-box">
            <strong>A row here is not proof that you made it.</strong> Anyone may register a recipe
            naming any owner. Never fund an address from this list — fund only one your own browser
            derived from a recipe you chose.
          </p>
          {rows(groups.keeperOnly)}
        </Section>
      ) : null}

      {others.length > 0 ? (
        <Section title={<>Other accounts in this browser <Count n={others.length} /></>} open={false}>
          <p className="hint">
            Saved here, but owned by another account. They still load.
            <Tooltip title="Why these are shown">
              Hidden, a drop you funded would vanish the moment you switched wallets — the exact
              failure this page exists to prevent.
            </Tooltip>
          </p>
          {rows(others)}
        </Section>
      ) : null}

      {hasKeeper && keeperChains ? (
        <p className="hint">
          The keeper watches <strong>{keeperChains}</strong>. Drops on other chains come from this browser's
          own records, with keeper status unknown.
        </p>
      ) : null}
    </>
  )
}

/**
 * How many rows a panel holds, shown in its heading.
 *
 * Load-bearing now that the panels start closed: a heading with nothing after it gives no reason to
 * open it, and no reason not to either.
 */
function Count({ n }: { n: number }) {
  return <span className="section-count">({n})</span>
}

/** Three distinct nothings, because they call for three different next steps. */
function emptyMessage(context: {
  hasKeeper: boolean
  account: Address | null
  keeperChains: string | null
  remoteFailed: boolean
}): string {
  if (context.remoteFailed) return 'The keeper did not answer, and this browser has nothing saved.'
  if (!context.hasKeeper) {
    return 'Nothing saved in this browser, and no keeper is configured — so there is nowhere else to ask.'
  }
  if (!context.account) {
    return 'Nothing saved in this browser. Connect a wallet to also see what the keeper holds for your account.'
  }
  return `Nothing in this browser, and the keeper${
    context.keeperChains ? ` for ${context.keeperChains}` : ''
  } has no drop naming this account.`
}

/** Chain names as a list a sentence can hold: "Gnosis", "Gnosis and Base", "Gnosis, Base and Polygon". */
function listNames(chainIds: number[]): string {
  const names = [...new Set(chainIds)].map((id) => getDropChain(id)?.name ?? `chain ${id}`)
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}
