import type { BrowserStorage } from '../../../../common/infrastructure/browser/storage';
import {
  pendingRootKey,
  type PendingRootSelection,
} from '../../../../common/helpers/rootSelection';
import type { RootPort } from '../../services/interfaces';
export class RootStorage implements RootPort {
  private readonly item;
  constructor(
    storage: BrowserStorage,
    private readonly selection: {
      set(values: Record<string, unknown>): Promise<void>;
      scope(): Promise<string | null>;
    },
  ) {
    this.item = storage.defineItem<string>('local:rootFolderId');
  }
  getValue = () => this.item.getValue();
  setValue = async (id: string, explicit = false) => {
    if (!explicit) return this.item.setValue(id);
    const pending: PendingRootSelection = {
      id,
      token: crypto.randomUUID(),
      scope: await this.selection.scope(),
    };
    await this.selection.set({ rootFolderId: id, [pendingRootKey]: pending });
  };
  watch: NonNullable<RootPort['watch']> = (callback) => this.item.watch(callback);
}
