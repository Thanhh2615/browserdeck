import { describe, expect, it } from 'vitest'
import { BrowserArgPolicy, validateLaunchArgs } from '../../src/core/arg-policy.js'
import { BrowserDeckError } from '../../src/errors.js'

describe('BrowserArgPolicy', () => {
  it('enforces per-engine blocked and required flags and encapsulates state in #private fields', () => {
    const policy = new BrowserArgPolicy({
      chrome: {
        blockedFlags: ['--disable-gpu', '--enable-unsafe-webgpu'],
        requiredFlags: ['--disable-sync'],
      },
    })
    expect(JSON.stringify(policy)).toBe('{}')

    const result = policy.apply({
      engine: 'chrome',
      args: ['--disable-gpu', '--enable-unsafe-webgpu=1', '--lang=en-US'],
      userDataDir: '/tmp/profile-1',
      debugPort: 9222,
    })

    expect(result).not.toContain('--disable-gpu')
    expect(result.some((a) => a.startsWith('--enable-unsafe-webgpu'))).toBe(false)
    expect(result).toContain('--disable-sync')
    expect(result).toContain('--no-first-run')
    expect(result).toContain('--lang=en-US')
    expect(result).toContain('--user-data-dir=/tmp/profile-1')
    expect(result).toContain('--remote-debugging-port=9222')
  })

  it('merges --disable-features and --enable-features without duplicates and applies last-wins dedupe', () => {
    const policy = new BrowserArgPolicy()
    const result = policy.apply({
      engine: 'chromium',
      args: [
        '--disable-features=TranslateUI,BlinkGenPropertyTrees',
        '--disable-features=BlinkGenPropertyTrees,MediaRouter',
        '--enable-features=NetworkService,PdfOopif',
        '--enable-features=PdfOopif,WebRTC',
        '--lang="en-US"',
        "--lang='vi-VN'",
        '--load-extension=/ext/a',
        '--load-extension=/ext/b,/ext/a',
        '--mute-audio',
        '--mute-audio',
      ],
      userDataDir: '/tmp/profile-2',
      debugPort: 9333,
    })

    expect(result).toContain(
      '--disable-features=TranslateUI,BlinkGenPropertyTrees,MediaRouter',
    )
    expect(result).toContain('--enable-features=NetworkService,PdfOopif,WebRTC')
    expect(result.filter((a) => a.startsWith('--lang='))).toEqual(['--lang=vi-VN'])
    expect(result).toContain('--load-extension=/ext/a,/ext/b')
    expect(result.filter((a) => a === '--mute-audio')).toHaveLength(1)
  })

  it('applies windowRect, headless, and credential-free proxy server without overriding strategy proxy', () => {
    const policy = new BrowserArgPolicy()

    const withAutoProxy = policy.apply({
      engine: 'chromium',
      args: ['--custom="quoted-val"'],
      userDataDir: '/tmp/profile-3',
      debugPort: 9444,
      windowRect: { x: 100, y: 200, width: 1280, height: 720 },
      headless: true,
      effectiveProxy: {
        protocol: 'socks5h',
        host: '2001:db8::1',
        port: 1080,
        username: 'alice',
        password: 'super-secret-password',
      },
    })

    expect(withAutoProxy).toContain('--custom=quoted-val')
    expect(withAutoProxy).toContain('--window-position=100,200')
    expect(withAutoProxy).toContain('--window-size=1280,720')
    expect(withAutoProxy).toContain('--headless=new')
    expect(withAutoProxy).toContain('--proxy-server=socks5://[2001:db8::1]:1080')
    expect(withAutoProxy.join(' ')).not.toContain('super-secret-password')
    expect(withAutoProxy.join(' ')).not.toContain('alice')

    // Strategy-provided --proxy-server is preserved without clobbering
    const withStrategyProxy = policy.apply({
      engine: 'chromium',
      args: ['--proxy-server=http://127.0.0.1:44444'],
      userDataDir: '/tmp/profile-3',
      debugPort: 9444,
      effectiveProxy: { protocol: 'http', host: '203.0.113.10', port: 8080 },
    })

    expect(withStrategyProxy.filter((a) => a.startsWith('--proxy-server='))).toEqual([
      '--proxy-server=http://127.0.0.1:44444',
    ])
  })

  it('respects allowCustomUserDataDir rule and sanitizes control characters', () => {
    const defaultPolicy = new BrowserArgPolicy()
    const enforced = defaultPolicy.apply({
      engine: 'chromium',
      args: ['--user-data-dir=/tmp/hijack', '--flag=ok\r\n'],
      userDataDir: '/tmp/real-dir',
      debugPort: 9222,
    })
    expect(enforced.filter((a) => a.startsWith('--user-data-dir='))).toEqual([
      '--user-data-dir=/tmp/real-dir',
    ])
    expect(enforced).toContain('--flag=ok')

    const customPolicy = new BrowserArgPolicy({
      custom: { allowCustomUserDataDir: true },
    })
    const allowed = customPolicy.apply({
      engine: 'custom',
      args: ['--user-data-dir=/tmp/custom-dir'],
      userDataDir: '/tmp/fallback-dir',
      debugPort: 9222,
    })
    expect(allowed.filter((a) => a.startsWith('--user-data-dir='))).toEqual([
      '--user-data-dir=/tmp/custom-dir',
    ])
  })
})

