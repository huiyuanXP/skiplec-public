import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import type { Logger } from './log.js'
import { DaemonError, type ProviderName } from './protocol.js'

const ALLOWED_PORTS = new Set([443])
const MAX_HEADER_BYTES = 16 * 1024
const MAX_CLIENT_HELLO_BYTES = 64 * 1024
export const MAX_PROXY_CONNECTIONS = 64
export const PROXY_HEADER_TIMEOUT_MS = 10_000
export const PROXY_CONNECT_TIMEOUT_MS = 10_000
export const PROXY_SNI_TIMEOUT_MS = 10_000
export const PROXY_TUNNEL_IDLE_TIMEOUT_MS = 5 * 60 * 1000
const MAX_TLS_RECORD_BYTES = 16 * 1024 + 2048

const blockedIpv4 = new net.BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedIpv4.addSubnet(network, prefix, 'ipv4')
}
blockedIpv4.addSubnet('255.255.255.255', 32, 'ipv4')

const blockedIpv6 = new net.BlockList()
for (const [network, prefix] of [
  ['::', 96],
  ['::1', 128],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:db8::', 32],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fec0::', 10],
  ['fe80::', 10],
  ['ff00::', 8],
  ['::ffff:0:0', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
] as const) {
  blockedIpv6.addSubnet(network, prefix, 'ipv6')
}

function ipv4FromMapped(trimmed: string): string | undefined {
  if (!trimmed.includes(':')) return undefined
  const dotted = /^::ffff:([0-9.]+)$/.exec(trimmed)
  if (dotted && net.isIPv4(dotted[1])) return dotted[1]
  const groups = trimmed.split(':')
  let tail: string[]
  if (trimmed.startsWith('::ffff:')) {
    tail = trimmed.slice('::ffff:'.length).split(':')
    if (tail.length !== 2) return undefined
  } else if (groups.length === 8 && groups.slice(0, 5).every((group) => /^0+$/.test(group)) && groups[5] === 'ffff') {
    tail = groups.slice(6)
  } else {
    return undefined
  }
  if (!tail.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined
  const high = parseInt(tail[0], 16)
  const low = parseInt(tail[1], 16)
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
}

function normalizeAddress(address: string): { address: string; family: 'ipv4' | 'ipv6' } | undefined {
  const trimmed = address.trim().toLowerCase()
  if (net.isIPv4(trimmed)) return { address: trimmed, family: 'ipv4' }
  const mapped = ipv4FromMapped(trimmed)
  if (mapped) return { address: mapped, family: 'ipv4' }
  if (net.isIPv6(trimmed)) return { address: trimmed, family: 'ipv6' }
  return undefined
}

/**
 * True only for globally routable unicast addresses; loopback, private, link-local, metadata, reserved
 * ranges and IPv6 prefixes embedding IPv4 (IPv4-compatible, mapped, translated, NAT64, 6to4) are rejected.
 */
export function isPublicIpAddress(address: string): boolean {
  const normalized = normalizeAddress(address)
  if (!normalized) return false
  return normalized.family === 'ipv4' ? !blockedIpv4.check(normalized.address, 'ipv4') : !blockedIpv6.check(normalized.address, 'ipv6')
}

export type ProxyLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>
export type ProxyConnectTarget = { address: string; port: number; family: 4 | 6 }
export type ProxyConnect = (target: ProxyConnectTarget) => net.Socket

export interface NetworkProxyOptions {
  provider: ProviderName
  /** Outbound API and authentication hosts this run may reach through the proxy. */
  allowedHosts: readonly string[]
  log: Logger
  /** Unix socket exposed into a Linux sandbox. Omit to listen on loopback TCP for macOS. */
  unixSocketPath?: string
  lookup?: ProxyLookup
  connect?: ProxyConnect
  maxConnections?: number
  headerTimeoutMs?: number
  connectTimeoutMs?: number
  sniTimeoutMs?: number
  tunnelIdleTimeoutMs?: number
}

export interface RunNetworkProxy {
  readonly provider: ProviderName
  /** Random per-run proxy credential; the client receives it through HTTPS_PROXY userinfo. */
  readonly authToken: string
  /** Proxy URL including userinfo for a sandbox that reaches it over loopback TCP (macOS). */
  readonly tcpUrl?: string
  readonly tcpPort?: number
  readonly unixSocketPath?: string
  close(): Promise<void>
}

interface ParsedConnect {
  host: string
  port: number
  headers: Map<string, string>
}

function parseConnectHead(head: string): ParsedConnect | undefined {
  const lines = head.split('\r\n')
  const firstLine = lines[0] ?? ''
  const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(firstLine)
  if (!match) return undefined
  const authority = match[1]
  let host: string
  let portText: string
  if (authority.startsWith('[')) {
    const closing = authority.lastIndexOf(']')
    if (closing < 0 || authority[closing + 1] !== ':') return undefined
    host = authority.slice(1, closing)
    portText = authority.slice(closing + 2)
  } else {
    const separator = authority.lastIndexOf(':')
    if (separator <= 0) return undefined
    host = authority.slice(0, separator)
    portText = authority.slice(separator + 1)
  }
  if (!/^\d+$/.test(portText)) return undefined
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const headers = new Map<string, string>()
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const name = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (name) headers.set(name, value)
  }
  return { host: host.toLowerCase().replace(/\.$/, ''), port, headers }
}

