import { createHash, randomBytes } from 'node:crypto'
import { BrowserDeckError } from '../errors.js'
import { FINGERPRINT_CATALOG } from './catalog.js'
import type { FingerprintOs, ScreenProfile, WebGlProfile } from './catalog.js'

/** Generated desktop browser fingerprint profile with OS-consistent hardware signals. */
export interface FingerprintProfile {
  readonly os: FingerprintOs
  readonly platform: 'Win32' | 'MacIntel' | 'Linux x86_64'
  readonly userAgent: string
  readonly webgl: WebGlProfile
  readonly screen: ScreenProfile
  readonly hardwareConcurrency: number
  readonly deviceMemory: number
  readonly macAddress: string
  readonly machineId: string
  readonly noise: {
    readonly canvas: number
    readonly audio: number
    readonly clientRects: number
  }
  readonly mediaDevices: {
    readonly audioInputs: number
    readonly audioOutputs: number
    readonly videoInputs: number
  }
  readonly timezone?: string | undefined
  readonly locale?: string | undefined
}

/** Options controlling `generateFingerprintProfile`. */
export interface GenerateFingerprintOptions {
  readonly os?: FingerprintOs | undefined
  readonly seed?: string | undefined
  readonly timezone?: string | undefined
  readonly locale?: string | undefined
}

interface ByteSource {
  nextBytes(count: number): Buffer
  nextUint32(): number
  nextUnitFloat(): number
}

function createByteSource(os: FingerprintOs, seed: string | undefined): ByteSource {
  let counter = 0
  let pool = Buffer.alloc(0)
  let offset = 0

  const refill = (needed: number): void => {
    if (seed === undefined) {
      pool = randomBytes(Math.max(64, needed))
      offset = 0
      return
    }
    const chunks: Buffer[] = []
    let collected = 0
    while (collected < needed) {
      const digest = createHash('sha256')
        .update(os)
        .update('\0')
        .update(seed)
        .update('\0')
        .update(String(counter))
        .digest()
      counter += 1
      chunks.push(digest)
      collected += digest.length
    }
    pool = Buffer.concat(chunks)
    offset = 0
  }

  const nextBytes = (count: number): Buffer => {
    const out = Buffer.alloc(count)
    let written = 0
    while (written < count) {
      if (offset >= pool.length) {
        refill(count - written)
      }
      const available = pool.length - offset
      const toCopy = Math.min(available, count - written)
      pool.copy(out, written, offset, offset + toCopy)
      offset += toCopy
      written += toCopy
    }
    return out
  }

  const nextUint32 = (): number => nextBytes(4).readUInt32BE(0)
  const nextUnitFloat = (): number => nextUint32() / 0x100000000

  return { nextBytes, nextUint32, nextUnitFloat }
}

function pickFrom<T>(items: readonly T[], source: ByteSource, label: string): T {
  if (items.length === 0) {
    throw new BrowserDeckError('FINGERPRINT_ERROR', `Empty fingerprint catalog list: ${label}`)
  }
  const index = source.nextUint32() % items.length
  const picked = items[index]
  if (picked === undefined) {
    throw new BrowserDeckError('FINGERPRINT_ERROR', `Failed to select ${label} from catalog`)
  }
  return picked
}

function generateMacAddress(source: ByteSource): string {
  const bytes = source.nextBytes(6)
  const first = ((bytes[0] ?? 0) | 0x02) & 0xfe
  const octets = [
    first,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
    bytes[4] ?? 0,
    bytes[5] ?? 0,
  ]
  return octets.map((value) => value.toString(16).padStart(2, '0')).join(':')
}

function generateUuidV4(source: ByteSource): string {
  const bytes = source.nextBytes(16)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function generateNoiseSeed(source: ByteSource): number {
  return Number((0.0001 + source.nextUnitFloat() * 0.9998).toFixed(6))
}

function pickIntRange(min: number, max: number, source: ByteSource): number {
  return min + (source.nextUint32() % (max - min + 1))
}

function resolveOs(rawOs: FingerprintOs | undefined): FingerprintOs {
  if (rawOs === undefined) {
    return 'win'
  }
  if (rawOs !== 'win' && rawOs !== 'mac' && rawOs !== 'linux') {
    throw new BrowserDeckError('FINGERPRINT_ERROR', `Unsupported fingerprint OS: ${String(rawOs)}`)
  }
  return rawOs
}

/**
 * Generates an OS-consistent desktop `FingerprintProfile`.
 * Uses a deterministic SHA-256 byte stream when `seed` is provided and `node:crypto` CSPRNG otherwise.
 */
export function generateFingerprintProfile(
  options?: GenerateFingerprintOptions,
): FingerprintProfile {
  const os = resolveOs(options?.os)
  const catalog = FINGERPRINT_CATALOG[os]
  const source = createByteSource(os, options?.seed)

  const userAgent = pickFrom(catalog.userAgents, source, 'userAgent')
  const webgl = pickFrom(catalog.webglProfiles, source, 'webgl')
  const screen = pickFrom(catalog.screens, source, 'screen')
  const hardwareConcurrency = pickFrom(
    catalog.hardwareConcurrencyOptions,
    source,
    'hardwareConcurrency',
  )
  const deviceMemory = pickFrom(catalog.deviceMemoryOptions, source, 'deviceMemory')
  const macAddress = generateMacAddress(source)
  const machineId = generateUuidV4(source)

  const noise = {
    canvas: generateNoiseSeed(source),
    audio: generateNoiseSeed(source),
    clientRects: generateNoiseSeed(source),
  }

  const mediaDevices = {
    audioInputs: pickIntRange(1, 2, source),
    audioOutputs: pickIntRange(1, 3, source),
    videoInputs: pickIntRange(1, 2, source),
  }

  const timezone = options?.timezone?.trim()
  const locale = options?.locale?.trim()

  return {
    os: catalog.os,
    platform: catalog.platform,
    userAgent,
    webgl: { ...webgl },
    screen: { ...screen },
    hardwareConcurrency,
    deviceMemory,
    macAddress,
    machineId,
    noise,
    mediaDevices,
    ...(timezone !== undefined && timezone.length > 0 ? { timezone } : {}),
    ...(locale !== undefined && locale.length > 0 ? { locale } : {}),
  }
}
