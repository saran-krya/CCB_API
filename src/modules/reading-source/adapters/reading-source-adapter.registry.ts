import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AdapterDescriptor, READING_SOURCE_ADAPTERS, ReadingSourceAdapter } from './reading-source-adapter.interface';

/** Resolves an adapter by the key stored on a source. Adapters are collected from the `READING_SOURCE_ADAPTERS` provider, so a new source type is added by
 *  writing one class and listing it there — the registry, the runner, the pipeline and the ingestion core never change. */
@Injectable()
export class ReadingSourceAdapterRegistry {
  private readonly byKey = new Map<string, ReadingSourceAdapter>();

  constructor(@Inject(READING_SOURCE_ADAPTERS) adapters: ReadingSourceAdapter[]) {
    for (const adapter of adapters) {
      if (this.byKey.has(adapter.key)) throw new Error(`Two reading source adapters claim the key "${adapter.key}".`);
      this.byKey.set(adapter.key, adapter);
    }
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  get(key: string): ReadingSourceAdapter {
    const adapter = this.byKey.get(key);
    if (!adapter) throw new NotFoundException(`There is no reading source adapter "${key}".`);
    return adapter;
  }

  list(): AdapterDescriptor[] {
    return [...this.byKey.values()].map((a) => a.describe());
  }
}
