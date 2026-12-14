import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http'
import type { Logger } from '@cowprotocol/cow-drop-watch-tower'
import { silentLogger } from '@cowprotocol/cow-drop-watch-tower'
import type { Address } from 'viem'

import type { EventBus, KeeperEvent } from './events.js'
import { matches } from './events.js'
import { stalledLoops, type ChainLoops } from './liveness.js'
import { applyCors } from './server.js'
import { frame, keepalive, retryAfter, SSE_HEADERS } from './sse.js'

/** One chain's HTTP surface, and the network name it is mounted under. */
export interface ChainMount {
  chainId: number
  /** CoW's name for the chain — `xdai`, `mainnet`, `base` — and its path prefix here. */
  network: string
  handler: RequestListener
  /** The chain's polling loops, for `/metrics` and the `degraded` list on `/v1/health`. */
  loops?: Partial<ChainLoops>
  /** The chain's events, for the merged `/v1/events`. A mount without it is left out of that stream. */
  stream?: ChainStream
}

/** What the merged event stream needs from one chain. */
export interface ChainStream {
  events: EventBus
  /** The `hello` snapshot for a filter of lowercase addresses. See `dropSnapshots` in `./server.ts`. */
  snapshot(filter: { drops: Address[]; owners: Address[] }): Promise<unknown[]>
}

const ADDRESS = /^0x[0-9a-f]{40}$/
const SCOPED_DROP = /^\d+:0x[0-9a-f]{40}$/

/**
 * One server for every chain this process keeps, each under its own network name.
 *
 * `/xdai/v1/drops` reaches Gnosis's keeper with `/v1/drops`, so each chain's handler is unchanged and
 * answers exactly what a single-chain keeper does. The names are the ones CoW's order book API uses, so
 * a deployment that already proxies `/keeper/<network>` to one process per chain points the same paths
 * at this one process instead.
 *
 * With a single chain, its routes are also served unprefixed — `/v1/drops` — which is what a
 * single-chain keeper always served, so nothing pointed at one breaks.
 *
 * `GET /v1/networks` lists what is mounted where, and with several chains `GET /v1/health` is process
 * liveness and `GET /v1/events` is every chain's events on one stream (see `streamAll`). `GET /metrics`
 * is every chain's loops in Prometheus' text format, which is what to alert on. Anything else outside a
 * mount is a 404 naming the networks, so a typo in a base URL says what would have worked.
 */
