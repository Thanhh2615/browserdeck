# browserdeck Documentation

Structured documentation for `browserdeck` follows four categories so you can jump directly to what you need.

## Documentation Map

### Tutorial

- [Getting Started](./getting-started.md) - Install `browserdeck`, configure a `BrowserDeck` facade, launch your first managed session, wire optional subpaths, and write offline unit tests.

### Guides

- [Proxies, Window Layout, and Process Lifecycle](./proxies-layout-and-lifecycle.md) - Parse proxies safely, route authenticated HTTP/SOCKS5 tunnels, verify exit IPs with SSRF protection, tile windows across multi-monitor setups, manage cross-process profile locks, reap orphans, customize `BrowserArgPolicy`, and wire `ShutdownController`.
- [Playwright CDP Automation & Custom Adapters](./playwright-automation.md) - Wire `PlaywrightCdpAdapter`, use `ManagedPage`, chain zero-eval `SmartActions`/`SmartLocator`, monitor actions with `ActionExecutionTracker`, upload large files via CDP, use `CompatPageActions`, and build custom `BrowserControlAdapter` implementations.
- [Fingerprints, Provisioning, and Profile Storage](./fingerprints-provision-and-storage.md) - Generate OS-consistent desktop fingerprints, run `ExtendedParamsStrategy` and `RemoteSyncStrategy`, provision binaries and extensions with fail-closed SHA-512 checks, and persist profiles in JSON or WAL SQLite stores.
- [Error Handling & Troubleshooting](./error-handling.md) - Complete 28-code `BrowserDeckError` matrix, cross-subpath `instanceof` guarantee, retry/recovery recipe, and common troubleshooting answers.

### Reference

- [API Reference](./api-reference.md) - Complete symbol reference for all 5 subpaths, contracts, error codes, and lifecycle helpers.

### Explanation

- [Architecture](./architecture.md) - Five-subpath isolation boundary, 10-stage launch pipeline, tunnel ordering, and security invariants.

---

## Quick Paths by Task

| Goal | Start Here |
| --- | --- |
| Install and launch a first Chromium profile | [Getting Started](./getting-started.md) |
| Route an authenticated HTTP or SOCKS5 proxy without credential prompts | [Proxies, Layout & Lifecycle - Local Tunnels](./proxies-layout-and-lifecycle.md#2-automatic-local-loopback-tunnels) |
| Tile windows across single or multi-monitor screens | [Proxies, Layout & Lifecycle - Multi-Monitor Layout](./proxies-layout-and-lifecycle.md#4-multi-monitor-window-layout) |
| Clean up stale locks and orphaned Chromium processes | [Proxies, Layout & Lifecycle - Locks & Orphan Reaping](./proxies-layout-and-lifecycle.md#5-cross-process-profile-locks--orphan-reaping) |
| Drive pages with Playwright CDP, `SmartActions`, and `uploadFilesViaCdp` | [Playwright CDP Automation](./playwright-automation.md) |
| Attach a custom non-Playwright browser adapter or test fake | [Playwright CDP Automation - Custom Adapter](./playwright-automation.md#6-implementing-a-custom-browsercontroladapter) |
| Generate deterministic OS-clean fingerprints or sync remote profiles | [Fingerprints, Provisioning & Storage](./fingerprints-provision-and-storage.md) |
| Download Chromium binaries or extensions with SHA-512 verification | [Fingerprints, Provisioning & Storage - Provisioning](./fingerprints-provision-and-storage.md#3-fail-closed-binary--extension-provisioning-browserdeckprovision) |
| Persist profiles in WAL-mode SQLite (`browserdeck/sqlite`) | [Fingerprints, Provisioning & Storage - ProfileStore](./fingerprints-provision-and-storage.md#4-choosing-and-using-a-profilestore) |
| Handle retries, circuit breakers, or specific `BrowserDeckError` codes | [Error Handling & Troubleshooting](./error-handling.md) |

---

Related project documents:

- [README](../README.md)
- [Changelog](../CHANGELOG.md)
- [Contributing Guide](../CONTRIBUTING.md)
- [Security Policy](../SECURITY.md)
- [License (AGPL-3.0-only)](../LICENSE)
