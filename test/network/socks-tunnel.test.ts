import { createConnection, createServer as createTcpServer } from 'node:net'
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/contracts/logger.js'
import { isBrowserDeckError } from '../../src/errors.js'
import type { ParsedProxy } from '../../src/network/proxy-parser.js'
import { SocksTunnel, SocksTunnelManager } from '../../src/network/socks-tunnel.js'
import type { SocksTunnelHealth, SocksTunnelOptions, TunnelCircuitState } from '../../src/network/socks-tunnel.js'

const cleanupCallbacks: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()
    if (fn !== undefined) {
      await fn().catch(() => undefined)
    }
  }
})

function createMockLogger(): Logger & { readonly entries: string[] } {
  const entries: string[] = []
  const record = (message: string, context?: Readonly<Record<string, unknown>>): void => {
    entries.push(`${message} ${JSON.stringify(context ?? {})}`)
  }
  return {
    entries,
    debug: vi.fn(record),
    info: vi.fn(record),
    warn: vi.fn(record),
    error: vi.fn(record),
  }
}

function readExact(socket: Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let remaining = length
    let settled = false

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      socket.removeListener('readable', onReadable)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      fn()
    }

    const onReadable = (): void => {
      while (remaining > 0) {
        const chunk = socket.read(remaining) as Buffer | null
        if (chunk === null) break
        chunks.push(chunk)
        remaining -= chunk.length
      }
      if (remaining === 0) finish(() => resolve(Buffer.concat(chunks, length)))
    }
    const onError = (err: Error): void => finish(() => reject(err))
    const onClose = (): void => finish(() => reject(new Error('Socket closed early')))

    onReadable()
    if (!settled) {
      socket.on('readable', onReadable)
      socket.on('error', onError)
      socket.on('close', onClose)
    }
  })
}

interface MockSocks5State {
  readonly port: number
  readonly seenAuth: { readonly username: string; readonly password: string }[]
  readonly seenDestinations: { readonly atyp: number; readonly host: string; readonly port: number }[]
  connectionAttempts: number
  openUpstreamSockets: number
  delayConnectReplyMs: number
  failConnect: boolean
}

