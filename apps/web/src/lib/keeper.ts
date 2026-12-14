import type { DropRecipeJson } from '@cowprotocol/cow-drop-sdk'
import { keccak256, toBytes, type Address, type Hex } from 'viem'

import { getDropChain, recipeExportScope, recipeExportTypedData } from '@cowprotocol/cow-drop-sdk'

import { DEFAULT_CHAIN_ID } from './chain.js'
import { configuredKeeperBaseUrl, configuredKeeperUrl, configuredKeeperUrls } from './runtimeConfig'
import { COW_DROP_APP_DATA, COW_DROP_APP_DATA_DOCUMENT } from '@cowprotocol/cow-drop-sdk'

/**
 * Talking to a keeper.
 *
 * A keeper watches a drop's balance and activates it unattended, which is the only way a drop works
 * without somebody sitting on the page. Handing it the recipe is the whole registration: the keeper
 * recompiles `setupData` itself and refuses anything that does not derive the address it was given, so
 * the client cannot register a recipe for an address it does not own the preimage of.
 *
 * Optional by design. With no keeper configured the app behaves exactly as it did before — local
 * persistence only — because a keeper is an operational choice and the page has to be useful without
 * one.
 */

/**
 * The keeper for a chain, or null when none is configured. See `./runtimeConfig.ts`.
 *
 * In order: a per-chain override (`VITE_KEEPER_URLS`), then the multi-chain keeper's base URL plus the
 * chain's network name (`VITE_KEEPER_BASE_URL` + `/xdai`), then the single keeper (`VITE_KEEPER_URL`).
 * With no chain given, the default chain stands in — what the About tab shows.
 *
 * `chainId` is optional so that the many "is there a keeper at all" checks stay unchanged, but pass it
 * wherever the chain is known — and it always is, since a recipe carries one. It matters most for a
 * drop funded across a bridge, which lives on the destination chain rather than the one the wallet is
 * connected to.
 *
 * A deployment with a single keeper still works with no map: the single URL is the fallback for every
 * chain, and a keeper asked about a chain it does not watch answers `wrong-chain` rather than
 * accepting it. That keeps this a configuration convenience rather than a correctness boundary.
 */
export function keeperUrl(chainId?: number): string | null {
  const urls = configuredKeeperUrls()
  const chain = chainId ?? DEFAULT_CHAIN_ID
  const forChain = urls[chain]

  const baseUrl = configuredKeeperBaseUrl()
  const network = getDropChain(chain)?.network
  const fromBase = baseUrl && network ? `${baseUrl.replace(/\/+$/, '')}/${network}` : undefined

  // With no single keeper configured, any entry is better than none for the "have we got one" checks.
  const raw = forChain ?? fromBase ?? configuredKeeperUrl() ?? Object.values(urls)[0]

  if (raw === undefined) return null
  return raw.replace(/\/+$/, '')
}

/**
 * What the keeper reports about a drop.
 *
 * A subset of its wire shape — the fields this page can act on. `watching` is the one that matters:
 * a retired record still exists (the keeper keeps recipes rather than deleting them) but nothing is
 * polling it any more.
 */
export interface KeeperDrop {
  address: Address
  chainId: number
  owner: Address
  label: string
  status: string
  watching: boolean
  everFunded: boolean
  registeredAt: number
  retiredReason?: string
  blockedReason?: string
  activations: unknown[]
}

/** Errors the keeper returns deliberately, mapped to something a person can act on. */
const MESSAGES: Record<string, string> = {
  'invalid-recipe': 'the keeper could not compile that recipe',
  'address-mismatch': 'the recipe does not derive the address given',
  conflict: 'the keeper already holds this address with a different recipe',
  'wrong-chain': 'this keeper watches a different chain',
  'wrong-generation': 'this keeper was built for a different contract generation',
  'at-capacity': 'the keeper is full and is not taking new drops',
  // Unregister only. Worth its own sentence because it is temporary and self-clearing: the keeper has
  // already paid for a transaction and will not abandon it unreconciled.
  activating: 'the keeper is activating this drop right now — try again in a few seconds',
  'not-found': 'the keeper has no record of this drop',
  // A convert drop names who may price it, and this keeper is not that address, so it could never
  // activate the drop. Set the pricer to the keeper — or leave it blank — and derive a new address.
  'cannot-price': 'this drop names a different pricer, so the keeper could never activate it',
  'app-data-mismatch': "the keeper was sent an appData document that none of this drop's orders use",
}

