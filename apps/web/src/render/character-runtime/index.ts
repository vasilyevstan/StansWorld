import type { Object3D, WebGLRenderer } from 'three';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { Asset, loadAsset } from './asset';
import { CharacterInstance, type InstanceOptions } from './instance';
import { CharacterRuntimeError } from './errors';
import { TextureLedger, type LedgerEntry } from './ledger';
import { TexturePool } from './textures';
import { tierVerdict, type TextureTier, type TierVerdict } from './tier';

export { CharacterRuntimeError };
export { BANDS, type Band } from './plan';
export { CharacterInstance, type InstanceOptions } from './instance';
export type { TextureTier, TierVerdict } from './tier';

export interface RuntimeOptions {
  renderer: WebGLRenderer;
  // Where instances are added.
  parent: Object3D;
  tier: TextureTier;
  // The site's base URL; the basis transcoder is served from `<base>decoders/basis/`.
  baseUrl: string;
}

export interface RuntimeStats {
  entries: LedgerEntry[];
  count: number;
  bytes: number;
  extraBytes: number;
  format: string;
  assets: number;
  mergedGeometries: number;
  instances: number;
}

// Runs one job at a time: pack loads and releases must not overlap, or a pack could free a
// texture another pack is just then taking.
class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(job: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

// The character runtime: loads packs (each once, however many instances), makes instances,
// advances their clips, and keeps the ledger of texture memory.
export class CharacterRuntime {
  readonly ledger = new TextureLedger();
  private readonly ktx2: KTX2Loader;
  private readonly pool: TexturePool;
  private readonly assets = new Map<string, Asset>();
  private readonly instances = new Set<CharacterInstance>();
  private readonly serial = new Serial();
  private readonly inFlight = new Set<Promise<CharacterInstance>>();
  private closed = false;
  // Errors of spawns that gave back after the runtime closed: errors of the teardown.
  private readonly giveBackErrors: unknown[] = [];
  private disposal: Promise<void> | undefined;

  constructor(private readonly options: RuntimeOptions) {
    this.ktx2 = new KTX2Loader()
      .setTranscoderPath(`${options.baseUrl}decoders/basis/`)
      .setWorkerLimit(2)
      .detectSupport(options.renderer);
    this.pool = new TexturePool(this.ktx2, this.ledger);
  }

  async spawn(pack: string, options: InstanceOptions): Promise<CharacterInstance> {
    if (this.closed) throw this.disposedError();
    const work = this.spawnOpen(pack, options);
    this.inFlight.add(work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(work);
    }
  }

  private disposedError(): CharacterRuntimeError {
    return new CharacterRuntimeError('disposed', 'the character runtime is disposed');
  }

  private async spawnOpen(pack: string, options: InstanceOptions): Promise<CharacterInstance> {
    const asset = await this.serial.run(async () => {
      if (this.closed) throw this.disposedError();
      let found = this.assets.get(pack);
      if (!found) {
        found = await loadAsset(pack, {
          renderer: this.options.renderer,
          pool: this.pool,
          ktx2: this.ktx2,
        }).catch((error: unknown) => {
          throw this.closed ? this.disposedError() : error;
        });
        this.assets.set(pack, found);
      }
      found.holders++;
      if (this.closed) {
        // Released inline: release() queues on this very job.
        found.holders--;
        if (found.holders <= 0 && this.assets.get(pack) === found) {
          this.assets.delete(pack);
          try {
            found.dispose();
          } catch (error) {
            this.giveBackErrors.push(error);
          }
        }
        throw this.disposedError();
      }
      return found;
    });
    if (this.closed) return this.abandon(() => this.release(asset), undefined);
    let instance: CharacterInstance;
    try {
      instance = new CharacterInstance(asset, options, (i) => this.release(asset, i));
    } catch (error) {
      return this.abandon(() => this.release(asset), error);
    }
    // From here the instance owns the holder; it goes back through instance.dispose().
    try {
      this.options.parent.add(instance.root);
    } catch (error) {
      return this.abandon(() => instance.dispose(), error);
    }
    // A listener on the parent may have closed the runtime: the instance is given back.
    if (this.closed) return this.abandon(() => instance.dispose(), undefined);
    this.instances.add(instance);
    return instance;
  }

  // A spawn that did not register gives back what it made, then settles: `disposed` when the
  // runtime is closed (a failing give-back is an error of the teardown), else with its cause.
  private async abandon(giveBack: () => Promise<void>, cause: unknown): Promise<never> {
    try {
      await giveBack();
    } catch (error) {
      if (this.closed) this.giveBackErrors.push(error);
    }
    throw this.closed ? this.disposedError() : cause;
  }

  // Advances every instance that is not paused.
  update(seconds: number): void {
    for (const instance of this.instances) if (!instance.paused) instance.update(seconds);
  }

  // Whether the textures held are inside the tier's cap.
  verdict(): TierVerdict {
    return tierVerdict(this.ledger.totalBytes, this.options.tier);
  }

  stats(): RuntimeStats {
    let merged = 0;
    for (const asset of this.assets.values()) merged += asset.mergedGeometries;
    return {
      entries: this.ledger.entries(),
      count: this.ledger.count,
      bytes: this.ledger.totalBytes,
      extraBytes: this.ledger.extraBytes,
      format: this.ledger.format,
      assets: this.assets.size,
      mergedGeometries: merged,
      instances: this.instances.size,
    };
  }

  // Closes at once: a spawn from now on is refused, spawns still loading settle as `disposed` and
  // give back what they took, and only then are the instances, the pool and the loader freed.
  dispose(): Promise<void> {
    this.closed = true;
    this.disposal ??= this.finishDisposal();
    return this.disposal;
  }

  // Every step runs even when one throws; the first error is the rejection.
  private async finishDisposal(): Promise<void> {
    const errors: unknown[] = [];
    const step = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        errors.push(error);
      }
    };
    await Promise.allSettled([...this.inFlight]);
    errors.push(...this.giveBackErrors);
    for (const instance of [...this.instances]) await step(() => instance.dispose());
    await step(() => this.serial.run(() => undefined));
    await step(() => this.pool.dispose());
    await step(() => this.ktx2.dispose());
    if (errors.length > 0) throw errors[0];
  }

  private release(asset: Asset, instance?: CharacterInstance): Promise<void> {
    if (instance) this.instances.delete(instance);
    asset.holders--;
    return this.serial.run(() => {
      if (asset.holders > 0 || this.assets.get(asset.url) !== asset) return;
      this.assets.delete(asset.url);
      asset.dispose();
    });
  }
}

export function createCharacterRuntime(options: RuntimeOptions): CharacterRuntime {
  return new CharacterRuntime(options);
}