async function startMockSocks5Upstream(
  expectedUser: string,
  expectedPass: string,
): Promise<MockSocks5State> {
  const state: MockSocks5State = {
    port: 0,
    seenAuth: [],
    seenDestinations: [],
    connectionAttempts: 0,
    openUpstreamSockets: 0,
    delayConnectReplyMs: 0,
    failConnect: false,
  }
  const openSockets = new Set<Socket>()

  const server: TcpServer = createTcpServer((socket) => {
    openSockets.add(socket)
    state.openUpstreamSockets += 1
    socket.once('close', () => {
      openSockets.delete(socket)
      state.openUpstreamSockets -= 1
    })
    state.connectionAttempts += 1

    void (async () => {
      try {
        const greeting = await readExact(socket, 2)
        if (greeting[0] !== 0x05) {
          socket.destroy()
          return
        }
        const nMethods = greeting[1] ?? 0
        const methods = await readExact(socket, nMethods)
        if (!methods.includes(0x02)) {
          socket.end(Buffer.from([0x05, 0xff]))
          return
        }
        socket.write(Buffer.from([0x05, 0x02]))

        const authHeader = await readExact(socket, 2)
        const ulen = authHeader[1] ?? 0
        const username = (await readExact(socket, ulen)).toString('utf8')
        const plenBuf = await readExact(socket, 1)
        const plen = plenBuf[0] ?? 0
        const password = (await readExact(socket, plen)).toString('utf8')
        state.seenAuth.push({ username, password })

        if (username !== expectedUser || password !== expectedPass) {
          socket.end(Buffer.from([0x01, 0x01]))
          return
        }
        socket.write(Buffer.from([0x01, 0x00]))

        const reqHead = await readExact(socket, 4)
        const atyp = reqHead[3] ?? 0
        let host = ''
        if (atyp === 0x01) {
          const b = await readExact(socket, 4)
          host = `${b[0]}.${b[1]}.${b[2]}.${b[3]}`
        } else if (atyp === 0x03) {
          const lenBuf = await readExact(socket, 1)
          host = (await readExact(socket, lenBuf[0] ?? 0)).toString('utf8')
        } else if (atyp === 0x04) {
          const b = await readExact(socket, 16)
          const groups: string[] = []
          for (let i = 0; i < 16; i += 2) {
            groups.push((((b[i] ?? 0) << 8) | (b[i + 1] ?? 0)).toString(16))
          }
          host = groups.join(':')
        }
        const portBuf = await readExact(socket, 2)
        const port = ((portBuf[0] ?? 0) << 8) | (portBuf[1] ?? 0)
        state.seenDestinations.push({ atyp, host, port })

        if (state.delayConnectReplyMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.delayConnectReplyMs))
          if (socket.destroyed) return
        }

        if (state.failConnect) {
          socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }

        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        socket.on('data', (chunk) => {
          socket.write(Buffer.concat([Buffer.from(`REMOTE(${host}:${port}):`), chunk]))
        })
      } catch {
        socket.destroy()
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  ;(state as { port: number }).port = addr.port

  cleanupCallbacks.push(async () => {
    for (const s of openSockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return state
}

async function socks5ConnectAndExchange(
  localPort: number,
  destHost: string,
  destPort: number,
  payload?: string,
): Promise<{ readonly rep: number; readonly response?: string }> {
  const socket = createConnection({ host: '127.0.0.1', port: localPort })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })

  try {
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    const greetingResp = await readExact(socket, 2)
    expect(greetingResp[0]).toBe(0x05)
    expect(greetingResp[1]).toBe(0x00)

    const hostBytes = Buffer.from(destHost, 'utf8')
    const portBytes = Buffer.alloc(2)
    portBytes.writeUInt16BE(destPort, 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes]))

    const replyHead = await readExact(socket, 10)
    const rep = replyHead[1] ?? 0xff
    if (rep !== 0x00 || payload === undefined) {
      socket.destroy()
      return { rep }
    }

    socket.write(payload)
    const echoed = await new Promise<string>((resolve, reject) => {
      socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8')))
      socket.once('error', reject)
      socket.once('close', () => reject(new Error('Closed before payload response')))
    })
    socket.destroy()
    return { rep, response: echoed }
  } catch (error: unknown) {
    socket.destroy()
    throw error
  }
}

function expectPortClosed(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error(`Expected ${host}:${port} to be closed, but connection succeeded`))
    })
    socket.once('error', () => resolve())
  })
}

