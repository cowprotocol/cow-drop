import { useEffect, useState } from 'react'

import { fetchTokenList, type TokenInfo } from './tokenList.js'

/** A chain's token list, empty until it loads. For naming tokens on a chain other than the form's. */
export function useTokenList(chainId: number): TokenInfo[] {
  const [tokens, setTokens] = useState<TokenInfo[]>([])
  useEffect(() => {
    let cancelled = false
    setTokens([])
    void fetchTokenList(chainId).then((loaded) => {
      if (!cancelled) setTokens(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [chainId])
  return tokens
}

/** Several chains' token lists, by chain, each empty until it loads. */
export function useTokenLists(chainIds: readonly number[]): ReadonlyMap<number, TokenInfo[]> {
  const key = [...new Set(chainIds)].sort((a, b) => a - b).join(',')
  const [lists, setLists] = useState<ReadonlyMap<number, TokenInfo[]>>(new Map())
  useEffect(() => {
    let cancelled = false
    const ids = key === '' ? [] : key.split(',').map(Number)
    void Promise.all(ids.map(async (id) => [id, await fetchTokenList(id)] as const)).then((loaded) => {
      if (!cancelled) setLists(new Map(loaded))
    })
    return () => {
      cancelled = true
    }
  }, [key])
  return lists
}
