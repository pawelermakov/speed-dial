import { formatMessage } from '../../helpers/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SettingsSync,
  type StorageArea,
  type SyncPorts,
} from '../../../modules/settings/services/sync';
import { SettingsStorage } from '../../../modules/settings/adapters/storage';
import { SettingsService } from '../../../modules/settings/services/settings';
import { BackupService } from '../../../modules/backup/services/backup';
import type { BrowserStorage } from '../../../common/infrastructure/browser/storage';
import { withDataLock } from '../../../common/infrastructure/browser/dataLock';
import { LocalizedError, errorMessage } from '../../../common/i18n/errors';
import type { MessageText } from '../../../common/i18n/contracts';
import { pendingRootKey } from '../../../common/helpers/rootSelection';
import { createSettingsModule } from '../../helpers/settings';
import { RootStorage } from '../../../modules/bookmarks/adapters/storage';
import {
  lastKnownScopeKey,
  outboxKey,
  syncStateKey,
  unassignedOutboxKey,
  type SyncState,
} from '../../../modules/settings/entities/sync';
import { defaults, type SettingsEnvelope } from '../../../modules/settings';
import {
  folderKey,
  syncPrefix,
  syncPatch,
  validateSettings,
} from '../../../modules/settings/schema';
import { locateFolder, resolveFolder, validLocator } from '../../../modules/bookmarks/locators';
import type { BookmarkNode, BookmarksDataPort } from '../../../modules/bookmarks';

const node = (id: string, title: string, children: BookmarkNode[] = []): BookmarkNode => ({
  id,
  parentId: 'other',
  title,
  children,
  syncing: true,
});
function tree(): BookmarkNode[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          ...node('other', 'Other', [node('a', 'Speed Dial', [node('b', 'Избранное')])]),
          parentId: '0',
          folderType: 'other',
        },
      ],
    },
  ];
}
class Area implements StorageArea {
  constructor(public values: Record<string, unknown> = {}) {}
  remove = vi.fn(async (keys: string | string[]) => {
    for (const key of typeof keys === 'string' ? [keys] : keys) delete this.values[key];
  });
  get = vi.fn(async (keys?: string[] | null) =>
    structuredClone(
      keys ? Object.fromEntries(keys.map((key) => [key, this.values[key]])) : this.values,
    ),
  );
  set = vi.fn(async (values: Record<string, unknown>) => {
    Object.assign(this.values, structuredClone(values));
  });
}
const coordinators: SettingsSync[] = [];
afterEach(() => {
  coordinators.splice(0).forEach((c) => c.dispose());
});
function fixture(
  localValues: Record<string, unknown> = {},
  cloudValues: Record<string, unknown> = {},
  account: string | null = 'A',
  lock: SyncPorts['lock'] = async (job) => job(),
) {
  const local = new Area(localValues),
    sync = new Area(cloudValues),
    bookmarks = { value: tree() },
    identity = { value: account };
  const readTree = vi.fn(async () => structuredClone(bookmarks.value));
  const readAccount = vi.fn(async () => identity.value);
  let now = 10000;
  const c = new SettingsSync({
    local,
    sync,
    tree: readTree,
    lock,
    account: readAccount,
    now: () => (now += 3000),
  });
  coordinators.push(c);
  const roots = rootStorage(local, () => identity.value);
  const storage = new SettingsStorage(
    { defineItem: vi.fn() } satisfies BrowserStorage,
    { get: () => local.get(), set: local.set },
    async () => identity.value,
    () => c.changed(),
  );
  return {
    c,
    local,
    sync,
    bookmarks,
    readTree,
    readAccount,
    identity,
    confirm: (transfer: boolean) =>
      c.confirmLocal({
        transfer,
        scope: identity.value!,
        localChanges: (local.values[syncStateKey] as SyncState).localChanges,
      }),
    deliver: (changes: Record<string, { newValue?: unknown }>) => deliver(sync, c, changes),
    roots,
    selectFolder: async (id: string) => {
      await roots.setValue(id, true);
      await c.resumeSelectedFolder();
    },
    storage: {
      prepareWrite: storage.prepareWrite,
      setValue: async (value: SettingsEnvelope) => (await storage.prepareWrite(value)).commit(),
    },
    edit: (patch: Record<string, unknown>) => edit(c, local, identity.value, patch),
  };
}
function deliver(sync: Area, c: SettingsSync, changes: Record<string, { newValue?: unknown }>) {
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (newValue === undefined) delete sync.values[key];
    else sync.values[key] = newValue;
  }
  return c.remote(changes);
}
function rootStorage(local: Area, scope: () => string | null) {
  return new RootStorage({ defineItem: vi.fn() } satisfies BrowserStorage, {
    set: local.set,
    scope: async () => scope(),
  });
}
const localSettings = (patch = {}) => ({
  settings: { value: { ...defaults, ...patch } },
  rootFolderId: 'b',
});
const settings = (area: Area) => (area.values.settings as { value: typeof defaults }).value;
async function edit(
  c: SettingsSync,
  local: Area,
  scope: string | null,
  patch: Record<string, unknown>,
) {
  const previous = local.values[outboxKey] as { scope: string | null; patch: object } | undefined;
  const stored = local.values.settings as { value?: object } | undefined;
  await local.set({
    settings: { value: { ...defaults, ...stored?.value, ...patch } },
    [outboxKey]: {
      scope,
      patch: { ...(previous?.scope === scope ? previous.patch : {}), ...patch },
    },
  });
  c.changed();
}