export function createMultiChainServer(options: {
  mounts: readonly ChainMount[]
  allowOrigin?: string
  logger?: Logger
  keepaliveMs?: number
}): Server {
  const { mounts, allowOrigin = '*', logger = silentLogger, keepaliveMs = 15_000 } = options
  const byNetwork = new Map(mounts.map((mount) => [mount.network, mount]))
  const only = mounts.length === 1 ? mounts[0] : undefined
  /** Advertised, so a client can tell this keeper from one that predates the merged stream. */
  const merged = only === undefined && mounts.some((mount) => mount.stream)

  return createServer((request, response) => {
    try {
      route(request, response)
    } catch (error) {
      logger.error(`request failed: ${error instanceof Error ? error.message : String(error)}`)
      if (!response.headersSent) send(request, response, 500, { error: 'internal' })
      else response.end()
    }
  })

  function route(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://keeper.local')
    const [, first = '', ...rest] = url.pathname.split('/')

    const mount = byNetwork.get(first)
    if (mount) {
      // Hand over the path relative to the mount, query string intact.
      request.url = `/${rest.join('/')}${url.search}`
      return mount.handler(request, response)
    }

    if (request.method === 'GET' && url.pathname.replace(/\/+$/, '') === '/v1/networks') {
      return send(request, response, 200, {
        networks: mounts.map(({ chainId, network }) => ({ chainId, network, path: `/${network}/v1` })),
        ...(merged ? { events: '/v1/events' } : {}),
      })
    }

    if (request.method === 'GET' && url.pathname === '/metrics') {
      applyCors(allowOrigin, request, response)
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
      response.end(metrics(mounts))
      return
    }

    if (only) return only.handler(request, response)

    // Process liveness, for a probe that cannot name a network. Deliberately not the per-chain health,
    // which answers 503 when a payer runs low or a loop stalls: restarting the process would not fund
    // the payer, rarely unsticks a loop, and stops every other chain with it. So this stays 200 and
    // names the chains in trouble in `degraded`; each chain's own is at `/<network>/v1/health`.
    if (request.method === 'GET' && url.pathname.replace(/\/+$/, '') === '/v1/health') {
      const degraded = Object.fromEntries(
        mounts.map((mount) => [mount.network, stalledLoops(mount.loops)] as const).filter(([, stalled]) => stalled.length > 0),
      )
      return send(request, response, 200, { ok: true, networks: mounts.map((mount) => mount.network), degraded })
    }

    if (merged && request.method === 'GET' && url.pathname.replace(/\/+$/, '') === '/v1/events') {
      void streamAll(request, response, url).catch((error: unknown) => {
        logger.error(`event stream failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!response.headersSent) send(request, response, 500, { error: 'internal' })
        else response.end()
      })
      return
    }

    if (request.method === 'OPTIONS') {
      applyCors(allowOrigin, request, response)
      response.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS' })
      response.end()
      return
    }

    send(request, response, 404, {
      error: 'unknown-network',
      networks: mounts.map((mount) => mount.network),
      hint: 'prefix the path with a network, e.g. /xdai/v1/drops',
    })
  }

  /**
   * Every chain's events on one stream.
   *
   * One per chain would cost a browser one of the six HTTP/1.1 connections it allows a host, so a page
   * following six chains had none left for anything else. `owner` applies on every chain; a `drop` is
   * `<chainId>:<address>`, since one address can be a drop on several. Events carry their `chainId`.
   *
   * The same protocol as a chain's own stream, with positions per chain: an `id:` is every chain's last
   * sequence number (`100:42,8453:7`), which `Last-Event-ID` hands back to resume each chain where it
   * stopped. `hello` carries every chain's snapshot, and a `gap` names the chain it is about.
   */
  async function streamAll(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const owners = url.searchParams.getAll('owner').map((owner) => owner.toLowerCase())
    const drops = url.searchParams.getAll('drop').map((drop) => drop.toLowerCase())
    if (owners.length === 0 && drops.length === 0) {
      return send(request, response, 400, { error: 'invalid-request', message: 'at least one `drop` or `owner` is required' })
    }
    const badDrop = drops.find((drop) => !SCOPED_DROP.test(drop))
    if (badDrop) {
      return send(request, response, 400, { error: 'invalid-request', message: `not <chainId>:<address>: ${badDrop}` })
    }
    const scoped = drops.map((drop) => {
      const [chainId, address] = drop.split(':')
      return { chainId: Number(chainId), address: address as Address }
    })
    const badOwner = owners.find((owner) => !ADDRESS.test(owner))
    if (badOwner) return send(request, response, 400, { error: 'invalid-request', message: `not an address: ${badOwner}` })

    // Only the chains something was asked of. A drop on a chain this process does not keep is ignored.
    const chains = mounts.flatMap(({ chainId, stream }) => {
      const filter = {
        drops: scoped.filter((drop) => drop.chainId === chainId).map((drop) => drop.address),
        owners: owners as Address[],
      }
      return stream && (filter.drops.length > 0 || filter.owners.length > 0) ? [{ chainId, stream, filter }] : []
    })

    applyCors(allowOrigin, request, response)
    response.writeHead(200, SSE_HEADERS)
    response.write(retryAfter(3000))

    const snapshots = (await Promise.all(chains.map(({ stream, filter }) => stream.snapshot(filter)))).flat()

    // Nothing awaits from here to the subscriptions, so no event can land between replay and live.
    const resume = parsePositions(request.headers['last-event-id'])
    const position = new Map(chains.map(({ chainId, stream }) => [chainId, resume.get(chainId) ?? stream.events.head()]))
    const id = () => [...position].map(([chainId, seq]) => `${chainId}:${seq}`).join(',')
    const writer = (chainId: number) => (event: KeeperEvent) => {
      position.set(chainId, event.seq)
      response.write(frame({ id: id(), name: event.type, data: event }))
    }

    const heads = Object.fromEntries(chains.map(({ chainId, stream }) => [chainId, stream.events.head()]))
    response.write(frame({ id: id(), name: 'hello', data: { heads, drops: snapshots } }))

    for (const { chainId, stream, filter } of chains) {
      const from = resume.get(chainId)
      if (from === undefined) continue
      const missed = stream.events.since(from)
      if (missed === undefined) {
        position.set(chainId, stream.events.head())
        response.write(frame({ id: id(), name: 'gap', data: { chainId, head: stream.events.head() } }))
      } else {
        missed.filter((event) => matches(filter, event)).forEach(writer(chainId))
      }
    }

    const unsubscribes = chains.map(({ chainId, stream, filter }) => stream.events.subscribe(filter, writer(chainId)))
    const timer = setInterval(() => response.write(keepalive()), keepaliveMs)
    timer.unref?.()

    const close = () => {
      clearInterval(timer)
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
    request.on('close', close)
    response.on('error', close)
  }

  function send(request: IncomingMessage, response: ServerResponse, status: number, body: unknown): void {
    applyCors(allowOrigin, request, response)
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(body))
  }
}

/** `Last-Event-ID` of the merged stream: `<chainId>:<seq>` pairs. Anything malformed is not resumed. */
export function parsePositions(header: string | string[] | undefined): Map<number, number> {
  const positions = new Map<number, number>()
  for (const part of (typeof header === 'string' ? header : '').split(',')) {
    if (!/^\d+:\d+$/.test(part)) continue
    const [chainId, seq] = part.split(':').map(Number)
    positions.set(chainId!, seq!)
  }
  return positions
}

/**
 * Every chain's loops in Prometheus' text exposition format.
 *
 * Written by hand because it is three gauges. `last_success` is absent until a loop has succeeded
 * once, so alert on `stalled`, which covers a loop that never has.
 */
export function metrics(mounts: readonly ChainMount[]): string {
  const series: Record<string, { help: string; lines: string[] }> = {
    cow_drop_loop_stalled: { help: '1 when the loop has had no successful pass for too long.', lines: [] },
    cow_drop_loop_consecutive_failures: { help: 'Passes that have failed since the last success.', lines: [] },
    cow_drop_loop_last_success_timestamp_seconds: { help: 'When the loop last completed a pass.', lines: [] },
  }

  for (const mount of mounts) {
    for (const [loop, monitor] of Object.entries(mount.loops ?? {})) {
      const labels = `{network="${mount.network}",chain_id="${mount.chainId}",loop="${loop}"}`
      const status = monitor.status()
      series.cow_drop_loop_stalled!.lines.push(`cow_drop_loop_stalled${labels} ${status.stalled ? 1 : 0}`)
      series.cow_drop_loop_consecutive_failures!.lines.push(
        `cow_drop_loop_consecutive_failures${labels} ${status.consecutiveFailures}`,
      )
      if (status.lastSuccessAt !== undefined) {
        series.cow_drop_loop_last_success_timestamp_seconds!.lines.push(
          `cow_drop_loop_last_success_timestamp_seconds${labels} ${Math.floor(status.lastSuccessAt / 1000)}`,
        )
      }
    }
  }

  return Object.entries(series)
    .flatMap(([name, { help, lines }]) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...lines])
    .join('\n')
    .concat('\n')
}
