import type { AddressInfo } from 'node:net'
import type { RequestListener } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'

import { createEventBus, type EventBus } from './events.js'
import { createLoopMonitor } from './liveness.js'
import { createMultiChainServer, parsePositions, type ChainMount } from './multiChain.js'

/** A chain handler that answers with what it was asked, so the test sees the rewritten path. */
function echo(network: string): RequestListener {
  return (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ network, url: request.url }))
  }
}

const servers: ReturnType<typeof createMultiChainServer>[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function start(mounts: ChainMount[]) {
  const server = createMultiChainServer({ mounts })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return async (path: string) => {
    const response = await fetch(`${base}${path}`)
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
}

const XDAI: ChainMount = { chainId: 100, network: 'xdai', handler: echo('xdai') }
const BASE: ChainMount = { chainId: 8453, network: 'base', handler: echo('base') }

describe('createMultiChainServer', () => {
  it('routes by network and hands over the path relative to the mount, query intact', async () => {
    const get = await start([XDAI, BASE])

    expect((await get('/xdai/v1/drops?owner=0xabc')).body).toEqual({ network: 'xdai', url: '/v1/drops?owner=0xabc' })
    expect((await get('/base/v1/health')).body).toEqual({ network: 'base', url: '/v1/health' })
  })

  it('lists the networks', async () => {
    const get = await start([XDAI, BASE])

    expect((await get('/v1/networks')).body).toEqual({
      networks: [
        { chainId: 100, network: 'xdai', path: '/xdai/v1' },
        { chainId: 8453, network: 'base', path: '/base/v1' },
      ],
    })
  })

  it('answers process liveness at /v1/health with several chains', async () => {
    const get = await start([XDAI, BASE])

    expect(await get('/v1/health')).toEqual({
      status: 200,
      body: { ok: true, networks: ['xdai', 'base'], degraded: {} },
    })
  })

  it('stays live with a stalled chain, but names it and exports it for an alert', async () => {
    // Restarting would not unstick one chain and would stop the others, so this is not a 503.
    let at = 0
    const keeper = createLoopMonitor({ now: () => at, stallAfterMs: 60_000 })
    const server = createMultiChainServer({ mounts: [{ ...XDAI, loops: { keeper } }, BASE] })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    at = 61_000
    keeper.record(new Error('boom'))

    const health = await fetch(`${base}/v1/health`)
    expect(health.status).toBe(200)
    expect(((await health.json()) as { degraded: unknown }).degraded).toEqual({ xdai: ['keeper-stalled'] })

    const text = await (await fetch(`${base}/metrics`)).text()
    expect(text).toContain('cow_drop_loop_stalled{network="xdai",chain_id="100",loop="keeper"} 1')
    expect(text).toContain('cow_drop_loop_consecutive_failures{network="xdai",chain_id="100",loop="keeper"} 1')
  })

  it('names the networks when the path has none of them', async () => {
    const get = await start([XDAI, BASE])

    const { status, body } = await get('/gnosis/v1/drops')
    expect(status).toBe(404)
    expect(body).toMatchObject({ error: 'unknown-network', networks: ['xdai', 'base'] })
  })

  it('also serves a single chain unprefixed, as a single-chain keeper always did', async () => {
    const get = await start([XDAI])

    expect((await get('/v1/drops')).body).toEqual({ network: 'xdai', url: '/v1/drops' })
    expect((await get('/xdai/v1/drops')).body).toEqual({ network: 'xdai', url: '/v1/drops' })
  })
})

describe('GET /v1/events with several chains', () => {
  const OWNER = `0x${'aa'.repeat(20)}` as const
  const DROP = `0x${'11'.repeat(20)}` as const

  function mount(chain: ChainMount, events: EventBus): ChainMount {
    return { ...chain, stream: { events, snapshot: async () => [{ chainId: chain.chainId }] } }
  }

  async function serve(options: { ringSize?: number } = {}) {
    const xdai = createEventBus(options)
    const base = createEventBus(options)
    const server = createMultiChainServer({ mounts: [mount(XDAI, xdai), mount(BASE, base)] })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, resolve))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, xdai, base }
  }

  const registered = (events: EventBus, chainId: number, label: string) =>
    events.emit({ type: 'registered', chainId, drop: DROP, owner: OWNER, label })

  it('is advertised, and only when there are several chains to merge', async () => {
    const { url } = await serve()
    expect(await (await fetch(`${url}/v1/networks`)).json()).toMatchObject({ events: '/v1/events' })

    const get = await start([mount(XDAI, createEventBus())])
    expect((await get('/v1/networks')).body).not.toHaveProperty('events')
  })

  it('streams every chain an owner has drops on over one connection', async () => {
    // One stream per chain cost a browser one of its six connections to the host each.
    const { url, xdai, base } = await serve()
    const reader = (await fetch(`${url}/v1/events?owner=${OWNER}`)).body!.getReader()

    const hello = await readUntil(reader, 'event: hello')
    expect(hello).toContain('id: 100:0,8453:0\nevent: hello')
    expect(hello).toContain('{"heads":{"100":0,"8453":0},"drops":[{"chainId":100},{"chainId":8453}]}')

    registered(xdai, 100, 'on gnosis')
    registered(base, 8453, 'on base')

    const chunk = await readUntil(reader, '"label":"on base"')
    expect(chunk).toContain('id: 100:1,8453:0\nevent: registered')
    expect(chunk).toContain('id: 100:1,8453:1\nevent: registered')
    await reader.cancel()
  })

  it('scopes a drop to its chain', async () => {
    const { url, xdai, base } = await serve()
    const reader = (await fetch(`${url}/v1/events?drop=8453:${DROP}`)).body!.getReader()
    await readUntil(reader, 'event: hello')

    registered(xdai, 100, 'same address on gnosis')
    registered(base, 8453, 'on base')

    const chunk = await readUntil(reader, 'event: registered')
    expect(chunk).toContain('"label":"on base"')
    expect(chunk).not.toContain('gnosis')
    await reader.cancel()
  })

  it('requires a filter, and a chain on every drop', async () => {
    const { url } = await serve()

    expect((await fetch(`${url}/v1/events`)).status).toBe(400)
    expect((await fetch(`${url}/v1/events?drop=${DROP}`)).status).toBe(400)
    expect((await fetch(`${url}/v1/events?owner=nope`)).status).toBe(400)
  })

  it('resumes each chain from Last-Event-ID, and names the chain it cannot', async () => {
    const { url, xdai, base } = await serve({ ringSize: 2 })
    registered(xdai, 100, 'missed on gnosis')
    // Three events into a ring of two: what Base missed is gone.
    for (const label of ['a', 'b', 'c']) registered(base, 8453, label)

    const response = await fetch(`${url}/v1/events?owner=${OWNER}`, { headers: { 'last-event-id': '100:0,8453:0' } })
    const reader = response.body!.getReader()
    const chunk = await readUntil(reader, 'event: gap')

    expect(chunk).toContain('id: 100:1,8453:0\nevent: registered')
    expect(chunk).toContain('"label":"missed on gnosis"')
    expect(chunk).toContain('id: 100:1,8453:3\nevent: gap\ndata: {"chainId":8453,"head":3}')
    await reader.cancel()
  })

  it('reads positions strictly, so a single chain\'s id resumes nothing', () => {
    expect(parsePositions('100:42,8453:7')).toEqual(new Map([[100, 42], [8453, 7]]))
    expect(parsePositions('42')).toEqual(new Map())
    expect(parsePositions('0x10:1')).toEqual(new Map())
    expect(parsePositions(undefined)).toEqual(new Map())
  })
})

/** Read the stream until `marker` shows up. Chunk boundaries are the transport's, not the protocol's. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string, limit = 20): Promise<string> {
  let text = ''
  for (let i = 0; i < limit && !text.includes(marker); i++) {
    const { value, done } = await reader.read()
    if (done) break
    text += new TextDecoder().decode(value)
  }
  return text
}