describe('per-field Chrome settings synchronization', () => {
  it.each(['A', 'B'])(
    'keeps new edits unassigned during an identity error and preserves the scoped queue for %s',
    async (restored) => {
      const key = syncPrefix + 'width';
      const first = fixture(localSettings({ width: 80 }), { [key]: 80 });
      await first.c.initialize();
      await first.storage.setValue({ value: { ...settings(first.local), width: 90 } });
      first.identity.value = null;
      await first.storage.setValue({ value: { ...settings(first.local), space: 12 } });
      await first.c.flush();
      expect(first.sync.set).not.toHaveBeenCalled();
      expect(first.local.values[outboxKey]).toEqual({
        scope: 'A',
        patch: { width: 90 },
      });
      expect(first.local.values[unassignedOutboxKey]).toEqual({
        scope: null,
        patch: { space: 12 },
      });
      expect((first.local.values.settingsSyncState as SyncState).error).toBeTruthy();
      first.c.dispose();

      const restarted = fixture(
        first.local.values,
        { [key]: 80, [syncPrefix + 'space']: 20 },
        restored,
      );
      await restarted.c.initialize();
      await restarted.c.retry();
      expect(restarted.local.values[outboxKey]).toBeNull();
      if (restored === 'A') {
        expect(restarted.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 90 });
      } else {
        expect(restarted.sync.set).not.toHaveBeenCalled();
      }
      expect(settings(restarted.local)).toMatchObject({
        width: restored === 'A' ? 90 : 80,
        space: 12,
      });
      expect(restarted.sync.values[syncPrefix + 'space']).toBe(20);
      expect(restarted.local.values[syncStateKey]).toMatchObject({ confirm: true });
      await restarted.confirm(true);
      await restarted.c.flush();
      expect(restarted.sync.values[syncPrefix + 'space']).toBe(12);
    },
  );
  it('persists the account change before a failed Sync read and keeps later edits unassigned', async () => {
    const width = syncPrefix + 'width';
    const space = syncPrefix + 'space';
    const remote = Object.fromEntries(
      Object.entries(defaults).map(([key, value]) => [syncPrefix + key, value]),
    );
    const f = fixture(localSettings({ width: 80, space: 20 }), {
      ...remote,
      [width]: 80,
      [space]: 20,
    });
    await f.c.initialize();
    await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
    f.identity.value = 'B';
    f.sync.get.mockRejectedValueOnce(new Error('Sync unavailable'));
    await f.c.retry();
    expect(f.local.values[lastKnownScopeKey]).toBe('B');

    f.identity.value = null;
    await f.storage.setValue({ value: { ...settings(f.local), space: 12 } });
    await f.selectFolder('a');
    expect(f.local.values[outboxKey]).toMatchObject({ scope: 'A', patch: { width: 90 } });
    expect(f.local.values[unassignedOutboxKey]).toEqual({ scope: null, patch: { space: 12 } });
    expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'a', scope: null });
    f.c.dispose();

    const restarted = fixture(f.local.values, f.sync.values, 'B');
    await restarted.c.initialize();
    await restarted.c.retry();
    expect(settings(restarted.local)).toMatchObject({ width: 80, space: 12 });
    expect(restarted.sync.set).not.toHaveBeenCalled();
    expect(restarted.local.values[syncStateKey]).toMatchObject({ confirm: true });
    await restarted.confirm(true);
    await restarted.c.flush();
    expect(restarted.sync.set).toHaveBeenCalledExactlyOnceWith({
      [space]: 12,
      [folderKey]: locateFolder(tree(), 'a'),
    });
  });
  it.each([true, false])(
    'resolves a newer unassigned edit to the same scoped field, transfer=%s',
    async (transfer) => {
      const width = syncPrefix + 'width';
      const remote = Object.fromEntries(
        Object.entries(defaults).map(([key, value]) => [syncPrefix + key, value]),
      );
      const f = fixture(localSettings({ width: 80 }), { ...remote, [width]: 80 });
      await f.c.initialize();
      await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
      f.identity.value = null;
      await f.storage.setValue({ value: { ...settings(f.local), width: 95 } });
      await f.c.flush();
      f.identity.value = 'A';
      await f.c.retry();
      expect(settings(f.local).width).toBe(95);
      expect(f.sync.values[width]).toBe(90);
      await f.confirm(transfer);
      await f.c.flush();
      expect(settings(f.local).width).toBe(transfer ? 95 : 90);
      expect(f.sync.values[width]).toBe(transfer ? 95 : 90);
    },
  );
  it('requires confirmation for a queued edit saved before any known account', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [key]: 80 }, null);
    await f.c.initialize();
    await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
    f.identity.value = 'A';
    await f.c.retry();
    expect(f.sync.set).not.toHaveBeenCalled();
    expect(settings(f.local).width).toBe(90);
    expect(f.local.values.settingsSyncState).toMatchObject({ confirm: true });
    await f.confirm(true);
    await f.c.flush();
    expect(f.sync.values[key]).toBe(90);
    expect(f.local.values[outboxKey]).toBeNull();
  });
  it('declines an unassigned edit if the remote field disappears before the decision', async () => {
    const width = syncPrefix + 'width';
    const cloud = Object.fromEntries(
      Object.entries(defaults).map(([key, value]) => [syncPrefix + key, value]),
    );
    const f = fixture(localSettings(), cloud, null);
    await f.c.initialize();
    await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
    f.identity.value = 'A';
    await f.c.retry();
    expect(settings(f.local).width).toBe(90);
    delete f.sync.values[width];

    await f.confirm(false);
    await f.c.flush();
    expect(settings(f.local).width).toBe(defaults.width);
    expect(f.sync.values[width]).toBe(defaults.width);
    expect(f.local.values[unassignedOutboxKey]).toBeNull();
    expect(f.local.values[syncStateKey]).toMatchObject({ confirm: false });
  });
  it.each([true, false])(
    'preserves an unassigned edit across a newer account edit and restart, transfer=%s',
    async (transfer) => {
      const width = syncPrefix + 'width',
        space = syncPrefix + 'space';
      const f = fixture(
        localSettings({ width: 80, space: 20 }),
        { [width]: 80, [space]: 20 },
        null,
      );
      await f.c.initialize();
      await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
      f.identity.value = 'A';
      await f.c.retry();
      await f.storage.setValue({ value: { ...settings(f.local), space: 12 } });
      await f.c.flush();
      expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [space]: 12 });
      expect(f.local.values[unassignedOutboxKey]).toEqual({ scope: null, patch: { width: 90 } });
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, error: '' });
      f.c.dispose();

      const restarted = fixture(f.local.values, f.sync.values);
      await restarted.c.initialize();
      expect(settings(restarted.local)).toMatchObject({ width: 90, space: 12 });
      await restarted.confirm(transfer);
      await restarted.c.flush();
      expect(settings(restarted.local)).toMatchObject({ width: transfer ? 90 : 80, space: 12 });
      expect(restarted.sync.values[width]).toBe(transfer ? 90 : 80);
      expect(restarted.local.values[unassignedOutboxKey]).toBeNull();
    },
  );
  it('preserves a legacy unassigned edit except for a newer edit to the same field', async () => {
    const width = syncPrefix + 'width',
      space = syncPrefix + 'space';
    const f = fixture(
      {
        ...localSettings({ width: 90, space: 12 }),
        [outboxKey]: { scope: null, patch: { width: 90, space: 12 } },
      },
      { [width]: 80, [space]: 20 },
    );
    await f.c.initialize();
    await f.storage.setValue({ value: { ...settings(f.local), width: 95 } });
    await f.c.flush();
    expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [width]: 95 });
    expect(f.local.values[unassignedOutboxKey]).toEqual({ scope: null, patch: { space: 12 } });
    expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true });
  });
  it('uploads confirmed local settings, gives cloud priority and keeps IDs/images local', async () => {
    const f = fixture(
      { ...localSettings({ width: 70, space: 12 }), background: 'local-only' },
      { [syncPrefix + 'width']: 85 },
    );
    await f.c.initialize();
    await f.confirm(true);
    await f.c.flush();
    expect(settings(f.local)).toMatchObject({ width: 85, space: 12 });
    expect(f.sync.values[syncPrefix + 'space']).toBe(12);
    expect(f.sync.values[folderKey]).toEqual({
      version: 1,
      anchor: { folderType: 'other', syncing: true },
      path: ['Speed Dial', 'Избранное'],
    });
    expect(Object.keys(f.sync.values)).toHaveLength(Object.keys(defaults).length + 1);
    expect(f.local.values.rootFolderId).toBe('b');
    expect(f.local.values.background).toBe('local-only');
    expect(JSON.stringify(f.sync.values)).not.toContain('rootFolderId');
  });
  it('never fills a clean profile with defaults; accepts delayed cloud settings', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.c.flush();
    expect(f.sync.set).not.toHaveBeenCalled();
    await f.deliver({ [syncPrefix + 'width']: { newValue: 75 } });
    expect(settings(f.local).width).toBe(75);
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it('rechecks cloud fields before confirming local settings', async () => {
    const f = fixture(localSettings({ width: 70 }));
    await f.c.initialize();
    f.sync.values[syncPrefix + 'width'] = 95;
    await f.confirm(true);
    await f.c.flush();
    expect(settings(f.local).width).toBe(95);
    expect(f.sync.values[syncPrefix + 'width']).toBe(95);
  });
  it('batches only edited fields and never echoes remote updates', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.edit({ width: 75 });
    await f.edit({ space: 10 });
    await f.deliver({ [syncPrefix + 'searchProvider']: { newValue: 'google' } });
    await f.c.flush();
    expect(f.sync.set).toHaveBeenCalledTimes(1);
    expect(f.sync.set.mock.calls[0]![0]).toEqual({
      [syncPrefix + 'width']: 75,
      [syncPrefix + 'space']: 10,
    });
    expect(settings(f.local).searchProvider).toBe('google');
    await f.deliver({ [syncPrefix + 'width']: { newValue: 75 } });
    await f.c.flush();
    expect(f.sync.set).toHaveBeenCalledTimes(1);
  });
  it('accepts the bookmark mode and its enable flag through the existing sync fields', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.deliver({
      [syncPrefix + 'searchProvider']: { newValue: 'bookmarks' },
      [syncPrefix + 'bookmarkSearch']: { newValue: true },
    });
    await f.c.flush();
    expect(settings(f.local)).toMatchObject({ searchProvider: 'bookmarks', bookmarkSearch: true });
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it('syncs movie sources and their enable setting without echoing', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.deliver({
      [syncPrefix + 'searchProvider']: { newValue: 'imdb' },
      [syncPrefix + 'movieSearch']: { newValue: true },
    });
    await f.c.flush();
    expect(settings(f.local)).toMatchObject({ searchProvider: 'imdb', movieSearch: true });
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it('receives theme changes and sends only an explicit local theme change', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.deliver({ [syncPrefix + 'theme']: { newValue: 'dark' } });
    await f.c.flush();
    expect(settings(f.local).theme).toBe('dark');
    expect(f.sync.set).not.toHaveBeenCalled();
    await f.edit({ theme: 'light' });
    await f.c.flush();
    expect(f.sync.set).toHaveBeenCalledWith({ [syncPrefix + 'theme']: 'light' });
  });
  it('keeps a dirty field until upload, then accepts a new remote value', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.edit({ width: 75 });
    await f.deliver({ [syncPrefix + 'width']: { newValue: 90 } });
    expect(settings(f.local).width).toBe(75);
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(75);
    await f.deliver({ [syncPrefix + 'width']: { newValue: 95 } });
    expect(settings(f.local).width).toBe(95);
  });
  it('validates types/ranges/unknown keys without normalizing bad remote fields into defaults', async () => {
    const f = fixture(localSettings({ space: 12, width: 70 }), {
      [syncPrefix + 'width']: '99',
      [syncPrefix + 'countColumns']: 999,
      [syncPrefix + 'verticalCenter']: 'true',
      [syncPrefix + 'searchProvider']: 'bogus',
      [syncPrefix + 'googleEmail']: 'secret',
    });
    await f.c.initialize();
    expect(settings(f.local)).toMatchObject({ width: 70, space: 12 });
    expect(
      syncPatch({ [syncPrefix + 'width']: 101, [syncPrefix + 'searchProvider']: 'bogus' }),
    ).toEqual({});
    await f.edit({ googleEmail: 'secret', width: 80 });
    await f.c.flush();
    expect(
      f.sync.set.mock.calls.some(([batch]) => Object.hasOwn(batch, syncPrefix + 'googleEmail')),
    ).toBe(false);
  });
  it('ignores malformed incoming fields without cancelling a pending valid local edit', async () => {
    const f = fixture();
    await f.c.initialize();
    await f.edit({ width: 80 });
    await f.selectFolder('a');
    await f.deliver({
      [syncPrefix + 'width']: { newValue: 'bad' },
      [folderKey]: { newValue: { version: 99 } },
      'unknown-key': { newValue: 'ignored' },
    });
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(80);
    expect(f.sync.values[folderKey]).toEqual(locateFolder(tree(), 'a'));
  });
  it('retains local data on API/quota failure and retries without exposing submitted data', async () => {
    const f = fixture(localSettings({ width: 70 }));
    await f.c.initialize();
    f.sync.set.mockRejectedValueOnce(new Error('QUOTA_BYTES private-account'));
    await f.edit({ width: 70 });
    await f.c.flush();
    expect(settings(f.local).width).toBe(70);
    expect(formatMessage((f.local.values.settingsSyncState as SyncState).error)).toContain(
      'локально',
    );
    expect(JSON.stringify(f.local.values)).not.toContain('private-account');
    await f.c.retry();
    expect(f.sync.values[syncPrefix + 'width']).toBe(70);
    expect(f.local.values.settingsSyncState).toMatchObject({ error: '' });
  });
  it('continues locally when sync.get is unavailable', async () => {
    const f = fixture(localSettings({ width: 70 }));
    f.sync.get.mockRejectedValue(new Error('unavailable'));
    await f.c.initialize();
    expect(settings(f.local).width).toBe(70);
    expect((f.local.values.settingsSyncState as SyncState).error).toMatchObject({
      key: 'sync.errors.saved_locally_retry',
    });
  });
  it('replaces the cached snapshot on retry so an absent field is written', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 90 }), { [key]: 90 });
    await f.c.initialize();
    delete f.sync.values[key];
    await f.edit({ width: 90 });
    await f.c.retry();
    expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 90 });
    expect(f.local.values[outboxKey]).toBeNull();
  });
  it('keeps edits queued through a failed retry and flush until a fresh read succeeds', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 90 }), { [key]: 90 });
    await f.c.initialize();
    delete f.sync.values[key];
    await f.edit({ width: 90 });
    f.sync.get.mockRejectedValue(new Error('Read unavailable'));
    await f.c.retry();
    await f.c.flush();
    expect(f.local.values[outboxKey]).toEqual({ scope: 'A', patch: { width: 90 } });
    expect(f.sync.set).not.toHaveBeenCalled();
    expect(f.local.values[syncStateKey]).toMatchObject({
      error: { key: 'sync.errors.saved_locally_retry' },
    });

    f.sync.get.mockImplementation(async () => structuredClone(f.sync.values));
    await f.c.retry();
    expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 90 });
    expect(f.local.values[outboxKey]).toBeNull();
    expect(f.local.values[syncStateKey]).toMatchObject({ error: '' });
  });
  it('can apply the same remote event again after a failed local write', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [key]: 80 });
    await f.c.initialize();
    f.local.set.mockRejectedValueOnce(new Error('Local storage unavailable'));
    const changes = { [key]: { newValue: 90 } };
    await expect(f.deliver(changes)).rejects.toThrow('Local storage unavailable');
    expect(settings(f.local).width).toBe(80);
    await f.deliver(changes);
    expect(settings(f.local).width).toBe(90);
  });
  it.each([true, false])(
    'verifies a cache match against storage before acknowledging, present=%s',
    async (present) => {
      const key = syncPrefix + 'width';
      const f = fixture(localSettings({ width: 90 }), { [key]: 90 });
      await f.c.initialize();
      if (!present) delete f.sync.values[key];
      await f.edit({ width: 90 });
      await f.c.flush();
      expect(f.sync.get).toHaveBeenLastCalledWith([key]);
      expect(f.sync.values[key]).toBe(90);
      expect(f.sync.set).toHaveBeenCalledTimes(present ? 0 : 1);
      expect(f.local.values[outboxKey]).toBeNull();
    },
  );
  it('protects an edit made before cold initialization reads remote settings', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [key]: 80 });
    await f.edit({ width: 90 });
    await f.c.initialize();
    expect(settings(f.local).width).toBe(90);
    await f.c.flush();
    expect(f.sync.values[key]).toBe(90);
    expect(f.local.values[outboxKey]).toBeNull();
  });
  it('retries a failed upload after restart and does not repeat an acknowledged value', async () => {
    const key = syncPrefix + 'width';
    const first = fixture(localSettings({ width: 80 }), { [key]: 80 });
    await first.c.initialize();
    await first.edit({ width: 90 });
    first.sync.set.mockRejectedValueOnce(new Error('QUOTA_BYTES'));
    await first.c.flush();
    first.c.dispose();
    const restarted = fixture(first.local.values, first.sync.values);
    await restarted.c.initialize();
    expect(settings(restarted.local).width).toBe(90);
    expect((restarted.local.values.settingsSyncState as SyncState).error).toBeTruthy();
    await restarted.c.retry();
    await restarted.c.retry();
    expect(restarted.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 90 });
    expect(restarted.local.values[outboxKey]).toBeNull();
  });
  it('does not clear a newer local edit while acknowledging an upload', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [key]: 80 });
    await f.c.initialize();
    await f.edit({ width: 90 });
    f.sync.set.mockImplementationOnce(async (batch) => {
      await f.edit({ width: 95 });
      Object.assign(f.sync.values, batch);
    });
    await f.c.flush();
    expect(f.local.values[outboxKey]).toMatchObject({ patch: { width: 95 } });
    await f.c.flush();
    expect(f.sync.values[key]).toBe(95);
    expect(f.local.values[outboxKey]).toBeNull();
  });
  it('does not replay a pending edit into a different account after restart', async () => {
    const key = syncPrefix + 'width';
    const first = fixture(localSettings({ width: 80 }), { [key]: 80 });
    await first.edit({ width: 90 });
    first.c.dispose();
    const restarted = fixture(first.local.values, { [key]: 95 }, 'B');
    await restarted.c.initialize();
    await restarted.c.flush();
    expect(settings(restarted.local).width).toBe(95);
    expect(restarted.sync.set).not.toHaveBeenCalled();
    expect(restarted.local.values[outboxKey]).toBeNull();
  });
  it('reset/import replaces pending settings while preserving the remote folder', async () => {
    const locator = locateFolder(tree(), 'b')!;
    const f = fixture({}, { [folderKey]: locator });
    await f.c.initialize();
    await f.edit({ width: 75, space: 12 });
    await f.edit({ ...defaults });
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(defaults.width);
    expect(f.sync.values[syncPrefix + 'space']).toBe(defaults.space);
    expect(f.sync.values[folderKey]).toEqual(locator);
    await f.edit({ width: 85 });
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(85);
  });
  it('coalesces concurrent flushes, limits writes and applies remote data during the delay', async () => {
    vi.useFakeTimers();
    const local = new Area(),
      sync = new Area();
    const c = new SettingsSync({
      local,
      sync,
      tree: async () => tree(),
      lock: async (job) => job(),
      account: async () => 'profile',
    });
    coordinators.push(c);
    try {
      await c.initialize();
      await edit(c, local, 'profile', { width: 70 });
      await c.flush();
      await edit(c, local, 'profile', { width: 75 });
      const first = c.flush(),
        second = c.flush();
      await deliver(sync, c, { [syncPrefix + 'space']: { newValue: 10 } });
      expect(settings(local).space).toBe(10);
      await edit(c, local, 'profile', { width: 85 });
      expect(sync.set).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2200);
      await Promise.all([first, second]);
      expect(sync.set).toHaveBeenCalledTimes(2);
      expect(sync.values[syncPrefix + 'width']).toBe(85);
    } finally {
      c.dispose();
      vi.useRealTimers();
    }
  });
  it.each([true, false])(
    'schedules only a newer edit after a write fails, newer edit=%s',
    async (newEdit) => {
      vi.useFakeTimers();
      const key = syncPrefix + 'width';
      const f = fixture(localSettings({ width: 80 }), { [key]: 80 });
      let release!: () => void;
      let reject!: () => void;
      const writing = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.sync.set.mockImplementationOnce(async () => {
        await new Promise<void>((_resolve, fail) => {
          reject = () => fail(new Error('Sync unavailable'));
          release();
        });
      });
      try {
        await f.c.initialize();
        await f.edit({ width: 90 });
        const first = f.c.flush();
        await writing;
        if (newEdit) await f.edit({ width: 95 });
        const second = f.c.flush();
        reject();
        await Promise.all([first, second]);
        await vi.advanceTimersByTimeAsync(3000);
        expect(f.sync.set).toHaveBeenCalledTimes(newEdit ? 2 : 1);
        expect(f.sync.values[key]).toBe(newEdit ? 95 : 80);
        expect(f.local.values[outboxKey]).toEqual(
          newEdit ? null : { scope: 'A', patch: { width: 90 } },
        );
      } finally {
        f.c.dispose();
        vi.useRealTimers();
      }
    },
  );
  it('keeps a fresh edit scheduled when an older Identity check reports an outage', async () => {
    vi.useFakeTimers();
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [key]: 80 });
    try {
      await f.c.initialize();
      await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
      const unavailable = Promise.withResolvers<null>();
      const checking = Promise.withResolvers<void>();
      f.readAccount.mockImplementationOnce(() => {
        checking.resolve();
        return unavailable.promise;
      });
      const first = f.c.flush();
      await checking.promise;
      await f.storage.setValue({ value: { ...settings(f.local), width: 95 } });
      unavailable.resolve(null);
      await first;
      expect(f.sync.set).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 95 });
      expect(f.local.values[outboxKey]).toBeNull();
      expect(f.local.values[syncStateKey]).toMatchObject({ scope: 'A', error: '' });
    } finally {
      f.c.dispose();
      vi.useRealTimers();
    }
  });
  it('does not retry on its own if Identity fails again while restoring the folder', async () => {
    vi.useFakeTimers();
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [key]: 80 });
    try {
      await f.c.initialize();
      f.identity.value = null;
      await f.c.flush();
      f.identity.value = 'A';
      await f.storage.setValue(localSettings({ width: 95 }).settings);
      // Identity is available until the coordinator starts restoring the folder.
      f.readAccount.mockImplementation(async () =>
        (f.local.values[syncStateKey] as SyncState).scope === 'A' ? null : 'A',
      );
      f.sync.get.mockClear();
      await f.c.flush();
      await vi.advanceTimersByTimeAsync(3000);
      expect(f.sync.get).toHaveBeenCalledExactlyOnceWith(null);
      expect(f.sync.set).not.toHaveBeenCalled();
      expect(f.local.values[outboxKey]).toEqual({ scope: 'A', patch: { width: 95 } });
      expect(f.local.values[syncStateKey]).toMatchObject({ scope: null });
    } finally {
      f.c.dispose();
      vi.useRealTimers();
    }
  });
});

