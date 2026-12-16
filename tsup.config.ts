import { rmSync } from 'node:fs'
import { defineConfig } from 'tsup'
import type { Options } from 'tsup'

function createSubpathConfig(entry: Record<string, string>): Options {
  return {
    entry,
    format: ['esm', 'cjs'],
    dts: true,
    clean: false,
    sourcemap: false,
    splitting: false,
    treeshake: true,
    target: 'node20',
    external: ['playwright-core', 'better-sqlite3'],
    outExtension({ format }) {
      return {
        js: format === 'esm' ? '.js' : '.cjs',
      }
    },
  }
}

export default defineConfig(() => {
  rmSync('dist', { recursive: true, force: true })
  return [
    createSubpathConfig({ index: 'src/index.ts' }),
    createSubpathConfig({ 'playwright/index': 'src/playwright/index.ts' }),
    createSubpathConfig({ 'fingerprint/index': 'src/fingerprint/index.ts' }),
    createSubpathConfig({ 'provision/index': 'src/provision/index.ts' }),
    createSubpathConfig({ 'sqlite/index': 'src/sqlite/index.ts' }),
  ]
})
