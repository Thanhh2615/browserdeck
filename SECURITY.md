# Security Policy

## Supported Versions

Security fixes are maintained for the active release branch:

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Use GitHub Security Advisories on the repository:

`https://github.com/Thanhh2615/browserdeck/security/advisories/new`

Include:

- A clear description of the vulnerability and potential impact.
- Minimal offline reproduction steps or proof-of-concept.
- Affected subpath (`browserdeck`, `browserdeck/playwright`, `browserdeck/fingerprint`, `browserdeck/provision`, or `browserdeck/sqlite`) and Node.js version.

## Security Design Practices

- **Private field encapsulation:** `BrowserDeck`, `StandardBrowserSession`, `ProviderRegistry`, `PositionPool`, `PositionManager`, `MultiMonitorCalculator`, tunnel managers, and storage backends store internal state in ES `#private` slots (`JSON.stringify(createBrowserDeck()) === '{}'`, `Object.keys(createBrowserDeck()).length === 0`).
- **Proxy credential redaction:** `redactProxyCredentials` strips embedded `user:pass` secrets across URL (`scheme://user:pass@host`), Chromium multi-scheme (`--proxy-server=http=...;https=...`), colon (`host:port:user:pass`), bare (`user:pass@host:port`), and IPv6 formats. `BrowserDeckError`, `parseProxyString`, `BrowserArgPolicy`, and tunnel logs never emit plaintext proxy passwords.
- **SSRF guard on exit-IP & GeoIP lookups:** `ExitIpResolver` defaults to HTTPS-only endpoints, blocks HTTP unless `allowHttp: true`, disables redirects (`redirect: 'error'`), and rejects RFC 1918 private IPv4 ranges, loopback, link-local, CGNAT, multicast, and IPv4-mapped IPv6 addresses for both literal IPs and DNS-resolved hosts via `isPrivateOrReservedIp`.
- **Fail-closed SHA-512 & zip-slip archive defense:** Both `BinaryProvisioner` and `ExtensionProvisioner` verify SHA-512 digests before extraction, reject traversal (`..`), absolute paths, drive-letter paths, NUL bytes, and symlink/special ZIP entries in `extractArchiveSafely`, and stage extractions atomically so tampered downloads never overwrite an existing healthy installation.
- **Safe process spawning & locking:** Every `spawn` and `execFile` call explicitly sets `shell: false`, `OrphanReaper` enforces an executable allowlist, and `acquireProfileLock` validates lock JSON schema, PID liveness, and owner tokens before reclaiming or unlinking locks.
- **Zero dynamic code evaluation:** `browserdeck/playwright` uses native Playwright locators and typed JavaScript functions only, with zero dynamic string compilation across the entire codebase.
- **Parameterized SQL:** `browserdeck/sqlite` uses strictly parameterized `better-sqlite3` prepared statements, WAL mode, `busy_timeout`, and transactions.