describe('portable folder resolution', () => {
  it('persists a manual root before waking the worker and retries it across a failed write and restart', async () => {
    const old = locateFolder(tree(), 'b')!;
    const fresh = locateFolder(tree(), 'a')!;
    const f = fixture({ rootFolderId: 'b' }, { [folderKey]: old });
    await f.roots.setValue('a', true);
    expect(f.local.set).toHaveBeenCalledExactlyOnceWith({
      rootFolderId: 'a',
      [pendingRootKey]: { id: 'a', token: expect.any(String), scope: 'A' },
    });
    await f.c.initialize();
    expect(f.local.values.rootFolderId).toBe('a');
    f.sync.set.mockRejectedValueOnce(new Error('Quota'));
    await f.c.flush();
    expect(f.sync.values[folderKey]).toEqual(old);
    expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'a' });
    f.c.dispose();

    const restarted = fixture(f.local.values, f.sync.values);
    await restarted.c.initialize();
    await restarted.c.retry();
    expect(restarted.local.values.rootFolderId).toBe('a');
    expect(restarted.sync.values[folderKey]).toEqual(fresh);
    expect(restarted.local.values[pendingRootKey]).toBeNull();
  });
  it('sends settings while the bookmark tree is unavailable and retries the pending folder', async () => {
    const key = syncPrefix + 'width';
    const old = locateFolder(tree(), 'b')!;
    const fresh = locateFolder(tree(), 'a')!;
    const f = fixture(localSettings({ width: 80 }), { [key]: 80, [folderKey]: old });
    await f.c.initialize();
    await f.selectFolder('a');
    await f.edit({ width: 90 });
    f.readTree.mockRejectedValue(new Error('Bookmarks unavailable'));
    await f.c.retry();
    expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 90 });
    expect(f.sync.values[folderKey]).toEqual(old);
    expect(f.local.values[outboxKey]).toBeNull();
    expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'a', scope: 'A' });
    expect(f.local.values[syncStateKey]).toMatchObject({
      error: { key: 'sync.folder.check_failed' },
      folder: { key: 'sync.folder.selected_but_path_unavailable' },
    });

    f.readTree.mockImplementation(async () => structuredClone(f.bookmarks.value));
    await f.c.retry();
    expect(f.sync.set).toHaveBeenLastCalledWith({ [folderKey]: fresh });
    expect(f.local.values[pendingRootKey]).toBeNull();
    expect(f.local.values[syncStateKey]).toMatchObject({ error: '' });
  });
  it('keeps a second root selection if the previous upload finishes while it is being written', async () => {
    const f = fixture({
      rootFolderId: 'a',
      [pendingRootKey]: { id: 'a', token: 'first', scope: 'A' },
    });
    await f.c.initialize();
    f.sync.set.mockImplementationOnce(async (batch) => {
      await f.local.set({
        rootFolderId: 'b',
        [pendingRootKey]: { id: 'b', token: 'second', scope: 'A' },
      });
      Object.assign(f.sync.values, batch);
    });
    await f.c.flush();
    expect(f.local.values[pendingRootKey]).toMatchObject({ token: 'second' });
    await f.c.retry();
    expect(f.local.values.rootFolderId).toBe('b');
    expect(f.sync.values[folderKey]).toEqual(locateFolder(tree(), 'b'));
    expect(f.local.values[pendingRootKey]).toBeNull();
  });
  it.each(['A', 'B'])(
    'scopes a pending native rename across restart into account %s',
    async (account) => {
      const old = locateFolder(tree(), 'b')!;
      const f = fixture({ rootFolderId: 'b' }, { [folderKey]: old });
      await f.c.initialize();
      f.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
      await f.c.bookmarksChanged('a');
      expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'b', scope: 'A' });
      f.sync.set.mockRejectedValueOnce(new Error('Quota'));
      await f.c.flush();
      expect(f.sync.values[folderKey]).toEqual(old);
      f.c.dispose();

      const restarted = fixture(f.local.values, f.sync.values, account);
      restarted.bookmarks.value = f.bookmarks.value;
      await restarted.c.initialize();
      await restarted.c.retry();
      if (account === 'A') {
        const renamed = locateFolder(f.bookmarks.value, 'b');
        expect(restarted.sync.set).toHaveBeenCalledExactlyOnceWith({ [folderKey]: renamed });
        expect(restarted.local.values.rootFolderId).toBe('b');
      } else {
        expect(restarted.sync.set).not.toHaveBeenCalled();
        expect(restarted.sync.values[folderKey]).toEqual(old);
      }
      expect(restarted.local.values[pendingRootKey]).toBeNull();
    },
  );
  it('keeps the original source when another folder reuses its old path', async () => {
    const old = locateFolder(tree(), 'b')!;
    const f = fixture({ rootFolderId: 'b' }, { [folderKey]: old });
    await f.c.initialize();
    const other = f.bookmarks.value[0]!.children![0]!;
    other.children![0]!.title = 'Renamed';
    other.children!.push(
      node('replacement', 'Speed Dial', [node('replacement-child', 'Избранное')]),
    );
    f.c.dispose();

    const restarted = fixture(f.local.values, f.sync.values);
    restarted.bookmarks.value = f.bookmarks.value;
    await restarted.c.initialize();
    expect(restarted.local.values.rootFolderId).toBe('b');
    await restarted.c.bookmarksChanged('a');
    await restarted.c.flush();
    expect(restarted.sync.values[folderKey]).toEqual(locateFolder(f.bookmarks.value, 'b'));
  });
  it.each(['A', 'B'])(
    'defers cloud folder restoration while identity is unavailable, then recovers into %s',
    async (scope) => {
      const old = locateFolder(tree(), 'b')!;
      const f = fixture({ rootFolderId: 'b' }, { [folderKey]: old });
      await f.c.initialize();
      const sourceKey = 'settingsSyncSelectedSource.v1';
      const memo = structuredClone(f.local.values[sourceKey]);
      const other = f.bookmarks.value[0]!.children![0]!;
      other.children![0]!.title = 'Renamed';
      other.children!.push(
        node('replacement', 'Speed Dial', [node('replacement-child', 'Избранное')]),
      );
      f.c.dispose();

      const restarted = fixture(f.local.values, f.sync.values, null);
      restarted.bookmarks.value = f.bookmarks.value;
      await restarted.c.initialize();
      await restarted.c.bookmarksChanged('replacement');
      expect(restarted.local.values.rootFolderId).toBe('b');
      expect(restarted.local.values[sourceKey]).toEqual(memo);

      restarted.identity.value = scope;
      await restarted.c.retry();
      if (scope === 'A') {
        expect(restarted.local.values.rootFolderId).toBe('b');
        expect(restarted.sync.set).toHaveBeenCalledExactlyOnceWith({
          [folderKey]: locateFolder(f.bookmarks.value, 'b'),
        });
      } else {
        expect(restarted.local.values.rootFolderId).toBe('replacement-child');
        expect(restarted.sync.set).not.toHaveBeenCalled();
      }
    },
  );
  it.each([
    [null, 'A'],
    [null, 'B'],
    ['B', 'B'],
  ])(
    'journals a native rename on Identity outage %s and recovers into %s',
    async (observed, scope) => {
      vi.useFakeTimers();
      const old = locateFolder(tree(), 'b')!;
      const f = fixture({ rootFolderId: 'b' }, { [folderKey]: old });
      try {
        await f.c.initialize();
        f.identity.value = observed;
        f.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
        await f.c.bookmarksChanged('a');
        expect(f.local.values[syncStateKey]).toMatchObject({ scope: null });
        if (observed === null) {
          expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'b', scope: 'A' });
        } else {
          await f.c.bookmarksChanged('b');
          expect(f.local.values[pendingRootKey]).toBeUndefined();
        }
        expect(f.sync.set).not.toHaveBeenCalled();

        f.identity.value = scope;
        await f.deliver({ [syncPrefix + 'width']: { newValue: 95 } });
        await vi.advanceTimersByTimeAsync(500);
        expect(f.local.values[syncStateKey]).toMatchObject({ scope });
        if (scope === 'A') {
          expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({
            [folderKey]: locateFolder(f.bookmarks.value, 'b'),
          });
        } else {
          expect(f.sync.set).not.toHaveBeenCalled();
          expect(f.sync.values[folderKey]).toEqual(old);
        }
        expect(f.local.values[pendingRootKey] ?? null).toBeNull();
      } finally {
        f.c.dispose();
        vi.useRealTimers();
      }
    },
  );
  it('uses raw titles and full ancestry rather than local IDs or display paths', () => {
    const locator = locateFolder(tree(), 'b')!;
    expect(locator.path).toEqual(['Speed Dial', 'Избранное']);
    const other = tree();
    other[0]!.children![0]!.children![0]!.children![0]!.id = 'different-device-id';
    expect(resolveFolder(other, locator)).toBe('different-device-id');
  });
  it('refuses local, unidentified, managed, duplicate anchors and ambiguous ancestors', () => {
    const locator = locateFolder(tree(), 'b')!;
    expect(
      resolveFolder(tree(), { ...locator, anchor: { folderType: 'other', syncing: false } }),
    ).toBeNull();
    expect(resolveFolder(tree(), { ...locator, anchor: { folderType: 'other' } })).toBeNull();
    const noIdentity = tree();
    delete noIdentity[0]!.children![0]!.syncing;
    expect(resolveFolder(noIdentity, locator)).toBeNull();
    const duplicates = tree();
    duplicates[0]!.children!.push(structuredClone(duplicates[0]!.children![0]!));
    expect(resolveFolder(duplicates, locator)).toBeNull();
    const ambiguous = tree();
    ambiguous[0]!.children![0]!.children!.push(node('duplicate', 'Speed Dial'));
    expect(resolveFolder(ambiguous, locator)).toBeNull();
    const managed = tree();
    managed[0]!.children![0]!.unmodifiable = 'managed';
    expect(resolveFolder(managed, locator)).toBeNull();
  });
  it('bounds and validates locators, ignoring unknown fields and huge paths', () => {
    const locator = locateFolder(tree(), 'b')!;
    for (const bad of [
      { ...locator, version: 2 },
      { ...locator, id: 'private' },
      { ...locator, path: Array(33).fill('a') },
      { ...locator, path: ['x'.repeat(513)] },
      { ...locator, path: Array(30).fill('Ж'.repeat(500)) },
      { ...locator, anchor: { folderType: 'other', accountId: 'private' } },
    ])
      expect(validLocator(bad)).toBe(false);
  });
  it('waits for missing folders and retries on bookmark events without publishing a fallback', async () => {
    const locator = locateFolder(tree(), 'b')!;
    const f = fixture({ rootFolderId: 'other' }, { [folderKey]: locator });
    f.bookmarks.value[0]!.children![0]!.children = [];
    await f.c.initialize();
    expect(f.local.values.rootFolderId).toBe('other');
    expect(formatMessage((f.local.values.settingsSyncState as SyncState).folder)).toContain(
      'Ожидаем',
    );
    f.bookmarks.value = tree();
    await f.c.bookmarksChanged();
    expect(f.local.values.rootFolderId).toBe('b');
    await f.c.flush();
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it('manual choice wins over a pending remote folder; rapid A-B-A keeps last choice', async () => {
    const f = fixture(
      {},
      {
        [folderKey]: {
          version: 1,
          anchor: { folderType: 'other', syncing: true },
          path: ['missing'],
        },
      },
    );
    await f.c.initialize();
    await f.roots.setValue('a', true);
    await f.roots.setValue('b', true);
    await f.selectFolder('a');
    await f.c.flush();
    expect(f.sync.values[folderKey]).toEqual(locateFolder(tree(), 'a'));
  });
  it('a late remote tree lookup cannot restore a folder after explicit manual selection', async () => {
    const local = new Area({ rootFolderId: 'other' }),
      sync = new Area({ [folderKey]: locateFolder(tree(), 'b')! });
    let release!: (nodes: BookmarkNode[]) => void;
    let first = true;
    const c = new SettingsSync({
      local,
      sync,
      tree: async () => {
        if (first) {
          first = false;
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        return tree();
      },
      lock: async (job) => job(),
      account: async () => 'A',
    });
    coordinators.push(c);
    const initial = c.initialize();
    while (!release) await Promise.resolve();
    await rootStorage(local, () => 'A').setValue('a', true);
    const manual = c.resumeSelectedFolder();
    release(tree());
    await initial;
    await manual;
    expect(local.values.rootFolderId).toBe('a');
    await c.flush();
    expect(sync.values[folderKey]).toEqual(locateFolder(tree(), 'a'));
  });
  it('updates renamed ancestors and never syncs the safe fallback after deletion', async () => {
    const f = fixture({ rootFolderId: 'b' }, { [folderKey]: locateFolder(tree(), 'b')! });
    await f.c.initialize();
    f.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
    await f.c.bookmarksChanged();
    await f.c.flush();
    expect(f.sync.values[folderKey]).toMatchObject({ path: ['Renamed', 'Избранное'] });
    f.bookmarks.value[0]!.children![0]!.children = [];
    f.local.values.rootFolderId = 'other';
    await f.c.bookmarksChanged();
    await f.c.flush();
    expect(f.sync.values[folderKey]).toMatchObject({ path: ['Renamed', 'Избранное'] });
  });
  it('recognizes its own locator echo even when Chrome reorders object keys', async () => {
    const f = fixture();
    await f.c.initialize();
    f.bookmarks.value[0]!.children![0]!.syncing = false;
    await f.selectFolder('b');
    await f.c.flush();
    const value = f.sync.values[folderKey] as {
      version: 1;
      anchor: { folderType: 'other'; syncing: boolean };
      path: string[];
    };
    await f.deliver({
      [folderKey]: {
        newValue: { anchor: { syncing: false, folderType: 'other' }, path: value.path, version: 1 },
      },
    });
    f.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
    await f.c.bookmarksChanged();
    await f.c.flush();
    expect(f.sync.values[folderKey]).toMatchObject({ path: ['Renamed', 'Избранное'] });
  });
  it('tracks an already selected local folder after restart without selecting it on a clean device', async () => {
    const nodes = tree();
    nodes[0]!.children![0]!.syncing = false;
    const locator = locateFolder(nodes, 'b')!;
    const existing = fixture({ rootFolderId: 'b' }, { [folderKey]: locator });
    existing.bookmarks.value = nodes;
    await existing.c.initialize();
    existing.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
    await existing.c.bookmarksChanged();
    await existing.c.flush();
    expect(existing.sync.values[folderKey]).toMatchObject({ path: ['Renamed', 'Избранное'] });
    const clean = fixture({}, { [folderKey]: locator });
    clean.bookmarks.value = nodes;
    await clean.c.initialize();
    expect(clean.local.values.rootFolderId).toBeUndefined();
    await clean.c.flush();
    expect(clean.sync.set).not.toHaveBeenCalled();
  });
  it('a cold MV3 worker follows a native ancestor rename only with matching local source evidence', async () => {
    const first = fixture({ rootFolderId: 'b' });
    await first.c.initialize();
    await first.selectFolder('b');
    await first.c.flush();
    const restarted = fixture(
      structuredClone(first.local.values),
      structuredClone(first.sync.values),
    );
    restarted.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
    await restarted.c.initialize();
    await restarted.c.bookmarksChanged('unrelated');
    await restarted.c.flush();
    expect(restarted.sync.set).not.toHaveBeenCalled();
    await restarted.c.bookmarksChanged('a');
    await restarted.c.flush();
    expect(restarted.sync.values[folderKey]).toMatchObject({ path: ['Renamed', 'Избранное'] });
  });
});

function backupFixture(f: ReturnType<typeof fixture>, create: BookmarksDataPort['create']) {
  const folder = node('destination', 'Import destination');
  const appearance = {
    readStored: async () => undefined,
    save: vi.fn(async () => {}),
    restore: async () => {},
  };
  const clearAssets = vi.fn(async () => {});
  const clearAutoNames = vi.fn(async () => {});
  const errors = {
    error: (value: MessageText) => new LocalizedError(value),
    errorText: errorMessage,
  };
  const service = new SettingsService({
    storage: {
      getValue: async () => ({ value: settings(f.local) }),
      prepareWrite: f.storage.prepareWrite,
    },
    background: appearance,
    source: { folder: async () => folder, selectRoot: async () => {} },
    validate: validateSettings,
    ...errors,
    sync: {
      request: async () => {},
      getValue: async () => null,
      watch: () => () => {},
      getStatus: async () => ({ status: 'enabled', email: '', scope: f.identity.value }),
    },
  });
  const backup = new BackupService({
    supportsAboutPages: false,
    source: {
      rootId: folder.id,
      rootNode: async () => folder,
      folder: async () => folder,
      node: async () => folder,
      nodes: async () => new Map([[folder.id, folder]]),
    },
    cache: async () => {},
    data: {
      getChildren: async () => [],
      create,
      readAssets: async () => undefined,
      clearAssets,
      readAutoName: async () => undefined,
      saveAutoName: async () => {},
      clearAutoNames,
    },
    settings: service,
    appearance,
    validate: validateSettings,
    ...errors,
  });
  return {
    backup,
    appearance,
    clearAssets,
    clearAutoNames,
    destination: folder.id,
    data: {
      entries: [{ title: 'Imported', url: 'https://example.com/' }],
      settings: { ...defaults, width: 81 },
      background: new Blob(['new']),
    },
  };
}

describe('account boundaries', () => {
  it.each([{ scope: 'A' }, { scope: null }])(
    'does not sync a folder chosen for $scope to an account opened while waiting for the data lock',
    async ({ scope }) => {
      const storedFolder = locateFolder(tree(), 'a')!;
      const remote = { [folderKey]: storedFolder };
      const f = fixture({ rootFolderId: 'a' }, { ...remote }, 'A', withDataLock);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await f.c.initialize();
      const held = withDataLock(() => {
        entered.resolve();
        return release.promise;
      });
      await entered.promise;

      const selecting = withDataLock(() => f.roots.setValue('b', true, scope));
      f.identity.value = 'B';
      f.sync.values = remote;
      const switching = f.c.accountChanged();
      release.resolve();

      if (scope === null) {
        await selecting;
        expect(f.local.values.rootFolderId).toBe('b');
        expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'b', scope: null });
      } else {
        await expect(selecting).rejects.toMatchObject({
          localized: { key: 'sync.errors.account_changed_before_save' },
        });
        expect(f.local.values.rootFolderId).toBe('a');
        expect(f.local.values[pendingRootKey]).toBeUndefined();
      }

      await Promise.all([held, switching]);
      await f.c.resumeSelectedFolder();
      await f.c.flush();
      if (scope === null) expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true });
      expect(f.sync.values[folderKey]).toEqual(storedFolder);
      expect(f.sync.set).not.toHaveBeenCalled();
    },
  );
  it.each([{ scope: 'A' }, { scope: null }])(
    'keeps a reset confirmed for $scope out of an account opened while waiting for the data lock',
    async ({ scope }) => {
      const width = syncPrefix + 'width';
      const cloudB = { [width]: 98 };
      const f = fixture(localSettings({ width: 72 }), { [width]: 72 }, 'A', withDataLock);
      const { backup, appearance, clearAssets, clearAutoNames } = backupFixture(f, async () => {
        throw new Error('Unexpected bookmark creation');
      });
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      await f.c.initialize();
      const locked = withDataLock(() => {
        holding.resolve();
        return release.promise;
      });
      await holding.promise;
      const reset = withDataLock(() => backup.reset(scope));
      f.identity.value = 'B';
      f.sync.values = cloudB;
      const switching = f.c.accountChanged();
      release.resolve();

      if (scope === null) {
        await expect(reset).resolves.toBeUndefined();
        expect(appearance.save).toHaveBeenCalledExactlyOnceWith(null);
        expect(clearAssets).toHaveBeenCalledOnce();
        expect(clearAutoNames).toHaveBeenCalledOnce();
        expect(f.local.values[unassignedOutboxKey]).toEqual({ scope: null, patch: defaults });
      } else {
        await expect(reset).rejects.toMatchObject({
          localized: { key: 'backup.reset.errors.sync_account_changed' },
        });
        expect(appearance.save).not.toHaveBeenCalled();
        expect(clearAssets).not.toHaveBeenCalled();
        expect(clearAutoNames).not.toHaveBeenCalled();
      }
      await Promise.all([locked, switching]);
      await f.c.flush();
      expect(cloudB[width]).toBe(98);
      expect(f.sync.set).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: 'current account', capturedScope: undefined },
    { mode: 'identity unavailable at confirmation', capturedScope: null },
  ])(
    'does not send full backup settings to an account opened during bookmark creation ($mode)',
    async ({ capturedScope }) => {
      const width = syncPrefix + 'width';
      const cloudA = { [width]: 72 };
      const cloudB = { [width]: 98 };
      const f = fixture(localSettings({ width: 72 }), cloudA, 'A', withDataLock);
      const creatingBookmark = Promise.withResolvers<void>();
      const finishBookmark = Promise.withResolvers<void>();
      const { backup, destination, data } = backupFixture(f, async (value) => {
        creatingBookmark.resolve();
        await finishBookmark.promise;
        return { id: 'imported', ...value };
      });

      await f.c.initialize();
      const expected = { ...defaults, width: 72 };
      const importing = withDataLock(() =>
        capturedScope === null
          ? backup.importData(data, destination, expected, undefined, capturedScope)
          : backup.importData(data, destination, expected),
      );
      await creatingBookmark.promise;
      f.identity.value = 'B';
      f.sync.values = cloudB;
      const switching = f.c.accountChanged();
      finishBookmark.resolve();
      const [report] = await Promise.all([importing, switching]);
      await f.c.flush();

      expect(report).toMatchObject({
        bookmarks: 1,
        settings: true,
        background: true,
        warnings: [],
      });
      expect(report.error).toBeUndefined();
      expect(cloudA[width]).toBe(72);
      expect(cloudB[width]).toBe(98);
      expect(f.sync.set).not.toHaveBeenCalled();
      const queuedKey = capturedScope === null ? unassignedOutboxKey : outboxKey;
      expect(f.local.set).toHaveBeenCalledWith(
        expect.objectContaining({
          [queuedKey]: { scope: capturedScope === null ? null : 'A', patch: data.settings },
        }),
      );
    },
  );

  it('rejects a confirmed full backup before creating bookmarks if the account already changed', async () => {
    const width = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 98 }), { [width]: 98 }, 'B', withDataLock);
    const create = vi.fn<BookmarksDataPort['create']>(async (value) => ({
      id: 'imported',
      ...value,
    }));
    const { backup, destination, data } = backupFixture(f, create);

    await f.c.initialize();
    await expect(
      withDataLock(() => backup.importData(data, destination, settings(f.local), undefined, 'A')),
    ).rejects.toMatchObject({ localized: { key: 'backup.import.errors.sync_account_changed' } });
    expect(create).not.toHaveBeenCalled();
    expect(f.local.values[outboxKey]).toBeUndefined();
    expect(f.sync.values[width]).toBe(98);
  });
  it.each([
    { scope: 'A', completes: false },
    { scope: 'A', completes: true },
    { scope: 'B', completes: false },
    { scope: 'B', completes: true },
  ])(
    'keeps the previous settings and queues until the background is saved ($scope, completes=$completes)',
    async ({ scope, completes }) => {
      const width = syncPrefix + 'width';
      const space = syncPrefix + 'space';
      const scoped = { scope: 'A', patch: { space: 12 } };
      const unassigned = { scope: null, patch: { bookmarkSearch: false } };
      const before = localSettings({ width: 72, space: 12, bookmarkSearch: false });
      const imported = { ...defaults, width: 81 };
      const f = fixture(
        { ...before, [outboxKey]: scoped, [unassignedOutboxKey]: unassigned },
        { [width]: 72, [space]: 24 },
        'A',
        withDataLock,
      );
      const savingBackground = Promise.withResolvers<void>();
      const finishBackground = Promise.withResolvers<void>();
      const service = createSettingsModule({
        storage: {
          getValue: async () => ({ value: settings(f.local) }),
          prepareWrite: f.storage.prepareWrite,
        },
        background: {
          readStored: async () => undefined,
          save: () => {
            savingBackground.resolve();
            return finishBackground.promise;
          },
          restore: async () => {},
        },
        source: { folder: async () => ({}), selectRoot: async () => {} },
        validate: validateSettings,
        error: (value) => new LocalizedError(value),
        errorText: errorMessage,
      });

      vi.useFakeTimers();
      try {
        await f.c.initialize();
        const saving = withDataLock(() =>
          service.saveSettings({
            settings: imported,
            background: new Blob(['new']),
            replace: true,
          }),
        );
        const saved = completes
          ? expect(saving).resolves.toBeUndefined()
          : expect(saving).rejects.toThrowLocalized('Background write failed');
        await savingBackground.promise;
        const flushing = f.c.flush();
        await vi.advanceTimersByTimeAsync(0);
        const localDuringSave = await f.local.get(['settings', outboxKey, unassignedOutboxKey]);
        const writesDuringSave = f.sync.set.mock.calls.length;
        if (scope === 'B') {
          f.identity.value = scope;
          f.sync.values = { [width]: 98, [space]: 24 };
        }
        const switching = scope === 'B' ? f.c.accountChanged() : undefined;
        if (completes) finishBackground.resolve();
        else finishBackground.reject(new Error('Background write failed'));
        await Promise.all([saved, flushing, switching]);
        await f.c.flush();

        expect(writesDuringSave).toBe(0);
        expect(localDuringSave).toEqual({
          settings: before.settings,
          [outboxKey]: scoped,
          [unassignedOutboxKey]: unassigned,
        });
        if (completes) {
          expect(f.local.set).toHaveBeenCalledWith({
            settings: { value: imported },
            [outboxKey]: { scope: 'A', patch: imported },
            [unassignedOutboxKey]: null,
          });
        } else expect(f.local.values[unassignedOutboxKey]).toEqual(unassigned);
        if (scope === 'B') {
          expect(f.sync.values[width]).toBe(98);
          expect(f.sync.set).not.toHaveBeenCalled();
        } else if (completes) {
          expect(f.sync.values[width]).toBe(81);
          expect(f.local.values[outboxKey]).toBeNull();
        } else {
          expect(f.sync.values[width]).toBe(72);
          expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [space]: 12 });
        }
      } finally {
        f.c.dispose();
        vi.useRealTimers();
      }
    },
  );
  it('uploads confirmed settings when browser account Sync is disabled', async () => {
    const f = fixture(localSettings({ width: 70 }), {}, 'signed-out');
    await f.c.initialize();
    await f.confirm(true);
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(70);
  });
  it('never uploads unconfirmed local settings', async () => {
    const f = fixture(
      { ...localSettings({ width: 70, space: 12 }) },
      { [syncPrefix + 'space']: 30 },
      null,
    );
    await f.c.initialize();
    await f.c.flush();
    expect(settings(f.local)).toMatchObject({ width: 70, space: 12 });
    expect(f.sync.set).not.toHaveBeenCalled();
    expect(f.sync.get).not.toHaveBeenCalled();
    expect(f.local.values.settingsSyncState).toMatchObject({ confirm: false, scope: null });
  });
  it.each([true, false])(
    'rejects consent for a previously shown account, transfer=%s',
    async (transfer) => {
      const width = syncPrefix + 'width';
      const folder = locateFolder(tree(), 'b')!;
      const cloud = Object.fromEntries(
        Object.entries(defaults).map(([key, value]) => [syncPrefix + key, value]),
      );
      const f = fixture(localSettings({ width: 80 }), {
        ...cloud,
        [width]: 80,
        [folderKey]: folder,
      });
      await f.c.initialize();
      f.identity.value = null;
      await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
      await f.selectFolder('a');
      f.identity.value = 'A';
      await f.c.retry();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, scope: 'A' });

      f.identity.value = 'B';
      const stale = { scope: 'A', transfer, localChanges: true };
      expect(await f.c.confirmLocal(stale)).toBe(false);
      await f.c.retry();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, scope: 'B' });
      expect(await f.c.confirmLocal(stale)).toBe(false);
      expect(f.sync.set).not.toHaveBeenCalled();
      expect(f.local.values[unassignedOutboxKey]).toMatchObject({ patch: { width: 90 } });
      expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'a', scope: null });
      expect(await f.confirm(transfer)).toBe(true);
      await f.c.flush();
      expect(f.sync.values[width]).toBe(transfer ? 90 : 80);
      expect(f.sync.values[folderKey]).toEqual(transfer ? locateFolder(tree(), 'a') : folder);
    },
  );
  it('preserves the local queue if Identity fails while reading a confirmed transfer', async () => {
    const width = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [width]: 80 });
    await f.c.initialize();
    f.identity.value = null;
    await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
    f.identity.value = 'A';
    await f.c.retry();
    expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, scope: 'A' });
    f.sync.get.mockImplementationOnce(async () => {
      f.identity.value = null;
      return { [width]: 80 };
    });
    expect(await f.confirm(true)).toBe(false);
    expect(f.local.values[unassignedOutboxKey]).toMatchObject({ patch: { width: 90 } });
    expect(f.local.values[syncStateKey]).toMatchObject({ confirm: false, scope: null });
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it.each(['retry', 'flush', 'event'])(
    'uses a fresh snapshot after Identity fails during %s',
    async (entry) => {
      const width = syncPrefix + 'width';
      const f = fixture(localSettings({ width: 80 }), {
        [width]: 80,
        [folderKey]: locateFolder(tree(), 'b')!,
      });
      await f.c.initialize();
      f.identity.value = null;
      const stale = {
        [width]: { newValue: 85 },
        [folderKey]: { newValue: locateFolder(tree(), 'a')! },
      };
      if (entry === 'retry') await f.c.retry();
      if (entry === 'flush') await f.c.flush();
      await f.c.remote(stale);
      expect(settings(f.local).width).toBe(80);
      expect(f.local.values.rootFolderId).toBe('b');
      expect(f.local.values[syncStateKey]).toMatchObject({
        error: { key: 'sync.errors.saved_locally_retry' },
        confirm: false,
        scope: null,
      });
      f.identity.value = 'A';
      f.sync.values[width] = 95;
      f.sync.values[folderKey] = locateFolder(tree(), 'a');
      await f.c.remote(stale);
      expect(settings(f.local).width).toBe(95);
      expect(f.local.values.rootFolderId).toBe('a');
      expect(f.local.values[syncStateKey]).toMatchObject({ error: '', scope: 'A' });
    },
  );
  it.each(['retry', 'accountChanged'] as const)(
    'forgets the Identity recovery account before a failed cloud read during %s',
    async (action) => {
      const f = fixture();
      await f.c.initialize();
      f.identity.value = null;
      await f.c.retry();
      expect(f.local.values[syncStateKey]).toMatchObject({ scope: null, resumeScope: 'A' });
      f.identity.value = 'B';
      f.sync.get.mockRejectedValueOnce(new Error('cloud unavailable'));
      await f.c[action]();
      expect(f.local.values[syncStateKey]).toMatchObject({
        scope: null,
        resumeScope: null,
        error: { key: 'sync.errors.saved_locally_retry' },
      });
      await f.c.retry();
      expect(f.local.values[syncStateKey]).toMatchObject({ scope: 'B', resumeScope: null });
    },
  );
  it('clears the outage after an event while keeping unassigned changes for confirmation', async () => {
    const width = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 80 }), { [width]: 80 });
    await f.c.initialize();
    f.identity.value = null;
    await f.storage.setValue(localSettings({ width: 85 }).settings);
    await f.selectFolder('a');
    await f.c.flush();
    expect(f.local.values[syncStateKey]).toMatchObject({
      error: { key: 'sync.errors.saved_locally_retry' },
      scope: null,
    });

    f.identity.value = 'A';
    await f.deliver({ [width]: { newValue: 95 } });
    expect(f.local.values[syncStateKey]).toMatchObject({ error: '', scope: 'A', confirm: true });
    expect(f.local.values[unassignedOutboxKey]).toEqual({ scope: null, patch: { width: 85 } });
    expect(f.local.values[pendingRootKey]).toMatchObject({ id: 'a', scope: null });
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it.each(['A', 'B'])(
    'resumes sending a new local edit when Identity recovers into %s',
    async (scope) => {
      const width = syncPrefix + 'width';
      const space = syncPrefix + 'space';
      const f = fixture(localSettings({ width: 80, space: 20 }), { [width]: 80, [space]: 20 });
      await f.c.initialize();
      f.identity.value = null;
      await f.storage.setValue(localSettings({ width: 85, space: 20 }).settings);
      await f.c.flush();
      expect(f.sync.set).not.toHaveBeenCalled();
      expect(f.local.values[syncStateKey]).toMatchObject({ scope: null });

      f.identity.value = scope;
      f.sync.values = { [width]: 95, [space]: 20 };
      await f.storage.setValue(localSettings({ width: 85, space: 12 }).settings);
      await f.c.flush();
      expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [space]: 12 });
      expect(settings(f.local)).toMatchObject({ width: 85, space: 12 });
      expect(f.local.values[unassignedOutboxKey]).toEqual({ scope: null, patch: { width: 85 } });
      expect(f.local.values[outboxKey]).toBeNull();
      expect(f.local.values[syncStateKey]).toMatchObject({ error: '', scope, confirm: true });
    },
  );
  it('reads the affected keys again when a stale event arrives during an account switch', async () => {
    const width = syncPrefix + 'width';
    const oldFolder = locateFolder(tree(), 'b')!;
    const newFolder = locateFolder(tree(), 'a')!;
    const f = fixture(localSettings({ width: 80 }), { [width]: 80, [folderKey]: oldFolder });
    await f.c.initialize();
    f.identity.value = 'B';
    f.sync.values = { [width]: 95, [folderKey]: newFolder };
    let finish!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    f.sync.get.mockImplementationOnce(async () => {
      const snapshot = structuredClone(f.sync.values);
      await new Promise<void>((resolve) => {
        finish = resolve;
        started();
      });
      return snapshot;
    });
    const switched = f.c.accountChanged();
    await reading;
    const stale = f.c.remote({ [width]: { newValue: 84 }, [folderKey]: { newValue: oldFolder } });
    finish();
    await Promise.all([switched, stale]);
    expect(f.sync.get).toHaveBeenLastCalledWith([width, folderKey]);
    expect(settings(f.local).width).toBe(95);
    expect(f.local.values.rootFolderId).toBe('a');
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it('cancels A pending writes and applies B remote values without filling missing fields', async () => {
    const f = fixture(localSettings({ width: 70 }));
    await f.c.initialize();
    await f.edit({ width: 75 });
    f.identity.value = 'B';
    f.sync.values = { [syncPrefix + 'width']: 95 };
    await f.c.accountChanged();
    await f.c.flush();
    expect(settings(f.local).width).toBe(95);
    expect(f.sync.set).not.toHaveBeenCalled();
    expect(f.local.values[outboxKey]).toBeNull();
  });
  it('does not let a queued native bookmark event recreate an outbox after account invalidation', async () => {
    const f = fixture({ rootFolderId: 'b' });
    await f.c.initialize();
    await f.selectFolder('b');
    await f.c.flush();
    f.sync.set.mockClear();
    f.bookmarks.value[0]!.children![0]!.children![0]!.title = 'A renamed';
    const staleEvent = f.c.bookmarksChanged('a');
    f.identity.value = 'B';
    f.sync.values = {};
    const switched = f.c.accountChanged();
    await staleEvent;
    await switched;
    await f.c.flush();
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'preserves deliveries between confirmation and flush, transfer=%s',
    async (transfer) => {
      const width = syncPrefix + 'width';
      const remote = locateFolder(tree(), 'b')!;
      const f = fixture({ ...localSettings({ width: 74 }), rootFolderId: 'a' });
      await f.c.initialize();
      expect(await f.confirm(transfer)).toBe(true);
      // Intentionally omit onChanged. The write itself must read the latest values.
      Object.assign(f.sync.values, { [width]: 94, [folderKey]: remote });
      await f.c.flush();
      expect(settings(f.local).width).toBe(94);
      expect(f.sync.values[width]).toBe(94);
      expect(f.sync.values[folderKey]).toEqual(remote);
      if (transfer) expect(f.local.values.rootFolderId).toBe('b');
      expect(f.local.values[outboxKey]).toBeNull();
    },
  );
  it.each([true, false])(
    'rechecks missing fields after restoring a folder, notified=%s',
    async (notify) => {
      const f = fixture({ ...localSettings({ width: 74 }), rootFolderId: 'a' });
      const width = syncPrefix + 'width';
      await f.c.initialize();
      expect(await f.confirm(true)).toBe(true);
      f.sync.values[folderKey] = locateFolder(tree(), 'b')!;
      let event: Promise<void> | undefined;
      f.readTree.mockResolvedValueOnce(tree()).mockImplementationOnce(async () => {
        f.sync.values[width] = 94;
        if (notify) event = f.c.remote({ [width]: { newValue: 94 } });
        return tree();
      });
      await f.c.flush();
      await event;
      expect(f.local.values.rootFolderId).toBe('b');
      expect(settings(f.local).width).toBe(94);
      expect(f.sync.values[width]).toBe(94);
      for (const [patch] of f.sync.set.mock.calls) expect(patch).not.toHaveProperty([width]);
    },
  );
  it('defers a fill when a delivery arrives after the last read', async () => {
    const f = fixture(localSettings({ width: 74 }));
    const width = syncPrefix + 'width';
    await f.c.initialize();
    await f.confirm(true);
    let event: Promise<void> | undefined;
    const write = f.local.set.getMockImplementation()!;
    f.local.set.mockImplementation(async (values) => {
      await write(values);
      if ('settingsSyncLastWrite' in values && !event) {
        f.sync.values[width] = 94;
        event = f.c.remote({ [width]: { newValue: 94 } });
      }
    });
    await f.c.flush();
    await event;
    await f.c.flush();
    expect(settings(f.local).width).toBe(94);
    expect(f.sync.values[width]).toBe(94);
    expect(f.local.values[outboxKey]).toBeNull();
    for (const [patch] of f.sync.set.mock.calls) expect(patch).not.toHaveProperty([width]);
  });
  it('keeps missing-only intent on retry across restart and preserves an explicit later edit', async () => {
    const f = fixture({ ...localSettings({ width: 74, space: 14 }), rootFolderId: 'a' });
    await f.c.initialize();
    await f.confirm(true);
    await f.storage.setValue({ value: { ...settings(f.local), space: 18 } });
    f.sync.set.mockRejectedValueOnce(Error('offline'));
    await f.c.flush();
    f.c.dispose();
    const remote = locateFolder(tree(), 'b')!;
    const after = fixture(f.local.values, {
      [syncPrefix + 'width']: 94,
      [syncPrefix + 'space']: 20,
      [folderKey]: remote,
    });
    await after.c.initialize();
    expect(settings(after.local)).toMatchObject({ width: 94, space: 18 });
    expect(after.local.values.rootFolderId).toBe('b');
    await after.c.retry();
    expect(after.sync.values).toMatchObject({
      [syncPrefix + 'width']: 94,
      [syncPrefix + 'space']: 18,
      [folderKey]: remote,
    });
    expect(after.local.values[outboxKey]).toBeNull();
  });
  it('one-time confirmation reads late cloud data again and uploads only missing settings', async () => {
    const f = fixture({ ...localSettings({ width: 70, space: 12 }) });
    await f.c.initialize();
    f.sync.values[syncPrefix + 'width'] = 95;
    await f.confirm(true);
    await f.c.flush();
    expect(settings(f.local)).toMatchObject({ width: 95, space: 12 });
    expect(f.sync.values[syncPrefix + 'width']).toBe(95);
    expect(f.sync.values[syncPrefix + 'space']).toBe(12);
    expect(f.local.values.settingsSyncState).toMatchObject({ confirm: false });
  });
  it('keeps an explicit edit for the current account when the same field arrives from Sync', async () => {
    const f = fixture({ ...localSettings({ width: 70 }) });
    await f.c.initialize();
    await f.edit({ width: 75 });
    f.sync.values[syncPrefix + 'width'] = 95;
    await f.confirm(true);
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(75);
  });
  it('does not upload unconfirmed settings after a failed cloud read and restart', async () => {
    const first = fixture(localSettings({ width: 70 }));
    first.sync.get.mockRejectedValueOnce(new Error('offline'));
    await first.c.initialize();
    const restarted = fixture(structuredClone(first.local.values), {}, 'B');
    await restarted.c.initialize();
    await restarted.c.flush();
    expect(restarted.sync.set).not.toHaveBeenCalled();
    expect(restarted.local.values.settingsSyncState).toMatchObject({ confirm: true });
  });
  it('requires a successful read of the new account before acknowledging its edits', async () => {
    const key = syncPrefix + 'width';
    const f = fixture(localSettings({ width: 70 }), { [key]: 90 });
    await f.c.initialize();
    f.identity.value = 'B';
    f.sync.values = { [key]: 80 };
    f.sync.get.mockRejectedValue(new Error('unavailable'));
    await f.c.accountChanged();
    // An event alone is not a completed read of the new account.
    await f.c.remote({ [key]: { newValue: 90 } });
    await f.storage.setValue({ value: { ...settings(f.local), width: 75 } });
    await f.storage.setValue({ value: { ...settings(f.local), width: 90 } });
    await f.c.retry();
    expect(f.sync.set).not.toHaveBeenCalled();
    expect(f.local.values[outboxKey]).toEqual({ scope: 'B', patch: { width: 90 } });
    expect(f.local.values[syncStateKey]).toMatchObject({
      error: { key: 'sync.errors.saved_locally_retry' },
    });
    f.sync.get.mockResolvedValueOnce({ [key]: 80 });
    await f.c.retry();
    expect(f.sync.set).toHaveBeenCalledExactlyOnceWith({ [key]: 90 });
    expect(f.local.values[outboxKey]).toBeNull();
    expect(settings(f.local).width).toBe(90);
  });
  it.each([true, false])(
    'rejects a stale missing-settings prompt after an unassigned edit, transfer=%s',
    async (transfer) => {
      const width = syncPrefix + 'width';
      const f = fixture(localSettings(), { [width]: 98 });
      await f.c.initialize();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, localChanges: false });
      await f.local.set({ [unassignedOutboxKey]: { scope: null, patch: { width: 91 } } });
      expect(await f.c.confirmLocal({ scope: 'A', transfer, localChanges: false })).toBe(false);
      await f.c.retry();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, localChanges: true });
      expect(f.local.values[unassignedOutboxKey]).toMatchObject({ patch: { width: 91 } });
      expect(f.sync.values[width]).toBe(98);
      expect(f.sync.set).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    'applies a new Sync folder read before its change event during confirmation, transfer=%s',
    async (transfer) => {
      const width = syncPrefix + 'width';
      const f = fixture(
        {
          ...localSettings({ width: 91 }),
          rootFolderId: 'a',
          [unassignedOutboxKey]: { scope: null, patch: { width: 91 } },
        },
        { [folderKey]: locateFolder(tree(), 'a'), [width]: 98 },
      );
      await f.c.initialize();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, localChanges: true });
      const updated = locateFolder(tree(), 'b')!;
      f.sync.values[folderKey] = updated;
      expect(await f.confirm(transfer)).toBe(true);
      expect(f.local.values.rootFolderId).toBe('b');
      expect(settings(f.local).width).toBe(transfer ? 91 : 98);
      await f.deliver({ [folderKey]: { newValue: updated } });
      expect(f.local.values.rootFolderId).toBe('b');
      expect(f.sync.values[folderKey]).toEqual(updated);
    },
  );
  it.each([true, false])(
    'applies the choice for unassigned settings and folder immediately and after restart, transfer=%s',
    async (transfer) => {
      const cloud = locateFolder(tree(), 'b')!;
      const selection = locateFolder(tree(), 'a')!;
      const width = syncPrefix + 'width';
      const f = fixture(
        {
          ...localSettings({ width: 91 }),
          rootFolderId: 'a',
          [pendingRootKey]: { id: 'a', scope: null, token: 'manual' },
          [unassignedOutboxKey]: { scope: null, patch: { width: 91 } },
        },
        { [folderKey]: cloud, [width]: 98 },
        null,
      );
      await f.c.initialize();
      f.identity.value = 'A';
      await f.c.retry();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true, localChanges: true });
      expect(await f.confirm(transfer)).toBe(true);
      const root = transfer ? 'a' : 'b';
      const expectedWidth = transfer ? 91 : 98;
      expect(f.local.values.rootFolderId).toBe(root);
      expect(settings(f.local).width).toBe(expectedWidth);
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: false, localChanges: false });
      await f.c.bookmarksChanged('a');
      await f.c.retry();
      const expected = transfer ? selection : cloud;
      expect(f.local.values.rootFolderId).toBe(root);
      expect(f.sync.values[width]).toBe(expectedWidth);
      expect(f.sync.values[folderKey]).toEqual(expected);
      expect(f.local.values[pendingRootKey]).toBeNull();
      f.c.dispose();

      const restarted = fixture(f.local.values, f.sync.values);
      await restarted.c.initialize();
      expect(restarted.local.values.rootFolderId).toBe(root);
      expect(settings(restarted.local).width).toBe(expectedWidth);
      await restarted.c.bookmarksChanged('a');
      await restarted.c.retry();
      expect(restarted.sync.values[folderKey]).toEqual(expected);
      expect(restarted.sync.set).not.toHaveBeenCalled();
    },
  );
  it('keeps the local folder while the declined transfer target is unavailable', async () => {
    const cloud = locateFolder(tree(), 'b')!;
    const f = fixture(
      { rootFolderId: 'a', [pendingRootKey]: { id: 'a', scope: null, token: 'manual' } },
      { [folderKey]: cloud },
    );
    f.bookmarks.value[0]!.children![0]!.children![0]!.children = [];
    await f.c.initialize();
    expect(await f.confirm(false)).toBe(true);
    expect(f.local.values.rootFolderId).toBe('a');
    expect(f.local.values[pendingRootKey]).toBeNull();
    expect(f.local.values[syncStateKey]).toMatchObject({
      confirm: false,
      folder: { key: 'sync.folder.waiting_for_browser' },
    });
    f.bookmarks.value = tree();
    await f.c.bookmarksChanged('b');
    expect(f.local.values.rootFolderId).toBe('b');
    expect(f.sync.values[folderKey]).toEqual(cloud);
  });
  it.each([true, false])(
    'keeps a pending edit when only the folder needs confirmation, transfer=%s',
    async (transfer) => {
      const key = syncPrefix + 'width';
      const cloud = locateFolder(tree(), 'b')!;
      const remote = Object.fromEntries(
        Object.entries(defaults).map(([field, value]) => [syncPrefix + field, value]),
      );
      const f = fixture(
        {
          ...localSettings({ width: 80 }),
          rootFolderId: 'a',
          [pendingRootKey]: { id: 'a', scope: null, token: 'manual' },
        },
        { ...remote, [key]: 80, [folderKey]: cloud },
      );
      await f.c.initialize();
      expect(f.local.values[syncStateKey]).toMatchObject({ confirm: true });
      await f.edit({ width: 90 });
      f.sync.set.mockRejectedValueOnce(new Error('Quota'));
      await f.c.flush();

      await f.confirm(transfer);
      expect(settings(f.local).width).toBe(90);
      expect(f.local.values[outboxKey]).toEqual({ scope: 'A', patch: { width: 90 } });
      await f.c.retry();
      expect(f.sync.values[key]).toBe(90);
      expect(f.sync.values[folderKey]).toEqual(transfer ? locateFolder(tree(), 'a') : cloud);
      expect(f.local.values[outboxKey]).toBeNull();
      expect(f.local.values[syncStateKey]).toMatchObject({ error: '', confirm: false });
    },
  );
  it('safe-default confirmation preserves cloud values and selected folder', async () => {
    const locator = locateFolder(tree(), 'a')!;
    const f = fixture(
      { ...localSettings({ width: 70, space: 12 }) },
      { [syncPrefix + 'width']: 95, [folderKey]: locator },
    );
    await f.c.initialize();
    await f.confirm(false);
    await f.c.flush();
    expect(settings(f.local)).toMatchObject({ width: 95, space: defaults.space });
    expect(f.sync.values[folderKey]).toEqual(locator);
  });
  it('does not publish a delayed initialization from A after an observed account change', async () => {
    const f = fixture(localSettings({ width: 70 }));
    let release!: (values: Record<string, unknown>) => void;
    f.sync.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const init = f.c.initialize();
    while (!release) await Promise.resolve();
    f.identity.value = 'B';
    f.sync.values = { [syncPrefix + 'width']: 95 };
    const switched = f.c.accountChanged();
    release({ [syncPrefix + 'width']: 75 });
    await init;
    await switched;
    await f.c.flush();
    expect(settings(f.local).width).toBe(95);
    expect(f.sync.set).not.toHaveBeenCalled();
  });
});