describe('SocksTunnel', () => {
  it('stores all internal state in ES private fields', () => {
    const upstream: ParsedProxy = {
      protocol: 'socks5h',
      host: '127.0.0.1',
      port: 1080,
      username: 'u',
      password: 'p',
    }
    const tunnel = new SocksTunnel({ upstream })
    expect(JSON.stringify(tunnel)).toBe('{}')
    expect(Object.keys(tunnel)).toEqual([])
  })

  it('preserves remote domain hostnames over upstream SOCKS5 without local DNS resolution', async () => {
    const upstreamMock = await startMockSocks5Upstream('socks_user', 'socks_secret_88')
    const logger = createMockLogger()

    const options: SocksTunnelOptions = {
      upstream: {
        protocol: 'socks5h',
        host: '127.0.0.1',
        port: upstreamMock.port,
        username: 'socks_user',
        password: 'socks_secret_88',
      },
      logger,
    }
    const tunnel = new SocksTunnel(options)
    cleanupCallbacks.push(() => tunnel.stop())

    const endpoint = await tunnel.start()
    expect(endpoint.host).toBe('127.0.0.1')
    expect(endpoint.port).toBeGreaterThan(0)

    const result = await socks5ConnectAndExchange(
      endpoint.port,
      'nonexistent.remote-only.invalid',
      443,
      'hello-socks',
    )
    expect(result.rep).toBe(0x00)
    expect(result.response).toBe('REMOTE(nonexistent.remote-only.invalid:443):hello-socks')
    expect(upstreamMock.seenAuth).toEqual([{ username: 'socks_user', password: 'socks_secret_88' }])
    expect(upstreamMock.seenDestinations).toEqual([
      { atyp: 0x03, host: 'nonexistent.remote-only.invalid', port: 443 },
    ])

    const allLogs = logger.entries.join('\n')
    expect(allLogs).not.toContain('socks_user')
    expect(allLogs).not.toContain('socks_secret_88')

    await tunnel.stop()
    await tunnel.stop()
    await expectPortClosed(endpoint.host, endpoint.port)
  })

  it('forwards IPv4 (0x01) and IPv6 (0x04) CONNECT destinations and rejects non-SOCKS protocols', async () => {
    expect(() => {
      new SocksTunnel({
        upstream: { protocol: 'http', host: '127.0.0.1', port: 8080 },
      })
    }).toThrow()

    const upstreamMock = await startMockSocks5Upstream('u', 'p')
    const tunnel = new SocksTunnel({
      upstream: { protocol: 'socks5', host: '127.0.0.1', port: upstreamMock.port, username: 'u', password: 'p' },
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    const sendRawTarget = async (req: Buffer): Promise<string> => {
      const sock = createConnection({ host: '127.0.0.1', port: endpoint.port })
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', () => resolve())
        sock.once('error', reject)
      })
      try {
        sock.write(Buffer.from([0x05, 0x01, 0x00]))
        const g = await readExact(sock, 2)
        expect(g[1]).toBe(0x00)
        sock.write(req)
        const rep = await readExact(sock, 10)
        expect(rep[1]).toBe(0x00)
        sock.write('ok')
        const data = await new Promise<string>((resolve, reject) => {
          sock.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8')))
          sock.once('error', reject)
        })
        return data
      } finally {
        sock.destroy()
      }
    }

    // IPv4 target 203.0.113.10:80
    const ipv4Req = Buffer.from([0x05, 0x01, 0x00, 0x01, 203, 0, 113, 10, 0x00, 0x50])
    expect(await sendRawTarget(ipv4Req)).toBe('REMOTE(203.0.113.10:80):ok')

    // IPv6 target 2001:db8::1 (port 443 = 0x01bb)
    const ipv6Req = Buffer.from([
      0x05, 0x01, 0x00, 0x04,
      0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
      0x01, 0xbb,
    ])
    expect(await sendRawTarget(ipv6Req)).toContain('REMOTE(2001:db8:')
  })

  it('trips circuit breaker after failureThreshold, rejects with 0x01 while open, and recovers via half-open', async () => {
    let currentTime = 1_000
    const upstreamMock = await startMockSocks5Upstream('u', 'p')
    upstreamMock.failConnect = true
    const logger = createMockLogger()

    const tunnel = new SocksTunnel({
      upstream: {
        protocol: 'socks5',
        host: '127.0.0.1',
        port: upstreamMock.port,
        username: 'u',
        password: 'p',
      },
      failureThreshold: 2,
      cooldownMs: 30_000,
      now: () => currentTime,
      logger,
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    const initialState: TunnelCircuitState = tunnel.getHealth().state
    expect(initialState).toBe('closed')

    // 1st failure -> still closed
    const r1 = await socks5ConnectAndExchange(endpoint.port, 'target.invalid', 80)
    expect(r1.rep).not.toBe(0x00)
    expect(tunnel.getHealth().state).toBe('closed')
    expect(tunnel.getHealth().consecutiveFailures).toBe(1)

    // 2nd failure -> trips circuit to open
    const r2 = await socks5ConnectAndExchange(endpoint.port, 'target.invalid', 80)
    expect(r2.rep).not.toBe(0x00)
    const openHealth: SocksTunnelHealth = tunnel.getHealth()
    expect(openHealth.state).toBe('open')
    expect(openHealth.consecutiveFailures).toBe(2)
    expect(openHealth.nextRetryAt).toBe(31_000)

    const attemptsBeforeOpen = upstreamMock.connectionAttempts

    // While open: immediately returns SOCKS5 general failure (0x01) without dialing upstream
    const r3 = await socks5ConnectAndExchange(endpoint.port, 'target.invalid', 80)
    expect(r3.rep).toBe(0x01)
    expect(upstreamMock.connectionAttempts).toBe(attemptsBeforeOpen)

    // Advance past cooldown -> half-open probe
    currentTime = 31_000
    expect(tunnel.getHealth().state).toBe('half-open')

    // Probe fails -> re-opens circuit
    const r4 = await socks5ConnectAndExchange(endpoint.port, 'target.invalid', 80)
    expect(r4.rep).not.toBe(0x00)
    expect(tunnel.getHealth().state).toBe('open')
    expect(tunnel.getHealth().nextRetryAt).toBe(61_000)

    // Advance past second cooldown and restore upstream -> half-open probe succeeds -> closed
    currentTime = 61_000
    upstreamMock.failConnect = false
    const r5 = await socks5ConnectAndExchange(endpoint.port, 'recovered.invalid', 443, 'ok')
    expect(r5.rep).toBe(0x00)
    expect(r5.response).toBe('REMOTE(recovered.invalid:443):ok')

    const recovered = tunnel.getHealth()
    expect(recovered.state).toBe('closed')
    expect(recovered.consecutiveFailures).toBe(0)
  })

  it('destroys upstream socket when client disconnects or tunnel stops mid-dial', async () => {
    const upstreamMock = await startMockSocks5Upstream('u', 'p')
    upstreamMock.delayConnectReplyMs = 80

    const tunnel = new SocksTunnel({
      upstream: { protocol: 'socks5', host: '127.0.0.1', port: upstreamMock.port, username: 'u', password: 'p' },
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    // Case 1: client destroys socket while #dialUpstream is awaiting upstream reply
    const client1 = createConnection({ host: '127.0.0.1', port: endpoint.port })
    await new Promise<void>((resolve, reject) => {
      client1.once('connect', () => resolve())
      client1.once('error', reject)
    })
    client1.write(Buffer.from([0x05, 0x01, 0x00]))
    await readExact(client1, 2)
    client1.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 203, 0, 113, 10, 0x00, 0x50]))

    // Wait until upstream has received CONNECT and is inside delayConnectReplyMs
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(upstreamMock.openUpstreamSockets).toBe(1)
    client1.destroy()

    // After upstream replies, tunnel must immediately destroy the orphaned upstream socket
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(upstreamMock.openUpstreamSockets).toBe(0)

    // Case 2: tunnel.stop() runs while #dialUpstream is awaiting upstream reply
    const client2 = createConnection({ host: '127.0.0.1', port: endpoint.port })
    await new Promise<void>((resolve, reject) => {
      client2.once('connect', () => resolve())
      client2.once('error', reject)
    })
    client2.write(Buffer.from([0x05, 0x01, 0x00]))
    await readExact(client2, 2)
    client2.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 203, 0, 113, 10, 0x00, 0x50]))

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(upstreamMock.openUpstreamSockets).toBe(1)
    await tunnel.stop()
    client2.destroy()

    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(upstreamMock.openUpstreamSockets).toBe(0)
  })
})

