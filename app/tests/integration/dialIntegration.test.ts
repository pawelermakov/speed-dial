import { formatMessage } from '../helpers/i18n';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialDatabase } from '../../common/infrastructure/database';
import { createDialFixture, type DialFixture } from '../helpers/dialFixture';
import {
  backupLimits,
  parseImport,
  selectExport,
  serializeExport,
} from '../../modules/backup/adapters/json';
import { MockBookmarks } from '../helpers/bookmarksMock';
import { BookmarkAssetStore } from '../../modules/bookmarks/adapters/storage/assets';
import type { RootPort } from '../../modules/bookmarks';
import { folderTrail } from '../../modules/bookmarks/folders';
import type { SettingsEnvelope, SettingsPort } from '../../modules/settings';
import { defaults } from '../../modules/settings';
let settingsPort: SettingsPort, rootPort: RootPort;
let db: DialDatabase,
  api: MockBookmarks,
  fixture: DialFixture,
  stored: SettingsEnvelope | null,
  rootId: string | null;
beforeEach(() => {
  db = new DialDatabase('test-' + crypto.randomUUID());
  api = new MockBookmarks();
  stored = null;
  rootId = null;
  settingsPort = {
    getValue: async () => stored,
    prepareWrite: async (value) => ({
      commit: async () => {
        const previous = stored;
        stored = value;
        return async () => {
          stored = previous;
        };
      },
    }),
  };
  rootPort = {
    getValue: async () => rootId,
    setValue: async (id) => {
      rootId = id;
    },
  };
  fixture = createDialFixture(db, settingsPort, api, rootPort);
});
afterEach(async () => {
  await db.delete();
});
async function setup() {
  const node = await api.create({ parentId: 'other', title: 'Speed Dial' });
  await fixture.bookmarks.source.selectRoot(node.id);
}
const add = (url = 'https://example.com/') =>
  fixture.bookmarks.actions.add({ url, title: 'Свой заголовок' });
