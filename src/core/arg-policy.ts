import { redactProxyCredentials } from '../contracts/logger.js'
import type { BrowserEngineKind, ParsedProxy, WindowRect } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'
import { formatProxyHost, toChromiumProxyScheme } from '../network/proxy-parser.js'

/** Per-engine argument policy rule customizing blocked and required flags. */
export interface ArgPolicyRule {
  readonly blockedFlags?: readonly string[] | undefined
  readonly requiredFlags?: readonly string[] | undefined
  readonly allowCustomUserDataDir?: boolean | undefined
}

/** Input context evaluated by `BrowserArgPolicy.apply`. */
export interface ArgPolicyContext {
  readonly engine: BrowserEngineKind
  readonly args: readonly string[]
  readonly userDataDir: string
  readonly debugPort: number
  readonly windowRect?: WindowRect | undefined
  readonly headless?: boolean | undefined
  readonly effectiveProxy?: ParsedProxy | undefined
}

const MERGE_LIST_FLAGS: ReadonlySet<string> = new Set([
  '--disable-features',
  '--enable-features',
  '--load-extension',
  '--disable-extensions-except',
])

const DEFAULT_ENGINE_RULES: Readonly<Record<BrowserEngineKind, ArgPolicyRule>> = {
  chrome: { requiredFlags: ['--no-first-run', '--no-default-browser-check'] },
  chromium: { requiredFlags: ['--no-first-run', '--no-default-browser-check'] },
  edge: { requiredFlags: ['--no-first-run', '--no-default-browser-check'] },
  brave: { requiredFlags: ['--no-first-run', '--no-default-browser-check'] },
  opera: { requiredFlags: ['--no-first-run', '--no-default-browser-check'] },
  custom: {},
}

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i] ?? ''
    }
  }
  return out
}

function unwrapMatchingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1)
    }
  }
  return value
}

function sanitizeArg(raw: string): string {
  const cleaned = unwrapMatchingQuotes(stripControlChars(raw).trim())
  const eqIdx = cleaned.indexOf('=')
  if (eqIdx <= 0) {
    return cleaned
  }
  const flag = cleaned.slice(0, eqIdx).trim()
  const value = unwrapMatchingQuotes(cleaned.slice(eqIdx + 1))
  return `${flag}=${value}`
}

function getFlagName(arg: string): string {
  const eqIdx = arg.indexOf('=')
  return eqIdx === -1 ? arg : arg.slice(0, eqIdx)
}

function assertNoProxyServerCredentials(arg: string): void {
  if (getFlagName(arg) !== '--proxy-server') {
    return
  }
  const eqIdx = arg.indexOf('=')
  if (eqIdx === -1) {
    return
  }
  const value = unwrapMatchingQuotes(arg.slice(eqIdx + 1).trim())
  if (value.includes('@') || redactProxyCredentials(arg) !== arg) {
    throw new BrowserDeckError(
      'ARG_POLICY_VIOLATION',
      'Launch argument --proxy-server must not contain embedded proxy credentials',
      { phase: 'arg-validation' },
    )
  }
}

function hasNonEmptyFlagValue(args: readonly string[], targetFlag: string): boolean {
  for (const arg of args) {
    const eqIdx = arg.indexOf('=')
    if (eqIdx === -1) {
      continue
    }
    if (arg.slice(0, eqIdx) === targetFlag && arg.slice(eqIdx + 1).trim().length > 0) {
      return true
    }
  }
  return false
}

function hasFlag(args: readonly string[], targetFlag: string): boolean {
  return args.some((arg) => getFlagName(arg) === targetFlag)
}

function dedupeAndMergeArgs(args: readonly string[]): readonly string[] {
  const keyValues = new Map<string, string[]>()
  const bareSeen = new Set<string>()
  const entries: Array<{ readonly kind: 'kv'; readonly key: string } | { readonly kind: 'bare'; readonly raw: string }> = []

  for (const arg of args) {
    if (arg.length === 0) {
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx === -1) {
      if (!bareSeen.has(arg)) {
        bareSeen.add(arg)
        entries.push({ kind: 'bare', raw: arg })
      }
      continue
    }

    const key = arg.slice(0, eqIdx)
    const value = arg.slice(eqIdx + 1)
    const existing = keyValues.get(key)

    if (MERGE_LIST_FLAGS.has(key)) {
      const tokens = value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      if (existing === undefined) {
        keyValues.set(key, [...tokens])
        entries.push({ kind: 'kv', key })
      } else {
        existing.push(...tokens)
      }
      continue
    }

    if (existing === undefined) {
      entries.push({ kind: 'kv', key })
    }
    keyValues.set(key, [value])
  }

  const emittedKeys = new Set<string>()
  const result: string[] = []
  for (const entry of entries) {
    if (entry.kind === 'bare') {
      result.push(entry.raw)
      continue
    }
    if (emittedKeys.has(entry.key)) {
      continue
    }
    emittedKeys.add(entry.key)
    const values = keyValues.get(entry.key) ?? []
    if (MERGE_LIST_FLAGS.has(entry.key)) {
      const merged = Array.from(new Set(values)).join(',')
      if (merged.length > 0) {
        result.push(`${entry.key}=${merged}`)
      }
    } else {
      const last = values[values.length - 1] ?? ''
      result.push(`${entry.key}=${last}`)
    }
  }
  return result
}

/**
 * Applies per-engine Chromium flag rules, sanitizes control characters and quotes,
 * merges comma-delimited feature/extension flags, and deduplicates with last-wins semantics.
 */
export class BrowserArgPolicy {
  readonly #rules: ReadonlyMap<BrowserEngineKind, ArgPolicyRule>