function firefoxTree(): BookmarkNode[] {
  return [
    {
      id: 'root________',
      title: '',
      children: [
        {
          id: 'unfiled_____',
          parentId: 'root________',
          title: 'Other bookmarks',
          children: [{ id: 'workFolder01', parentId: 'unfiled_____', title: 'Work', children: [] }],
        },
      ],
    },
  ];
}
describe('native Firefox folder synchronization', () => {
  it('identifies roots without Chrome fields and uses native GUIDs', () => {
    const locator = locateFolder(firefoxTree(), 'workFolder01')!;
    expect(locator).toEqual({
      version: 1,
      anchor: { folderType: 'other', browser: 'firefox' },
      path: ['Work'],
      guid: 'workFolder01',
    });
    expect(validLocator(locator)).toBe(true);
    expect(resolveFolder(firefoxTree(), locator)).toBe('workFolder01');
    for (const id of ['menu________', 'toolbar_____', 'unfiled_____', 'mobile______']) {
      const nodes = [
        {
          id: 'root________',
          title: '',
          children: [{ id, parentId: 'root________', title: 'Localized root', children: [] }],
        },
      ];
      const root = locateFolder(nodes, id)!;
      expect(validLocator(root)).toBe(true);
      expect(resolveFolder(nodes, root)).toBe(id);
    }
  });
  it('follows the GUID after native renames and never guesses same-named folders', () => {
    const locator = locateFolder(firefoxTree(), 'workFolder01')!,
      other = firefoxTree();
    other[0]!.children![0]!.children![0]!.id = 'fakeFolder01';
    expect(resolveFolder(other, locator)).toBeNull();
    other[0]!.children![0]!.children!.push({
      id: 'workFolder01',
      parentId: 'unfiled_____',
      title: 'Renamed',
      children: [],
    });
    expect(resolveFolder(other, locator)).toBe('workFolder01');
  });
  it('rejects malformed, cross-platform and unanchored GUIDs', () => {
    const locator = locateFolder(firefoxTree(), 'workFolder01')!;
    for (const bad of [
      { ...locator, guid: 'bad' },
      { ...locator, anchor: { ...locator.anchor, syncing: true } },
      { ...locator, anchor: { folderType: 'other' } },
      { ...locator, profile: 'private' },
    ])
      expect(validLocator(bad)).toBe(false);
    expect(resolveFolder(tree(), locator)).toBeNull();
    const nodes = firefoxTree();
    nodes[0]!.children![0]!.unmodifiable = 'managed';
    expect(resolveFolder(nodes, locator)).toBeNull();
  });
  it('waits for bookmarks delivery then restores the exact folder without echoing data', async () => {
    const locator = locateFolder(firefoxTree(), 'workFolder01')!;
    const f = fixture(
      { rootFolderId: 'unfiled_____' },
      { [folderKey]: locator },
      'firefox-profile',
    );
    f.bookmarks.value = firefoxTree();
    f.bookmarks.value[0]!.children![0]!.children![0]!.id = 'fakeFolder01';
    await f.c.initialize();
    expect(f.local.values.rootFolderId).toBe('unfiled_____');
    expect(formatMessage((f.local.values.settingsSyncState as SyncState).folder)).toContain(
      'Firefox',
    );
    f.bookmarks.value = firefoxTree();
    await f.c.bookmarksChanged('workFolder01');
    await f.c.flush();
    expect(f.local.values.rootFolderId).toBe('workFolder01');
    expect(f.sync.set).not.toHaveBeenCalled();
  });
  it('uses the same confirmation and per-field writes without browser account identity', async () => {
    const f = fixture(
      { settings: { value: { ...defaults, width: 70, space: 12 } }, rootFolderId: 'workFolder01' },
      { [syncPrefix + 'width']: 95 },
      'firefox-profile',
    );
    f.bookmarks.value = firefoxTree();
    await f.c.initialize();
    expect(f.local.values.settingsSyncState).toMatchObject({ confirm: true });
    expect(f.sync.set).not.toHaveBeenCalled();
    await f.confirm(true);
    await f.c.flush();
    expect(f.sync.values[syncPrefix + 'width']).toBe(95);
    expect(f.sync.values[syncPrefix + 'space']).toBe(12);
    expect(f.sync.values[folderKey]).toEqual(locateFolder(firefoxTree(), 'workFolder01'));
    f.bookmarks.value[0]!.children![0]!.children![0]!.title = 'Renamed';
    await f.c.bookmarksChanged('workFolder01');
    await f.c.flush();
    expect(f.sync.values[folderKey]).toMatchObject({ guid: 'workFolder01', path: ['Renamed'] });
  });
});

