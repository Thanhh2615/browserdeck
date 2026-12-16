import { describe, expect, it } from 'vitest'
import { BrowserDeckError, isBrowserDeckError } from '../../src/errors.js'
import {
  formatProxyHost,
  normalizeProxyConfig,
  parseProxyString,
  toChromiumProxyScheme,
} from '../../src/network/proxy-parser.js'
import type { ParsedProxy, ProxyConfig, ProxyProtocol } from '../../src/network/proxy-parser.js'

function expectProxyInvalidNoLeak(
  fn: () => unknown,
  secrets: readonly string[],
): BrowserDeckError {
  let caught: unknown
  try {
    fn()
  } catch (error: unknown) {
    caught = error
  }

  expect(isBrowserDeckError(caught)).toBe(true)
  const err = caught as BrowserDeckError
  expect(err.code).toBe('PROXY_INVALID')
  expect(err.retryable).toBe(false)

  const detailed = err.getDetailedMessage()
  const serializedDetails = JSON.stringify(err.details ?? {})
  for (const secret of secrets) {
    expect(err.message).not.toContain(secret)
    expect(detailed).not.toContain(secret)
    expect(serializedDetails).not.toContain(secret)
  }

  return err
}

describe('parseProxyString', () => {
  it('parses all supported URL schemes with and without credentials', () => {
    const protocols: readonly ProxyProtocol[] = [
      'http',
      'https',
      'socks4',
      'socks4a',
      'socks5',
      'socks5h',
    ]

    for (const protocol of protocols) {
      const parsed: ParsedProxy = parseProxyString(`${protocol}://proxy.example.com:8080`)
      expect(parsed).toEqual({
        protocol,
        host: 'proxy.example.com',
        port: 8080,
      })
    }

    expect(parseProxyString('SOCKS5H://alice:secret@proxy.example.com:1080')).toEqual({
      protocol: 'socks5h',
      host: 'proxy.example.com',
      port: 1080,
      username: 'alice',
      password: 'secret',
    })

    expect(parseProxyString('http://proxy.example.com:80')).toEqual({
      protocol: 'http',
      host: 'proxy.example.com',
      port: 80,
    })

    expect(parseProxyString('https://proxy.example.com:443')).toEqual({
      protocol: 'https',
      host: 'proxy.example.com',
      port: 443,
    })
  })

  it('decodes percent-encoded credentials and parses bracketed IPv6 URLs', () => {
    expect(
      parseProxyString('https://user%40mail.com:p%3Ass%231%2F2%25@proxy.example.com:8443'),
    ).toEqual({
      protocol: 'https',
      host: 'proxy.example.com',
      port: 8443,
      username: 'user@mail.com',
      password: 'p:ss#1/2%',
    })

    expect(parseProxyString('http://alice:secret@[2001:db8::1]:8080')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 8080,
      username: 'alice',
      password: 'secret',
    })

    expect(parseProxyString('socks5://[2001:db8::1]:1080')).toEqual({
      protocol: 'socks5',
      host: '2001:db8::1',
      port: 1080,
    })
  })

  it('parses bare user:pass@host:port defaulting protocol to http', () => {
    expect(parseProxyString('alice:secret@proxy.example.com:8080')).toEqual({
      protocol: 'http',
      host: 'proxy.example.com',
      port: 8080,
      username: 'alice',
      password: 'secret',
    })

    expect(parseProxyString('alice:p@ss:word@203.0.113.10:3128')).toEqual({
      protocol: 'http',
      host: '203.0.113.10',
      port: 3128,
      username: 'alice',
      password: 'p@ss:word',
    })

    expect(parseProxyString('alice:secret@[2001:db8::1]:1080')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 1080,
      username: 'alice',
      password: 'secret',
    })
  })

  it('parses host:port and [ipv6]:port defaulting protocol to http', () => {
    expect(parseProxyString('proxy.example.com:8080')).toEqual({
      protocol: 'http',
      host: 'proxy.example.com',
      port: 8080,
    })

    expect(parseProxyString('203.0.113.10:1')).toEqual({
      protocol: 'http',
      host: '203.0.113.10',
      port: 1,
    })

    expect(parseProxyString('[2001:db8::1]:65535')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 65535,
    })

    expect(parseProxyString('2001:db8::1:1080')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 1080,
    })
  })

  it('parses host:port:user:pass and [ipv6]:port:user:pass preserving colons in password', () => {
    expect(parseProxyString('proxy.example.com:8080:alice:p:a:s:s:word')).toEqual({
      protocol: 'http',
      host: 'proxy.example.com',
      port: 8080,
      username: 'alice',
      password: 'p:a:s:s:word',
    })

    expect(parseProxyString('proxy.example.com:8080:alice@mail.com:p@ss:123')).toEqual({
      protocol: 'http',
      host: 'proxy.example.com',
      port: 8080,
      username: 'alice@mail.com',
      password: 'p@ss:123',
    })

    expect(parseProxyString('[2001:db8::1]:1080:bob:pa:ss:word')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 1080,
      username: 'bob',
      password: 'pa:ss:word',
    })

    expect(parseProxyString('[2001:db8::1]:1080:bob:p@ss:123')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 1080,
      username: 'bob',
      password: 'p@ss:123',
    })

    expect(parseProxyString('2001:db8::1:1080:bob:pa:ss:word')).toEqual({
      protocol: 'http',
      host: '2001:db8::1',
      port: 1080,
      username: 'bob',
      password: 'pa:ss:word',
    })
  })

  it('validates ports, hosts, and schemes strictly', () => {
    const invalidInputs = [
      '',
      '   ',
      'http://proxy.example.com',
      'https://proxy.example.com',
      'http://proxy.example.com:0',
      'http://proxy.example.com:65536',
      'ftp://proxy.example.com:21',
      'proxy.example.com:0',
      'proxy.example.com:65536',
      'proxy.example.com:-1',
      'proxy.example.com:80.5',
      'proxy.example.com:abc',
      '999.999.999.999:8080',
      '[not-ipv6]:8080',
      '[]:8080',
      'proxy.example.com',
      'proxy.example.com:8080:onlyuser',
      '[2001:db8::1]:8080:onlyuser',
      ':8080',
      'http://:8080',
    ]

    for (const input of invalidInputs) {
      expect(() => parseProxyString(input)).toThrow(BrowserDeckError)
      try {
        parseProxyString(input)
      } catch (error: unknown) {
        expect(isBrowserDeckError(error)).toBe(true)
        expect((error as BrowserDeckError).code).toBe('PROXY_INVALID')
      }
    }
  })

  it('never leaks plaintext credentials in PROXY_INVALID errors across all formats', () => {
    const user = 'secret_user_991'
    const pass = 'ultra_secret_pass_772'

    const leakyInputs = [
      `ftp://${user}:${pass}@proxy.example.com:8080`,
      `http://${user}:${pass}@proxy.example.com`,
      `http://${user}:${pass}@proxy.example.com:99999`,
      `http://${user}:${pass}@proxy.example.com:0`,
      `http://${user}:${pass}@:8080`,
      `http://${user}%ZZ:${pass}@proxy.example.com:8080`,
      `${user}:${pass}@proxy.example.com:999999`,
      `${user}:${pass}@proxy.example.com:notaport`,
      `${user}:${pass}@[not-ipv6]:8080`,
      `proxy.example.com:999999:${user}:${pass}`,
      `proxy.example.com:notaport:${user}:${pass}`,
      `[2001:db8::1]:99999:${user}:${pass}`,
      `2001:db8::1:99999:${user}:${pass}`,
      `proxy.example.com:8080:${user}`,
    ]

    for (const input of leakyInputs) {
      expectProxyInvalidNoLeak(() => parseProxyString(input), [user, pass])
    }
  })

  it('never leaks credentials on malformed scheme-colon, embedded-@, or unclosed-bracket inputs', () => {
    const cases: readonly { readonly input: string; readonly secrets: readonly string[] }[] = [
      {
        input: 'http://proxy.example.com:8080:secret_user:ultra_secret_pass',
        secrets: ['secret_user', 'ultra_secret_pass'],
      },
      {
        input: 'proxy.example.com:999999:secret_user:p@ssword_secret',
        secrets: ['secret_user', 'p@ssword_secret', 'ssword_secret'],
      },
      {
        input: 'proxy.example.com:notaport:secret_user@mail.com:ultra_secret_pass',
        secrets: ['secret_user', 'secret_user@mail.com', 'ultra_secret_pass'],
      },
      {
        input: '[2001:db8::1:8080:secret_user:ultra_secret_pass',
        secrets: ['secret_user', 'ultra_secret_pass'],
      },
    ]

    for (const testCase of cases) {
      expectProxyInvalidNoLeak(() => parseProxyString(testCase.input), testCase.secrets)
    }
  })
})