  constructor(rules?: Partial<Record<BrowserEngineKind, ArgPolicyRule>>) {
    const merged = new Map<BrowserEngineKind, ArgPolicyRule>()
    const engines: readonly BrowserEngineKind[] = [
      'chrome',
      'chromium',
      'edge',
      'brave',
      'opera',
      'custom',
    ]

    for (const engine of engines) {
      const base = DEFAULT_ENGINE_RULES[engine]
      const override = rules?.[engine]
      if (override === undefined) {
        merged.set(engine, base)
        continue
      }
      const blocked = [...(base.blockedFlags ?? []), ...(override.blockedFlags ?? [])]
      const required = [...(base.requiredFlags ?? []), ...(override.requiredFlags ?? [])]
      merged.set(engine, {
        blockedFlags: blocked,
        requiredFlags: required,
        allowCustomUserDataDir: override.allowCustomUserDataDir ?? base.allowCustomUserDataDir,
      })
    }

    this.#rules = merged
  }

  /** Evaluates policy rules against `context` and returns normalized Chromium arguments. */
  apply(context: ArgPolicyContext): readonly string[] {
    const rule = this.#rules.get(context.engine) ?? DEFAULT_ENGINE_RULES.custom
    const blockedSet = new Set((rule.blockedFlags ?? []).map(getFlagName))

    const sanitizedInput: string[] = []
    for (const raw of context.args) {
      const clean = sanitizeArg(raw)
      if (clean.length === 0 || blockedSet.has(getFlagName(clean))) {
        continue
      }
      assertNoProxyServerCredentials(clean)
      sanitizedInput.push(clean)
    }

    const combined: string[] = []

    if (context.windowRect !== undefined) {
      const { x, y, width, height } = context.windowRect
      combined.push(
        `--window-position=${Math.round(x)},${Math.round(y)}`,
        `--window-size=${Math.round(width)},${Math.round(height)}`,
      )
    }

    if (context.headless === true && !hasFlag(sanitizedInput, '--headless')) {
      combined.push('--headless=new')
    }

    if (context.effectiveProxy !== undefined && !hasFlag(sanitizedInput, '--proxy-server')) {
      const scheme = toChromiumProxyScheme(context.effectiveProxy.protocol)
      const host = formatProxyHost(context.effectiveProxy.host)
      combined.push(`--proxy-server=${scheme}://${host}:${context.effectiveProxy.port}`)
    }

    for (const required of rule.requiredFlags ?? []) {
      const cleanReq = sanitizeArg(required)
      if (cleanReq.length > 0 && !blockedSet.has(getFlagName(cleanReq))) {
        combined.push(cleanReq)
      }
    }

    combined.push(...sanitizedInput)

    const preserveCustomUserDataDir =
      rule.allowCustomUserDataDir === true && hasNonEmptyFlagValue(sanitizedInput, '--user-data-dir')
    if (!preserveCustomUserDataDir) {
      combined.push(`--user-data-dir=${sanitizeArg(context.userDataDir)}`)
    }

    combined.push(`--remote-debugging-port=${context.debugPort}`)

    return dedupeAndMergeArgs(combined)
  }
}

/**
 * Validates final Chromium launch arguments immediately before process spawn.
 * Enforces zero NUL/newline characters, exactly one non-empty `--user-data-dir`,
 * and exactly one `--remote-debugging-port` in `1..65535`.
 */
export function validateLaunchArgs(args: readonly string[]): readonly string[] {
  let userDataDirCount = 0
  let debugPortCount = 0

  for (const arg of args) {
    if (arg.trim().length === 0) {
      throw new BrowserDeckError('ARG_POLICY_VIOLATION', 'Launch arguments must not contain empty entries', {
        phase: 'arg-validation',
      })
    }
    if (arg.includes('\0') || arg.includes('\r') || arg.includes('\n')) {
      throw new BrowserDeckError(
        'ARG_POLICY_VIOLATION',
        'Launch arguments must not contain NUL or newline characters',
        { phase: 'arg-validation' },
      )
    }

    const flag = getFlagName(arg)
    assertNoProxyServerCredentials(arg)
    const eqIdx = arg.indexOf('=')
    const value = eqIdx === -1 ? '' : unwrapMatchingQuotes(arg.slice(eqIdx + 1).trim()).trim()

    if (flag === '--user-data-dir') {
      userDataDirCount += 1
      if (eqIdx === -1 || value.length === 0) {
        throw new BrowserDeckError(
          'ARG_POLICY_VIOLATION',
          'Launch argument --user-data-dir must have a non-empty value',
          { phase: 'arg-validation' },
        )
      }
    } else if (flag === '--remote-debugging-port') {
      debugPortCount += 1
      if (eqIdx === -1 || !/^\d+$/.test(value)) {
        throw new BrowserDeckError(
          'ARG_POLICY_VIOLATION',
          'Launch argument --remote-debugging-port must be an integer between 1 and 65535',
          { phase: 'arg-validation' },
        )
      }
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new BrowserDeckError(
          'ARG_POLICY_VIOLATION',
          `Launch argument --remote-debugging-port is out of range: ${port}`,
          { phase: 'arg-validation' },
        )
      }
    }
  }

  if (userDataDirCount !== 1) {
    throw new BrowserDeckError(
      'ARG_POLICY_VIOLATION',
      `Launch arguments must include exactly one --user-data-dir (found ${userDataDirCount})`,
      { phase: 'arg-validation' },
    )
  }

  if (debugPortCount !== 1) {
    throw new BrowserDeckError(
      'ARG_POLICY_VIOLATION',
      `Launch arguments must include exactly one --remote-debugging-port (found ${debugPortCount})`,
      { phase: 'arg-validation' },
    )
  }

  return [...args]
}
