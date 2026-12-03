import type { Config, ProviderConfig } from "./config.js";
import { ToolError } from "./errors.js";
import { createS3Client, createSignerClient, Storage } from "./storage.js";

/**
 * Registry of providers: name -> Storage (one S3Client and bucket each). The root prefixes are
 * shared by all providers and live in the config, not here. A client-supplied provider name is
 * only ever used as a map key; an unknown name is answered without naming the other providers.
 */
export class ProviderRegistry {
  readonly #storages: ReadonlyMap<string, Storage>;
  readonly #only: string | undefined;

  constructor(storages: ReadonlyMap<string, Storage>) {
    if (storages.size === 0) throw new Error("ProviderRegistry: at least one provider is required");
    this.#storages = new Map(storages);
    this.#only = storages.size === 1 ? [...storages.keys()][0] : undefined;
  }

  /** One Storage (and S3 client pair) per configured provider. */
  static fromConfig(config: Pick<Config, "providers">): ProviderRegistry {
    const storages = new Map<string, Storage>();
    for (const p of config.providers) storages.set(p.name, storageFor(p));
    return new ProviderRegistry(storages);
  }

  /** A registry with a single, already built Storage (e.g. one backed by a mocked client). */
  static single(name: string, storage: Storage): ProviderRegistry {
    return new ProviderRegistry(new Map([[name, storage]]));
  }

  /** Provider names, in configuration order. */
  get names(): readonly string[] {
    return [...this.#storages.keys()];
  }

  get size(): number {
    return this.#storages.size;
  }

  /**
   * Storage for a tool's `provider` argument. The argument may be omitted only when exactly one
   * provider exists.
   * @throws ToolError InvalidRequest for a missing or unknown name.
   */
  resolve(name: string | undefined): { name: string; storage: Storage } {
    const wanted = name ?? this.#only;
    if (wanted === undefined) {
      throw new ToolError("InvalidRequest", "provider is required; call list_providers to see the available names");
    }
    const storage = this.#storages.get(wanted);
    if (storage === undefined) {
      throw new ToolError("InvalidRequest", "unknown provider; call list_providers to see the available names");
    }
    return { name: wanted, storage };
  }
}

function storageFor(p: ProviderConfig): Storage {
  return new Storage(createS3Client(p), p.bucket, createSignerClient(p));
}

export interface ProviderDeps {
  providers?: ProviderRegistry;
  /** Single injected Storage; registered under the name of the first configured provider. */
  storage?: Storage;
}

/** Registry from explicit dependencies, or built from the config. */
export function resolveProviders(config: Pick<Config, "providers">, deps: ProviderDeps = {}): ProviderRegistry {
  if (deps.providers !== undefined) return deps.providers;
  const first = config.providers[0];
  if (deps.storage !== undefined && first !== undefined) return ProviderRegistry.single(first.name, deps.storage);
  return ProviderRegistry.fromConfig(config);
}
