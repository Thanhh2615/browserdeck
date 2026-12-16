# Contributing to browserdeck

Thank you for helping improve `browserdeck`.

## Development Setup

Requirements:

- Node.js `>= 20`
- `pnpm` (`packageManager` is pinned to `pnpm@12.18.0`)

Install dependencies:

```bash
pnpm install
```

## Verification Commands

Run all quality gates in order (build before test so `test/core/package-hygiene.test.ts` inspects fresh `dist/` artifacts):

```bash
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm test
```

## Coding Standards

1. **Strict TypeScript:** `tsconfig.json` compiles `src/**/*.ts` with `lib: ["ES2022"]` (no `"DOM"`), `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `useUnknownInCatchVariables`, and zero type suppressions.
2. **ESLint 10 rules:** Zero `@typescript-eslint/no-explicit-any`, zero non-null assertions (`!`), separate `import type` statements (`consistent-type-imports`), `max-depth: 4`, `eqeqeq: ['error', 'always']`, and zero `console.*` calls (`no-console`).
3. **Cohesive module size:** Keep every `src/**/*.ts` file near the `~450` LOC soft guideline and strictly `<= 550` LOC (enforced by [package-hygiene.test.ts](./test/core/package-hygiene.test.ts)).
4. **Encapsulation & credential safety:** Store internal state in ES `#private` fields so `JSON.stringify(instance)` returns `'{}'`. Redact proxy credentials via `redactProxyCredentials` before logging or constructing error messages.
5. **Strict subpath peer isolation:**
   - `playwright-core` is strictly confined to `src/playwright/*` and `browserdeck/playwright`.
   - `better-sqlite3` is strictly confined to `src/sqlite/*` and `browserdeck/sqlite`.
   - Root `browserdeck`, `browserdeck/fingerprint`, and `browserdeck/provision` must compile cleanly without either optional peer installed.
6. **Pure English ASCII & zero dynamic evaluation:** Keep all source, tests, workflows, and documentation pure printable ASCII with zero dynamic code evaluation (`Function` constructor, dynamic string script runners, or base64 obfuscation helpers).
7. **Offline tests:** Default `pnpm test` runs completely offline under Vitest using local loopback listeners and temporary directories, cleaning up all handles and temp folders cleanly.
8. **Commits:** Follow [Conventional Commits](https://www.conventionalcommits.org/).

## Licensing

Contributions to `browserdeck` are licensed under [AGPL-3.0-only](./LICENSE).
