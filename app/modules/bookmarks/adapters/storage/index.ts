import type { BrowserStorage } from '../../../../common/infrastructure/browser/storage';
import { LocalizedError } from '../../../../common/i18n/errors';
import { message } from '../../../../common/i18n/messages';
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
  setValue = async (id: string, explicit = false, capturedScope?: string | null) => {
    if (!explicit) return this.item.setValue(id);
    const scope = capturedScope === null ? null : await this.selection.scope();
    if (capturedScope !== undefined && capturedScope !== scope)
      throw new LocalizedError(message('sync.errors.account_changed_before_save'));
    const pending: PendingRootSelection = {
      id,
      token: crypto.randomUUID(),
      scope,
    };
    await this.selection.set({ rootFolderId: id, [pendingRootKey]: pending });
  };
  watch: NonNullable<RootPort['watch']> = (callback) => this.item.watch(callback);
}
