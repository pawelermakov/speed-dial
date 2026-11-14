import { message } from '../../../common/i18n/messages';
import {
  lastKnownScopeKey,
  outboxKey,
  syncStateKey,
  type SettingsOutbox,
  type SyncState,
} from '../entities/sync';
import { defaults, type Settings } from '../entities/models';
import {
  folderKey,
  settingKeys,
  syncPatch,
  syncPrefix,
  validSetting,
  storedSettings,
  readOutbox,
} from '../schema';
import {
  locateFolder,
  resolveFolder,
  validLocator,
  portableFolder,
} from '../../bookmarks/locators';
import type { BookmarkNode } from '../../bookmarks';
import { folderChoices } from '../../bookmarks/folders';

export interface StorageArea {
  get(keys?: string[] | null): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove?(keys: string | string[]): Promise<void>;
}
const lastWriteKey = 'settingsSyncLastWrite';
const selectedSourceKey = 'settingsSyncSelectedSource.v1';
function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]))
  );
}
export interface SyncPorts {
  local: StorageArea;
  sync: StorageArea;
  tree(): Promise<BookmarkNode[]>;
  lock<T>(job: () => Promise<T>): Promise<T>;
  account(): Promise<string | null>;
  now?: () => number;
}

/** One coordinator in the background, shared by all new-tab pages. Only
 * explicit local edits enter the outbox; applying remote data never echoes it. */