/** The body as JSON, or undefined. An error response is not guaranteed to carry one. */
async function parse(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * Turn a keeper refusal into something worth showing a user: the sentence for a known error code,
 * the server's own message otherwise.
 */
function fail(response: Response, body: unknown): never {
  const { error, message, detail } = (body ?? {}) as { error?: string; message?: string; detail?: string }
  // The code is kept on a refusal with no sentence: "keeper responded 409" alone gives nothing to act on.
  const fallback = `keeper responded ${response.status}${error ? ` (${error})` : ''}`
  throw new Error((error && MESSAGES[error]) ?? message ?? detail ?? fallback)
}

/**
 * The address this keeper activates from, or null when there is no keeper for the chain.
 *
 * Needed before a convert drop exists, not after: the pricer is part of the recipe and therefore part
 * of the address, so naming the keeper has to happen while the form is still being filled in.
 */
export async function keeperPayer(chainId?: number): Promise<Address | null> {
  const base = keeperUrl(chainId)
  if (!base) return null
  try {
    // 503 still carries a body — a payer below its floor is still the payer this keeper would use.
    const reported = (await parse(await fetch(`${base}/v1/health`))) as { payer?: Address } | undefined
    return reported?.payer ?? null
  } catch {
    return null
  }
}

/** What is wrong with a keeper, as `/v1/health` names it, plus `unreachable` when it did not answer. */
export interface KeeperHealth {
  problems: string[]
}

/**
 * Whether the keeper for a chain is doing its job, or null when none is configured.
 *
 * Never throws: not answering is itself the finding. A keeper older than `problems` only knew one
 * way to be unhealthy, so its `ok: false` is read as the payer being below its floor.
 */
export async function readKeeperHealth(chainId?: number): Promise<KeeperHealth | null> {
  const base = keeperUrl(chainId)
  if (!base) return null
  try {
    // 503 still carries the body, and the body is the point.
    const reported = (await parse(await fetch(`${base}/v1/health`))) as
      | { ok?: boolean; problems?: string[] }
      | undefined
    if (typeof reported?.ok !== 'boolean') return { problems: ['unreachable'] }
    return { problems: reported.problems ?? (reported.ok ? [] : ['payer-below-floor']) }
  } catch {
    return { problems: ['unreachable'] }
  }
}

/**
 * How far under the market this keeper prices a convert activation, in bps.
 *
 * Asked rather than configured separately: the keeper is what actually names the minimum when it
 * activates, so a second setting here could only ever disagree with it. `null` when there is no
 * keeper for the chain, or it is too old to report one — the caller then falls back to the SDK
 * default, which is what such a keeper is using anyway.
 */
export async function keeperConvertHaircutBps(chainId?: number): Promise<number | null> {
  const base = keeperUrl(chainId)
  if (!base) return null
  try {
    const about = (await parse(await fetch(`${base}/v1/about`))) as
      | { convertHaircutBps?: number }
      | undefined
    const bps = about?.convertHaircutBps
    return typeof bps === 'number' && Number.isInteger(bps) && bps >= 0 && bps < 10_000 ? bps : null
  } catch {
    return null
  }
}

/**
 * Hand a recipe to the keeper.
 *
 * Idempotent at the server, which is why this does not try to detect an existing registration first:
 * a repeat is a 200 rather than an error, so a retry after a timeout is safe.
 */
export async function registerWithKeeper(params: {
  recipe: DropRecipeJson
  address: Address
  /** appData the recipe commits to beyond the default, such as a post-hook that bridges. */
  appDataDocuments?: readonly string[]
}): Promise<KeeperDrop> {
  // The recipe's chain, not the wallet's: a bridged drop is registered with the keeper watching the
  // chain it will land on, which is the whole reason `keeperUrl` takes one.
  const base = keeperUrl(params.recipe.chainId)
  if (!base) throw new Error('no keeper is configured for chain ' + params.recipe.chainId)

  // The order book rejects an appData hash it has never seen, and the keeper is what uploads it. The
  // default goes only where an order carries it: the keeper refuses a document that matches nothing.
  const carriesDefault = committedAppData(params.recipe).has(COW_DROP_APP_DATA.toLowerCase())
  const response = await fetch(`${base}/v1/drops`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      recipe: params.recipe,
      address: params.address,
      appData: [...(carriesDefault ? [COW_DROP_APP_DATA_DOCUMENT] : []), ...(params.appDataDocuments ?? [])],
    }),
  })

  const body = await parse(response)
  if (!response.ok) fail(response, body)
  return (body as { drop: KeeperDrop }).drop
}

