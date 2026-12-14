import type { Address } from 'viem'
import { useCallback, useEffect, useState } from 'react'

import { mergeDrops, type MergedDrop, type MergedGroups } from '../lib/dropList.js'
import { keeperTargets, keeperUrl, listKeeperDropsAt, type KeeperDropList } from '../lib/keeper.js'
import { forgetDrop, listDrops } from '../lib/storage.js'

/**
 * The drops this browser and the configured keeper know about, merged.
 *
 * Shared by the builder and the Drops tab: the two render the same rows from the same fetch logic, so
 * the safety-critical parts cannot drift between them. Only the framing differs — the builder folds it
 * into a `<details>`, the tab lays it out flat.
 */
export interface DropListState {
  groups: MergedGroups
  /** Each keeper's answer, one per chain, with the truncation it reports. */
  remotes: KeeperDropList[]
  /** Chains whose keeper did not answer. */
  failedChains: number[]
  /** Some keeper did not answer, so this list may be short of what the keepers hold. */
  remoteFailed: boolean
  loading: boolean
  total: number
  reload: () => void
  forget: (drop: MergedDrop) => void
}

interface Remote {
  remotes: KeeperDropList[]
  failedChains: number[]
  /** A keeper whose chains are unknown did not answer. */
  unknownFailed: boolean
}

const NO_REMOTE: Remote = { remotes: [], failedChains: [], unknownFailed: false }

/** How soon to ask again while a keeper does not answer: a restarting one takes minutes to come back. */
export const RETRY_MS = 15_000

/**
 * Read localStorage, ask every chain's keeper about the connected account, and merge.
 *
 * Re-runs on `revision` (a drop was written), on the account changing and when the window regains
 * focus. No polling while every keeper answers: the list is read rather than watched. While one does
 * not, it asks again every `RETRY_MS`, so a keeper that was restarting stops reading as unreachable.
 */
export function useDropList(account: Address | null, revision: number): DropListState {
  const [local, setLocal] = useState(() => listDrops())
  const [remote, setRemote] = useState<Remote>(NO_REMOTE)
  // Loading from the first render, so a drop never reads "no keeper" before anyone was asked.
  const [loading, setLoading] = useState(() => account !== null && keeperUrl() !== null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setLocal(listDrops())
  }, [revision, attempt])

  useEffect(() => {
    const again = () => setAttempt((n) => n + 1)
    window.addEventListener('focus', again)
    return () => window.removeEventListener('focus', again)
  }, [])

  useEffect(() => {
    // Nothing to ask about: the endpoint requires an owner, and asking for "everything" is exactly the
    // bulk dump it refuses.
    if (!account || keeperUrl() === null) {
      setRemote(NO_REMOTE)
      setLoading(false)
      return
    }

    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    setLoading(true)

    const ask = async (): Promise<Remote> => {
      const { targets, baseFailed } = await keeperTargets()
      const answers = await Promise.allSettled(targets.map((target) => listKeeperDropsAt(target.url, account)))
      const result: Remote = { remotes: [], failedChains: [], unknownFailed: baseFailed }
      answers.forEach((answer, index) => {
        const { chainId } = targets[index]!
        // Unknown rather than empty. An unreachable keeper must never render as "you have nothing".
        if (answer.status === 'fulfilled') result.remotes.push(answer.value)
        else if (chainId === null) result.unknownFailed = true
        else result.failedChains.push(chainId)
      })
      return result
    }

    void ask()
      .then((answer) => {
        if (!live) return
        setRemote(answer)
        if (answer.unknownFailed || answer.failedChains.length > 0) {
          retry = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS)
        }
      })
      .finally(() => {
        if (live) setLoading(false)
      })

    return () => {
      live = false
      clearTimeout(retry)
    }
  }, [account, revision, attempt])

  // Before the first answer, a chain without one is not yet a chain without a keeper.
  const groups = mergeDrops({ local, ...remote, pending: loading && remote === NO_REMOTE, account })

  const forget = useCallback((drop: MergedDrop) => {
    forgetDrop(drop.address, drop.chainId)
    setLocal(listDrops())
  }, [])

  return {
    groups,
    remotes: remote.remotes,
    failedChains: remote.failedChains,
    remoteFailed: remote.unknownFailed || remote.failedChains.length > 0,
    loading,
    total: groups.mine.length + groups.keeperOnly.length + groups.otherOwners.length,
    reload: () => setAttempt((n) => n + 1),
    forget,
  }
}