export class SettingsSync {
  private pending: Record<string, unknown> = {};
  private cloud: Record<string, unknown> = {};
  private timer?: ReturnType<typeof setTimeout>;
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private accountScope: string | null = null;
  private selectedId: string | null = null;
  private manualFolder = false;
  private folderEpoch = 0;
  private lastWrite = 0;
  private flushing?: Promise<void>;
  private needsFlush = false;
  private state: SyncState = { error: '', folder: '', confirm: false };
  private now: () => number;
  constructor(private ports: SyncPorts) {
    this.now = ports.now ?? Date.now;
  }
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => {});
    return result;
  }
  private async publish(patch: Partial<SyncState>) {
    this.state = { ...this.state, ...patch };
    await this.ports.local.set({ [syncStateKey]: this.state });
  }
  private settings(local: Record<string, unknown>): Settings {
    return storedSettings((local.settings as { value?: unknown } | undefined)?.value);
  }
  private async apply(patch: Partial<Settings>, reconcile = false) {
    const epoch = this.epoch;
    return this.ports.lock(async () => {
      const local = await this.ports.local.get(['settings', outboxKey, lastKnownScopeKey]);
      if (epoch !== this.epoch) return;
      const current = this.settings(local);
      const outbox = readOutbox(local[outboxKey]);
      const scope = reconcile ? await this.ports.account() : this.accountScope;
      if (epoch !== this.epoch || (reconcile && scope !== this.accountScope)) return;
      const discard =
        reconcile && outbox?.scope != null && scope !== null && outbox.scope !== scope;
      const pending = discard ? null : outbox;
      const next = { ...current, ...patch, ...pending?.patch };
      const changes: Record<string, unknown> = {};
      const raw = (local.settings as { value?: unknown } | undefined)?.value;
      if (!equal(local.settings ? raw : current, next)) changes.settings = { value: next };
      if (discard) changes[outboxKey] = null;
      if (reconcile && scope !== null && local[lastKnownScopeKey] !== scope)
        changes[lastKnownScopeKey] = scope;
      if (Object.keys(changes).length) await this.ports.local.set(changes);
      return pending;
    });
  }
  private async acknowledge(outbox: SettingsOutbox, epoch: number) {
    await this.ports.lock(async () => {
      const local = await this.ports.local.get([outboxKey]);
      const current = readOutbox(local[outboxKey]);
      if (epoch !== this.epoch || !current || current.scope !== outbox.scope) return;
      for (const key of settingKeys)
        if (current.patch[key] === outbox.patch[key]) delete current.patch[key];
      await this.ports.local.set({
        [outboxKey]: Object.keys(current.patch).length ? current : null,
      });
    });
  }
  private enqueue(values: Record<string, unknown>) {
    for (const [key, value] of Object.entries(values)) {
      if (equal(this.cloud[key], value)) delete this.pending[key];
      else this.pending[key] = value;
    }
    this.schedule();
  }
  private schedule() {
    clearTimeout(this.timer);
    if (!this.needsFlush && !Object.keys(this.pending).length) return;
    this.timer = setTimeout(
      () => {
        void this.flush().catch(() => {});
      },
      Math.max(500, this.lastWrite + 2200 - this.now()),
    );
  }
  private async failure(error?: unknown) {
    // Browser error strings may contain submitted data. Keep the public reason
    // bounded and free of account identifiers or user content.
    const quota = error instanceof Error && /quota|max_write|max_items/i.test(error.message);
    await this.publish({
      error: message('sync.errors.saved_locally_retry', {
        error: quota
          ? message('sync.errors.quota_exceeded')
          : message('sync.errors.storage_unavailable'),
      }),
    });
  }
  initialize() {
    const epoch = this.epoch;
    return this.serial(async () => {
      if (epoch !== this.epoch) return;
      const local = await this.ports.local.get(['settings', lastWriteKey, syncStateKey]);
      this.lastWrite =
        typeof local[lastWriteKey] === 'number' ? (local[lastWriteKey] as number) : 0;
      this.accountScope = await this.ports.account();
      if (epoch !== this.epoch) return;
      try {
        await this.apply({});
        if (epoch !== this.epoch) return;
        // Retire the manually entered Mail.ru address from browser Sync as well.
        await this.ports.sync.remove?.(syncPrefix + 'email');
        if (epoch !== this.epoch) return;
        this.cloud = await this.ports.sync.get(null);
        if (epoch !== this.epoch) return;
        const remote = syncPatch(this.cloud);
        const pending = await this.apply(remote, true);
        if (epoch !== this.epoch) return;
        const missing = settingKeys.filter((key) => !(key in remote));
        await this.publish({
          error: pending ? ((local[syncStateKey] as SyncState | undefined)?.error ?? '') : '',
          confirm:
            pending?.scope === null || ((!!local.settings || !!pending) && missing.length > 0),
        });
        if (pending && (pending.scope === null || this.accountScope === null)) await this.failure();
        if (pending?.scope === this.accountScope && this.accountScope !== null) this.changed();
        if (epoch !== this.epoch) return;
        if (this.cloud[folderKey] !== undefined) await this.restoreFolder();
      } catch (error) {
        await this.failure(error);
      }
    });
  }
  changed() {
    this.needsFlush = true;
    this.schedule();
  }
  /** Immediate flush still obeys the sustained write limit. It returns after the
   * write, so closing a panel cannot strand its last change in a page timer. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.flushing) return this.flushing;
    const epoch = this.epoch;
    let failed = false;
    const task = (async () => {
      const wait = this.lastWrite + 2200 - this.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 2200)));
      await this.serial(async () => {
        if (epoch !== this.epoch) return;
        try {
          this.needsFlush = false;
          const local = await this.ports.local.get([outboxKey]);
          const scope = await this.ports.account();
          if (epoch !== this.epoch) return;
          const outbox = readOutbox(local[outboxKey]);
          if (scope !== this.accountScope || scope === null || (outbox && outbox.scope !== scope)) {
            if (outbox) await this.failure();
            return;
          }
          const batch = { ...this.pending };
          if (outbox && scope !== null && outbox.scope === scope) {
            for (const key of settingKeys) {
              const value = outbox.patch[key];
              if (value !== undefined && !equal(this.cloud[syncPrefix + key], value))
                batch[syncPrefix + key] = value;
            }
          }
          if (Object.keys(batch).length) {
            this.lastWrite = this.now();
            await this.ports.local.set({ [lastWriteKey]: this.lastWrite });
            if (epoch !== this.epoch) return;
            await this.ports.sync.set(batch);
          }
          if (epoch !== this.epoch) return;
          for (const key of Object.keys(this.pending))
            if (equal(this.pending[key], batch[key])) delete this.pending[key];
          Object.assign(this.cloud, batch);
          if (outbox && scope !== null && outbox.scope === scope)
            await this.acknowledge(outbox, epoch);
          if (epoch !== this.epoch || (!outbox && !Object.keys(batch).length)) return;
          await this.publish({
            error: '',
            ...(settingKeys.every((key) => validSetting(key, this.cloud[syncPrefix + key]))
              ? { confirm: false }
              : {}),
          });
        } catch (error) {
          failed = true;
          if (epoch !== this.epoch) return;
          await this.failure(error);
          // No error retry loop. Next explicit edit/check retries the outbox.
        }
      });
    })();
    this.flushing = task.finally(() => {
      this.flushing = undefined;
      if (!failed) this.schedule();
    });
    return this.flushing;
  }
  remote(changes: Record<string, { newValue?: unknown }>) {
    const epoch = this.epoch;
    return this.serial(() => this.applyRemote(changes, epoch));
  }
  private async applyRemote(changes: Record<string, { newValue?: unknown }>, epoch: number) {
    if (epoch !== this.epoch) return;
    const apply: Record<string, unknown> = {};
    for (const [key, change] of Object.entries(changes)) {
      if (key !== folderKey && !settingKeys.some((field) => syncPrefix + field === key)) continue;
      if (equal(this.cloud[key], change.newValue)) continue;
      this.cloud[key] = change.newValue;
      if (change.newValue !== undefined) {
        if (key === folderKey && !validLocator(change.newValue)) {
          await this.publish({
            get folder() {
              return message('sync.folder.invalid_path');
            },
          });
          continue;
        }
        if (
          key !== folderKey &&
          !validSetting(key.slice(syncPrefix.length) as keyof Settings, change.newValue)
        )
          continue;
      }
      // Dirty settings win until acknowledged; storage.sync has no field revisions.
      // Folder selection keeps its existing policy for incoming locator updates.
      if (key === folderKey) delete this.pending[key];
      apply[key] = change.newValue;
    }
    const pending = await this.apply(syncPatch(apply));
    if (epoch !== this.epoch) return;
    if (
      pending?.scope !== null &&
      settingKeys.every((key) => validSetting(key, this.cloud[syncPrefix + key]))
    )
      await this.publish({ confirm: false });
    if (Object.hasOwn(apply, folderKey)) {
      this.folderEpoch++;
      this.selectedId = null;
      this.manualFolder = false;
      await this.restoreFolder();
    }
  }
  private async restoreFolder() {
    const value = this.cloud[folderKey];
    if (value === undefined) return;
    if (!validLocator(value)) {
      await this.publish({
        get folder() {
          return message('sync.folder.invalid_path');
        },
      });
      return;
    }
    const generation = this.folderEpoch,
      epoch = this.epoch;
    let tree: BookmarkNode[];
    try {
      tree = await this.ports.tree();
    } catch {
      if (generation === this.folderEpoch && epoch === this.epoch)
        await this.publish({
          get folder() {
            return message('sync.folder.check_failed');
          },
        });
      return;
    }
    const id = resolveFolder(tree, value);
    if (generation !== this.folderEpoch || epoch !== this.epoch) return;
    if (!id) {
      this.selectedId = null;
      // Keep tracking a previously selected local ID on this device, without
      // ever choosing a same-named local folder on another device.
      if (value.anchor.syncing === false) {
        const local = await this.ports.local.get(['rootFolderId']);
        if (generation !== this.folderEpoch || epoch !== this.epoch) return;
        if (
          typeof local.rootFolderId === 'string' &&
          equal(locateFolder(tree, local.rootFolderId), value)
        )
          this.selectedId = local.rootFolderId;
      }
      await this.publish({
        folder: portableFolder(value)
          ? message('sync.folder.waiting_for_browser', {
              browser_name: value.anchor.browser === 'firefox' ? 'Firefox' : 'Chrome',
            })
          : message('sync.folder.local_not_portable'),
      });
      return;
    }
    await this.ports.lock(async () => {
      if (generation !== this.folderEpoch || epoch !== this.epoch) return;
      const local = await this.ports.local.get(['rootFolderId']);
      await this.ports.local.set({
        ...(local.rootFolderId !== id ? { rootFolderId: id } : {}),
        [selectedSourceKey]: { id, locator: value },
      });
      this.selectedId = id;
    });
    await this.publish({
      get folder() {
        return message('sync.folder.restored');
      },
    });
  }
  selectFolder(id: string) {
    const generation = ++this.folderEpoch,
      epoch = this.epoch;
    this.manualFolder = true;
    delete this.pending[folderKey];
    return this.serial(async () => {
      if (generation === this.folderEpoch && epoch === this.epoch)
        await this.selectFolderInternal(id);
    });
  }
  private async selectFolderInternal(id: string) {
    const generation = this.folderEpoch,
      epoch = this.epoch;
    this.selectedId = id;
    let tree: BookmarkNode[];
    try {
      tree = await this.ports.tree();
    } catch {
      if (generation === this.folderEpoch && epoch === this.epoch)
        await this.publish({
          get folder() {
            return message('sync.folder.selected_but_path_unavailable');
          },
        });
      return;
    }
    const locator = locateFolder(tree, id);
    if (generation !== this.folderEpoch || epoch !== this.epoch) return;
    this.selectedId = id;
    if (!locator) {
      if (!folderChoices(tree, (key) => key).some((choice) => choice.id === id)) {
        this.selectedId = null;
        this.manualFolder = false;
      }
      await this.publish({
        get folder() {
          return message('sync.folder.path_unavailable');
        },
      });
      return;
    }
    // Local evidence of an explicit/resolved source lets a cold MV3 worker
    // recognize a subsequent native rename/move event. It never goes to sync.
    await this.ports.local.set({ [selectedSourceKey]: { id, locator } });
    if (generation !== this.folderEpoch || epoch !== this.epoch) return;
    this.enqueue({ [folderKey]: locator });
    await this.publish({
      folder: portableFolder(locator)
        ? ''
        : message('sync.folder.local_selection_required_elsewhere'),
    });
  }
  bookmarksChanged(changedId?: string) {
    const receivedEpoch = this.epoch;
    return this.serial(async () => {
      if (receivedEpoch !== this.epoch) return;
      if (!this.selectedId && changedId) {
        const epoch = this.epoch,
          generation = this.folderEpoch;
        const local = await this.ports.local.get([selectedSourceKey, 'rootFolderId']);
        const memo = local[selectedSourceKey] as { id?: unknown; locator?: unknown } | undefined;
        if (
          memo &&
          typeof memo.id === 'string' &&
          memo.id === local.rootFolderId &&
          validLocator(memo.locator) &&
          equal(memo.locator, this.cloud[folderKey])
        ) {
          const tree = await this.ports.tree();
          const relevant = (nodes: BookmarkNode[], ancestor = false): boolean =>
            nodes.some(
              (node) =>
                !node.url &&
                !node.unmodifiable &&
                (node.id === memo.id
                  ? ancestor || node.id === changedId
                  : relevant(node.children ?? [], ancestor || node.id === changedId)),
            );
          if (epoch !== this.epoch || generation !== this.folderEpoch) return;
          if (relevant(tree)) this.selectedId = memo.id;
        }
      }
      if (receivedEpoch !== this.epoch) return;
      if (this.selectedId) await this.selectFolderInternal(this.selectedId);
      else if (!this.manualFolder) await this.restoreFolder();
    });
  }
  /** Invalidate immediately, before queued getTree/storage promises can finish. */
  accountChanged() {
    this.epoch++;
    this.folderEpoch++;
    this.pending = {};
    this.needsFlush = false;
    this.selectedId = null;
    this.manualFolder = false;
    clearTimeout(this.timer);
    const epoch = this.epoch;
    return this.serial(async () => {
      if (epoch !== this.epoch) return;
      this.accountScope = await this.ports.account();
      if (epoch !== this.epoch) return;
      try {
        await this.ports.local.set({ [selectedSourceKey]: null });
        this.cloud = await this.ports.sync.get(null);
        if (epoch !== this.epoch) return;
        const remote = syncPatch(this.cloud);
        const pending = await this.apply(remote, true);
        if (epoch !== this.epoch) return;
        await this.publish({
          ...(!pending ? { error: '' } : {}),
          confirm: pending?.scope === null || settingKeys.some((key) => !(key in remote)),
          folder: '',
        });
        if (pending?.scope === this.accountScope && this.accountScope !== null) this.changed();
        await this.restoreFolder();
      } catch (error) {
        await this.failure(error);
      }
    });
  }
  async retry() {
    const epoch = this.epoch;
    const current = await this.ports.account();
    if (epoch !== this.epoch) return;
    if (current === null && this.accountScope !== null) {
      await this.flush();
      return;
    }
    if (current !== this.accountScope) await this.accountChanged();
    else {
      await this.serial(async () => {
        let values: Record<string, unknown>;
        try {
          values = await this.ports.sync.get(null);
        } catch (error) {
          await this.failure(error);
          return;
        }
        // Apply the read in the same queue turn: a flush must not publish a newer
        // local value between reading this snapshot and comparing it with cloud.
        await this.applyRemote(
          Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }])),
          epoch,
        );
      });
      if (epoch !== this.epoch) return;
    }
    await this.bookmarksChanged();
    await this.flush();
  }
  confirmLocal(transfer: boolean) {
    const epoch = this.epoch;
    return this.serial(async () => {
      // Read again at the time of confirmation: late cloud data always wins.
      try {
        const scope = await this.ports.account();
        if (epoch !== this.epoch) return;
        if (scope === null || scope !== this.accountScope) {
          await this.failure();
          return;
        }
        const remote = await this.ports.sync.get(null);
        if (epoch !== this.epoch) return;
        this.cloud = remote;
        await this.ports.lock(async () => {
          const stored = await this.ports.local.get(['settings', outboxKey]);
          const local = this.settings(stored);
          if (epoch !== this.epoch) return;
          const patch = syncPatch(remote);
          const pending = readOutbox(stored[outboxKey]);
          const upload: Partial<Settings> =
            pending?.scope === null && transfer ? { ...pending.patch } : {};
          for (const key of settingKeys)
            if (!(key in patch))
              Object.assign(upload, { [key]: transfer ? local[key] : defaults[key] });
          await this.ports.local.set({
            settings: { value: { ...local, ...patch, ...upload } },
            [outboxKey]: Object.keys(upload).length ? { scope, patch: upload } : null,
          });
        });
        if (epoch !== this.epoch) return;
        this.changed();
        if (transfer && remote[folderKey] === undefined) {
          const stored = await this.ports.local.get(['rootFolderId']);
          if (typeof stored.rootFolderId === 'string')
            await this.selectFolderInternal(stored.rootFolderId);
        }
        await this.publish({ confirm: false });
      } catch (error) {
        await this.failure(error);
      }
    });
  }
  dispose() {
    this.epoch++;
    this.pending = {};
    this.needsFlush = false;
    clearTimeout(this.timer);
  }
}
