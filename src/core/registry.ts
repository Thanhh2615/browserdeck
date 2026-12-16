import type { BrowserSession } from '../contracts/adapter.js'
import type { BrowserEngineKind, BrowserSessionConfig } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'

/** Factory function creating a `BrowserSession` for a registered engine kind. */
export type ProviderFactory<TBrowser = unknown, TPage = unknown> = (
  config: BrowserSessionConfig<TBrowser, TPage>,
) => BrowserSession<TBrowser, TPage>

/** Options controlling duplicate provider registration behavior. */
export interface RegisterProviderOptions {
  readonly override?: boolean | undefined
}

/**
 * Registry mapping `BrowserEngineKind` identifiers to `ProviderFactory` implementations.
 * Stores state strictly in ES `#private` fields and rejects accidental duplicate registrations.
 */
export class ProviderRegistry {
  readonly #factories = new Map<BrowserEngineKind, ProviderFactory>()

  /** Registers a provider factory for `engine`; throws `INVALID_CONFIG` on duplicate unless `override: true`. */
  register<TBrowser = unknown, TPage = unknown>(
    engine: BrowserEngineKind,
    factory: ProviderFactory<TBrowser, TPage>,
    options?: RegisterProviderOptions,
  ): void {
    if (this.#factories.has(engine) && options?.override !== true) {
      throw new BrowserDeckError(
        'INVALID_CONFIG',
        `Provider factory already registered for engine "${engine}"`,
        { phase: 'registry', details: { engine } },
      )
    }
    this.#factories.set(engine, factory as unknown as ProviderFactory)
  }

  /** Retrieves the registered factory for `engine`, or `undefined` if unregistered. */
  get<TBrowser = unknown, TPage = unknown>(
    engine: BrowserEngineKind,
  ): ProviderFactory<TBrowser, TPage> | undefined {
    return this.#factories.get(engine) as unknown as ProviderFactory<TBrowser, TPage> | undefined
  }

  /** Checks whether a factory is registered for `engine`. */
  has(engine: BrowserEngineKind): boolean {
    return this.#factories.has(engine)
  }

  /** Removes a registered factory for `engine` and returns whether an entry existed. */
  unregister(engine: BrowserEngineKind): boolean {
    return this.#factories.delete(engine)
  }

  /** Lists all currently registered engine kinds. */
  listEngines(): readonly BrowserEngineKind[] {
    return Array.from(this.#factories.keys())
  }
}
