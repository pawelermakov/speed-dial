import { testTranslations } from '../helpers/i18n';
import { formatMessage } from '../helpers/i18n';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';
import type { DialDependencies } from '../../services/application';
import type { DialUpdate } from '../../services/interfaces';
import { useDial } from '../../composables/useDial';
import { useBookmarkActions } from '../../composables/useBookmarkActions';
import { ref } from 'vue';
import { defaults, type SyncState } from '../../modules/settings';
import { withDataLock } from '../../common/infrastructure/browser/dataLock';
import { LocalizedError } from '../../common/i18n/errors';
import { message } from '../../common/i18n/messages';
const state = vi.hoisted(() => ({
  mounted: [] as Array<() => Promise<void>>,
  unmounted: [] as Array<() => void>,
  listeners: new Set<() => void>(),
  updates: new Set<(message: DialUpdate) => void>(),
  background: vi.fn(),
  load: vi.fn(),
  initialize: vi.fn(),
  post: vi.fn(),
}));
vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return {
    ...actual,
    onMounted: (callback: () => Promise<void>) => state.mounted.push(callback),
    onUnmounted: (callback: () => void) => state.unmounted.push(callback),
  };
});

let source: DialDependencies['bookmarks']['source'];
let actions: DialDependencies['bookmarks']['actions'];
let preferences: DialDependencies['settings'];
let appearance: DialDependencies['appearance'];
let snapshots: DialDependencies['snapshots'];
let dependencies: DialDependencies;
const broadcast = (message: DialUpdate) => state.updates.forEach((listener) => listener(message));
const syncState = (scope: string | null): SyncState => ({
  scope,
  error: '',
  folder: '',
  confirm: false,
});
const snapshot = (title: string) => ({
  tabs: [
    {
      id: 'x',
      parentId: 'root',
      title,
      url: 'https://example.com/',
      index: 0,
      favicon: null,
      thumbnail: null,
    },
  ],
  folders: [],
  rootId: 'root',
  activeId: 'root',
  settings: defaults,
  background: null,
});
beforeEach(() => {
  vi.useFakeTimers();
  state.mounted.length = 0;
  state.unmounted.length = 0;
  state.listeners.clear();
  state.updates.clear();
  state.background.mockReset().mockResolvedValue(null);
  state.load.mockReset().mockResolvedValue(snapshot('Initial'));
  state.initialize.mockReset().mockResolvedValue(snapshot('Initial'));
  state.post.mockClear();
  source = {
    rootId: null,
    watchRoot: vi.fn(() => () => {}),
    storedRoot: vi.fn(async () => null),
    selectRoot: vi.fn(async () => {}),
    adoptRoot: vi.fn(async () => {}),
  };
  actions = { cache: vi.fn(async () => false) };
  snapshots = { load: state.load, initialize: state.initialize };
  preferences = {
    watch: vi.fn(() => () => {}),
    patchSettings: vi.fn(async (patch) => ({ ...defaults, ...patch })),
    getValue: vi.fn(async () => ({ value: defaults })),
    sync: {
      request: vi.fn(async () => {}),
      getStatus: vi.fn(async () => ({ status: 'enabled' as const, email: '', scope: 'A' })),
      getValue: vi.fn(async () => syncState('A')),
      watch: vi.fn(() => () => {}),
    },
  };
  appearance = {
    save: vi.fn(async () => {}),
    readStored: async () => {
      const blob = await state.background();
      return blob ? { key: 'background', blob } : undefined;
    },
  };
  dependencies = {
    bookmarks: { source, actions, faviconBlob: vi.fn(async () => null) },
    snapshots,
    appearance,
    settings: preferences,
    lock: async (job) => job(),
    events: {
      available: true,
      subscribe(listener) {
        const notify = () => listener(false);
        state.listeners.add(notify);
        return () => {
          state.listeners.delete(notify);
        };
      },
      dispose: vi.fn(),
    },
    updates: {
      publish: state.post,
      subscribe(listener) {
        state.updates.add(listener);
        return () => {
          state.updates.delete(listener);
        };
      },
      dispose: vi.fn(),
    },
  };
});
afterEach(() => {
  state.unmounted.forEach((callback) => callback());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe('browser event refresh lifecycle', () => {
  it('uses the current stored root when an intermediate change is queued behind the data lock', async () => {
    Object.assign(source, { rootId: 'a' });
    vi.mocked(source.storedRoot).mockResolvedValue('a');
    useDial(dependencies, testTranslations);
    const notify = vi.mocked(source.watchRoot).mock.calls[0]![0];
    await Promise.all([notify('b'), notify('a')]);
    expect(source.storedRoot).toHaveBeenCalled();
    expect(source.adoptRoot).not.toHaveBeenCalledWith('b');
  });
  it('finishes a successful bookmark creation and retries only the failed read', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    const parent = { id: 'root', title: 'Root' };
    const add = vi.fn(async () => 'new-id');
    const workflow = useBookmarkActions({
      ...dial,
      source: {
        rootNode: async () => parent,
        choices: async () => [],
        bookmark: async () => parent,
        parent: async () => parent,
      },
      data: { getChildren: async () => [] },
      bookmarkActions: { add, edit: async () => false, reorder: async () => {} },
      loadCapture: async () => {
        throw new Error('Unexpected capture');
      },
      disabled: ref(false),
      searching: ref(false),
    });
    await workflow.openBookmark();
    state.load.mockRejectedValueOnce(new Error('Temporary read failure'));
    await workflow.saveBookmark({
      title: 'Saved',
      url: 'https://example.com/',
      capture: false,
      titleEdited: true,
    });
    expect(workflow.bookmarkDialog.value).toBe(false);
    expect(workflow.dialogError.value).toBe('');
    expect(dial.refreshWarning.value).toMatchObject({ key: 'notifications.saved_refresh_failed' });
    expect(state.post).toHaveBeenCalledWith({ type: 'updated', background: false });
    state.load.mockResolvedValueOnce(snapshot('Saved'));
    await dial.retryRefresh();
    expect(add).toHaveBeenCalledTimes(1);
    expect(dial.snapshot.value.tabs[0]?.title).toBe('Saved');
    expect(dial.refreshWarning.value).toBe('');
  });
  it('uses the initialized snapshot without a second full read', async () => {
    const initial = {
      ...snapshot('Initialized'),
      settings: { ...defaults, width: 73 },
      background: new Blob(['initial wallpaper']),
      rootNotice: 'Source fallback',
    };
    source.clearSourceNotice = vi.fn();
    state.initialize.mockResolvedValueOnce(initial);
    state.load.mockResolvedValue(snapshot('Should not be read'));
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    expect(state.initialize).toHaveBeenCalledExactlyOnceWith(true);
    expect(state.load).not.toHaveBeenCalled();
    expect(dial.snapshot.value).toMatchObject(initial);
    expect(dial.notice.value).toBe(initial.rootNotice);
    expect(source.clearSourceNotice).toHaveBeenCalledTimes(1);
    expect(dial.settingsReady.value).toBe(true);
    expect(dial.loading.value).toBe(false);
  });

  it('does not replace a newer published snapshot with a late initialization result', async () => {
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    state.initialize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dial = useDial(dependencies, testTranslations);
    const startup = state.mounted[0]!();
    await vi.advanceTimersByTimeAsync(0);
    state.load.mockResolvedValue(snapshot('Newer'));
    await dial.refresh();
    const published: string[] = [];
    const stop = watch(dial.snapshot, (value) => published.push(value.tabs[0]?.title ?? ''), {
      flush: 'sync',
    });
    finish(snapshot('Obsolete startup'));
    await startup;
    expect(dial.snapshot.value.tabs[0]?.title).toBe('Newer');
    expect(published).not.toContain('Obsolete startup');
    expect(state.load).toHaveBeenCalledTimes(1);
    stop();
  });

  it('rereads once when an event invalidates startup before any snapshot is published', async () => {
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    state.initialize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dial = useDial(dependencies, testTranslations);
    const startup = state.mounted[0]!();
    await vi.advanceTimersByTimeAsync(0);
    broadcast({ type: 'updated' });
    state.load.mockResolvedValue(snapshot('Fresh after event'));
    finish(snapshot('Obsolete startup'));
    await startup;
    expect(dial.snapshot.value.tabs[0]?.title).toBe('Fresh after event');
    expect(dial.loading.value).toBe(false);
    expect(state.load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60);
    expect(state.load).toHaveBeenCalledTimes(1);
  });

  it('does not publish or reread initialization after unmount', async () => {
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    state.initialize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dial = useDial(dependencies, testTranslations);
    const startup = state.mounted[0]!();
    await vi.advanceTimersByTimeAsync(0);
    state.unmounted.forEach((callback) => callback());
    finish(snapshot('Late startup'));
    await startup;
    expect(dial.snapshot.value.tabs).toEqual([]);
    expect(state.load).not.toHaveBeenCalled();
  });

  it('publishes a refreshed snapshot once so synchronous search watchers do not run twice', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    const changed = vi.fn();
    const stop = watch(dial.snapshot, changed, { flush: 'sync' });
    state.load.mockResolvedValue(snapshot('Updated'));
    await dial.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(dial.snapshot.value.tabs[0]?.title).toBe('Updated');
    stop();
  });
  it('refreshes asset-only broadcasts without invalidating a drag, but invalidates structural updates', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    state.load.mockClear();
    broadcast({ type: 'updated', assets: true });
    await vi.advanceTimersByTimeAsync(60);
    expect(state.load).toHaveBeenCalled();
    expect(dial.revision.value).toBe(0);
    broadcast({ type: 'updated' });
    expect(dial.revision.value).toBe(1);
    [...state.listeners][0]!();
    expect(dial.revision.value).toBe(2);
  });

  it('loads wallpaper while bookmark initialization is still pending', async () => {
    const blob = new Blob(['wallpaper']);
    state.background.mockResolvedValue(blob);
    let finish!: () => void;
    state.initialize.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof snapshot>>((resolve) => {
          finish = () => resolve(snapshot('Initial'));
        }),
    );
    const dial = useDial(dependencies, testTranslations),
      startup = state.mounted[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(dial.loading.value).toBe(true);
    expect(dial.snapshot.value.background).toBe(blob);
    expect(state.load).not.toHaveBeenCalled();
    finish();
    await startup;
  });
  it('ignores an obsolete wallpaper startup read after a complete refresh', async () => {
    let finish!: (value: Blob) => void;
    state.background.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const current = new Blob(['current']);
    state.initialize.mockResolvedValue({ ...snapshot('Initial'), background: current });
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    finish(new Blob(['old']));
    await Promise.resolve();
    expect(dial.snapshot.value.background).toBe(current);
  });
  it('saves current fields and rolls back failed writes', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    preferences.patchSettings = vi.fn().mockResolvedValue({ ...defaults, width: 75 });
    expect(await dial.updateSettings({ width: 75 })).toBe(true);
    expect(preferences.patchSettings).toHaveBeenCalledWith({ width: 75 }, 'A');
    preferences.patchSettings = vi.fn().mockRejectedValue(new Error('write denied'));
    expect(await dial.updateSettings({ space: 12 })).toBe(false);
    expect(dial.snapshot.value.settings.space).toBe(defaults.space);
  });
  it('captures the account for an immediate settings edit before waiting for the data lock', async () => {
    const queued = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let held = false;
    dependencies.lock = async (job) => {
      if (held) {
        queued.resolve();
        await release.promise;
      }
      return job();
    };
    let scope = 'A';
    preferences.sync.getStatus = async () => ({ status: 'enabled', email: '', scope });
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();

    held = true;
    const writing = dial.updateSettings({ width: 81 });
    await queued.promise;
    expect(preferences.patchSettings).not.toHaveBeenCalled();
    scope = 'B';
    release.resolve();

    expect(await writing).toBe(true);
    expect(preferences.patchSettings).toHaveBeenCalledExactlyOnceWith({ width: 81 }, 'A');
  });
  it('pins settings and folder actions before the first account lookup resolves', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    const changed = vi.mocked(preferences.sync.watch).mock.calls[0]![0];
    const lookup = Promise.withResolvers<Awaited<ReturnType<typeof preferences.sync.getStatus>>>();
    vi.mocked(preferences.sync.getStatus).mockReturnValue(lookup.promise);
    const edit = dial.updateSettings({ width: 81 });
    const folder = dial.changeRoot('first');
    const buffered = dial.captureSyncScope();
    changed(syncState(null));
    changed(syncState('B'));
    lookup.resolve({ status: 'enabled', email: '', scope: 'B' });
    await Promise.all([edit, folder, dial.updateSettings({ space: 14 }, buffered)]);
    expect(preferences.patchSettings).toHaveBeenCalledWith({ width: 81 }, 'A');
    expect(preferences.patchSettings).toHaveBeenCalledWith({ space: 14 }, 'A');
    expect(source.selectRoot).toHaveBeenCalledWith('first', 'A');
    await dial.updateSettings({ width: 84 });
    await dial.changeRoot('next');
    expect(preferences.patchSettings).toHaveBeenLastCalledWith({ width: 84 }, 'B');
    expect(source.selectRoot).toHaveBeenLastCalledWith('next', 'B');
  });
  it('ignores a stale startup account read after a new Sync event', async () => {
    const dial = useDial(dependencies, testTranslations);
    const changed = vi.mocked(preferences.sync.watch).mock.calls[0]![0];
    preferences.sync.getValue = async () => {
      changed(syncState('B'));
      return syncState('A');
    };
    preferences.sync.getStatus = async () => ({ status: 'enabled', email: '', scope: 'B' });
    await state.mounted[0]!();
    await expect(dial.captureSyncScope()).resolves.toBe('B');
  });
  it('refreshes Sync outside the lock so the first retry uses the new account', async () => {
    dependencies.lock = withDataLock;
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    vi.mocked(source.selectRoot).mockRejectedValueOnce(
      new LocalizedError(message('sync.errors.account_changed_before_save')),
    );
    preferences.sync.request = vi.fn(async () => {
      await withDataLock(async () => {
        preferences.sync.getValue = async () => syncState('B');
        preferences.sync.getStatus = async () => ({ status: 'enabled', email: '', scope: 'B' });
      });
    });
    expect(await dial.changeRoot('first')).toBe(false);
    expect(preferences.sync.request).toHaveBeenCalledExactlyOnceWith('retry');
    expect(await dial.changeRoot('next')).toBe(true);
    expect(source.selectRoot).toHaveBeenLastCalledWith('next', 'B');
  });
  it('leaves edits unassigned when no account had been verified before the first lookup', async () => {
    preferences.sync.getValue = async () => syncState(null);
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    await expect(dial.captureSyncScope()).resolves.toBeNull();
    const changed = vi.mocked(preferences.sync.watch).mock.calls[0]![0];
    changed(syncState('A'));
    await expect(dial.captureSyncScope()).resolves.toBe('A');
  });
  it.each(['A', 'B'])(
    'keeps edits local during a failed account switch even if Identity then returns %s',
    async (scope) => {
      const dial = useDial(dependencies, testTranslations);
      await state.mounted[0]!();
      const changed = vi.mocked(preferences.sync.watch).mock.calls[0]![0];
      changed(syncState(null));
      const lookup =
        Promise.withResolvers<Awaited<ReturnType<typeof preferences.sync.getStatus>>>();
      vi.mocked(preferences.sync.getStatus).mockReturnValue(lookup.promise);
      const edit = dial.updateSettings({ width: 82 });
      const folder = dial.changeRoot('first');
      changed(syncState(scope));
      lookup.resolve({ status: 'enabled', email: '', scope });
      await Promise.all([edit, folder]);
      expect(preferences.patchSettings).toHaveBeenCalledWith({ width: 82 }, null);
      expect(source.selectRoot).toHaveBeenCalledWith('first', null);
      await expect(dial.captureSyncScope()).resolves.toBe(scope);
    },
  );
  it('only resumes the account verified before an Identity outage', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    const changed = vi.mocked(preferences.sync.watch).mock.calls[0]![0];
    changed({ ...syncState(null), resumeScope: 'A' });
    await expect(dial.captureSyncScope()).resolves.toBe('A');
    preferences.sync.getStatus = async () => ({ status: 'enabled', email: '', scope: 'B' });
    await expect(dial.captureSyncScope()).resolves.toBeNull();
  });
  it('a failed background write preserves the current image and exposes a persistent error', async () => {
    const initial = { ...snapshot('Initial'), background: new Blob(['old image']) };
    state.initialize.mockResolvedValueOnce(initial);
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    appearance.save = vi.fn().mockRejectedValue(new Error('disk full'));
    expect(await dial.changeBackground(new Blob(['new image']))).toBe(false);
    expect(dial.snapshot.value.background).toBe(initial.background);
    expect(formatMessage(dial.settingErrors.value.background)).toContain('Фон');
  });
  it('does not let an earlier failed field write undo a later edit or unrelated fields', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    let rejectOld!: (error: Error) => void;
    preferences.patchSettings = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectOld = reject;
          }),
      )
      .mockResolvedValueOnce({ ...defaults, width: 90, space: 12 });
    const old = dial.updateSettings({ width: 80 });
    const latest = dial.updateSettings({ width: 90, space: 12 });
    await latest;
    rejectOld(new Error('old failure'));
    await old;
    expect(dial.snapshot.value.settings).toMatchObject({ width: 90, space: 12 });
    expect(dial.settingErrors.value).toEqual({});
  });
  it('rolls a failed latest field back and retains its named error', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    preferences.patchSettings = vi.fn().mockRejectedValue(new Error('storage failed'));
    expect(await dial.updateSettings({ width: 80 })).toBe(false);
    expect(dial.snapshot.value.settings.width).toBe(100);
    expect(formatMessage(dial.settingErrors.value.width)).toContain('Ширина');
    state.load.mockClear();
    await dial.refresh();
    expect(state.load).toHaveBeenCalledWith(false);
  });
  it('saves the search provider without reloading assets or disabling the page', async () => {
    const save = vi.fn(async (patch: Partial<typeof defaults>) => ({ ...defaults, ...patch }));
    preferences.patchSettings = save;
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    const before = dial.snapshot.value;
    state.load.mockClear();
    const pending = dial.changeSearchProvider('google');
    expect(dial.busy.value).toBe(false);
    expect(await pending).toBe(true);
    expect(save).toHaveBeenCalledWith({ searchProvider: 'google' }, 'A');
    expect(state.load).not.toHaveBeenCalled();
    expect(dial.snapshot.value.tabs).toBe(before.tabs);
    expect(dial.snapshot.value.background).toBe(before.background);
    expect(dial.snapshot.value.settings.searchProvider).toBe('google');
    save.mockRejectedValueOnce(new Error('write failed'));
    expect(await dial.changeSearchProvider('imdb')).toBe(false);
    expect(dial.snapshot.value.settings.searchProvider).toBe('google');
    expect(state.load).not.toHaveBeenCalled();
  });
  it('disabling bookmark search saves its web fallback with the same patch', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    dial.snapshot.value = {
      ...dial.snapshot.value,
      settings: { ...defaults, searchProvider: 'bookmarks' },
    };
    const save = vi.fn(async (patch: Partial<typeof defaults>) => ({ ...defaults, ...patch }));
    preferences.patchSettings = save;
    await dial.updateSettings({ bookmarkSearch: false });
    expect(save).toHaveBeenCalledWith({ bookmarkSearch: false, searchProvider: 'yandex' }, 'A');
    expect(dial.snapshot.value.settings).toMatchObject({
      bookmarkSearch: false,
      searchProvider: 'yandex',
    });
  });
  it.each(['kinopoisk', 'imdb', 'myshows'] as const)(
    'disabling movie search saves a fallback for %s',
    async (searchProvider) => {
      const dial = useDial(dependencies, testTranslations);
      await state.mounted[0]!();
      dial.snapshot.value = {
        ...dial.snapshot.value,
        settings: { ...defaults, movieSearch: true, searchProvider },
      };
      const save = vi.fn(async (patch: Partial<typeof defaults>) => ({ ...defaults, ...patch }));
      preferences.patchSettings = save;
      await dial.updateSettings({ movieSearch: false });
      expect(save).toHaveBeenCalledWith({ movieSearch: false, searchProvider: 'yandex' }, 'A');
    },
  );
  it('coalesces fast bookmark events and unsubscribes on teardown', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    state.load.mockClear().mockResolvedValue(snapshot('External'));
    for (let i = 0; i < 15; i++) state.listeners.forEach((callback) => callback());
    await vi.advanceTimersByTimeAsync(65);
    expect(state.load).toHaveBeenCalledTimes(1);
    expect(dial.snapshot.value.tabs[0]?.title).toBe('External');
    state.unmounted.forEach((callback) => callback());
    expect(state.listeners.size).toBe(0);
  });
  it('slow older reads cannot overwrite a newer view', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    let resolveOld!: (value: ReturnType<typeof snapshot>) => void;
    state.load
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce(snapshot('New'));
    const old = dial.refresh();
    await dial.refresh();
    resolveOld(snapshot('Old'));
    await old;
    expect(dial.snapshot.value.tabs[0]?.title).toBe('New');
  });
  it('mutation failure rereads actual browser state', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    state.load.mockResolvedValue(snapshot('Actual'));
    expect(
      await dial.run(async () => {
        throw new Error('move failed');
      }),
    ).toBe(false);
    expect(dial.snapshot.value.tabs[0]?.title).toBe('Actual');
    expect(dial.notice.value).toBe('move failed');
  });
  it('captures the account for each folder selection before waiting for the lock', async () => {
    dependencies.lock = withDataLock;
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    const firstStatus =
      Promise.withResolvers<Awaited<ReturnType<typeof preferences.sync.getStatus>>>();
    const getStatus = vi.mocked(preferences.sync.getStatus);
    getStatus.mockReturnValueOnce(firstStatus.promise).mockResolvedValueOnce({
      status: 'unknown',
      email: '',
      scope: null,
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = withDataLock(() => {
      entered.resolve();
      return release.promise;
    });
    await entered.promise;

    const first = dial.changeRoot('first');
    const latest = dial.changeRoot('latest');
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(source.selectRoot).not.toHaveBeenCalled();
    firstStatus.resolve({ status: 'enabled', email: '', scope: 'A' });
    release.resolve();
    await held;

    expect(await Promise.all([first, latest])).toEqual([true, true]);
    expect(source.selectRoot).toHaveBeenNthCalledWith(1, 'first', 'A');
    expect(source.selectRoot).toHaveBeenNthCalledWith(2, 'latest', null);
    expect(preferences.sync.request).toHaveBeenLastCalledWith('folder', 'latest');
  });
  it('does not publish a read after unmount', async () => {
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    state.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = dial.refresh();
    state.unmounted.forEach((callback) => callback());
    finish(snapshot('Late'));
    await pending;
    expect(dial.snapshot.value.tabs[0]?.title).toBe('Initial');
  });
  it('keeps two injected applications independent', async () => {
    const other = {
      ...dependencies,
      snapshots: {
        initialize: vi.fn(async () => snapshot('Second')),
        load: vi.fn(async () => snapshot('Second')),
      },
    };
    const first = useDial(dependencies, testTranslations),
      second = useDial(other, testTranslations);
    await state.mounted[0]!();
    await state.mounted[1]!();
    expect(first.snapshot.value.tabs[0]?.title).toBe('Initial');
    expect(second.snapshot.value.tabs[0]?.title).toBe('Second');
    state.load.mockResolvedValue(snapshot('First changed'));
    await first.refresh();
    expect(second.snapshot.value.tabs[0]?.title).toBe('Second');
  });
  it('does not initialize after disposal while waiting for sync', async () => {
    let finish!: () => void;
    dependencies.settings.sync.request = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    useDial(dependencies, testTranslations);
    const startup = state.mounted[0]!();
    state.unmounted.forEach((callback) => callback());
    finish();
    await startup;
    expect(state.initialize).not.toHaveBeenCalled();
    expect(state.load).not.toHaveBeenCalled();
    expect(state.listeners.size).toBe(0);
    expect(state.updates.size).toBe(0);
  });
  it('unsubscribes storage and ignores a settings read completed after teardown', async () => {
    let changed!: () => void, finish!: (value: { value: typeof defaults }) => void;
    const stopSettings = vi.fn(),
      stopRoot = vi.fn();
    dependencies.settings.watch = (listener) => {
      changed = () => listener(null);
      return stopSettings;
    };
    source.watchRoot = () => stopRoot;
    const dial = useDial(dependencies, testTranslations);
    await state.mounted[0]!();
    dependencies.settings.getValue = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    changed();
    state.unmounted.forEach((callback) => callback());
    finish({ value: { ...defaults, width: 71 } });
    await Promise.resolve();
    await Promise.resolve();
    expect(dial.snapshot.value.settings.width).toBe(defaults.width);
    expect(stopSettings).toHaveBeenCalledTimes(1);
    expect(stopRoot).toHaveBeenCalledTimes(1);
  });
});