it('applies remote weather settings without uploading them again', async () => {
  const f = fixture(localSettings());
  await f.c.initialize();
  f.sync.set.mockClear();
  await f.deliver({
    [syncPrefix + 'weatherEnabled']: { newValue: true },
    [syncPrefix + 'weatherCity']: { newValue: 'saint-petersburg' },
    [syncPrefix + 'weatherProvider']: { newValue: 'gismeteo' },
  });
  await f.c.flush();
  expect(settings(f.local)).toMatchObject({
    weatherEnabled: true,
    weatherCity: 'saint-petersburg',
    weatherProvider: 'gismeteo',
  });
  expect(f.sync.set).not.toHaveBeenCalled();
});

it('applies independent mail choices including explicit opt-out without echo', async () => {
  const f = fixture(localSettings({ mailruEnabled: true }));
  await f.c.initialize();
  f.sync.set.mockClear();
  await f.deliver({
    [syncPrefix + 'mailruEnabled']: { newValue: false },
    [syncPrefix + 'gmailEnabled']: { newValue: true },
    [syncPrefix + 'yandexMailEnabled']: { newValue: true },
  });
  await f.c.flush();
  expect(settings(f.local)).toMatchObject({
    mailruEnabled: false,
    gmailEnabled: true,
    yandexMailEnabled: true,
  });
  expect(f.sync.set).not.toHaveBeenCalled();
  await f.deliver({ [syncPrefix + 'mailruEnabled']: { newValue: null } });
  await f.c.flush();
  expect(settings(f.local).mailruEnabled).toBe(false);
});