describe('normalizeProxyConfig', () => {
  it('parses string inputs and normalizes structured ProxyConfig objects', () => {
    expect(normalizeProxyConfig('socks5://alice:secret@proxy.example.com:1080')).toEqual({
      protocol: 'socks5',
      host: 'proxy.example.com',
      port: 1080,
      username: 'alice',
      password: 'secret',
    })

    const cfg: ProxyConfig = {
      host: 'proxy.example.com',
      port: 8080,
    }
    expect(normalizeProxyConfig(cfg)).toEqual({
      protocol: 'http',
      host: 'proxy.example.com',
      port: 8080,
    })

    expect(
      normalizeProxyConfig({
        protocol: 'socks5h',
        host: '[2001:db8::1]',
        port: 1080,
        username: 'alice',
        password: 'secret',
      }),
    ).toEqual({
      protocol: 'socks5h',
      host: '2001:db8::1',
      port: 1080,
      username: 'alice',
      password: 'secret',
    })
  })

  it('rejects invalid structured configs without leaking credentials', () => {
    const user = 'cfg_user_441'
    const pass = 'cfg_pass_882'

    expectProxyInvalidNoLeak(
      () =>
        normalizeProxyConfig({
          host: '',
          port: 8080,
          username: user,
          password: pass,
        }),
      [user, pass],
    )

    expectProxyInvalidNoLeak(
      () =>
        normalizeProxyConfig({
          host: 'proxy.example.com',
          port: 0,
          username: user,
          password: pass,
        }),
      [user, pass],
    )

    expectProxyInvalidNoLeak(
      () =>
        normalizeProxyConfig({
          host: 'proxy.example.com',
          port: 8080.5,
          username: user,
          password: pass,
        }),
      [user, pass],
    )

    expectProxyInvalidNoLeak(
      () =>
        normalizeProxyConfig({
          protocol: 'ftp' as unknown as ProxyProtocol,
          host: 'proxy.example.com',
          port: 8080,
          username: user,
          password: pass,
        }),
      [user, pass],
    )
  })
})