function reject(client: net.Socket, status: number, reason: string, extraHeaders = ''): void {
  if (!client.destroyed) {
    client.end(`HTTP/1.1 ${status} ${reason}\r\n${extraHeaders}Connection: close\r\nContent-Length: 0\r\n\r\n`)
    client.destroySoon()
  }
}

function headerMatches(header: string | undefined, token: string): boolean {
  if (!header) return false
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim())
  if (!match) return false
  const presented = Buffer.from(match[1], 'base64')
  const expected = Buffer.from(`skiplec:${token}`)
  return presented.length === expected.length && crypto.timingSafeEqual(presented, expected)
}

export type ClientHelloParseResult =
  | { status: 'incomplete' }
  | { status: 'invalid' }
  | { status: 'ok'; hostname: string | undefined }

/** Parse a TLS ClientHello and return its SNI hostname when present. */
export function parseClientHelloSni(buffer: Buffer): ClientHelloParseResult {
  let offset = 0
  const handshakeChunks: Buffer[] = []
  let handshakeLength: number | undefined
  while (offset < buffer.length) {
    if (buffer.length - offset < 5) return { status: 'incomplete' }
    if (buffer[offset] !== 0x16) return { status: 'invalid' }
    const version = buffer.readUInt16BE(offset + 1)
    if (version >> 8 !== 3) return { status: 'invalid' }
    const recordLength = buffer.readUInt16BE(offset + 3)
    if (recordLength === 0 || recordLength > MAX_TLS_RECORD_BYTES) return { status: 'invalid' }
    if (buffer.length - offset - 5 < recordLength) return { status: 'incomplete' }
    const payload = buffer.subarray(offset + 5, offset + 5 + recordLength)
    if (handshakeChunks.length === 0) {
      if (payload.length < 4 || payload[0] !== 0x01) return { status: 'invalid' }
      handshakeLength = payload.readUIntBE(1, 3)
      if (handshakeLength < 4) return { status: 'invalid' }
    }
    handshakeChunks.push(payload)
    const collected = handshakeChunks.reduce((total, chunk) => total + chunk.length, 0)
    if (handshakeLength !== undefined && collected >= handshakeLength + 4) break
    offset += 5 + recordLength
  }
  if (handshakeLength === undefined) return { status: 'incomplete' }
  const handshake = Buffer.concat(handshakeChunks)
  if (handshake.length < handshakeLength + 4) return { status: 'incomplete' }
  const end = 4 + handshakeLength
  let cursor = 4
  if (cursor + 2 > end) return { status: 'invalid' }
  cursor += 2
  if (cursor + 32 > end) return { status: 'invalid' }
  cursor += 32
  if (cursor + 1 > end) return { status: 'invalid' }
  const sessionLength = handshake[cursor]
  cursor += 1 + sessionLength
  if (cursor + 2 > end) return { status: 'invalid' }
  const cipherLength = handshake.readUInt16BE(cursor)
  cursor += 2 + cipherLength
  if (cursor + 1 > end) return { status: 'invalid' }
  const compressionLength = handshake[cursor]
  cursor += 1 + compressionLength
  if (cursor === end) return { status: 'ok', hostname: undefined }
  if (cursor + 2 > end) return { status: 'invalid' }
  const extensionsLength = handshake.readUInt16BE(cursor)
  cursor += 2
  const extensionsEnd = cursor + extensionsLength
  if (extensionsEnd > end) return { status: 'invalid' }
  const seenExtensions = new Set<number>()
  let hostname: string | undefined
  while (cursor < extensionsEnd) {
    if (cursor + 4 > extensionsEnd) return { status: 'invalid' }
    const type = handshake.readUInt16BE(cursor)
    const length = handshake.readUInt16BE(cursor + 2)
    cursor += 4
    if (cursor + length > extensionsEnd) return { status: 'invalid' }
    if (seenExtensions.has(type)) return { status: 'invalid' }
    seenExtensions.add(type)
    if (type === 0xfe0d || type === 0xffce) return { status: 'invalid' }
    if (type === 0) {
      const extension = handshake.subarray(cursor, cursor + length)
      if (extension.length < 2) return { status: 'invalid' }
      const listLength = extension.readUInt16BE(0)
      if (listLength + 2 !== extension.length) return { status: 'invalid' }
      let entry = 2
      let hostNameCount = 0
      while (entry < extension.length) {
        if (entry + 3 > extension.length) return { status: 'invalid' }
        const nameType = extension[entry]
        const nameLength = extension.readUInt16BE(entry + 1)
        entry += 3
        if (entry + nameLength > extension.length) return { status: 'invalid' }
        if (nameType === 0) {
          hostNameCount += 1
          if (hostNameCount > 1) return { status: 'invalid' }
          hostname = extension.subarray(entry, entry + nameLength).toString('latin1').toLowerCase() || undefined
        }
        entry += nameLength
      }
    }
    cursor += length
  }
  return { status: 'ok', hostname }
}