describe('SocksTunnelManager', () => {
  it('stores internal state in ES private fields, deduplicates concurrent starts, and refcounts shared tunnels', async () => {
    const upstreamMock = await startMockSocks5Upstream('shared_u', 'shared_p')
    const manager = new SocksTunnelManager()
    cleanupCallbacks.push(() => manager.cleanupAll())

    expect(JSON.stringify(manager)).toBe('{}')
    expect(Object.keys(manager)).toEqual([])
    expect(manager.getActiveTunnelCount()).toBe(0)

    const upstream: ParsedProxy = {
      protocol: 'socks5h',
      host: '127.0.0.1',
      port: upstreamMock.port,
      username: 'shared_u',
      password: 'shared_p',
    }

    const startSpy = vi.spyOn(SocksTunnel.prototype, 'start')

    // Parallel starts for 2 profiles sharing the same upstream proxy -> 1 physical SocksTunnel
    const [resA, resB] = await Promise.all([
      manager.startTunnel('prof-a', upstream),
      manager.startTunnel('prof-b', upstream),
    ])
    expect(startSpy).toHaveBeenCalledTimes(1)
    startSpy.mockRestore()
    expect(resA.port).toBe(resB.port)
    expect(resA.proxyUrl).toBe(`socks5://127.0.0.1:${resA.port}`)
    expect(manager.getActiveTunnelCount()).toBe(1)
    expect(manager.getHealth('prof-a')?.refCount).toBe(2)
    expect(manager.getHealth('prof-b')?.refCount).toBe(2)

    // Stop prof-a -> refCount drops to 1, tunnel stays alive
    await manager.stopTunnel('prof-a')
    expect(manager.getActiveTunnelCount()).toBe(1)
    expect(manager.getHealth('prof-a')).toBeUndefined()
    expect(manager.getHealth('prof-b')?.refCount).toBe(1)

    const stillWorks = await socks5ConnectAndExchange(resB.port, 'shared.invalid', 80, 'alive')
    expect(stillWorks.rep).toBe(0x00)
    expect(stillWorks.response).toBe('REMOTE(shared.invalid:80):alive')

    // Stop prof-b -> refCount hits 0, underlying tunnel stops
    await manager.stopTunnel('prof-b')
    await manager.stopTunnel('prof-b') // idempotent
    expect(manager.getActiveTunnelCount()).toBe(0)
    expect(manager.getHealth('prof-b')).toBeUndefined()
    await expectPortClosed(resA.host, resA.port)
  })

  it('cancels in-flight startTunnel during cleanupAll without leaking TCP server or re-inserting', async () => {
    const upstreamMock = await startMockSocks5Upstream('u', 'p')
    const manager = new SocksTunnelManager()
    cleanupCallbacks.push(() => manager.cleanupAll())

    const upstream: ParsedProxy = {
      protocol: 'socks5',
      host: '127.0.0.1',
      port: upstreamMock.port,
      username: 'u',
      password: 'p',
    }

    let racingEndpoint: { readonly host: string; readonly port: number } | undefined
    const origStart = SocksTunnel.prototype.start
    const startSpy = vi.spyOn(SocksTunnel.prototype, 'start').mockImplementation(async function (
      this: SocksTunnel,
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const ep = await origStart.call(this)
      racingEndpoint = ep
      return ep
    })

    const inFlight = manager.startTunnel('prof-race', upstream)
    const cleanup = manager.cleanupAll()

    let caught: unknown
    try {
      await inFlight
    } catch (error: unknown) {
      caught = error
    }
    await cleanup
    startSpy.mockRestore()

    expect(isBrowserDeckError(caught)).toBe(true)
    const err = caught as { readonly code: string }
    expect(['SHUTDOWN_IN_PROGRESS', 'TUNNEL_FAILED']).toContain(err.code)
    expect(manager.getActiveTunnelCount()).toBe(0)
    expect(manager.getHealth('prof-race')).toBeUndefined()
    expect(racingEndpoint).toBeDefined()
    if (racingEndpoint !== undefined) {
      await expectPortClosed(racingEndpoint.host, racingEndpoint.port)
    }
  })

  it('releases superseded tunnel without refCount or listener leak on concurrent same-profile proxy switch', async () => {
    const upstreamA = await startMockSocks5Upstream('uA', 'pA')
    const upstreamB = await startMockSocks5Upstream('uB', 'pB')
    const manager = new SocksTunnelManager()
    cleanupCallbacks.push(() => manager.cleanupAll())

    const proxyA: ParsedProxy = {
      protocol: 'socks5',
      host: '127.0.0.1',
      port: upstreamA.port,
      username: 'uA',
      password: 'pA',
    }
    const proxyB: ParsedProxy = {
      protocol: 'socks5',
      host: '127.0.0.1',
      port: upstreamB.port,
      username: 'uB',
      password: 'pB',
    }

    const [resA, resB] = await Promise.all([
      manager.startTunnel('prof-switch', proxyA),
      manager.startTunnel('prof-switch', proxyB),
    ])

    expect(manager.getActiveTunnelCount()).toBe(1)
    expect(manager.getHealth('prof-switch')?.refCount).toBe(1)

    // Exactly one of the two bound ports must remain open; the superseded one must be closed
    const closedResults = await Promise.all([
      expectPortClosed(resA.host, resA.port).then(() => true, () => false),
      expectPortClosed(resB.host, resB.port).then(() => true, () => false),
    ])
    expect(closedResults.filter(Boolean)).toHaveLength(1)

    await manager.stopTunnel('prof-switch')
    expect(manager.getActiveTunnelCount()).toBe(0)
    await expectPortClosed(resA.host, resA.port)
    await expectPortClosed(resB.host, resB.port)
  })
})