it('retires saved mail addresses while retaining unrelated local preferences', async () => {
  const f = fixture(
    localSettings({ email: 'retired@mail.ru', mailruEnabled: true, width: 75, theme: 'dark' }),
    { [syncPrefix + 'email']: 'retired@mail.ru' },
  );
  await f.c.initialize();
  expect(settings(f.local)).toMatchObject({ mailruEnabled: true, width: 75, theme: 'dark' });
  expect(settings(f.local)).not.toHaveProperty('email');
  expect(f.sync.values).not.toHaveProperty(syncPrefix + 'email');
  expect(f.sync.set).not.toHaveBeenCalled();
});

it('applies a remotely selected language without echoing the setting', async () => {
  const f = fixture(localSettings());
  await f.c.initialize();
  f.sync.set.mockClear();
  await f.deliver({ [syncPrefix + 'language']: { newValue: 'es' } });
  await f.c.flush();
  expect(settings(f.local).language).toBe('es');
  expect(f.sync.set).not.toHaveBeenCalled();
});

it('does not reapply a stale retry snapshot after a queued local write finishes', async () => {
  const key = syncPrefix + 'language';
  const f = fixture(localSettings({ language: 'ru' }), { [key]: 'ru' }, 'firefox-profile');
  await f.c.initialize();
  f.local.values.settings = localSettings({ language: 'es' }).settings;
  await f.edit({ language: 'es' });
  let release!: (values: Record<string, unknown>) => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.sync.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
        started();
      }),
  );
  const retry = f.c.retry();
  await reading;
  const flush = f.c.flush();
  release({ [key]: 'ru' });
  await Promise.all([retry, flush]);
  expect(settings(f.local).language).toBe('es');
  expect(f.sync.values[key]).toBe('es');
});