const defaultLookup: ProxyLookup = async (hostname) =>
  await dns.promises.lookup(hostname, { all: true, verbatim: true })

const defaultConnect: ProxyConnect = (target) =>
  net.connect({ host: target.address, port: target.port, family: target.family })

/**
 * Per-run outbound proxy. Only authenticated CONNECT to port 443 on the Provider's API and authentication
 * domains is accepted. Hostnames are resolved on the host, every resolved address must be public, each
 * resolved address is tried in order, the tunnel is opened to the already-resolved IP so DNS rebinding
 * cannot redirect it, and the TLS ClientHello SNI must match the CONNECT host.
 */
export async function startNetworkProxy(options: NetworkProxyOptions): Promise<RunNetworkProxy> {
  const allowedHosts = new Set(options.allowedHosts)
  const lookup = options.lookup ?? defaultLookup
  const connectTarget = options.connect ?? defaultConnect
  const maxConnections = options.maxConnections ?? MAX_PROXY_CONNECTIONS
  const headerTimeoutMs = options.headerTimeoutMs ?? PROXY_HEADER_TIMEOUT_MS
  const connectTimeoutMs = options.connectTimeoutMs ?? PROXY_CONNECT_TIMEOUT_MS
  const sniTimeoutMs = options.sniTimeoutMs ?? PROXY_SNI_TIMEOUT_MS
  const tunnelIdleTimeoutMs = options.tunnelIdleTimeoutMs ?? PROXY_TUNNEL_IDLE_TIMEOUT_MS
  const authToken = crypto.randomBytes(24).toString('hex')
  const clients = new Set<net.Socket>()
  const upstreams = new Set<net.Socket>()

  const server = net.createServer((client) => {
    client.on('error', () => undefined)
    if (clients.size >= maxConnections) {
      options.log('network_proxy_denied', { provider: options.provider, reason: 'too_many_connections' })
      reject(client, 503, 'too_many_connections')
      return
    }
    clients.add(client)
    client.on('close', () => clients.delete(client))
    let header = Buffer.alloc(0)
    let handled = false
    let sniTimer: NodeJS.Timeout | undefined
    let idleTimer: NodeJS.Timeout | undefined
    let upstream: net.Socket | undefined
    let headerTimer: NodeJS.Timeout | undefined = undefined
    const clearTimers = () => {
      if (headerTimer) clearTimeout(headerTimer)
      if (sniTimer) clearTimeout(sniTimer)
      if (idleTimer) clearTimeout(idleTimer)
    }
    const deny = (status: number, host: string | null, reason: string, extraHeaders = ''): void => {
      if (handled) return
      handled = true
      clearTimers()
      options.log('network_proxy_denied', {
        provider: options.provider,
        host: host ?? undefined,
        reason,
      })
      reject(client, status, reason, extraHeaders)
    }
    headerTimer = setTimeout(() => deny(408, null, 'header_timeout'), headerTimeoutMs)
    headerTimer.unref?.()
    const onHeaderData = (chunk: Buffer) => {
      if (handled) return
      header = Buffer.concat([header, chunk])
      if (header.length > MAX_HEADER_BYTES) {
        deny(431, null, 'header_too_large')
        return
      }
      const end = header.indexOf('\r\n\r\n')
      if (end < 0) return
      const text = header.subarray(0, end).toString('latin1')
      if (!/^CONNECT\s+/i.test(text.split('\r\n', 1)[0] ?? '')) {
        deny(405, null, 'method_not_allowed')
        return
      }
      const parsed = parseConnectHead(text)
      if (!parsed) {
        deny(400, null, 'invalid_request')
        return
      }
      const { host, port, headers } = parsed
      if (!headerMatches(headers.get('proxy-authorization'), authToken)) {
        deny(407, host, headers.has('proxy-authorization') ? 'proxy_auth_invalid' : 'proxy_auth_required', 'Proxy-Authenticate: Basic realm="skiplec"\r\n')
        return
      }
      if (!ALLOWED_PORTS.has(port)) {
        deny(403, host, 'port_not_allowed')
        return
      }
      if (!allowedHosts.has(host)) {
        deny(403, host, 'host_not_allowed')
        return
      }
      handled = true
      clearTimers()
      client.off('data', onHeaderData)
      client.pause()
      const leftover = header.subarray(end + 4)
      void (async () => {
        let addresses: Array<{ address: string; family: number }>
        try {
          addresses = await lookup(host)
        } catch {
          options.log('network_proxy_denied', { provider: options.provider, host, reason: 'dns_failed' })
          reject(client, 502, 'dns_failed')
          return
        }
        if (!addresses.length) {
          options.log('network_proxy_denied', { provider: options.provider, host, reason: 'dns_empty' })
          reject(client, 502, 'dns_empty')
          return
        }
        const targets: ProxyConnectTarget[] = []
        for (const entry of addresses) {
          if (!isPublicIpAddress(entry.address)) {
            options.log('network_proxy_denied', { provider: options.provider, host, reason: 'private_address' })
            reject(client, 403, 'private_address')
            return
          }
          const normalized = normalizeAddress(entry.address)
          if (!normalized) {
            options.log('network_proxy_denied', { provider: options.provider, host, reason: 'invalid_address' })
            reject(client, 502, 'invalid_address')
            return
          }
          targets.push({ address: normalized.address, port, family: normalized.family === 'ipv4' ? 4 : 6 })
        }
        if (client.destroyed) return
        let connectedTarget: ProxyConnectTarget | undefined
        let timedOut = false
        for (const target of targets) {
          if (client.destroyed) return
          try {
            upstream = await new Promise<net.Socket>((resolve, rejectConnect) => {
              const socket = connectTarget(target)
              upstreams.add(socket)
              socket.on('close', () => upstreams.delete(socket))
              let settled = false
              const timer = setTimeout(() => {
                if (settled) return
                settled = true
                socket.destroy()
                const error = new Error('upstream connect timed out')
                error.name = 'TimeoutError'
                rejectConnect(error)
              }, connectTimeoutMs)
              timer.unref?.()
              const onError = (error: Error) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                socket.off('error', onError)
                socket.destroy()
                rejectConnect(error)
              }
              socket.once('error', onError)
              socket.once('connect', () => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                resolve(socket)
              })
            })
            connectedTarget = target
            break
          } catch (error) {
            if (error instanceof Error && error.name === 'TimeoutError') timedOut = true
            upstream = undefined
          }
        }
        if (!upstream || !connectedTarget) {
          const reason = timedOut ? 'upstream_timeout' : 'upstream_failed'
          options.log('network_proxy_denied', { provider: options.provider, host, reason })
          reject(client, 502, reason)
          return
        }
        if (client.destroyed) {
          upstream.destroy()
          return
        }
        const connected = upstream
        connected.on('error', () => {
          clearTimers()
          client.destroy()
        })
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        let sniBuffer = leftover
        let tunnelStarted = false
        const failAfterConnect = (reason: string) => {
          if (tunnelStarted) return
          tunnelStarted = true
          options.log('network_proxy_denied', { provider: options.provider, host, reason })
          clearTimers()
          client.destroy()
          connected.destroy()
        }
        const startIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            options.log('network_proxy_idle_closed', { provider: options.provider, host })
            clearTimers()
            client.destroy()
            connected.destroy()
          }, tunnelIdleTimeoutMs)
          idleTimer.unref?.()
        }
        const beginTunnel = () => {
          if (tunnelStarted) return
          tunnelStarted = true
          clearTimeout(sniTimer)
          client.off('data', onSniData)
          options.log('network_proxy_allowed', {
            provider: options.provider,
            host,
            address: connectedTarget.address,
            port,
          })
          if (sniBuffer.length > 0) connected.write(sniBuffer)
          sniBuffer = Buffer.alloc(0)
          client.on('data', startIdleTimer)
          connected.on('data', startIdleTimer)
          startIdleTimer()
          client.pipe(connected)
          connected.pipe(client)
          client.resume()
        }
        const onSniData = (chunk: Buffer) => {
          if (tunnelStarted) return
          sniBuffer = Buffer.concat([sniBuffer, chunk])
          if (sniBuffer.length > MAX_CLIENT_HELLO_BYTES) {
            failAfterConnect('sni_too_large')
            return
          }
          const parsedHello = parseClientHelloSni(sniBuffer)
          if (parsedHello.status === 'incomplete') return
          if (parsedHello.status === 'invalid') {
            failAfterConnect('sni_invalid')
            return
          }
          if (!parsedHello.hostname) {
            failAfterConnect('sni_missing')
            return
          }
          if (parsedHello.hostname !== host) {
            failAfterConnect('sni_mismatch')
            return
          }
          beginTunnel()
        }
        client.on('data', onSniData)
        client.on('close', () => {
          clearTimers()
          connected.destroy()
        })
        connected.on('close', () => {
          clearTimers()
          client.destroy()
        })
        sniTimer = setTimeout(() => failAfterConnect('sni_timeout'), sniTimeoutMs)
        sniTimer.unref?.()
        if (sniBuffer.length > 0) onSniData(Buffer.alloc(0))
        if (!tunnelStarted && !client.destroyed) client.resume()
      })()
    }
    client.on('data', onHeaderData)
    client.on('close', () => clearTimers())
  })

  const listen = async (): Promise<void> => {
    if (options.unixSocketPath) {
      const socketPath = options.unixSocketPath
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 })
      try {
        fs.unlinkSync(socketPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => {
          server.off('error', reject)
          resolve()
        })
      })
      try {
        fs.chmodSync(socketPath, 0o600)
      } catch {
        // The socket stays inside the 0700 run directory when chmod is unavailable.
      }
      return
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
  }

  try {
    await listen()
  } catch (error) {
    throw new DaemonError(
      'provider_unavailable',
      `Network isolation proxy could not start for ${options.provider}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const address = server.address()
  const tcpPort = typeof address === 'object' && address ? address.port : undefined
  return {
    provider: options.provider,
    authToken,
    ...(options.unixSocketPath ? { unixSocketPath: options.unixSocketPath } : {}),
    ...(tcpPort ? { tcpPort, tcpUrl: `http://skiplec:${authToken}@127.0.0.1:${tcpPort}` } : {}),
    close: async () => {
      for (const socket of clients) socket.destroy()
      for (const socket of upstreams) socket.destroy()
      clients.clear()
      upstreams.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        if (options.unixSocketPath) {
          try {
            fs.unlinkSync(options.unixSocketPath)
          } catch {
            // Already removed.
          }
        }
      })
    },
  }
}
