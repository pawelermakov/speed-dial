import { message } from '../../../common/i18n/messages';
import { pendingRootKey, type PendingRootSelection } from '../../../common/helpers/rootSelection';
import {
  lastKnownScopeKey,
  outboxKey,
  syncStateKey,
  unassignedOutboxKey,
  type SettingsOutbox,
  type SyncState,
} from '../entities/sync';
import { defaults, type Settings } from '../entities/models';
import type { SyncConfirmation } from '../entities/syncMessages';
import {
  folderKey,
  settingKeys,
  syncPatch,
  syncPrefix,
  validSetting,
  storedSettings,
  readOutbox,
  readUnassignedOutbox,
} from '../schema';
import {
  locateFolder,
  resolveFolder,
  validLocator,
  portableFolder,
  type FolderLocator,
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
const syncKeys = new Set([...settingKeys.map((key) => syncPrefix + key), folderKey]);
function readPendingRoot(local: Record<string, unknown>) {
  const selection = local[pendingRootKey] as Partial<PendingRootSelection> | undefined;
  if (
    selection &&
    typeof selection.id === 'string' &&
    selection.id === local.rootFolderId &&
    typeof selection.token === 'string' &&
    (selection.scope === null || typeof selection.scope === 'string')
  )
    return selection as PendingRootSelection;
}

function pendingFolder(id: string, scope: string): PendingRootSelection {
  return { id, scope, token: crypto.randomUUID() };
}

type SelectedSource = { id: string; locator: FolderLocator; scope: string | null };

function containsSourceChange(
  nodes: BookmarkNode[],
  sourceId: string,
  changedId: string,
  ancestorChanged = false,
): boolean {
  return nodes.some((node) => {
    if (node.url || node.unmodifiable) return false;
    const affected = ancestorChanged || node.id === changedId;
    return node.id === sourceId
      ? affected
      : containsSourceChange(node.children ?? [], sourceId, changedId, affected);
  });
}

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
  private cloud: Record<string, unknown> = {};
  private cloudReady = false;
  private timer?: ReturnType<typeof setTimeout>;
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private deliveryVersion = 0;
  private accountScope: string | null = null;
  private offerMissingSettings = false;
  private lastWrite = 0;
  private flushing?: Promise<void>;
  private needsFlush = false;
  private state: SyncState = { error: '', folder: '', confirm: false, scope: null };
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
    const state = { ...this.state, ...patch };
    if (!state.confirm) state.localChanges = false;
    await this.ports.local.set({ [syncStateKey]: state });
    this.state = state;
  }
  private confirmation(unassigned: SettingsOutbox | null, root?: PendingRootSelection) {
    const localChanges = !!unassigned || root?.scope === null;
    return { confirm: localChanges || this.offerMissingSettings, localChanges };
  }
  private settings(local: Record<string, unknown>): Settings {
    return storedSettings((local.settings as { value?: unknown } | undefined)?.value);
  }
  private hasAllSettings() {
    return settingKeys.every((key) => validSetting(key, this.cloud[syncPrefix + key]));
  }
  private async apply(patch: Partial<Settings>, source: 'local' | 'snapshot' | 'event') {
    const epoch = this.epoch;
    return this.ports.lock(async () => {
      const local = await this.ports.local.get(['settings', outboxKey, unassignedOutboxKey]);
      if (epoch !== this.epoch) return;
      const current = this.settings(local);
      const outbox = readOutbox(local[outboxKey]);
      const unassigned = readUnassignedOutbox(local[unassignedOutboxKey], outbox);
      const scope = source === 'local' ? null : await this.verifiedScope(epoch);
      if (source !== 'local' && !scope) return;
      const foreign = scope !== null && outbox?.scope != null && outbox.scope !== scope;
      let pending = foreign || outbox?.scope === null ? null : outbox;
      const changes: Record<string, unknown> = {};
      if (pending?.fillOnly?.some((key) => key in patch)) {
        for (const key of pending.fillOnly) if (key in patch) delete pending.patch[key];
        pending = readOutbox(pending);
        changes[outboxKey] = pending;
      }
      const next = { ...current, ...patch, ...pending?.patch, ...unassigned?.patch };
      const raw = (local.settings as { value?: unknown } | undefined)?.value;
      if (!equal(local.settings ? raw : current, next)) changes.settings = { value: next };
      if (source === 'snapshot' && foreign) changes[outboxKey] = null;
      if (Object.keys(changes).length) await this.ports.local.set(changes);
      return { pending, unassigned };
    });
  }
  private async observeAccount(epoch: number, knownScope?: string | null) {
    const scope = knownScope === undefined ? await this.ports.account() : knownScope;
    if (epoch !== this.epoch) return false;
    this.accountScope = scope;
    if (scope !== null) {
      await this.ports.lock(async () => {
        const local = await this.ports.local.get([lastKnownScopeKey, selectedSourceKey]);
        const previous = local[lastKnownScopeKey];
        if (epoch !== this.epoch || previous === scope) return;
        const memo = local[selectedSourceKey] as Partial<SelectedSource> | undefined;
        await this.ports.local.set({
          [lastKnownScopeKey]: scope,
          ...(memo && (memo.scope === undefined ? previous : memo.scope) !== scope
            ? { [selectedSourceKey]: null }
            : {}),
        });
      });
    }
    return epoch === this.epoch;
  }
  private async acknowledge(outbox: SettingsOutbox, epoch: number) {
    await this.ports.lock(async () => {
      const local = await this.ports.local.get([outboxKey]);
      const current = readOutbox(local[outboxKey]);
      if (epoch !== this.epoch || !current || current.scope !== outbox.scope) return;
      for (const key of settingKeys)
        if (
          current.patch[key] === outbox.patch[key] &&
          !!current.fillOnly?.includes(key) === !!outbox.fillOnly?.includes(key)
        )
          delete current.patch[key];
      await this.ports.local.set({
        [outboxKey]: readOutbox(current),
      });
    });
  }
  private schedule() {
    clearTimeout(this.timer);
    if (!this.needsFlush) return;
    this.timer = setTimeout(
      () => {
        void this.flush().catch(() => {});
      },
      Math.max(500, this.lastWrite + 2200 - this.now()),
    );
  }
  private async failure(
    error?: unknown,
    status?: Pick<SyncState, 'confirm' | 'scope' | 'resumeScope'>,
  ) {
    // Browser error strings may contain submitted data. Keep the public reason
    // bounded and free of account identifiers or user content.
    const quota = error instanceof Error && /quota|max_write|max_items/i.test(error.message);
    await this.publish({
      ...status,
      error: message('sync.errors.saved_locally_retry', {
        error: quota
          ? message('sync.errors.quota_exceeded')
          : message('sync.errors.storage_unavailable'),
      }),
    });
  }
  private async pauseSync(error?: unknown, observedScope?: string | null) {
    this.cloudReady = false;
    const resumeScope = observedScope === null ? this.state.scope : null;
    await this.failure(error, { confirm: false, scope: null, resumeScope });
  }
  private async verifiedScope(epoch: number) {
    const scope = await this.ports.account();
    if (epoch !== this.epoch) return null;
    if (scope !== null && scope === this.accountScope) return scope;
    await this.pauseSync(undefined, scope);
    return null;
  }
  private async pendingRoot() {
    return readPendingRoot(await this.ports.local.get(['rootFolderId', pendingRootKey]));
  }
  private async clearPendingRoot(selection: PendingRootSelection, epoch: number) {
    await this.ports.lock(async () => {
      const current = await this.pendingRoot();
      if (epoch === this.epoch && current?.token === selection.token)
        await this.ports.local.set({ [pendingRootKey]: null });
    });
  }
  private async resumeFolder(epoch: number, schedulePending = true) {
    const selection = await this.pendingRoot();
    if (epoch !== this.epoch) return;
    if (selection) {
      if (
        (selection.fillOnly && this.cloud[folderKey] !== undefined) ||
        (selection.scope !== null &&
          this.accountScope !== null &&
          selection.scope !== this.accountScope)
      ) {
        await this.clearPendingRoot(selection, epoch);
      } else {
        if (selection.scope === null && this.accountScope !== null)
          await this.publish({ confirm: true, localChanges: true });
        if (schedulePending && selection.scope === this.accountScope && this.accountScope !== null)
          this.changed();
        return;
      }
    }
    if (epoch === this.epoch) await this.restoreFolder(epoch);
  }
  private async loadCloud(epoch: number, confirmMissing: boolean, schedulePending = true) {
    if (!(await this.verifiedScope(epoch))) return;
    const cloud = await this.ports.sync.get(null);
    if (epoch !== this.epoch) return;
    const remote = syncPatch(cloud);
    const queued = await this.apply(remote, 'snapshot');
    const root = await this.pendingRoot();
    if (!queued || epoch !== this.epoch) return;
    this.cloud = cloud;
    this.cloudReady = true;
    const { pending, unassigned } = queued;
    this.offerMissingSettings =
      (confirmMissing || !!pending) &&
      settingKeys.some((key) => !(key in remote) && !(key in (pending?.patch ?? {})));
    const hasPendingWrite = !!pending || root?.scope === this.accountScope;
    await this.publish({
      ...(!hasPendingWrite ? { error: '' } : {}),
      ...this.confirmation(unassigned, root),
      folder: '',
      scope: this.accountScope,
      resumeScope: null,
    });
    if (epoch === this.epoch) await this.resumeFolder(epoch, schedulePending);
    if (
      schedulePending &&
      epoch === this.epoch &&
      this.cloudReady &&
      pending?.scope === this.accountScope
    )
      this.changed();
  }
  private async ensureCloud(epoch: number, action: 'event' | 'flush' | 'retry') {
    if (epoch !== this.epoch) return null;
    const scope = await this.ports.account();
    if (epoch !== this.epoch) return null;
    if (scope === null) {
      if (this.cloudReady || this.state.scope !== null || !this.state.error)
        await this.pauseSync(undefined, scope);
      return null;
    }
    const switched = scope !== this.accountScope;
    if (!switched && this.cloudReady) {
      if (action === 'retry') {
        const values = await this.ports.sync.get(null);
        // Include missing keys and keep the read and apply in the same queue turn.
        await this.applyRemote(syncKeys, values, epoch);
      }
    } else {
      if (switched) {
        this.cloudReady = false;
        this.offerMissingSettings = false;
        await this.publish({ confirm: false, scope: null, resumeScope: null });
        if (!(await this.observeAccount(epoch, scope))) return null;
      }
      const local = await this.ports.local.get(['settings']);
      if (epoch !== this.epoch) return null;
      await this.loadCloud(epoch, switched || !!local.settings, action !== 'flush');
    }
    return epoch === this.epoch && this.cloudReady ? scope : null;
  }
  initialize() {
    const epoch = this.epoch;
    return this.serial(async () => {
      if (epoch !== this.epoch) return;
      const local = await this.ports.local.get(['settings', lastWriteKey, syncStateKey]);
      this.lastWrite =
        typeof local[lastWriteKey] === 'number' ? (local[lastWriteKey] as number) : 0;
      this.state = {
        ...this.state,
        error: (local[syncStateKey] as SyncState | undefined)?.error ?? '',
      };
      try {
        if (!(await this.observeAccount(epoch))) return;
        await this.apply({}, 'local');
        if (epoch !== this.epoch) return;
        if (!(await this.verifiedScope(epoch))) return;
        // Retire the manually entered Mail.ru address from browser Sync as well.
        await this.ports.sync.remove?.(syncPrefix + 'email');
        if (epoch !== this.epoch) return;
        await this.loadCloud(epoch, !!local.settings);
      } catch (error) {
        if (epoch === this.epoch) await this.pauseSync(error);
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
    const task = (async () => {
      const wait = this.lastWrite + 2200 - this.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 2200)));
      await this.serial(async () => {
        if (epoch !== this.epoch) return;
        this.needsFlush = false;
        try {
          const scope = await this.ensureCloud(epoch, 'flush').catch(async (error) => {
            if (epoch === this.epoch) await this.pauseSync(error);
            return null;
          });
          if (epoch !== this.epoch || scope === null) return;
          // A composite settings operation can still restore its previous queue on failure.
          const local = await this.ports.lock(() =>
            this.ports.local.get([outboxKey, unassignedOutboxKey, 'rootFolderId', pendingRootKey]),
          );
          const outbox = readOutbox(local[outboxKey]);
          const unassigned = readUnassignedOutbox(local[unassignedOutboxKey], outbox);
          const root = readPendingRoot(local);
          if (epoch !== this.epoch) return;
          const batch: Record<string, unknown> = {};
          let rootLocator: FolderLocator | null = null;
          const scopedRoot = root?.scope === scope ? root : undefined;
          let folderReadFailed = false;
          if (scopedRoot) {
            const tree = await this.ports.tree().catch(() => null);
            if (epoch !== this.epoch) return;
            if (tree) {
              rootLocator = locateFolder(tree, scopedRoot.id);
              if (rootLocator) batch[folderKey] = rootLocator;
              else if (
                !folderChoices(tree, (key) => key).some((choice) => choice.id === scopedRoot.id)
              )
                await this.clearPendingRoot(scopedRoot, epoch);
            } else folderReadFailed = true;
          }
          const scopedOutbox = outbox?.scope === scope ? outbox : null;
          if (scopedOutbox) {
            for (const key of settingKeys) {
              const value = scopedOutbox.patch[key];
              if (value !== undefined) batch[syncPrefix + key] = value;
            }
          }
          // Sync events may be queued behind this flush. Recheck even when the
          // last snapshot was empty, including after a failed write or restart.
          let fills = scopedOutbox?.fillOnly?.map((key) => syncPrefix + key) ?? [];
          if (scopedRoot?.fillOnly) fills.push(folderKey);
          let checkedVersion = this.deliveryVersion;
          while (fills.length) {
            checkedVersion = this.deliveryVersion;
            const fresh = await this.ports.sync.get(fills);
            if (!(await this.verifiedScope(epoch))) return;
            const delivered = syncPatch(fresh);
            if (Object.keys(delivered).length) {
              if (!(await this.apply(delivered, 'event')) || epoch !== this.epoch) return;
              for (const key of settingKeys) {
                if (!(key in delivered)) continue;
                this.cloud[syncPrefix + key] = delivered[key];
                delete batch[syncPrefix + key];
              }
            }
            if (scopedRoot?.fillOnly && fresh[folderKey] !== undefined) {
              delete batch[folderKey];
              this.cloud[folderKey] = fresh[folderKey];
              await this.clearPendingRoot(scopedRoot, epoch);
              await this.restoreFolder(epoch);
            }
            // Applying a delivery can wait for the data lock or an entire folder
            // tree. Only retry remaining gaps, shrinking the set on each pass.
            const remaining = fills.filter((key) => Object.hasOwn(batch, key));
            if (remaining.length === fills.length) break;
            fills = remaining;
          }
          const keys = Object.keys(batch);
          // Cached values can be older than a lost or delayed onChanged event.
          // Only a fresh read or a successful write can acknowledge a local edit.
          const stored = keys.some((key) => equal(batch[key], this.cloud[key]))
            ? await this.ports.sync.get(keys)
            : {};
          if (scopedRoot && (await this.pendingRoot())?.token !== scopedRoot.token)
            delete batch[folderKey];
          if (epoch !== this.epoch) return;
          const changes = Object.fromEntries(
            Object.entries(batch).filter(([key, value]) => !equal(value, stored[key])),
          );
          const writing = Object.keys(changes).length > 0;
          if (writing) {
            this.lastWrite = this.now();
            await this.ports.local.set({ [lastWriteKey]: this.lastWrite });
          }
          if (keys.length && !(await this.verifiedScope(epoch))) return;
          if (epoch !== this.epoch) return;
          if (fills.length && checkedVersion !== this.deliveryVersion) {
            // remote() is queued behind us. Keep the outbox intact until it runs.
            this.needsFlush = true;
            return;
          }
          if (writing) await this.ports.sync.set(changes);
          if (epoch !== this.epoch) return;
          Object.assign(this.cloud, batch);
          let savedFolder = false;
          if (scopedRoot && rootLocator && folderKey in batch) {
            const locator = rootLocator;
            savedFolder = await this.ports.lock(async () => {
              if ((await this.pendingRoot())?.token !== scopedRoot.token || epoch !== this.epoch)
                return false;
              await this.ports.local.set({
                [selectedSourceKey]: { id: scopedRoot.id, locator, scope } satisfies SelectedSource,
                [pendingRootKey]: null,
              });
              return true;
            });
          }
          if (scopedOutbox) await this.acknowledge(scopedOutbox, epoch);
          if (epoch !== this.epoch || (!outbox && !unassigned && !root)) return;
          const pending = await this.pendingRoot();
          if (epoch !== this.epoch) return;
          if (this.hasAllSettings()) this.offerMissingSettings = false;
          const confirmation = this.confirmation(unassigned, pending);
          if (scopedRoot && !rootLocator && pending?.token === scopedRoot.token) {
            if (folderReadFailed)
              await this.publish({
                ...confirmation,
                error: message('sync.folder.check_failed'),
                folder: message('sync.folder.selected_but_path_unavailable'),
              });
            else
              await this.publish({
                ...confirmation,
                error: '',
                folder: message('sync.folder.path_unavailable'),
              });
            return;
          }
          await this.publish({
            error: '',
            ...(savedFolder && rootLocator
              ? {
                  folder: portableFolder(rootLocator)
                    ? ''
                    : message('sync.folder.local_selection_required_elsewhere'),
                }
              : {}),
            ...confirmation,
          });
        } catch (error) {
          if (epoch !== this.epoch) return;
          await this.failure(error);
        }
      });
    })();
    this.flushing = task.finally(() => {
      this.flushing = undefined;
      // Only a change received after the attempted batch can schedule another write.
      this.schedule();
    });
    return this.flushing;
  }
  remote(changes: Record<string, { newValue?: unknown }>) {
    const epoch = this.epoch;
    const keys = Object.keys(changes).filter((key) => syncKeys.has(key));
    if (!keys.length) return Promise.resolve();
    this.deliveryVersion++;
    return this.serial(async () => {
      let values: Record<string, unknown>;
      try {
        if (!(await this.ensureCloud(epoch, 'event'))) return;
        // Storage events have no account or revision. Read the affected keys
        // when the event reaches the head of the queue.
        values = await this.ports.sync.get(keys);
      } catch (error) {
        if (epoch === this.epoch) await this.pauseSync(error);
        return;
      }
      await this.applyRemote(keys, values, epoch);
    });
  }
  private async applyRemote(
    keys: Iterable<string>,
    values: Record<string, unknown>,
    epoch: number,
  ) {
    if (epoch !== this.epoch || !this.cloudReady) return;
    const cloud = { ...this.cloud };
    const updates: Record<string, unknown> = {};
    for (const key of keys) {
      if (!syncKeys.has(key) || equal(this.cloud[key], values[key])) continue;
      const value = values[key];
      if (value === undefined) delete cloud[key];
      else cloud[key] = value;
      updates[key] = value;
    }
    const queued = await this.apply(syncPatch(updates), 'event');
    const root = await this.pendingRoot();
    if (!queued || epoch !== this.epoch) return;
    this.cloud = cloud;
    if (this.hasAllSettings()) this.offerMissingSettings = false;
    const confirmation = this.confirmation(queued.unassigned, root);
    if (
      this.state.confirm !== confirmation.confirm ||
      this.state.localChanges !== confirmation.localChanges
    )
      await this.publish(confirmation);
    if (epoch === this.epoch && Object.hasOwn(updates, folderKey)) {
      if (updates[folderKey] !== undefined && !validLocator(updates[folderKey])) {
        await this.publish({ folder: message('sync.folder.invalid_path') });
      } else {
        await this.resumeFolder(epoch);
      }
    }
  }
  private async restoreFolder(epoch: number) {
    if (!(await this.verifiedScope(epoch))) return;
    const scope = this.accountScope;
    if (scope === null) return;
    const value = this.cloud[folderKey];
    if (value === undefined) {
      await this.ports.lock(async () => {
        const local = await this.ports.local.get([selectedSourceKey]);
        if (local[selectedSourceKey] && (await this.verifiedScope(epoch)))
          await this.ports.local.set({ [selectedSourceKey]: null });
      });
      if (epoch === this.epoch && this.state.folder) await this.publish({ folder: '' });
      return;
    }
    if (!validLocator(value)) {
      await this.publish({
        get folder() {
          return message('sync.folder.invalid_path');
        },
      });
      return;
    }
    let tree: BookmarkNode[];
    try {
      tree = await this.ports.tree();
    } catch {
      if (epoch === this.epoch)
        await this.publish({
          get folder() {
            return message('sync.folder.check_failed');
          },
        });
      return;
    }
    const status = await this.ports.lock(async () => {
      const local = await this.ports.local.get([
        'rootFolderId',
        pendingRootKey,
        selectedSourceKey,
        lastKnownScopeKey,
      ]);
      if (epoch !== this.epoch || readPendingRoot(local) || !(await this.verifiedScope(epoch)))
        return;
      const localId = local.rootFolderId;
      const memo = local[selectedSourceKey] as Partial<SelectedSource> | undefined;
      const localLocator = typeof localId === 'string' ? locateFolder(tree, localId) : null;
      // A reused Chrome path must not displace the original folder while a
      // rename event or a retry is still pending.
      if (
        memo &&
        (memo.scope === undefined ? local[lastKnownScopeKey] : memo.scope) === scope &&
        memo.id === localId &&
        localLocator &&
        equal(memo.locator, value) &&
        !equal(localLocator, value)
      )
        return;
      const id = resolveFolder(tree, value);
      // Track a local-only source on its original device without selecting a
      // same-named folder on a fresh profile.
      const sourceId =
        id ??
        (value.anchor.syncing === false && typeof localId === 'string' && equal(localLocator, value)
          ? localId
          : null);
      if (sourceId)
        await this.ports.local.set({
          ...(id && localId !== id ? { rootFolderId: id } : {}),
          [selectedSourceKey]: {
            id: sourceId,
            locator: value,
            scope,
          } satisfies SelectedSource,
        });
      else if (memo && !equal(memo.locator, value))
        await this.ports.local.set({ [selectedSourceKey]: null });
      if (id) return message('sync.folder.restored');
      return portableFolder(value)
        ? message('sync.folder.waiting_for_browser', {
            browser_name: value.anchor.browser === 'firefox' ? 'Firefox' : 'Chrome',
          })
        : message('sync.folder.local_not_portable');
    });
    if (epoch === this.epoch && status) await this.publish({ folder: status });
  }
  resumeSelectedFolder() {
    const epoch = this.epoch;
    return this.serial(async () => {
      if (!(await this.pendingRoot()) || epoch !== this.epoch) return;
      if (this.cloudReady && (await this.verifiedScope(epoch))) await this.resumeFolder(epoch);
      else if (epoch === this.epoch) this.changed();
    });
  }
  bookmarksChanged(changedId?: string) {
    const epoch = this.epoch;
    return this.serial(async () => {
      if (epoch !== this.epoch) return;
      const cloudWasReady = this.cloudReady;
      if (this.accountScope !== null) {
        const scope = await this.ports.account();
        if (epoch !== this.epoch) return;
        if (scope !== this.accountScope) {
          if (cloudWasReady) await this.pauseSync(undefined, scope);
          // Keep the native change bound to the previously verified source during an outage.
          if (scope !== null || epoch !== this.epoch) return;
        }
      }
      if (await this.pendingRoot()) {
        if (this.cloudReady) await this.resumeFolder(epoch);
        return;
      }
      if (epoch !== this.epoch) return;
      if (await this.queueSourceChange(epoch, changedId, cloudWasReady)) return;
      if (epoch === this.epoch && this.cloudReady) await this.restoreFolder(epoch);
    });
  }
  private queueSourceChange(epoch: number, changedId: string | undefined, checkCloud: boolean) {
    return this.ports.lock(async () => {
      const local = await this.ports.local.get([
        'rootFolderId',
        pendingRootKey,
        selectedSourceKey,
        lastKnownScopeKey,
      ]);
      const memo = local[selectedSourceKey] as Partial<SelectedSource> | undefined;
      const scope = this.accountScope;
      if (
        epoch !== this.epoch ||
        readPendingRoot(local) ||
        scope === null ||
        typeof memo?.id !== 'string' ||
        memo.id !== local.rootFolderId ||
        !validLocator(memo.locator) ||
        (memo.scope === undefined
          ? local[lastKnownScopeKey] !== scope || !equal(memo.locator, this.cloud[folderKey])
          : memo.scope !== scope) ||
        (checkCloud && !equal(memo.locator, this.cloud[folderKey]))
      )
        return false;
      const tree = await this.ports.tree().catch(() => null);
      if (!tree) return false;
      const locator = locateFolder(tree, memo.id);
      if (epoch !== this.epoch) return false;
      if (!locator || equal(locator, memo.locator)) return true;
      if (changedId && !containsSourceChange(tree, memo.id, changedId)) return true;
      await this.ports.local.set({ [pendingRootKey]: pendingFolder(memo.id, scope) });
      if (epoch === this.epoch && this.cloudReady) this.changed();
      return true;
    });
  }
  /** Invalidate immediately, before queued getTree/storage promises can finish. */
  accountChanged() {
    this.epoch++;
    this.cloud = {};
    this.cloudReady = false;
    this.needsFlush = false;
    this.offerMissingSettings = false;
    clearTimeout(this.timer);
    const epoch = this.epoch;
    return this.serial(async () => {
      if (epoch !== this.epoch) return;
      try {
        await this.publish({ confirm: false, scope: null, resumeScope: null });
        if (!(await this.observeAccount(epoch))) return;
        await this.loadCloud(epoch, true);
      } catch (error) {
        if (epoch === this.epoch) await this.pauseSync(error);
      }
    });
  }
  async retry() {
    const epoch = this.epoch;
    const scope = await this.serial(async () => {
      try {
        return await this.ensureCloud(epoch, 'retry');
      } catch (error) {
        if (epoch === this.epoch) await this.pauseSync(error);
        return null;
      }
    });
    if (scope !== null && epoch === this.epoch) {
      await this.bookmarksChanged();
      await this.flush();
    }
  }
  confirmLocal({ transfer, scope: expectedScope, localChanges = false }: SyncConfirmation) {
    const epoch = this.epoch;
    return this.serial(async () => {
      // Read again so already synced fields keep their cloud values unless
      // the user explicitly edited them on this device.
      try {
        const scope = await this.verifiedScope(epoch);
        if (!scope || !this.cloudReady || scope !== expectedScope || scope !== this.state.scope)
          return false;
        const remote = await this.ports.sync.get(null);
        if (epoch !== this.epoch) return false;
        const decision = await this.ports.lock(async () => {
          const stored = await this.ports.local.get([
            'settings',
            outboxKey,
            unassignedOutboxKey,
            pendingRootKey,
            'rootFolderId',
          ]);
          const local = this.settings(stored);
          if (!(await this.verifiedScope(epoch))) return;
          const patch = syncPatch(remote);
          const pending = readOutbox(stored[outboxKey]);
          const unassigned = readUnassignedOutbox(stored[unassignedOutboxKey], pending);
          const root = readPendingRoot(stored);
          const unassignedRoot = root?.scope === null;
          const migrate = this.offerMissingSettings;
          if (!migrate && !unassigned && !unassignedRoot) return;
          // A prompt about missing fields cannot approve overwriting existing Sync data.
          if (localChanges !== this.confirmation(unassigned, root).localChanges) return;
          const upload: Partial<Settings> = pending?.scope === scope ? { ...pending.patch } : {};
          const fillOnly = new Set(pending?.scope === scope ? pending.fillOnly : []);
          for (const key of fillOnly) {
            if (key in patch || (transfer && key in (unassigned?.patch ?? {}))) {
              fillOnly.delete(key);
              delete upload[key];
            }
          }
          if (transfer) Object.assign(upload, unassigned?.patch);
          for (const key of settingKeys) {
            if (
              !(key in patch) &&
              !(key in upload) &&
              (migrate || key in (unassigned?.patch ?? {}))
            ) {
              fillOnly.add(key);
              Object.assign(upload, { [key]: transfer ? local[key] : defaults[key] });
            }
          }
          const localId = stored.rootFolderId;
          const initialRoot =
            migrate &&
            transfer &&
            !root &&
            remote[folderKey] === undefined &&
            typeof localId === 'string'
              ? { ...pendingFolder(localId, scope), fillOnly: true }
              : undefined;
          await this.ports.local.set({
            settings: { value: { ...local, ...patch, ...upload } },
            [outboxKey]: Object.keys(upload).length
              ? { scope, patch: upload, ...(fillOnly.size ? { fillOnly: [...fillOnly] } : {}) }
              : null,
            ...(unassigned ? { [unassignedOutboxKey]: null } : {}),
            ...(unassignedRoot
              ? {
                  [pendingRootKey]: transfer ? { ...root, scope } : null,
                  ...(!transfer ? { [selectedSourceKey]: null } : {}),
                }
              : initialRoot
                ? { [pendingRootKey]: initialRoot }
                : {}),
          });
          return true;
        });
        if (epoch !== this.epoch || !decision) return false;
        this.cloud = remote;
        this.offerMissingSettings = false;
        this.changed();
        // The confirmation read may already include a folder change whose event is still queued.
        await this.resumeFolder(epoch);
        const root = await this.pendingRoot();
        if (epoch === this.epoch && this.cloudReady)
          await this.publish(this.confirmation(null, root));
        return epoch === this.epoch;
      } catch (error) {
        if (epoch === this.epoch) await this.pauseSync(error);
        return false;
      }
    });
  }
  dispose() {
    this.epoch++;
    this.needsFlush = false;
    clearTimeout(this.timer);
  }
}