describe('toChromiumProxyScheme', () => {
  it('maps socks5h and socks4a and preserves Chromium-native schemes', () => {
    expect(toChromiumProxyScheme('socks5h')).toBe('socks5')
    expect(toChromiumProxyScheme('SOCKS5H')).toBe('socks5')
    expect(toChromiumProxyScheme('socks4a')).toBe('socks4')
    expect(toChromiumProxyScheme(' SOCKS4A ')).toBe('socks4')
    expect(toChromiumProxyScheme('http')).toBe('http')
    expect(toChromiumProxyScheme('https')).toBe('https')
    expect(toChromiumProxyScheme('socks4')).toBe('socks4')
    expect(toChromiumProxyScheme('socks5')).toBe('socks5')
  })

  it('throws PROXY_INVALID on unsupported scheme without leaking credentials', () => {
    expectProxyInvalidNoLeak(() => toChromiumProxyScheme('ftp'), [])
    expectProxyInvalidNoLeak(
      () => toChromiumProxyScheme('http://alice:my_secret_pw@proxy.example.com:8080'),
      ['alice', 'my_secret_pw'],
    )
  })
})

describe('formatProxyHost', () => {
  it('wraps unbracketed IPv6 once and preserves IPv4 and hostnames', () => {
    expect(formatProxyHost('2001:db8::1')).toBe('[2001:db8::1]')
    expect(formatProxyHost('::1')).toBe('[::1]')
    expect(formatProxyHost('[2001:db8::1]')).toBe('[2001:db8::1]')
    expect(formatProxyHost('203.0.113.10')).toBe('203.0.113.10')
    expect(formatProxyHost('proxy.example.com')).toBe('proxy.example.com')
  })
})
