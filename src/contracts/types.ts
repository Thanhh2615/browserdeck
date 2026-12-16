import type { BrowserControlAdapter, LaunchStrategy } from './adapter.js'
import type { Logger, ProgressCallback } from './logger.js'

/** Supported Chromium-family browser engine kinds. */
export type BrowserEngineKind = 'chrome' | 'chromium' | 'edge' | 'brave' | 'opera' | 'custom'

/** Supported upstream proxy transport protocols. */
export type ProxyProtocol = 'http' | 'https' | 'socks4' | 'socks4a' | 'socks5' | 'socks5h'

/** Structured proxy configuration accepted by launch and profile APIs. */
export interface ProxyConfig {
  readonly protocol?: ProxyProtocol | undefined
  readonly host: string
  readonly port: number
  readonly username?: string | undefined
  readonly password?: string | undefined
}

/** Normalized proxy representation with an explicit protocol. */
export interface ParsedProxy {
  readonly protocol: ProxyProtocol
  readonly host: string
  readonly port: number
  readonly username?: string | undefined
  readonly password?: string | undefined
}

/** Screen-space window geometry rectangle. */
export interface WindowRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Display monitor dimensions and optional grid overrides. */
export interface MonitorConfig {
  readonly width: number
  readonly height: number
  readonly originX?: number | undefined
  readonly originY?: number | undefined
  readonly taskBarHeight?: number | undefined
  readonly scaleFactor?: number | undefined
  readonly columns?: number | undefined
  readonly rows?: number | undefined
}

/** Persisted browser profile record stored by a `ProfileStore`. */
export interface ProfileRecord {
  readonly id: string
  readonly engine: BrowserEngineKind
  readonly userDataDir: string
  readonly name?: string | undefined
  readonly version?: number | undefined
  readonly proxy?: ProxyConfig | string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly createdAt: string
  readonly updatedAt: string
}

/** Finalized low-level launch configuration passed to a `BrowserControlAdapter`. */
export interface BrowserLaunchConfig {
  readonly profileId: string
  readonly executablePath: string
  readonly args: readonly string[]
  readonly userDataDir: string
  readonly debugPort: number
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly launchTimeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

/** High-level options provided by callers to launch a browser profile session. */
export interface LaunchOptions {
  readonly profileId: string
  readonly engine?: BrowserEngineKind | undefined
  readonly executablePath: string
  readonly userDataDir: string
  readonly proxy?: ProxyConfig | string | undefined
  readonly args?: readonly string[] | undefined
  readonly windowRect?: WindowRect | undefined
  readonly autoPosition?: boolean | undefined
  readonly positionPriority?: number | undefined
  readonly headless?: boolean | undefined
  readonly timezone?: string | undefined
  readonly locale?: string | undefined
  readonly debugPort?: number | undefined
  readonly launchTimeoutMs?: number | undefined
  readonly verifyProxy?: boolean | undefined
  readonly signal?: AbortSignal | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

/** Full configuration assembling a `BrowserSession`. */
export interface BrowserSessionConfig<TBrowser = unknown, TPage = unknown> {
  readonly launchOptions: LaunchOptions
  readonly adapter: BrowserControlAdapter<TBrowser, TPage>
  readonly strategy?: LaunchStrategy | undefined
  readonly logger?: Logger | undefined
  readonly onProgress?: ProgressCallback | undefined
}