/**
 * Ask the keeper to stop watching.
 *
 * The recipe is required, so only someone holding it can do this — the same bar the drop itself sets,
 * and the reason no subscription secret is needed. Reversible: handing the same recipe back to
 * `POST /v1/drops` resumes the record rather than reporting it as held-but-idle.
 */
export async function unregisterFromKeeper(recipe: DropRecipeJson): Promise<void> {
  const base = keeperUrl(recipe.chainId)
  if (!base) throw new Error('no keeper is configured for chain ' + recipe.chainId)

  const response = await fetch(`${base}/v1/drops/unregister`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recipe }),
  })
  if (!response.ok) fail(response, await parse(response))
}

/**
 * What the keeper currently knows about an address, or null if it knows nothing.
 *
 * This is the reason the local flag is not trusted on its own. The keeper's `--state` defaults to
 * memory only, so a restart can lose every registration while this browser still believes it sent
 * them — and a flag that says "handled" when nothing is watching is worse than no flag. Null here
 * means "ask again", not "never registered": a keeper that is merely unreachable throws instead.
 */
export async function readKeeperDrop(address: Address, chainId?: number): Promise<KeeperDrop | null> {
  const base = keeperUrl(chainId)
  if (!base) return null

  const response = await fetch(`${base}/v1/drops/${address}`)
  if (response.status === 404) return null

  const body = await parse(response)
  if (!response.ok) fail(response, body)
  return (body as { drop: KeeperDrop }).drop
}

/**
 * What the keeper holds for one owner.
 *
 * `chainId` is the keeper's, not the caller's: one keeper serves one chain while this browser's list
 * spans all of them, so the answer has to say which chain it is answering for — especially the empty
 * answer, which carries no drops to read it from.
 */
export interface KeeperDropList {
  chainId: number
  owner: Address
  /** How many the keeper holds for this owner, which is not always `drops.length`. */
  total: number
  truncated: boolean
  drops: KeeperDrop[]
}

/**
 * Every drop the keeper has registered under `owner`, or null when no keeper is configured.
 *
 * Null and an empty `drops` are deliberately different: null means there was nobody to ask, `[]` means
 * we asked and there is nothing. The page shows different sentences for those, so this must not flatten
 * them — which is also why a 404 throws rather than returning null. A 404 here is a *router* miss: a
 * keeper older than this page has no such route, and reporting that as "you own nothing" is a lie in
 * the one direction that costs money.
 *
 * **A row is not proof of ownership.** `owner` is a field of a recipe anyone may register, so the
 * keeper is reporting "someone registered a recipe naming this address", not "you made this". Callers
 * must never turn a row into an invitation to fund. See `docs/DESIGN.md`.
 */
export async function listKeeperDrops(owner: Address, chainId?: number): Promise<KeeperDropList | null> {
  const base = keeperUrl(chainId)
  return base ? listKeeperDropsAt(base, owner) : null
}