describe('browser bookmarks source', () => {
  it('initializes a snapshot with one settings/tree read and honors the background flag', async () => {
    await setup();
    const settingsRead = vi.spyOn(settingsPort, 'getValue');
    const treeRead = vi.spyOn(api, 'getTree');
    const backgroundRead = vi.spyOn(db.assets, 'get');
    const initial = await fixture.snapshots.initialize(false);
    expect(initial.rootId).toBe(fixture.bookmarks.source.rootId);
    expect(settingsRead).toHaveBeenCalledTimes(1);
    expect(treeRead).toHaveBeenCalledTimes(1);
    expect(backgroundRead).not.toHaveBeenCalled();
  });
  it('ignores native Firefox separators with data URLs and preserves their slots when sorting', async () => {
    await setup();
    const root = fixture.bookmarks.source.rootId!;
    const a = await add('https://a.example/');
    const separator = await api.create({ parentId: root, title: '', url: 'data:' });
    api.nodes.get(separator.id)!.type = 'separator';
    const b = await add('https://b.example/');
    expect((await fixture.snapshots.load()).tabs.map((row) => row.id)).toEqual([a, b]);
    expect((await fixture.snapshots.load()).folders.map((row) => row.id)).toEqual([root]);
    expect(await fixture.bookmarks.source.search('data:')).toEqual([]);
    expect((await fixture.backup.exportData()).entries).toHaveLength(2);
    await expect(fixture.bookmarks.source.bookmark(separator.id)).rejects.toThrowLocalized(
      'Закладка недоступна',
    );
    await expect(fixture.bookmarks.source.parent(separator.id)).rejects.toThrowLocalized('Папка');
    await fixture.bookmarks.actions.reorder([b, a], [a, b], root);
    expect((await api.getChildren(root)).map((row) => row.id)).toEqual([b, separator.id, a]);
  });
  it('an older folder read cannot reset the latest requested folder', async () => {
    await setup();
    const a = await api.create({ parentId: fixture.bookmarks.source.rootId!, title: 'A' }),
      b = await api.create({ parentId: fixture.bookmarks.source.rootId!, title: 'B' });
    const original = api.getChildren.bind(api);
    let release!: (value: Awaited<ReturnType<typeof api.getChildren>>) => void;
    vi.spyOn(api, 'getChildren').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    fixture.bookmarks.source.selectFolder(a.id);
    const old = fixture.snapshots.load(false);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    fixture.bookmarks.source.selectFolder(b.id);
    release(await original(fixture.bookmarks.source.rootId!));
    await old;
    expect(fixture.bookmarks.source.activeId).toBe(b.id);
    expect((await fixture.snapshots.load(false)).activeId).toBe(b.id);
  });
  it('does not commit a fallback root when parallel snapshot reads fail', async () => {
    await setup();
    const selected = fixture.bookmarks.source.rootId!;
    await api.removeTree(selected);
    const write = vi.spyOn(rootPort, 'setValue');
    vi.spyOn(settingsPort, 'getValue').mockRejectedValueOnce(new Error('Settings read failed'));
    await expect(fixture.snapshots.load()).rejects.toThrowLocalized('Settings read failed');
    expect(write).not.toHaveBeenCalled();
    expect(fixture.bookmarks.source.rootId).toBe(selected);
    expect(rootId).toBe(selected);
    vi.spyOn(db.assets, 'get').mockRejectedValueOnce(new Error('Wallpaper read failed'));
    await expect(fixture.snapshots.load()).rejects.toThrowLocalized('Wallpaper read failed');
    expect(write).not.toHaveBeenCalled();
    expect(fixture.bookmarks.source.rootId).toBe(selected);
    expect(rootId).toBe(selected);
    expect((await fixture.snapshots.load()).rootId).toBe('other');
    expect(rootId).toBe('other');
  });
  it('patches only current keys and does not reload background for bookmark-only reads', async () => {
    await setup();
    await fixture.preferences.patchSettings({ width: 80 });
    const peer = createDialFixture(db, settingsPort, api, rootPort);
    await peer.preferences.patchSettings({ space: 12 });
    await fixture.preferences.patchSettings({ searchProvider: 'google' });
    expect(stored?.value).toMatchObject({ width: 80, space: 12, searchProvider: 'google' });
    const get = vi.spyOn(db.assets, 'get');
    await fixture.snapshots.load(false);
    expect(get).not.toHaveBeenCalled();
    await fixture.snapshots.load();
    expect(get).toHaveBeenCalledWith('background');
    await expect(fixture.preferences.patchSettings({ width: 999 })).rejects.toThrow();
    expect(stored?.value.width).toBe(80);
  });
  it('saves the search provider without overwriting current preferences or changing the bookmark source', async () => {
    await setup();
    const source = fixture.bookmarks.source.rootId;
    const bookmark = await add();
    await fixture.preferences.saveSettings({
      settings: {
        ...defaults,
        width: 75,
        bookmarkSearch: false,
        movieSearch: true,
      },
    });
    await fixture.preferences.saveSearchProvider('imdb');
    expect((await fixture.snapshots.load()).settings).toEqual({
      ...defaults,
      width: 75,
      bookmarkSearch: false,
      movieSearch: true,
      searchProvider: 'imdb',
    });
    expect(fixture.bookmarks.source.rootId).toBe(source);
    expect((await fixture.snapshots.load()).tabs[0]?.id).toBe(bookmark);
  });
  it('enables bookmark search by default and persists an explicit opt-out', async () => {
    await setup();
    stored = { value: { ...defaults } };
    expect((await fixture.snapshots.load()).settings.bookmarkSearch).toBe(true);
    const write = vi.spyOn(settingsPort, 'prepareWrite');
    await fixture.preferences.saveSettings({
      settings: { ...defaults },
      rootId: fixture.bookmarks.source.rootId!,
    });
    expect(write).not.toHaveBeenCalled();
    await fixture.preferences.saveSettings({ settings: { ...defaults, bookmarkSearch: false } });
    expect((await fixture.snapshots.load()).settings.bookmarkSearch).toBe(false);
    await fixture.backup.reset();
    expect((await fixture.snapshots.load()).settings.bookmarkSearch).toBe(true);
  });
  it('searches titles and URLs in root and direct folders without changing active folder or bookmarks', async () => {
    await setup();
    const root = fixture.bookmarks.source.rootId!;
    const direct = await api.create({
      parentId: root,
      title: 'MATCH root',
      url: 'https://root.example/',
    });
    const a = await api.create({ parentId: root, title: 'Work' }),
      b = await api.create({ parentId: root, title: 'Personal' });
    const first = await api.create({
      parentId: a.id,
      title: 'First',
      url: 'https://example.com/MATCH',
    });
    const second = await api.create({
      parentId: b.id,
      title: 'Match second',
      url: 'https://second.example/',
    });
    const deep = await api.create({ parentId: a.id, title: 'Hidden' });
    await api.create({ parentId: deep.id, title: 'Match hidden', url: 'https://hidden.example/' });
    fixture.bookmarks.source.activeId = b.id;
    const tree = await api.getTree();
    const results = await fixture.bookmarks.source.search('  mAtCh  ');
    expect(results.map((row) => [row.id, row.parentId])).toEqual([
      [direct.id, root],
      [first.id, a.id],
      [second.id, b.id],
    ]);
    expect(fixture.bookmarks.source.activeId).toBe(b.id);
    expect(await api.getTree()).toEqual(tree);
    expect(await fixture.bookmarks.source.search('  ')).toEqual([]);
    expect(await fixture.bookmarks.source.search('missing')).toEqual([]);
  });
  it('search rereads external edits and never reuses images for an updated URL', async () => {
    await setup();
    const id = await add('https://example.com/match');
    await fixture.bookmarks.actions.cache(
      id,
      'https://example.com/match',
      'thumbnail',
      new Blob(['image'], { type: 'image/png' }),
    );
    expect((await fixture.bookmarks.source.search('match'))[0]?.thumbnail).toBeTruthy();
    await api.update(id, { url: 'https://other.example/match', title: 'Changed' });
    expect((await fixture.bookmarks.source.search('match'))[0]).toMatchObject({
      title: 'Changed',
      url: 'https://other.example/match',
      thumbnail: null,
    });
    await api.remove(id);
    expect(await fixture.bookmarks.source.search('match')).toEqual([]);
  });
  it('search reuses current snapshot images while rereading titles and changed URLs', async () => {
    await setup();
    const id = await add('https://example.com/match');
    await fixture.bookmarks.actions.cache(
      id,
      'https://example.com/match',
      'thumbnail',
      new Blob(['image'], { type: 'image/png' }),
    );
    const snapshot = await fixture.snapshots.load(false);
    const reads = vi.spyOn(db.tileAssets, 'bulkGet');
    await api.update(id, { title: 'Updated match' });
    const result = await fixture.bookmarks.source.search('match', snapshot.tabs);
    expect(result[0]?.title).toBe('Updated match');
    expect(result[0]?.thumbnail).toBe(snapshot.tabs[0]?.thumbnail);
    expect(reads).not.toHaveBeenCalled();
    await api.update(id, { url: 'https://other.example/match' });
    expect(
      (await fixture.bookmarks.source.search('match', snapshot.tabs))[0]?.thumbnail,
    ).toBeNull();
    expect(reads).toHaveBeenCalledTimes(1);
  });
  it('propagates search read failures and handles a missing source', async () => {
    expect(await fixture.bookmarks.source.search('match')).toEqual([]);
    await setup();
    vi.spyOn(api, 'getSubTree').mockRejectedValueOnce(new Error('read failed'));
    await expect(fixture.bookmarks.source.search('match')).rejects.toThrowLocalized('read failed');
  });
  it('preserves a valid saved source across updates and renames', async () => {
    await setup();
    const id = fixture.bookmarks.source.rootId!;
    await add();
    await api.update(id, { title: 'Моя папка' });
    const write = vi.spyOn(rootPort, 'setValue');
    expect((await fixture.snapshots.initialize()).rootId).toBe(id);
    expect(write).not.toHaveBeenCalled();
  });
  it('never mutates bookmarks or unrelated preferences when changing source A→B→A', async () => {
    await setup();
    const a = fixture.bookmarks.source.rootId!;
    const id = await add();
    await fixture.bookmarks.actions.cache(
      id,
      'https://example.com/',
      'thumbnail',
      new Blob(['image'], { type: 'image/png' }),
    );
    const b = await api.create({ parentId: 'other', title: 'B' });
    const tree = await api.getTree();
    const mutations = ['create', 'update', 'move', 'remove', 'removeTree'].map((name) =>
      vi.spyOn(api, name as 'create'),
    );
    const preferences = vi.spyOn(settingsPort, 'prepareWrite');
    for (const source of [b.id, a])
      await fixture.preferences.saveSettings({ settings: { ...defaults }, rootId: source });
    expect((await fixture.snapshots.load()).tabs[0]?.thumbnail).toBeTruthy();
    expect(await api.getTree()).toEqual(tree);
    mutations.forEach((spy) => expect(spy).not.toHaveBeenCalled());
    expect(preferences).not.toHaveBeenCalled();
  });
  it('creates no folder during first initialization', async () => {
    const mutations = ['create', 'update', 'move', 'remove', 'removeTree'].map((name) =>
      vi.spyOn(api, name as 'create'),
    );
    expect((await fixture.snapshots.initialize()).rootId).toBe('other');
    expect(rootId).toBe('other');
    mutations.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });
  it('does not choose an arbitrary Other source when the tree is ambiguous', async () => {
    api.nodes.set('second-other', {
      id: 'second-other',
      parentId: 'root',
      title: 'Other',
      folderType: 'other',
      syncing: true,
    });
    expect((await fixture.snapshots.initialize()).rootId).toBeNull();
    expect(rootId).toBeNull();
  });
  it('falls back after a selected folder becomes managed, with a clear notice', async () => {
    await setup();
    const root = fixture.bookmarks.source.rootId!;
    api.nodes.get(root)!.unmodifiable = 'managed';
    const result = await fixture.snapshots.load();
    expect(result.rootId).toBe('other');
    expect(formatMessage(result.rootNotice)).toContain('недоступна');
    expect((await api.get(root))[0]).toBeTruthy();
  });
  it('keeps the recovery notice until a view consumes it, including another tab adoption', async () => {
    await setup();
    const old = fixture.bookmarks.source.rootId!;
    await api.removeTree(old);
    await fixture.bookmarks.source.adoptRoot('other');
    expect(formatMessage((await fixture.snapshots.load()).rootNotice)).toContain('недоступна');
    expect(formatMessage((await fixture.snapshots.load()).rootNotice)).toContain('Другие закладки');
    fixture.bookmarks.source.clearSourceNotice();
    expect((await fixture.snapshots.load()).rootNotice).toBeUndefined();
  });
  it('rolls back visual settings and background if persisting the new source fails', async () => {
    await setup();
    const initial = fixture.bookmarks.source.rootId;
    const oldBackground = new Blob(['old']);
    await db.assets.put({ key: 'background', blob: oldBackground });
    vi.spyOn(rootPort, 'setValue').mockRejectedValueOnce(new Error('Storage failure'));
    await expect(
      fixture.preferences.saveSettings({
        settings: { ...defaults, width: 50 },
        background: new Blob(['new']),
        rootId: 'other',
      }),
    ).rejects.toThrowLocalized('Storage failure');
    expect(rootId).toBe(initial);
    expect(fixture.bookmarks.source.rootId).toBe(initial);
    expect(await settingsPort.getValue()).toBeNull();
    expect((await fixture.snapshots.load(false)).settings).toEqual(defaults);
    expect(await (await db.assets.get('background'))?.blob?.text()).toBe('old');
  });
  it('does not switch roots when settings or tree access fails', async () => {
    await setup();
    const initial = fixture.bookmarks.source.rootId;
    await db.assets.put({ key: 'background', blob: new Blob(['old']) });
    const write = vi.spyOn(rootPort, 'setValue');
    vi.spyOn(settingsPort, 'prepareWrite').mockResolvedValueOnce({
      commit: async () => {
        throw new Error('Settings failure');
      },
    });
    await expect(
      fixture.preferences.saveSettings({
        settings: { ...defaults, width: 50 },
        background: new Blob(['new']),
        rootId: 'other',
      }),
    ).rejects.toThrowLocalized('Settings failure');
    expect(write).not.toHaveBeenCalled();
    expect(rootId).toBe(initial);
    expect(await (await db.assets.get('background'))?.blob?.text()).toBe('old');
    vi.spyOn(api, 'getTree').mockRejectedValueOnce(new Error('Permission denied'));
    await expect(
      fixture.preferences.saveSettings({ settings: { ...defaults }, rootId: 'other' }),
    ).rejects.toThrowLocalized('Permission denied');
    expect(rootId).toBe(initial);
  });
  it('allows child CRUD in system folders while protecting the system folder itself', async () => {
    await fixture.snapshots.initialize();
    const id = await add();
    await fixture.bookmarks.actions.createFolder('A');
    const folder = (await api.getChildren('other')).find((row) => !row.url)!;
    await fixture.bookmarks.actions.edit({
      id,
      url: 'https://example.com/',
      title: 'Moved',
      parentId: folder.id,
    });
    const { actions, source } = fixture.bookmarks;
    await actions.renameFolder(folder, 'B');
    const system = await source.folder('other');
    await expect(actions.removeFolder(system)).rejects.toThrow();
    await expect(actions.renameFolder(system, 'Wrong')).rejects.toThrow();
    await actions.removeFolder(await actions.folderForRemoval(folder.id));
    expect(await api.getChildren('other')).toEqual([]);
  });
  it.each(['title', 'url', 'parent'])(
    'requires a fresh deletion confirmation after a bookmark changes its %s',
    async (change) => {
      await setup();
      const { source, actions } = fixture.bookmarks;
      const id = await add();
      const expected = await source.bookmark(id);
      if (change === 'parent') {
        const folder = await api.create({ parentId: source.rootId!, title: 'Destination' });
        await api.move(id, { parentId: folder.id });
      } else {
        await api.update(id, change === 'title' ? { title: '' } : { url: 'https://new.example/' });
      }
      const remove = vi.spyOn(api, 'remove');
      await expect(actions.remove(expected)).rejects.toThrowLocalized('другом окне');
      expect(remove).not.toHaveBeenCalled();
      await actions.remove(await source.bookmark(id));
      expect(remove).toHaveBeenCalledExactlyOnceWith(id);
    },
  );
  it('does not revert an external folder rename on submission of the untouched form', async () => {
    await setup();
    const { source, actions } = fixture.bookmarks;
    const before = await api.create({ parentId: source.rootId!, title: 'Original' });
    const after = await api.update(before.id, { title: 'Changed elsewhere' });
    const update = vi.spyOn(api, 'update');
    await expect(actions.renameFolder(before, before.title)).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    expect(await source.node(before.id)).toEqual(after);
    await actions.renameFolder(after, 'New');
    expect(update).toHaveBeenCalledExactlyOnceWith(before.id, { title: 'New' });
  });
  it('compares the whole folder being deleted, ignoring changes to unrelated siblings', async () => {
    await setup();
    const { source, actions } = fixture.bookmarks;
    const sibling = await api.create({ parentId: source.rootId!, title: 'Other' });
    const folder = await api.create({ parentId: source.rootId!, title: 'Target' });
    const nested = await api.create({ parentId: folder.id, title: 'Hidden' });
    const before = await actions.folderForRemoval(folder.id);
    const mark = await api.create({
      parentId: nested.id,
      title: 'New',
      url: 'https://new.example/',
    });
    const removeTree = vi.spyOn(api, 'removeTree');
    await expect(actions.removeFolder(before)).rejects.toThrow();
    const afterAdd = await actions.folderForRemoval(folder.id);
    await api.update(mark.id, { url: 'https://changed.example/' });
    await expect(actions.removeFolder(afterAdd)).rejects.toThrow();
    const afterEdit = await actions.folderForRemoval(folder.id);
    await api.update(folder.id, { title: 'Renamed' });
    await expect(actions.removeFolder(afterEdit)).rejects.toThrow();
    expect(removeTree).not.toHaveBeenCalled();
    expect((await source.node(mark.id)).url).toBe('https://changed.example/');
    const fresh = await actions.folderForRemoval(folder.id);
    await api.move(sibling.id, { index: 1 });
    await actions.removeFolder(fresh);
    expect((await api.getChildren(source.rootId!)).map((row) => row.id)).toEqual([sibling.id]);
  });
  it('keeps the current folder when saving visual preferences for the same source', async () => {
    await setup();
    await fixture.bookmarks.actions.createFolder('A');
    fixture.bookmarks.source.activeId = (
      await api.getChildren(fixture.bookmarks.source.rootId!)
    )[0]!.id;
    const active = fixture.bookmarks.source.activeId;
    await fixture.preferences.saveSettings({
      settings: { ...defaults, width: 75 },
      rootId: fixture.bookmarks.source.rootId!,
    });
    expect(fixture.bookmarks.source.activeId).toBe(active);
  });
  it('unavailable or corrupt image cache never hides browser bookmarks', async () => {
    await setup();
    const id = await add();
    await db.tileAssets.put({
      bookmarkId: id,
      url: 'https://example.com/',
      thumbnail: new Blob(['<svg/>'], { type: 'image/svg+xml' }),
    });
    expect((await fixture.snapshots.load()).tabs[0]?.thumbnail).toBeNull();
    vi.spyOn(db.tileAssets, 'get').mockRejectedValue(new Error('IDB unavailable'));
    expect((await fixture.snapshots.load()).tabs[0]?.id).toBe(id);
  });
  it('uses Other without creating or searching for Speed Dial', async () => {
    expect((await fixture.snapshots.initialize()).rootId).toBe('other');
    expect(await api.getChildren('other')).toEqual([]);
  });
  it('uses Other for a stale saved ID without adopting a same-named folder', async () => {
    await api.create({ parentId: 'other', title: 'Speed Dial' });
    rootId = 'stale';
    expect((await fixture.snapshots.initialize()).rootId).toBe('other');
  });
  it('does not merge duplicate names or local/account branches', async () => {
    await api.create({ parentId: 'other', title: 'Speed Dial' });
    await api.create({ parentId: 'other', title: 'Speed Dial' });
    expect((await fixture.snapshots.initialize()).rootId).toBe('other');
  });
  it('distinguishes account/local branches without relying on fixed IDs', async () => {
    const local = await api.create({ parentId: 'root', title: 'Local' });
    Object.assign(api.nodes.get(local.id)!, { folderType: 'other', syncing: false });
    await api.create({ parentId: 'other', title: 'Speed Dial' });
    await api.create({ parentId: local.id, title: 'Speed Dial' });
    const choices = await fixture.bookmarks.source.choices();
    expect(choices.find((node) => node.id === 'other')?.path).toContain('аккаунт');
    expect(choices.find((node) => node.id === local.id)?.path).toContain('локально');
    expect((await fixture.snapshots.initialize()).rootId).toBe('other');
  });
  it('protects technical, standard and managed folders', async () => {
    await expect(fixture.bookmarks.source.selectRoot('root')).rejects.toThrow();
    await expect(fixture.bookmarks.source.selectRoot('other')).resolves.toBeUndefined();
    const managed = await api.create({ parentId: 'other', title: 'Managed' });
    api.nodes.get(managed.id)!.unmodifiable = 'managed';
    const nested = await api.create({ parentId: managed.id, title: 'Nested' });
    await expect(fixture.bookmarks.source.selectRoot(nested.id)).rejects.toThrow();
  });
  it('rejects unavailable API instead of presenting an empty source', async () => {
    vi.spyOn(api, 'getTree').mockRejectedValue(new Error('Permission denied'));
    await expect(fixture.snapshots.initialize()).rejects.toThrowLocalized('Permission');
  });
  it('shows direct bookmarks without folders and with empty cache', async () => {
    await setup();
    const id = await add();
    await db.tileAssets.clear();
    const state = await fixture.snapshots.load();
    expect(state.folders).toEqual([
      { id: fixture.bookmarks.source.rootId, title: 'Speed Dial', index: -1, virtual: true },
    ]);
    expect(state.tabs[0]).toMatchObject({ id, thumbnail: null, favicon: null });
  });
  it('handles mixed, only-folder, empty and deep structures', async () => {
    await setup();
    expect((await fixture.snapshots.load()).tabs).toEqual([]);
    const direct = await add();
    await fixture.bookmarks.actions.createFolder('Главная');
    const folder = (await api.getChildren(fixture.bookmarks.source.rootId!)).find(
      (node) => !node.url,
    )!;
    const deep = await api.create({ parentId: folder.id, title: 'Deep' });
    await api.create({ parentId: deep.id, title: 'Hidden', url: 'https://hidden.example' });
    const state = await fixture.snapshots.load();
    expect(state.folders.map((node) => node.title)).toEqual(['Speed Dial', 'Главная']);
    expect(state.activeId).toBe(folder.id);
    fixture.bookmarks.source.selectFolder(fixture.bookmarks.source.rootId!);
    expect((await fixture.snapshots.load()).tabs.map((node) => node.id)).toEqual([direct]);
    fixture.bookmarks.source.activeId = folder.id;
    expect((await fixture.snapshots.load()).tabs).toEqual([]);
    await api.remove(direct);
    expect((await fixture.snapshots.load()).folders.length).toBe(2);
    expect((await api.getChildren(deep.id)).length).toBe(1);
  });
  it('CRUD, moves, cache and reset preserve browser source and custom titles', async () => {
    await setup();
    const id = await add();
    const image = new Blob(['image'], { type: 'image/png' });
    await fixture.bookmarks.actions.cache(id, 'https://example.com/', 'thumbnail', image);
    await fixture.bookmarks.actions.edit({ id, url: 'https://example.com/', title: 'Edited' });
    expect((await fixture.snapshots.load()).tabs[0]?.thumbnail).toBeTruthy();
    await fixture.bookmarks.actions.createFolder('Work');
    const folder = (await api.getChildren(fixture.bookmarks.source.rootId!)).find(
      (node) => !node.url,
    )!;
    await fixture.bookmarks.actions.edit({
      id,
      url: 'https://example.com/',
      title: 'Edited',
      parentId: folder.id,
    });
    fixture.bookmarks.source.activeId = folder.id;
    expect((await fixture.snapshots.load()).tabs[0]?.title).toBe('Edited');
    expect((await fixture.snapshots.load()).tabs[0]?.thumbnail).toBeTruthy();
    await fixture.backup.reset();
    expect((await fixture.snapshots.load()).tabs[0]?.id).toBe(id);
    expect((await fixture.snapshots.load()).settings).toEqual(defaults);
    await fixture.bookmarks.actions.remove(await fixture.bookmarks.source.bookmark(id));
    expect((await fixture.snapshots.load()).tabs).toEqual([]);
  });
  it('ignores stale assets on URL change, keeps them on external move/title change', async () => {
    await setup();
    const id = await add();
    const image = new Blob(['image'], { type: 'image/png' });
    await fixture.bookmarks.actions.cache(id, 'https://example.com/', 'favicon', image);
    await api.update(id, { title: 'External' });
    expect((await fixture.snapshots.load()).tabs[0]?.favicon).toBeTruthy();
    await api.move(id, { parentId: 'other' });
    expect((await fixture.snapshots.load()).tabs).toEqual([]);
    expect(await db.tileAssets.get([id, 'https://example.com/'])).toBeTruthy();
    await expect(
      fixture.bookmarks.actions.edit({ id, url: 'https://bad.example/', title: 'Wrong' }),
    ).rejects.toThrow();
    await api.move(id, { parentId: fixture.bookmarks.source.rootId! });
    await api.update(id, { url: 'https://new.example/' });
    expect((await fixture.snapshots.load()).tabs[0]?.favicon).toBeNull();
    await expect(
      fixture.bookmarks.actions.cache(id, 'https://example.com/', 'thumbnail', image),
    ).rejects.toThrow();
    await api.remove(id);
    await expect(
      fixture.bookmarks.actions.cache(id, 'https://new.example/', 'thumbnail', image),
    ).rejects.toThrow();
  });
  it('independent image updates never overwrite other resources', async () => {
    await setup();
    const id = await add();
    const image = new Blob(['a'], { type: 'image/png' });
    await Promise.all([
      fixture.bookmarks.actions.cache(id, 'https://example.com/', 'thumbnail', image),
      fixture.bookmarks.actions.cache(id, 'https://example.com/', 'favicon', image),
    ]);
    expect((await fixture.snapshots.load()).tabs[0]).toMatchObject({
      thumbnail: expect.any(Blob),
      favicon: expect.any(Blob),
      title: 'Свой заголовок',
    });
    await expect(
      fixture.bookmarks.actions.cache(
        id,
        'https://example.com/',
        'favicon',
        new Blob(['<svg/>'], { type: 'image/svg+xml' }),
      ),
    ).rejects.toThrow();
  });
  it.each(['bookmark', 'folder'])(
    'uses one native move for a long %s drag in either direction',
    async (kind) => {
      await setup();
      const parentId = fixture.bookmarks.source.rootId!;
      const ids: string[] = [];
      for (let i = 0; i < 60; i++) {
        const row = await api.create({
          parentId,
          title: String(i),
          ...(kind === 'bookmark' ? { url: 'https://example.com/' + i } : {}),
        });
        ids.push(row.id);
      }
      const actions = fixture.bookmarks.actions;
      const reorder = (next: string[], before: string[]) =>
        kind === 'folder' ? actions.reorderFolders(next, before) : actions.reorder(next, before);
      const order = async () => (await api.getChildren(parentId)).map((row) => row.id);
      const move = vi.spyOn(api, 'move');
      const forward = [...ids.slice(1), ids[0]!];
      await reorder(forward, ids);
      expect(move).toHaveBeenCalledExactlyOnceWith(ids[0], { parentId, index: 59 });
      expect(await order()).toEqual(forward);
      move.mockClear();
      await reorder(ids, forward);
      expect(move).toHaveBeenCalledExactlyOnceWith(ids[0], { parentId, index: 0 });
      move.mockClear().mockRejectedValueOnce(new Error('Move refused'));
      await expect(reorder(forward, ids)).rejects.toThrow('Move refused');
      expect(move).toHaveBeenCalledTimes(1);
      expect(await order()).toEqual(ids);
    },
  );
  it('reorders beginning/middle/end and rejects changed lists; failure leaves actual order', async () => {
    await setup();
    const ids = [await add(), await add('https://b.example'), await add('https://c.example')];
    await fixture.bookmarks.actions.reorder([ids[2]!, ids[0]!, ids[1]!]);
    expect((await fixture.snapshots.load()).tabs.map((node) => node.id)).toEqual([
      ids[2],
      ids[0],
      ids[1],
    ]);
    await fixture.bookmarks.actions.reorder(ids);
    expect((await fixture.snapshots.load()).tabs.map((node) => node.id)).toEqual(ids);
    await expect(fixture.bookmarks.actions.reorder([ids[0]!, ids[0]!])).rejects.toThrow();
    vi.spyOn(api, 'move').mockRejectedValueOnce(new Error('move failed'));
    await expect(fixture.bookmarks.actions.reorder(ids.slice().reverse())).rejects.toThrow();
    expect((await fixture.snapshots.load()).tabs.length).toBe(3);
  });
  it('keeps a named virtual root for empty trees, disambiguates only equal names and follows external renames', async () => {
    await setup();
    expect((await fixture.snapshots.load()).folders).toEqual([
      { id: fixture.bookmarks.source.rootId, title: 'Speed Dial', index: -1, virtual: true },
    ]);
    await fixture.bookmarks.actions.createFolder('Speed Dial');
    const selected = fixture.bookmarks.source.activeId;
    await fixture.bookmarks.actions.createFolder('Главная');
    expect((await fixture.snapshots.load()).folders.map((row) => row.title)).toEqual([
      'Speed Dial',
      'Speed Dial (папка)',
      'Главная',
    ]);
    await api.update(fixture.bookmarks.source.rootId!, { title: 'Работа' });
    expect((await fixture.snapshots.load()).folders.map((row) => row.title)).toEqual([
      'Работа',
      'Speed Dial',
      'Главная',
    ]);
    fixture.bookmarks.source.selectFolder(selected!);
    await api.removeTree(selected!);
    expect((await fixture.snapshots.load()).activeId).toBe(fixture.bookmarks.source.rootId);
  });
  it('distinguishes unnamed and duplicate folder buttons without changing native titles', async () => {
    await setup();
    const parentId = fixture.bookmarks.source.rootId!;
    const titles = [
      '',
      '   ',
      'Без названия',
      'Work',
      '  Work  ',
      'Work (2)',
      ' Speed  Dial ',
      'Speed Dial (папка)',
    ];
    for (const title of titles) await api.create({ parentId, title });
    const snapshot = await fixture.snapshots.load();
    expect(snapshot.folders.map((row) => row.title)).toEqual([
      'Speed Dial',
      'Без названия',
      'Без названия (2)',
      'Без названия (3)',
      'Work',
      'Work (3)',
      'Work (2)',
      'Speed Dial (папка)',
      'Speed Dial (папка) (2)',
    ]);
    expect((await api.getChildren(parentId)).map((node) => node.title)).toEqual(titles);
    await api.update(parentId, { title: 'Work (3)' });
    const labels = (await fixture.snapshots.load()).folders.map((row) => row.title);
    expect(labels[0]).toBe('Work (3)');
    expect(labels).toContain('Work (4)');
    expect(new Set(labels).size).toBe(labels.length);
  });
  it('preserves folder slots during bookmark sorting and bookmark slots during folder sorting', async () => {
    await setup();
    const a = await add();
    await fixture.bookmarks.actions.createFolder('Folder');
    const folder = fixture.bookmarks.source.activeId!;
    fixture.bookmarks.source.selectFolder(fixture.bookmarks.source.rootId!);
    const b = await add('https://b.example'),
      c = await add('https://c.example');
    await fixture.bookmarks.actions.reorder([c, b, a], [a, b, c]);
    expect((await api.getChildren(fixture.bookmarks.source.rootId!)).map((row) => row.id)).toEqual([
      c,
      folder,
      b,
      a,
    ]);
    await fixture.bookmarks.actions.createFolder('Second');
    const second = fixture.bookmarks.source.activeId!;
    const calls = vi.spyOn(api, 'move');
    await fixture.bookmarks.actions.reorderFolders([second, folder], [folder, second]);
    expect((await api.getChildren(fixture.bookmarks.source.rootId!)).map((row) => row.id)).toEqual([
      c,
      second,
      b,
      a,
      folder,
    ]);
    expect(calls.mock.calls.every(([id]) => id === folder || id === second)).toBe(true);
    calls.mockClear();
    await fixture.bookmarks.actions.reorderFolders([second, folder], [second, folder]);
    expect(calls).not.toHaveBeenCalled();
    await expect(
      fixture.bookmarks.actions.reorderFolders([folder, second], [folder, second]),
    ).rejects.toThrowLocalized('Список изменился');
    expect(calls).not.toHaveBeenCalled();
  });
  it('stops a partially completed reorder on API failure and rejects stale folder context', async () => {
    await setup();
    const ids = [await add(), await add('https://b.example'), await add('https://c.example')];
    const move = api.move.bind(api);
    let count = 0;
    vi.spyOn(api, 'move').mockImplementation(async (id, destination) => {
      if (++count === 2) throw Error('partial');
      return move(id, destination);
    });
    await expect(
      fixture.bookmarks.actions.reorder(ids.slice().reverse(), ids),
    ).rejects.toThrowLocalized('partial');
    expect((await fixture.snapshots.load()).tabs.map((row) => row.id)).toEqual([
      ids[2],
      ids[0],
      ids[1],
    ]);
    const parent = fixture.bookmarks.source.activeId;
    await fixture.bookmarks.actions.createFolder('Changed');
    await expect(fixture.bookmarks.actions.reorder(ids, ids, parent)).rejects.toThrowLocalized(
      'Папка изменилась',
    );
  });
  it('accounts for Chromium destination indices before removing a sibling', async () => {
    await setup();
    const a = await add();
    await fixture.bookmarks.actions.createFolder('Folder');
    const folder = fixture.bookmarks.source.activeId!;
    fixture.bookmarks.source.selectFolder(fixture.bookmarks.source.rootId!);
    const b = await add('https://b.example'),
      c = await add('https://c.example');
    const move = api.move.bind(api);
    vi.spyOn(api, 'move').mockImplementation(async (id, destination) => {
      const before = (await api.get(id))[0]!;
      return move(id, {
        ...destination,
        index:
          destination.index! -
          Number(before.parentId === destination.parentId && before.index! < destination.index!),
      });
    });
    vi.stubEnv('BROWSER', 'chrome');
    try {
      await fixture.bookmarks.actions.reorder([c, b, a], [a, b, c]);
      expect(
        (await api.getChildren(fixture.bookmarks.source.rootId!)).map((row) => row.id),
      ).toEqual([c, folder, b, a]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('folder lifecycle and external removal choose a valid fallback', async () => {
    await setup();
    await add();
    await fixture.bookmarks.actions.createFolder('A');
    await fixture.bookmarks.actions.createFolder('B');
    const [a, b] = (await api.getChildren(fixture.bookmarks.source.rootId!)).filter(
      (node) => !node.url,
    );
    await fixture.bookmarks.actions.renameFolder(a!, 'New');
    await fixture.bookmarks.actions.moveFolder(b!.id, a!.id);
    expect((await fixture.snapshots.load()).folders.map((node) => node.title)).toEqual([
      'Speed Dial',
      'B',
      'New',
    ]);
    fixture.bookmarks.source.activeId = a!.id;
    await api.move(a!.id, { parentId: 'other' });
    expect((await fixture.snapshots.load()).activeId).toBe(fixture.bookmarks.source.rootId);
    const { actions, source } = fixture.bookmarks;
    await actions.removeFolder(await actions.folderForRemoval(b!.id));
    await expect(actions.removeFolder(await source.rootNode())).rejects.toThrow();
    await api.removeTree(fixture.bookmarks.source.rootId!);
    expect((await fixture.snapshots.load()).rootId).toBe('other');
    expect((await api.getChildren('other')).length).toBe(1);
  });
  it('switching roots does not copy/delete data', async () => {
    await setup();
    const id = await add();
    const other = await api.create({ parentId: 'other', title: 'Second' });
    await fixture.bookmarks.source.selectRoot(other.id);
    expect((await fixture.snapshots.load()).tabs).toEqual([]);
    expect((await api.get(id))[0]?.url).toBe('https://example.com/');
  });
  it('export/import reuses existing records and reports partial errors', async () => {
    await setup();
    await add();
    await fixture.bookmarks.actions.createFolder('Empty');
    const data = await fixture.backup.exportData();
    expect(data.entries).toEqual([
      { title: 'Свой заголовок', url: 'https://example.com/' },
      { title: 'Empty', children: [] },
    ]);
    const outside = await api.create({
      parentId: 'other',
      title: 'Outside',
      url: 'https://outside.example',
    });
    await fixture.backup.importData(data, fixture.bookmarks.source.rootId!);
    expect((await api.getChildren(fixture.bookmarks.source.rootId!)).length).toBe(2);
    expect((await api.get(outside.id))[0]?.title).toBe('Outside');
    data.entries = [
      { title: 'New', url: 'https://new.example/' },
      { title: 'Fail', children: [] },
    ];
    const original = api.create.bind(api);
    vi.spyOn(api, 'create')
      .mockImplementationOnce(original)
      .mockRejectedValueOnce(new Error('failed'));
    expect(await fixture.backup.importData(data, fixture.bookmarks.source.rootId!)).toMatchObject({
      bookmarks: 1,
      folders: 0,
      error: { key: 'backup.import.errors.interrupted' },
    });
  });
  it('does not expose mass clear and preserves hidden descendants when selecting sources', async () => {
    await setup();
    const id = await add();
    await fixture.bookmarks.actions.createFolder('A');
    const a = (await api.getChildren(fixture.bookmarks.source.rootId!)).find((node) => !node.url)!;
    const deep = await api.create({ parentId: a.id, title: 'Deep' });
    const before = await api.getTree();
    await fixture.bookmarks.source.selectRoot('other');
    expect('clear' in fixture.bookmarks.actions).toBe(false);
    expect(await api.getTree()).toEqual(before);
    expect((await api.get(id))[0]).toBeTruthy();
    expect((await api.get(deep.id))[0]).toBeTruthy();
  });
});

describe('full backup resources and explicit destination', () => {
  it.each(['Draft', ''])(
    'preserves automatic naming if the bookmark itself moves during edit %j',
    async (title) => {
      await setup();
      const parentId = fixture.bookmarks.source.rootId!;
      const work = await api.create({ parentId, title: 'Work' });
      const other = await api.create({ parentId, title: 'Private' });
      const url = 'https://auto.invalid/';
      const { actions, source } = fixture.bookmarks;
      const id = await actions.add({ url, title: '', parentId });
      const ticket = await actions.autoNameTicket(id);
      const parent = source.parent.bind(source);
      vi.spyOn(source, 'parent').mockImplementation(async (key) => {
        const snapshot = await parent(key);
        if (key === work.id && api.nodes.get(id)?.parentId === parentId)
          await api.move(id, { parentId: other.id });
        return snapshot;
      });
      await expect(
        actions.edit({
          id,
          title,
          url: title ? url : 'https://different.invalid/',
          parentId: work.id,
          expectedParent: work,
        }),
      ).rejects.toThrowLocalized('другом окне');
      expect(await source.node(id)).toMatchObject({
        url,
        title: 'auto.invalid',
        parentId: other.id,
      });
      expect(await actions.autoNameTicket(id)).toEqual(ticket);
      expect((await fixture.backup.exportData()).entries).toContainEqual({
        title: 'Private',
        children: [{ url, title: 'auto.invalid', autoName: true }],
      });
      await actions.applyCapturedTitle(id, url, 'Captured name', ticket);
      expect((await source.node(id)).title).toBe('Captured name');
    },
  );
  it.each(['Draft', ''])(
    'keeps automatic naming when a late destination check rejects %j',
    async (title) => {
      await setup();
      const parentId = fixture.bookmarks.source.rootId!;
      const target = await api.create({ parentId, title: 'Work' });
      const url = 'https://auto.invalid/';
      const { actions, source } = fixture.bookmarks;
      const id = await actions.add({ title: '', url, parentId });
      const ticket = await actions.autoNameTicket(id);
      const parent = source.parent.bind(source);
      vi.spyOn(source, 'parent').mockImplementation(async (key) => {
        const snapshot = await parent(key);
        if (key === target.id && snapshot.title === 'Work')
          await api.update(target.id, { title: 'Archive' });
        return snapshot;
      });
      await expect(
        actions.edit({
          id,
          title,
          url: title ? url : 'https://different.invalid/',
          parentId: target.id,
          expectedParent: target,
        }),
      ).rejects.toThrowLocalized('Папка изменилась');
      expect(await source.node(id)).toMatchObject({ title: 'auto.invalid', url, parentId });
      expect(await actions.autoNameTicket(id)).toEqual(ticket);
      expect((await fixture.backup.exportData()).entries).toContainEqual({
        title: 'auto.invalid',
        url,
        autoName: true,
      });
      await actions.applyCapturedTitle(id, url, 'Captured name', ticket);
      expect((await source.node(id)).title).toBe('Captured name');
    },
  );
  it.each([false, true])(
    'checks the nested folder before another write (image=%s)',
    async (image) => {
      await setup();
      const target = fixture.bookmarks.source.rootId!;
      const folder = await api.create({ parentId: target, title: 'Work' });
      const preview = await fixture.bookmarks.source.choices();
      const create = api.create.bind(api);
      vi.spyOn(api, 'create').mockImplementationOnce(async (input) => {
        const item = await create(input);
        await api.update(folder.id, { title: 'Renamed' });
        return item;
      });
      const children = ['One', 'Two'].map((title) => ({
        title,
        url: 'https://import.invalid/',
        ...(image ? { thumbnail: new Blob(['test'], { type: 'image/png' }) } : {}),
      }));
      const restore = () =>
        fixture.backup.importData(
          { entries: [{ title: 'Work', children }] },
          target,
          undefined,
          undefined,
          undefined,
          preview,
        );
      expect(await restore()).toMatchObject({
        bookmarks: 1,
        images: 0,
        error: { key: 'backup.import.errors.interrupted' },
      });
      expect((await api.getChildren(folder.id)).map((n) => n.title)).toEqual(['One']);
      expect(await db.tileAssets.count()).toBe(0);
      await api.update(folder.id, { title: 'Work' });
      expect(await restore()).toMatchObject({ bookmarks: 1, images: image ? 2 : 0 });
      expect((await api.getChildren(folder.id)).map((n) => n.title)).toEqual(['One', 'Two']);
    },
  );
  it.each(['move', 'rename'])(
    'keeps automatic naming across an interrupted image import and retry after a %s',
    async (mode) => {
      await setup();
      const { source, actions } = fixture.bookmarks;
      const target = source.rootId!;
      const folder = await api.create({ parentId: target, title: 'Work' });
      const preview = await source.choices();
      const url = 'https://auto.invalid/';
      const favicon = new Blob(['icon'], { type: 'image/png' });
      const automatic = { title: 'auto.invalid', url, autoName: true as const, favicon };
      const manual = await api.create({
        parentId: folder.id,
        title: 'manual.invalid',
        url: 'https://manual.invalid/',
      });
      const restore = () =>
        fixture.backup.importData(
          {
            entries: [
              {
                title: 'Work',
                children: [automatic, { title: manual.title, url: manual.url!, autoName: true }],
              },
            ],
          },
          target,
          undefined,
          undefined,
          undefined,
          preview,
        );
      const put = BookmarkAssetStore.prototype.put;
      const hook = vi
        .spyOn(BookmarkAssetStore.prototype, 'put')
        .mockImplementationOnce(async function (this: BookmarkAssetStore, ...args) {
          if (mode === 'move') await api.move(folder.id, { parentId: 'other' });
          else await api.update(folder.id, { title: 'Archive' });
          return put.call(this, ...args);
        });
      try {
        expect(await restore()).toMatchObject({
          bookmarks: 1,
          images: 0,
          error: { key: 'backup.import.errors.interrupted' },
        });
      } finally {
        hook.mockRestore();
      }
      const id = (await api.getChildren(folder.id))[1]!.id;
      const ticket = await actions.autoNameTicket(id);
      expect(ticket).toMatchObject({ bookmarkId: id, url });
      expect(await db.tileAssets.count()).toBe(0);
      if (mode === 'move') await api.move(folder.id, { parentId: target });
      else await api.update(folder.id, { title: 'Work' });
      expect(await restore()).toMatchObject({ bookmarks: 0, images: 1, warnings: [] });
      expect((await api.getChildren(folder.id)).map((n) => n.id)).toEqual([manual.id, id]);
      expect(await actions.autoNameTicket(manual.id)).toBeUndefined();
      expect(await actions.autoNameTicket(id)).toEqual(ticket);
      expect(await (await db.tileAssets.get([id, url]))?.favicon?.text()).toBe('icon');
      expect((await fixture.backup.exportData()).entries).toMatchObject([
        { title: 'Work', children: [{ title: manual.title }, { url, autoName: true }] },
      ]);
      await actions.applyCapturedTitle(id, url, 'Captured name', ticket);
      expect((await source.node(id)).title).toBe('Captured name');
    },
  );
  it.each(['move', 'rename', 'sibling'])(
    'rechecks the whole path at image commit after a %s',
    async (mode) => {
      await setup();
      const target = fixture.bookmarks.source.rootId!;
      const folder = await api.create({ parentId: target, title: 'Work' });
      const sibling = await api.create({ parentId: target, title: 'Sibling' });
      const row = { title: 'Icon A', url: 'https://icon.invalid/' };
      const { id } = await api.create({ ...row, parentId: folder.id });
      const old = new Blob(['old'], { type: 'image/png' });
      const favicon = new Blob(['new'], { type: 'image/png' });
      await db.tileAssets.put({ bookmarkId: id, url: row.url, favicon: old });
      const preview = await fixture.bookmarks.source.choices();
      const put = BookmarkAssetStore.prototype.put;
      const hook = vi
        .spyOn(BookmarkAssetStore.prototype, 'put')
        .mockImplementationOnce(async function (
          this: BookmarkAssetStore,
          key,
          url,
          resource,
          blob,
          commit,
        ) {
          return put.call(this, key, url, resource, blob, async (write) => {
            if (mode === 'move') await api.move(folder.id, { parentId: 'other' });
            else await api.update(mode === 'rename' ? target : sibling.id, { title: 'Changed' });
            return commit!(write);
          });
        });
      try {
        const result = fixture.backup.importData(
          { bookmarks: false, entries: [{ title: 'Work', children: [{ ...row, favicon }] }] },
          target,
          undefined,
          undefined,
          undefined,
          preview,
        );
        if (mode === 'sibling')
          await expect(result).resolves.toMatchObject({ images: 1, warnings: [] });
        else await expect(result).rejects.toThrowLocalized('Папка');
        const saved = await db.tileAssets.get([id, row.url]);
        expect(await saved?.favicon?.text()).toBe(mode === 'sibling' ? 'new' : 'old');
        expect(saved?.faviconRequest).toBeUndefined();
      } finally {
        hook.mockRestore();
      }
    },
  );
  it('reads a deep destination in one batch per check and matches by ID', async () => {
    await setup();
    let target = fixture.bookmarks.source.rootId!;
    for (let i = 0; i < 12; i++)
      target = (await api.create({ parentId: target, title: String(i) })).id;
    const preview = await fixture.bookmarks.source.choices();
    const get = api.get.bind(api);
    const reads = vi
      .spyOn(api, 'get')
      .mockImplementation(async (ids) => (await get(ids)).reverse());
    const entries = ['One', 'Two'].map((title) => ({ title, url: 'https://import.invalid/' }));
    const restore = () =>
      fixture.backup.importData({ entries }, target, undefined, undefined, undefined, preview);
    expect(await restore()).toMatchObject({ bookmarks: 2 });
    const ids = folderTrail(preview, target).map((row) => row.id);
    expect(reads.mock.calls.filter(([id]) => Array.isArray(id))).toEqual([[ids], [ids], [ids]]);
    reads.mockImplementation(async (id) =>
      Array.isArray(id) ? (await get(id)).slice(1) : get(id),
    );
    await expect(restore()).rejects.toThrowLocalized('Папка изменена');
  });
  it('checks native ancestors while ignoring translated labels and unrelated siblings', async () => {
    await setup();
    const parent = fixture.bookmarks.source.rootId!;
    const target = await api.create({ parentId: parent, title: 'Target' });
    const sibling = await api.create({ parentId: 'other', title: 'Sibling' });
    const choices = await fixture.bookmarks.source.choices();
    const preview = choices.map((row) => ({ ...row, path: 'Translated' }));
    const restore = () =>
      fixture.backup.importData(
        { entries: [{ title: 'Imported', url: 'https://import.invalid/' }] },
        target.id,
        undefined,
        undefined,
        undefined,
        preview,
      );
    await api.update(parent, { title: 'Changed' });
    await expect(restore()).rejects.toThrowLocalized('Папка изменена');
    expect(await api.getChildren(target.id)).toEqual([]);
    await api.update(parent, { title: 'Speed Dial' });
    await api.update(sibling.id, { title: 'Unrelated' });
    expect(await restore()).toMatchObject({ bookmarks: 1 });
  });
  it.each(['add', 'remove', 'reorder'])(
    'rejects a stale import label after sibling %s before writing',
    async (mode) => {
      await setup();
      const parentId = fixture.bookmarks.source.rootId!;
      const first = await api.create({ parentId, title: 'Work' });
      const target = await api.create({ parentId, title: 'Work' });
      const preview = await fixture.bookmarks.source.choices();
      if (mode === 'add') await api.create({ parentId, title: 'Work (2)' });
      if (mode === 'remove') await api.removeTree(first.id);
      if (mode === 'reorder') await api.move(target.id, { parentId, index: 0 });
      const data = {
        entries: [{ title: 'Personal', url: 'https://personal.invalid/' }],
        settings: { ...defaults, width: 71 },
      };
      const create = vi.spyOn(api, 'create');
      const write = vi.spyOn(settingsPort, 'prepareWrite');
      await expect(
        fixture.backup.importData(data, target.id, undefined, undefined, undefined, preview),
      ).rejects.toThrowLocalized('Выберите папку заново');
      expect(create).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(await api.getChildren(target.id)).toEqual([]);
    },
  );
  it('stops before the next import write if a destination changes mid-batch', async () => {
    await setup();
    const target = fixture.bookmarks.source.rootId!;
    const preview = await fixture.bookmarks.source.choices();
    const create = api.create.bind(api);
    vi.spyOn(api, 'create').mockImplementationOnce(async (input) => {
      const item = await create(input);
      await api.update(target, { title: 'Changed' });
      return item;
    });
    const data = {
      entries: ['One', 'Two'].map((title) => ({ title, url: 'https://import.invalid/' })),
    };
    const result = await fixture.backup.importData(
      data,
      target,
      undefined,
      undefined,
      undefined,
      preview,
    );
    expect(result).toMatchObject({
      bookmarks: 1,
      error: { key: 'backup.import.errors.interrupted' },
    });
    expect((await api.getChildren(target)).map((node) => node.title)).toEqual(['One']);
  });
  it('skips Firefox pages in Chromium without interrupting the import or duplicating retries', async () => {
    vi.stubEnv('BROWSER', 'chrome');
    try {
      fixture = createDialFixture(db, settingsPort, api, rootPort);
    } finally {
      vi.unstubAllEnvs();
    }
    await setup();
    const target = fixture.bookmarks.source.rootId!;
    const firefox = { title: 'Preferences', url: 'about:preferences' };
    const local = { title: 'File', url: 'file:///tmp/a/../report.pdf' };
    const next = { title: 'Next', url: 'https://next.invalid/' };
    const data = parseImport(
      JSON.stringify({
        version: 3,
        entries: [firefox, local, next, { title: 'Work', children: [firefox, next] }],
      }),
    );
    const restore = () => fixture.backup.importData(data, target);
    const first = await restore();
    expect(first).toMatchObject({ bookmarks: 3, folders: 1 });
    expect(first.warnings).toHaveLength(2);
    expect(formatMessage(first.warnings[0]!)).toContain('Preferences');
    const rows = await api.getChildren(target);
    expect(rows.map((row) => row.url)).toEqual(['file:///tmp/report.pdf', next.url, undefined]);
    const children = await api.getChildren(rows[2]!.id);
    expect(children.map((row) => row.url)).toEqual([next.url]);
    expect(await restore()).toEqual({
      bookmarks: 0,
      folders: 0,
      images: 0,
      warnings: first.warnings,
    });
    expect(await api.getChildren(target)).toEqual(rows);
    expect(await api.getChildren(rows[2]!.id)).toEqual(children);
  });
  it('restores a mixed native backup in order and safely skips excluded source entries', async () => {
    await setup();
    const parentId = fixture.bookmarks.source.rootId!;
    const rows = [
      { title: 'Network', url: 'https://example.com/' },
      { title: 'Browser', url: 'about:config' },
      { title: 'Manual', url: 'file:///C:/Manual.pdf' },
    ];
    for (const row of rows) await api.create({ ...row, parentId });
    await api.create({ title: 'Excluded', url: 'javascript:void(0)', parentId });
    const warnings: unknown[] = [];
    const exported = await fixture.backup.exportData((warning) => warnings.push(warning));
    const data = parseImport(await serializeExport(exported));
    const destination = await api.create({ parentId: 'other', title: 'Destination' });
    const report = await fixture.backup.importData(data, destination.id);
    expect(report).toEqual({
      bookmarks: 3,
      folders: 0,
      images: 0,
      warnings: [],
      settings: true,
      background: true,
    });
    expect(
      (await api.getChildren(destination.id)).map(({ title, url }) => ({ title, url })),
    ).toEqual(rows);
    expect(warnings).toEqual([
      { key: 'backup.export.warnings.unsupported_bookmark_url', params: { item_name: 'Excluded' } },
    ]);
  });
  it('binds duplicate URL images to returned native IDs and restores provenance', async () => {
    await setup();
    const original = await fixture.bookmarks.actions.add({
      url: 'https://example.com/',
      title: '',
    });
    await fixture.bookmarks.actions.createFolder('A');
    const a = fixture.bookmarks.source.activeId!;
    const other = await api.create({
      parentId: a,
      title: 'Duplicate',
      url: 'https://example.com/',
    });
    await db.tileAssets.put({
      bookmarkId: original,
      url: 'https://example.com/',
      thumbnail: new Blob(['red'], { type: 'image/png' }),
    });
    await db.tileAssets.put({
      bookmarkId: other.id,
      url: 'https://example.com/',
      thumbnail: new Blob(['blue'], { type: 'image/png' }),
    });
    const data = await fixture.backup.exportData(),
      destination = (await api.create({ parentId: 'other', title: 'Destination' })).id;
    const report = await fixture.backup.importData(data, destination);
    expect(report).toMatchObject({ bookmarks: 2, folders: 1, images: 2 });
    expect(report.error).toBeUndefined();
    const entries = await api.getChildren(destination),
      first = entries[0]!,
      folder = entries[1]!,
      second = (await api.getChildren(folder.id))[0]!;
    expect(first.id).not.toBe(original);
    expect(await (await db.tileAssets.get([first.id, first.url!]))!.thumbnail!.text()).toBe('red');
    expect(await (await db.tileAssets.get([second.id, second.url!]))!.thumbnail!.text()).toBe(
      'blue',
    );
    expect(await db.autoNames.get(first.id)).toMatchObject({ url: first.url });
    expect(fixture.bookmarks.source.rootId).not.toBe(destination);
  });
  it('rejects stale settings or missing destination before creating any bookmarks', async () => {
    await setup();
    const data = await fixture.backup.exportData();
    data.entries = [{ title: 'A', url: 'https://a.example/' }];
    const before = await api.getTree();
    await expect(fixture.backup.importData(data, 'gone')).rejects.toThrow();
    await expect(
      fixture.backup.importData(data, fixture.bookmarks.source.rootId!, { ...defaults, width: 70 }),
    ).rejects.toThrowLocalized('другой вкладке');
    expect(await api.getTree()).toEqual(before);
  });
  it('keeps created bookmarks when image storage fails and continues importing', async () => {
    await setup();
    const data = await fixture.backup.exportData();
    data.entries = [
      { title: 'A', url: 'https://a.example/', thumbnail: new Blob(['a'], { type: 'image/png' }) },
      { title: 'B', url: 'https://b.example/' },
    ];
    vi.spyOn(db.tileAssets, 'put').mockRejectedValue(Error('disk'));
    const report = await fixture.backup.importData(data, fixture.bookmarks.source.rootId!);
    expect(report).toMatchObject({ bookmarks: 2, images: 0 });
    expect(report.warnings).toHaveLength(1);
    expect(report.error).toBeUndefined();
    expect(await api.getChildren(fixture.bookmarks.source.rootId!)).toHaveLength(2);
  });
});

it('imports with complete unchanged default settings regardless of property order', async () => {
  await setup();
  const data = await fixture.backup.exportData();
  data.entries = [{ title: 'A', url: 'https://a.example/' }];
  expect(
    await fixture.backup.importData(data, fixture.bookmarks.source.rootId!, { ...defaults }),
  ).toMatchObject({
    bookmarks: 1,
  });
});

it('exports settings and wallpaper when there is no available bookmark root', async () => {
  expect(await fixture.backup.exportData()).toMatchObject({
    entries: [],
    settings: defaults,
    background: null,
  });
});

it('reset repairs invalid settings using the current defaults without changing bookmarks', async () => {
  await setup();
  const id = await add();
  stored = { value: { ...defaults, unexpected: true } } as SettingsEnvelope;
  await fixture.backup.reset();
  expect(stored!.value).toEqual(defaults);
  expect((await api.get(id))[0]).toBeDefined();
});

describe('backup matching', () => {
  it('restores images in place and keeps unrelated entries, order and name provenance', async () => {
    await setup();
    const id = await add(),
      folder = (await api.create({ parentId: fixture.bookmarks.source.rootId!, title: 'Folder' }))
        .id;
    const child = await api.create({
      parentId: folder,
      title: 'Inside',
      url: 'https://example.com/',
    });
    const untouched = await api.create({
      parentId: fixture.bookmarks.source.rootId!,
      title: 'Unrelated',
      url: 'https://other.example/',
    });
    const data = await fixture.backup.exportData();
    data.entries = [
      {
        title: 'Свой заголовок',
        url: 'https://example.com/',
        thumbnail: new Blob(['root'], { type: 'image/png' }),
        autoName: true,
      },
      {
        title: 'Folder',
        children: [
          {
            title: 'Inside',
            url: 'https://example.com/',
            thumbnail: new Blob(['child'], { type: 'image/png' }),
          },
        ],
      },
    ];
    const before = await api.getTree(),
      create = vi.spyOn(api, 'create'),
      update = vi.spyOn(api, 'update');
    for (let i = 0; i < 2; i++)
      expect(await fixture.backup.importData(data, fixture.bookmarks.source.rootId!)).toEqual({
        bookmarks: 0,
        folders: 0,
        images: 2,
        settings: true,
        background: true,
        warnings: [],
      });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(await api.getTree()).toEqual(before);
    expect(await (await db.tileAssets.get([id, 'https://example.com/']))!.thumbnail!.text()).toBe(
      'root',
    );
    expect(await (await db.tileAssets.get([child.id, child.url!]))!.thumbnail!.text()).toBe(
      'child',
    );
    expect(await db.autoNames.get(id)).toBeUndefined();
    expect((await api.get(untouched.id))[0]).toBeDefined();
  });
  it('matches repeated folders and bookmarks one to one without merging different titles, URLs or parents', async () => {
    await setup();
    const data = await fixture.backup.exportData(),
      row = {
        title: 'Same',
        url: 'https://a.example/',
        thumbnail: new Blob(['a'], { type: 'image/png' }),
      };
    await api.create({
      parentId: fixture.bookmarks.source.rootId!,
      title: 'Same',
      url: 'https://different.example/',
    });
    await api.create({
      parentId: fixture.bookmarks.source.rootId!,
      title: 'Different',
      url: row.url,
    });
    data.entries = [
      row,
      { ...row, thumbnail: new Blob(['b'], { type: 'image/png' }) },
      { title: 'Folder', children: [row] },
      {
        title: 'Folder',
        children: [{ ...row, thumbnail: new Blob(['c'], { type: 'image/png' }) }],
      },
    ];
    expect(await fixture.backup.importData(data, fixture.bookmarks.source.rootId!)).toMatchObject({
      bookmarks: 4,
      folders: 2,
      images: 4,
    });
    const before = await api.getTree();
    expect(await fixture.backup.importData(data, fixture.bookmarks.source.rootId!)).toEqual({
      bookmarks: 0,
      folders: 0,
      images: 4,
      settings: true,
      background: true,
      warnings: [],
    });
    expect(await api.getTree()).toEqual(before);
    const roots = (await api.getChildren(fixture.bookmarks.source.rootId!)).filter(
      (n) => n.title === 'Same' && n.url === row.url,
    );
    expect(await (await db.tileAssets.get([roots[0]!.id, row.url]))!.thumbnail!.text()).toBe('a');
    expect(await (await db.tileAssets.get([roots[1]!.id, row.url]))!.thumbnail!.text()).toBe('b');
  });
  it('retries partial imports without duplicating already created entries', async () => {
    await setup();
    const data = await fixture.backup.exportData();
    data.entries = [
      { title: 'First', url: 'https://first.example/' },
      { title: 'Second', url: 'https://second.example/' },
    ];
    const create = api.create.bind(api);
    vi.spyOn(api, 'create')
      .mockImplementationOnce(create)
      .mockRejectedValueOnce(Error('interrupted'));
    expect(await fixture.backup.importData(data, fixture.bookmarks.source.rootId!)).toMatchObject({
      bookmarks: 1,
      error: { key: 'backup.import.errors.interrupted' },
    });
    expect(await fixture.backup.importData(data, fixture.bookmarks.source.rootId!)).toEqual({
      bookmarks: 1,
      folders: 0,
      images: 0,
      settings: true,
      background: true,
      warnings: [],
    });
    expect(await api.getChildren(fixture.bookmarks.source.rootId!)).toHaveLength(2);
  });
});

describe('selected backup sections', () => {
  const only = (key: string) => ({
    bookmarks: false,
    images: false,
    settings: false,
    background: false,
    [key]: true,
  });
  it('exports only selected payloads, retaining locators for images without restoring bookmarks', async () => {
    await setup();
    const id = await add();
    await db.tileAssets.put({
      bookmarkId: id,
      url: 'https://example.com/',
      thumbnail: new Blob(['image'], { type: 'image/png' }),
    });
    await db.assets.put({
      key: 'background',
      blob: new Blob(['wallpaper'], { type: 'image/png' }),
    });
    const images = await fixture.backup.exportData(undefined, only('images'));
    expect(images).toMatchObject({
      bookmarks: false,
      entries: [
        { title: 'Свой заголовок', url: 'https://example.com/', thumbnail: expect.any(Blob) },
      ],
    });
    expect(images.settings).toBeUndefined();
    expect(images.background).toBeUndefined();
    const bookmarks = await fixture.backup.exportData(undefined, only('bookmarks'));
    expect(bookmarks).toEqual({
      entries: [{ title: 'Свой заголовок', url: 'https://example.com/' }],
    });
    expect(await fixture.backup.exportData(undefined, only('settings'))).toEqual({
      bookmarks: false,
      entries: [],
      settings: defaults,
    });
    expect(await fixture.backup.exportData(undefined, only('background'))).toMatchObject({
      bookmarks: false,
      entries: [],
      background: expect.any(Blob),
    });
  });
  it('imports only images into matching entries without bookmark, settings, wallpaper or provenance writes', async () => {
    await setup();
    const id = await add();
    const data = await fixture.backup.exportData();
    data.entries = [
      {
        title: 'Свой заголовок',
        url: 'https://example.com/',
        thumbnail: new Blob(['restored'], { type: 'image/png' }),
      },
      {
        title: 'Missing',
        url: 'https://missing.example/',
        thumbnail: new Blob(['skip'], { type: 'image/png' }),
      },
      {
        title: 'Missing folder',
        children: [
          {
            title: 'Child',
            url: 'https://child.example/',
            favicon: new Blob(['skip'], { type: 'image/png' }),
          },
        ],
      },
    ];
    const before = await api.getTree(),
      write = vi.spyOn(settingsPort, 'prepareWrite'),
      wallpaper = vi.spyOn(db.assets, 'put');
    expect(
      await fixture.backup.importData(
        data,
        fixture.bookmarks.source.rootId!,
        { ...defaults, width: 50 },
        only('images'),
      ),
    ).toEqual({ bookmarks: 0, folders: 0, images: 1, skipped: 2, warnings: [] });
    expect(await api.getTree()).toEqual(before);
    expect(write).not.toHaveBeenCalled();
    expect(wallpaper).not.toHaveBeenCalled();
    expect(await (await db.tileAssets.get([id, 'https://example.com/']))!.thumbnail!.text()).toBe(
      'restored',
    );
  });
  it('imports bookmarks without images and respects the file prohibition on creation', async () => {
    await setup();
    const data = {
      entries: [
        {
          title: 'New',
          url: 'https://new.example/',
          thumbnail: new Blob(['image'], { type: 'image/png' }),
        },
      ],
      settings: defaults,
      background: null,
    };
    expect(
      await fixture.backup.importData(
        data,
        fixture.bookmarks.source.rootId!,
        undefined,
        only('bookmarks'),
      ),
    ).toEqual({
      bookmarks: 1,
      folders: 0,
      images: 0,
      warnings: [],
    });
    expect(await db.tileAssets.count()).toBe(0);
    expect(
      await fixture.backup.importData(
        {
          ...data,
          bookmarks: false,
          entries: [
            {
              title: 'Missing',
              url: 'https://missing.example/',
              thumbnail: data.entries[0]!.thumbnail,
            },
          ],
        },
        fixture.bookmarks.source.rootId!,
      ),
    ).toMatchObject({ bookmarks: 0, folders: 0, images: 0, skipped: 1 });
    expect(await api.getChildren(fixture.bookmarks.source.rootId!)).toHaveLength(1);
  });
  it('imports settings and wallpaper independently without requiring a bookmark destination', async () => {
    await setup();
    await fixture.preferences.patchSettings({ width: 75 });
    const old = new Blob(['old'], { type: 'image/png' }),
      next = new Blob(['new'], { type: 'image/png' });
    await db.assets.put({ key: 'background', blob: old });
    const tree = await api.getTree();
    const data = {
      bookmarks: false as const,
      entries: [],
      settings: { ...defaults, width: 50 },
      background: next,
    };
    expect(await fixture.backup.importData(data, '', undefined, only('settings'))).toEqual({
      bookmarks: 0,
      folders: 0,
      images: 0,
      settings: true,
      warnings: [],
    });
    expect((await fixture.snapshots.load()).settings.width).toBe(50);
    expect(await (await db.assets.get('background'))?.blob?.text()).toBe('old');
    const write = vi.spyOn(settingsPort, 'prepareWrite');
    expect(await fixture.backup.importData(data, '', undefined, only('background'))).toEqual({
      bookmarks: 0,
      folders: 0,
      images: 0,
      background: true,
      warnings: [],
    });
    expect(write).not.toHaveBeenCalled();
    expect(await (await db.assets.get('background'))?.blob?.text()).toBe('new');
    expect(await api.getTree()).toEqual(tree);
    await fixture.backup.importData(
      { bookmarks: false, entries: [], background: null },
      '',
      undefined,
      only('background'),
    );
    expect(await db.assets.get('background')).toBeUndefined();
  });
});

it('can prepare settings-only export even when the native tree exceeds the file entry limit', async () => {
  await setup();
  // This regression concerns the entry limit; avoid two IndexedDB reads per
  // bookmark for absent assets. Asset persistence is covered by other tests.
  vi.spyOn(db.tileAssets, 'get').mockResolvedValue(undefined);
  vi.spyOn(db.autoNames, 'get').mockResolvedValue(undefined);
  const entryCount = backupLimits.entries + 1;
  for (let i = 0; i < entryCount; i++)
    api.nodes.set('large-' + i, {
      id: 'large-' + i,
      parentId: fixture.bookmarks.source.rootId!,
      title: 'A',
      url: 'https://example.com/',
    });
  const prepared = await fixture.backup.exportData();
  expect(prepared.entries).toHaveLength(entryCount);
  expect(prepared.settings).toEqual(defaults);
  const text = await serializeExport(
    selectExport(prepared, { bookmarks: false, images: false, settings: true, background: false }),
  );
  expect(JSON.parse(text)).toMatchObject({ entries: [], settings: defaults });
  await expect(serializeExport(prepared)).rejects.toThrowLocalized(String(backupLimits.entries));
});