describe('validateLaunchArgs', () => {
  it('accepts valid launch args with exactly one user-data-dir and valid debugging port', () => {
    const args = ['--user-data-dir=/tmp/p1', '--remote-debugging-port=9222', '--no-first-run']
    const validated = validateLaunchArgs(args)
    expect(validated).toEqual(args)
    expect(validated).not.toBe(args)
  })

  it('rejects missing, empty, or duplicate --user-data-dir with ARG_POLICY_VIOLATION', () => {
    const invalidCases: readonly (readonly string[])[] = [
      ['--remote-debugging-port=9222'],
      ['--user-data-dir=', '--remote-debugging-port=9222'],
      ['--user-data-dir=""', '--remote-debugging-port=9222'],
      ['--user-data-dir', '--remote-debugging-port=9222'],
      ['--user-data-dir=/tmp/a', '--user-data-dir=/tmp/b', '--remote-debugging-port=9222'],
    ]

    for (const args of invalidCases) {
      try {
        validateLaunchArgs(args)
        expect.unreachable(`expected failure for ${JSON.stringify(args)}`)
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(BrowserDeckError)
        expect((error as BrowserDeckError).code).toBe('ARG_POLICY_VIOLATION')
      }
    }
  })

  it('rejects missing, out-of-range, non-integer, or duplicate --remote-debugging-port and control chars', () => {
    const invalidCases: readonly (readonly string[])[] = [
      ['--user-data-dir=/tmp/p1'],
      ['--user-data-dir=/tmp/p1', '--remote-debugging-port=0'],
      ['--user-data-dir=/tmp/p1', '--remote-debugging-port=70000'],
      ['--user-data-dir=/tmp/p1', '--remote-debugging-port=abc'],
      [
        '--user-data-dir=/tmp/p1',
        '--remote-debugging-port=9222',
        '--remote-debugging-port=9223',
      ],
      ['--user-data-dir=/tmp/p1', '--remote-debugging-port=9222', '--bad=val\0null'],
      ['--user-data-dir=/tmp/p1', '--remote-debugging-port=9222', '--bad=line1\nline2'],
      ['--user-data-dir=/tmp/p1', '--remote-debugging-port=9222', '--bad=line1\rline2'],
    ]

    for (const args of invalidCases) {
      try {
        validateLaunchArgs(args)
        expect.unreachable(`expected failure for ${JSON.stringify(args)}`)
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(BrowserDeckError)
        expect((error as BrowserDeckError).code).toBe('ARG_POLICY_VIOLATION')
      }
    }
  })

  it('rejects caller-supplied --proxy-server flags containing embedded credentials without leaking them', () => {
    const policy = new BrowserArgPolicy()
    const secret = 'SuperSecretPass99'
    const credFlags = [
      `--proxy-server=http://alice:${secret}@proxy.example.com:8080`,
      `--proxy-server=http=http://alice:${secret}@h1.example.com:8080;https=clean.example.com:8443`,
      `--proxy-server=alice:${secret}@proxy.example.com:8080`,
      `--proxy-server=proxy.example.com:8080:alice:${secret}`,
    ]

    for (const flag of credFlags) {
      let applyErr: unknown
      try {
        policy.apply({
          engine: 'chromium',
          args: [flag],
          userDataDir: '/tmp/profile-sec',
          debugPort: 9222,
        })
      } catch (error: unknown) {
        applyErr = error
      }
      expect(applyErr).toBeInstanceOf(BrowserDeckError)
      expect((applyErr as BrowserDeckError).code).toBe('ARG_POLICY_VIOLATION')
      expect((applyErr as BrowserDeckError).message).not.toContain(secret)

      let validateErr: unknown
      try {
        validateLaunchArgs(['--user-data-dir=/tmp/profile-sec', '--remote-debugging-port=9222', flag])
      } catch (error: unknown) {
        validateErr = error
      }
      expect(validateErr).toBeInstanceOf(BrowserDeckError)
      expect((validateErr as BrowserDeckError).code).toBe('ARG_POLICY_VIOLATION')
      expect((validateErr as BrowserDeckError).message).not.toContain(secret)
    }
  })
})