/** The same, from the keeper at `base`. */
export async function listKeeperDropsAt(base: string, owner: Address): Promise<KeeperDropList> {
  const response = await fetch(`${base}/v1/drops?${new URLSearchParams({ owner }).toString()}`)
  // Before `fail`, which would reach for MESSAGES['not-found'] — "the keeper has no record of this
  // drop" — and say something actively wrong about a route that is simply absent.
  if (response.status === 404) {
    throw new Error('this keeper cannot list drops by owner — it is older than this page')
  }

  const body = await parse(response)
  if (!response.ok) fail(response, body)
  return body as KeeperDropList
}

/**
 * What the keeper behind the base URL serves: its chains, and its merged event stream when it has one.
 *
 * Null when no base URL is configured. Throws when the keeper does not answer, which is a different
 * finding from serving nothing.
 */
export async function keeperNetworks(): Promise<{ base: string; chains: number[]; events?: string } | null> {
  const base = configuredKeeperBaseUrl()?.replace(/\/+$/, '')
  if (!base) return null
  const body = (await parse(await fetch(`${base}/v1/networks`))) as {
    networks?: { chainId: number }[]
    events?: string
  }
  return {
    base,
    chains: (body.networks ?? []).map((network) => network.chainId),
    ...(body.events ? { events: `${base}${body.events}` } : {}),
  }
}

/** A keeper to ask, and the chain it answers for: null for the single keeper, whose answer names it. */
export interface KeeperTarget {
  url: string
  chainId: number | null
}

/**
 * Every keeper this page is configured with, one per chain: each chain the base URL's keeper serves,
 * each chain with a URL of its own, and the single keeper. `baseFailed` when the base URL's keeper did
 * not say which chains it serves, so their status is unknown rather than absent.
 */
export async function keeperTargets(): Promise<{ targets: KeeperTarget[]; baseFailed: boolean }> {
  const trim = (url: string) => url.replace(/\/+$/, '')
  const targets = new Map<string, number | null>()
  const overrides = configuredKeeperUrls()
  for (const [chainId, url] of Object.entries(overrides)) targets.set(trim(url), Number(chainId))

  let baseFailed = false
  try {
    const networks = await keeperNetworks()
    for (const chainId of networks?.chains ?? []) {
      const url = keeperUrl(chainId)
      if (url && !(chainId in overrides)) targets.set(url, chainId)
    }
  } catch {
    baseFailed = true
  }

  const single = configuredKeeperUrl()
  if (single && !targets.has(trim(single))) targets.set(trim(single), null)
  return { targets: [...targets].map(([url, chainId]) => ({ url, chainId })), baseFailed }
}

/** Whether the keeper for `chainId` is reached through the base URL, rather than a URL of its own. */
export function viaKeeperBase(chainId: number, base: string): boolean {
  const network = getDropChain(chainId)?.network
  return network !== undefined && keeperUrl(chainId) === `${base}/${network}`
}

/** The chain a keeper URL keeps, from its `/v1/about`. Throws when it does not answer. */
export async function keeperChainAt(url: string): Promise<number | null> {
  const about = (await parse(await fetch(`${url}/v1/about`))) as { chainId?: number } | undefined
  return typeof about?.chainId === 'number' ? about.chainId : null
}

/**
 * The appData hashes a recipe's orders carry, lowercased, with the keeper's defaults: a hook step that
 * names none carries cow-drop's own. A hook's activation document is built by the keeper from its
 * template, and a bridge places no order, so neither adds one.
 */
function committedAppData(recipe: DropRecipeJson): Set<string> {
  const hooked = new Set<string>(['sellBalanceViaHook', 'paymentViaHook', 'convertViaHook'])
  const hashes = recipe.steps.flatMap((step) => {
    if ('appData' in step && step.appData) return [step.appData]
    return hooked.has(step.type) ? [COW_DROP_APP_DATA] : []
  })
  return new Set(hashes.map((hash) => hash.toLowerCase()))
}

/**
 * The appData hashes a recipe commits to that neither cow-drop's own document nor `documents` covers.
 * The keeper needs the document behind every hash its orders carry, and only the hash is in the recipe.
 */
export function uncoveredAppData(recipe: DropRecipeJson, documents: readonly string[] = []): Hex[] {
  const hashes = [COW_DROP_APP_DATA, ...documents.map((document) => keccak256(toBytes(document)))]
  const known = new Set(hashes.map((hash) => hash.toLowerCase()))
  return [...committedAppData(recipe)].filter((hash) => !known.has(hash)) as Hex[]
}

/** One recipe recovered from a keeper, with the documents needed to reimport it whole. */
export interface ExportedKeeperDrop {
  address: Address
  chainId: number
  label: string
  recipe: DropRecipeJson
  appDataDocuments?: string[]
}

/**
 * Ask the keepers of `chainIds` for the recipes they hold for you, proving who you are with a
 * signature. The exception to "the keeper hands out no recipes" above; why it is safe is in the SDK's
 * `recipeExport.ts`.
 *
 * What comes back is still untrusted — a signature proves you control the address, not that you wrote
 * the recipe naming it. Decode and show it before anyone funds anything.
 *
 * The signature names a keeper's payer and no chain, so it is signed on whatever chain the wallet is
 * on, once per payer: a keeper running every chain from one payer costs one prompt for all of them.
 * A chain that fails is reported in `failures` rather than losing what the others returned.
 */
export async function exportKeeperRecipes(params: {
  owner: Address
  chainIds: readonly number[]
  /** One drop, or every drop the keepers hold for `owner`. */
  drop?: Address
  sign: (typedData: ReturnType<typeof recipeExportTypedData>) => Promise<Hex>
}): Promise<{ drops: ExportedKeeperDrop[]; failures: { chainId: number; message: string }[] }> {
  const drops: ExportedKeeperDrop[] = []
  const failures: { chainId: number; message: string }[] = []
  const reason = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

  // The payer of each chain's keeper, which is what a signature binds.
  const byPayer = new Map<string, { payer: Address; chains: { chainId: number; base: string }[] }>()
  for (const chainId of params.chainIds) {
    const base = keeperUrl(chainId)
    if (!base) {
      failures.push({ chainId, message: 'no keeper is configured for this chain' })
      continue
    }
    try {
      // 503 carries a full body — a payer below its floor still answers, and still names itself.
      const reported = (await parse(await fetch(`${base}/v1/health`))) as { payer?: Address } | undefined
      if (!reported?.payer) throw new Error('the keeper did not report a payer to bind a signature to')
      const key = reported.payer.toLowerCase()
      const group = byPayer.get(key) ?? { payer: reported.payer, chains: [] }
      group.chains.push({ chainId, base })
      byPayer.set(key, group)
    } catch (cause) {
      failures.push({ chainId, message: reason(cause) })
    }
  }

  for (const { payer, chains } of byPayer.values()) {
    const issuedAt = Math.floor(Date.now() / 1000)
    const request = {
      owner: params.owner,
      keeper: payer,
      scope: recipeExportScope(params.drop),
      issuedAt,
      // Long enough to approve in a wallet, short enough that a leak goes stale.
      expiresAt: issuedAt + 120,
      nonce: randomNonce(),
    }
    // A rejection throws: nothing more should be asked for once the owner has said no.
    const signature = await params.sign(recipeExportTypedData(request))

    for (const { chainId, base } of chains) {
      try {
        const response = await fetch(`${base}/v1/drops/export`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ request, signature }),
        })
        const body = await parse(response)
        // The keeper's own 404 says it holds nothing for you there; one with no error code is a route it lacks.
        if ((body as { error?: string } | undefined)?.error === 'not-found') continue
        if (response.status === 404 || response.status === 501) {
          throw new Error('this keeper cannot export recipes — it is older than this page')
        }
        if (!response.ok) fail(response, body)
        drops.push(...(body as { drops: ExportedKeeperDrop[] }).drops)
      } catch (cause) {
        failures.push({ chainId, message: reason(cause) })
      }
    }
  }
  return { drops, failures }
}

/** 32 bytes from the platform CSPRNG, so one signature cannot be replayed inside its own window. */
function randomNonce(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
