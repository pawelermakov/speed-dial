import 'fake-indexeddb/auto';
import { AutoNameStore } from '../../../modules/bookmarks/adapters/storage/autoNames';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DialDatabase } from '../../../common/infrastructure/database';
import { MockBookmarks } from '../../helpers/bookmarksMock';
import { t } from '../../helpers/i18n';
import { LocalizedError } from '../../../common/i18n/errors';
import { withDataLock } from '../../../common/infrastructure/browser/dataLock';
import { createBookmarksModule } from '../../helpers/bookmarks';
import { type BookmarksService } from '../../../modules/bookmarks';
let db: DialDatabase, api: MockBookmarks, module: BookmarksService;
const create = () =>
  createBookmarksModule({
    database: db,
    bookmarks: api,
    root: { getValue: async () => 'other', setValue: async () => {} },
    lock: withDataLock,
    presentation: { translate: t, error: (message) => new LocalizedError(message) },
  });
beforeEach(async () => {
  db = new DialDatabase('names-' + crypto.randomUUID());
  api = new MockBookmarks();
  module = create();
  await module.source.initialize();
});
afterEach(async () => {
  await db.delete();
});
it('refuses to create or update in a renamed destination before modifying the bookmark', async () => {
  const target = await api.create({ parentId: 'other', title: 'Work' });
  const before = await api.create({
    parentId: 'other',
    title: 'Original',
    url: 'https://original.invalid/',
  });
  await api.update(target.id, { title: 'Archive' });
  const input = {
    parentId: target.id,
    expectedParent: target,
    title: 'Draft',
    url: 'https://draft.invalid/',
  };
  await expect(module.actions.add(input)).rejects.toBeInstanceOf(LocalizedError);
  await expect(module.actions.edit({ id: before.id, ...input })).rejects.toBeInstanceOf(
    LocalizedError,
  );
  expect(await module.source.node(before.id)).toMatchObject(before);
  expect(await api.getChildren(target.id)).toEqual([]);
});
it.each(['add', 'remove', 'reorder'])(
  'rejects a reassigned destination label after sibling %s without touching the draft bookmark',
  async (change) => {
    const first = await api.create({ parentId: 'other', title: 'Work' });
    const second = await api.create({ parentId: 'other', title: 'Work' });
    const url = 'https://draft.invalid/';
    const id = await module.actions.add({ title: 'Original', url });
    const folders = await module.source.destinations();
    const draft = {
      parentId: second.id,
      expectedParent: { ...second, folders },
      title: 'Draft',
      url,
    };
    if (change === 'add') await api.create({ parentId: 'other', title: 'Work (2)' });
    else if (change === 'remove') await api.remove(first.id);
    else await api.move(second.id, { index: 0 });
    await expect(module.actions.add(draft)).rejects.toBeInstanceOf(LocalizedError);
    await expect(module.actions.edit({ id, ...draft })).rejects.toBeInstanceOf(LocalizedError);
    expect(await module.source.node(id)).toMatchObject({ title: 'Original', parentId: 'other' });
    expect(await api.getChildren(second.id)).toEqual([]);
    draft.expectedParent.folders = await module.source.destinations();
    await api.create({ parentId: 'other', title: 'Unrelated' });
    await module.actions.edit({ id, ...draft });
    expect(await module.source.node(id)).toMatchObject({ title: 'Draft', parentId: second.id });
  },
);
it('prunes only orphaned tickets from before the tree read', async () => {
  const store = new AutoNameStore(db);
  const put = (bookmarkId: string, token = bookmarkId) =>
    store.put({ bookmarkId, token, url: 'https://example.com/' });
  await Promise.all(['removed', 'live', 'edited'].map((id) => put(id)));
  const previous = await store.tokens();
  await put('created');
  await put('edited', 'new');
  await store.removeMissing(new Set(['live']), previous);
  expect(await store.tokens()).toEqual(
    new Map([
      ['live', 'live'],
      ['created', 'created'],
      ['edited', 'new'],
    ]),
  );
});
it('preserves a newer ticket when a pending native update fails', async () => {
  const url = 'https://auto.invalid/';
  const id = await module.actions.add({ url, title: '' });
  const newer = { bookmarkId: id, url, token: crypto.randomUUID() };
  vi.spyOn(api, 'update').mockImplementationOnce(async () => {
    await db.autoNames.put(newer);
    throw new Error('Update refused');
  });
  await expect(
    module.actions.edit({ id, url: 'https://different.invalid/', title: '' }),
  ).rejects.toThrow('Update refused');
  expect(await module.actions.autoNameTicket(id)).toEqual(newer);
});
it('retries a captured title after a rejected native write without losing its ticket', async () => {
  const url = 'https://auto.invalid/';
  const id = await module.actions.add({ url, title: '' });
  const ticket = await module.actions.autoNameTicket(id);
  vi.spyOn(api, 'update').mockRejectedValueOnce(new Error('Update refused'));
  await expect(module.actions.applyCapturedTitle(id, url, 'First', ticket)).rejects.toThrow(
    'Update refused',
  );
  expect(await module.actions.autoNameTicket(id)).toEqual(ticket);
  expect((await module.source.node(id)).title).toBe('auto.invalid');
  await module.actions.applyCapturedTitle(
    id,
    url,
    'Second',
    await module.actions.autoNameTicket(id),
  );
  expect((await module.source.node(id)).title).toBe('Second');
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
});
it.each(['success', 'failure'])(
  'keeps a newer ticket during captured title write (%s)',
  async (outcome) => {
    const url = 'https://auto.invalid/';
    const id = await module.actions.add({ url, title: '' });
    const ticket = await module.actions.autoNameTicket(id);
    const newer = { bookmarkId: id, url, token: crypto.randomUUID() };
    const update = api.update.bind(api);
    vi.spyOn(api, 'update').mockImplementationOnce(async (key, change) => {
      await db.autoNames.put(newer);
      if (outcome === 'failure') throw new Error('Update refused');
      return update(key, change);
    });
    const capture = module.actions.applyCapturedTitle(id, url, 'First', ticket);
    if (outcome === 'failure') await expect(capture).rejects.toThrow('Update refused');
    else await capture;
    expect(await module.actions.autoNameTicket(id)).toEqual(newer);
  },
);
it.each(['title', 'url', 'remove'])(
  'does not restore an invalidated ticket when a capture fails during a native %s change',
  async (change) => {
    const url = 'https://auto.invalid/';
    const id = await module.actions.add({ url, title: '' });
    const ticket = await module.actions.autoNameTicket(id);
    const store = new AutoNameStore(db);
    const update = api.update.bind(api);
    vi.spyOn(api, 'update').mockImplementationOnce(async () => {
      if (change === 'remove') {
        await api.remove(id);
        await store.delete(id);
      } else {
        const patch =
          change === 'title' ? { title: 'Manual' } : { url: 'https://changed.invalid/' };
        await update(id, patch);
        await store.invalidate(id, patch);
      }
      throw new Error('Native change');
    });
    await expect(module.actions.applyCapturedTitle(id, url, 'First', ticket)).rejects.toThrow(
      'Native change',
    );
    expect(await module.actions.autoNameTicket(id)).toBeUndefined();
    await module.actions.applyCapturedTitle(id, url, 'Stale', ticket);
    expect(api.update).toHaveBeenCalledTimes(1);
  },
);
it('commits an explicit domain name only after a successful move', async () => {
  const url = 'https://auto.invalid/';
  const folder = await api.create({ parentId: 'other', title: 'Work' });
  const id = await module.actions.add({ url, title: '' });
  const ticket = await module.actions.autoNameTicket(id);
  const edit = { id, url, title: 'auto.invalid', parentId: folder.id, titleEdited: true };
  vi.spyOn(api, 'move').mockRejectedValueOnce(new Error('Move refused'));
  await expect(module.actions.edit(edit)).rejects.toThrow('Move refused');
  expect(await module.actions.autoNameTicket(id)).toEqual(ticket);
  await module.actions.edit(edit);
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
  await module.actions.applyCapturedTitle(id, url, 'Captured title', ticket);
  expect(await module.source.node(id)).toMatchObject({
    title: 'auto.invalid',
    parentId: folder.id,
  });
});
it('leaves an intentionally empty native name untouched on a move', async () => {
  const folder = await api.create({ parentId: 'other', title: 'Destination' });
  const { id } = await api.create({ parentId: 'other', url: 'https://audit.invalid/', title: '' });
  await module.actions.edit({
    id,
    url: 'https://audit.invalid/',
    title: '',
    titleEdited: false,
    parentId: folder.id,
  });
  expect(await module.source.node(id)).toMatchObject({ title: '', parentId: folder.id });
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
});
it.each(['edit', 'capture'])(
  'rechecks the native name after metadata access during %s',
  async (mode) => {
    const url = 'https://audit.invalid/';
    const id = await module.actions.add({ url, title: '' });
    const ticket = await module.actions.autoNameTicket(id);
    const original = AutoNameStore.prototype.get;
    const pending = vi.spyOn(AutoNameStore.prototype, 'get').mockImplementationOnce(function (
      this: AutoNameStore,
      key,
    ) {
      return original.call(this, key).then(async (marker) => {
        await api.update(id, { title: 'External' });
        return marker;
      });
    });
    try {
      if (mode === 'edit')
        await expect(module.actions.edit({ id, url, title: 'Draft' })).rejects.toBeInstanceOf(
          LocalizedError,
        );
      else await module.actions.applyCapturedTitle(id, url, 'Captured title', ticket);
      expect((await module.source.node(id)).title).toBe('External');
      expect(await module.actions.autoNameTicket(id)).toBeUndefined();
    } finally {
      pending.mockRestore();
    }
  },
);
it('creates directly in the selected folder and rejects foreign/stale parents', async () => {
  const folder = await api.create({ parentId: 'other', title: 'Work' });
  const id = await module.actions.add({ url: 'example.com', title: '', parentId: folder.id });
  expect(await module.source.node(id)).toMatchObject({
    parentId: folder.id,
    title: 'example.com',
    url: 'https://example.com/',
  });
  await expect(
    module.actions.add({ url: 'example.com', title: '', parentId: 'missing' }),
  ).rejects.toThrow();
  expect(await module.actions.autoNameTicket(id)).toBeDefined();
});
it('keeps an external change protected when retrying a partial edit', async () => {
  const folder = await api.create({ parentId: 'other', title: 'Work' });
  const id = await module.actions.add({ url: 'https://old.example/', title: 'Old' });
  const move = vi.spyOn(api, 'move').mockRejectedValueOnce(new Error('Move refused'));
  const request = { id, url: 'https://new.example/', title: 'New', parentId: folder.id };
  const partial = await module.actions.edit(request);
  expect(partial).toMatchObject({
    saved: { url: request.url, title: request.title, parentId: 'other' },
    capture: true,
    error: 'Move refused',
  });
  const saved = typeof partial === 'object' ? partial.saved : undefined;
  await api.update(id, { title: 'External change' });
  await expect(module.actions.edit({ ...request, expected: saved })).rejects.toThrowLocalized(
    'другом окне',
  );
  expect(move).toHaveBeenCalledTimes(1);
  expect(await module.source.node(id)).toMatchObject({
    title: 'External change',
    parentId: 'other',
  });
});
it('applies a trustworthy captured title once and preserves explicit domain names and unmarked bookmark titles', async () => {
  for (const title of ['', 'example.com']) {
    const id = await module.actions.add({ url: 'example.com', title });
    const ticket = await module.actions.autoNameTicket(id);
    await module.actions.applyCapturedTitle(
      id,
      'https://example.com/',
      '  Example   Page  ',
      ticket,
    );
    expect((await module.source.node(id)).title).toBe(title || 'Example Page');
    await module.actions.applyCapturedTitle(id, 'https://example.com/', 'Later title', ticket);
    expect((await module.source.node(id)).title).toBe(title || 'Example Page');
  }
  const unmarked = await api.create({
    parentId: 'other',
    url: 'https://example.com/',
    title: 'example.com',
  });
  await module.actions.applyCapturedTitle(
    unmarked.id,
    unmarked.url!,
    'Example Page',
    await module.actions.autoNameTicket(unmarked.id),
  );
  expect((await module.source.node(unmarked.id)).title).toBe('example.com');
});
it('does not apply stale results after manual editing, URL change or deletion', async () => {
  const id = await module.actions.add({ url: 'example.com', title: '' });
  const ticket = await module.actions.autoNameTicket(id);
  await module.actions.edit({
    id,
    url: 'https://example.com/',
    title: 'example.com',
    titleEdited: true,
  });
  await module.actions.applyCapturedTitle(id, 'https://example.com/', 'Page', ticket);
  expect((await module.source.node(id)).title).toBe('example.com');
  await module.actions.edit({ id, url: 'https://new.example/', title: '', titleEdited: true });
  await module.actions.applyCapturedTitle(id, 'https://example.com/', 'Old Page', ticket);
  expect((await module.source.node(id)).title).toBe('new.example');
  const next = await module.actions.autoNameTicket(id);
  await module.actions.remove(await module.source.bookmark(id));
  await module.actions.applyCapturedTitle(id, 'https://new.example/', 'Deleted Page', next);
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
});
it('reports a completed native removal even when local metadata cannot be cleaned', async () => {
  const id = await module.actions.add({ url: 'example.com', title: '' });
  const cleanup = vi
    .spyOn(AutoNameStore.prototype, 'delete')
    .mockRejectedValueOnce(new Error('IndexedDB unavailable'));
  try {
    await expect(module.actions.remove(await module.source.bookmark(id))).resolves.toBeUndefined();
    await expect(module.source.node(id)).rejects.toThrow();
    expect(cleanup).toHaveBeenCalledWith(id);
  } finally {
    cleanup.mockRestore();
  }
});
it('retargets a confirmed automatic domain on URL edits but preserves user names', async () => {
  const id = await module.actions.add({ url: 'example.com', title: '' });
  expect(
    await module.actions.edit({
      id,
      url: 'https://new.example/',
      title: 'example.com',
      titleEdited: false,
    }),
  ).toBe(true);
  expect((await module.source.node(id)).title).toBe('new.example');
  await module.actions.applyCapturedTitle(
    id,
    'https://new.example/',
    'New Page',
    await module.actions.autoNameTicket(id),
  );
  expect((await module.source.node(id)).title).toBe('New Page');
  expect(await module.actions.edit({ id, url: 'https://new.example/', title: 'My name' })).toBe(
    false,
  );
  await module.actions.edit({
    id,
    url: 'https://third.example/',
    title: 'My name',
    titleEdited: false,
  });
  expect((await module.source.node(id)).title).toBe('My name');
});
it.each([
  'Ошибка',
  'Ошибка 503',
  'ОШИБКА: временно недоступно',
  'Error 503',
  '503 Service Unavailable',
  '503 Ошибка сервера',
  'HTTP 503',
  'HTTP/1.1 404',
  '504 Gateway Time-out',
  'HTTP/2 504 Gateway Timeout',
  '408 Request Time-out',
  'HTTP 503: Service Temporarily Unavailable',
  '404 – Страница не найдена',
  '502 Bad Gateway',
  '404 Not Found | nginx',
  '503 Servicio no disponible',
])('ignores %s without giving up the next valid title', async (errorTitle) => {
  const url = 'https://auto.invalid/';
  const id = await module.actions.add({ url, title: '' });
  const ticket = await module.actions.autoNameTicket(id);
  await module.actions.applyCapturedTitle(id, url, errorTitle, ticket);
  expect((await module.source.node(id)).title).toBe('auto.invalid');
  expect(await module.actions.autoNameTicket(id)).toEqual(ticket);
  await module.actions.applyCapturedTitle(id, url, 'Ошибками дело не ограничилось', ticket);
  expect((await module.source.node(id)).title).toBe('Ошибками дело не ограничилось');
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
});
it.each([
  '500 лучших фильмов',
  '404 истории',
  '503 Ошибками дело не ограничилось',
  '503',
  'HTTP 503 handbook',
])('allows a genuine title starting with a number: %s', async (title) => {
  const url = 'https://example.com/';
  const id = await module.actions.add({ url, title: '' });
  await module.actions.applyCapturedTitle(id, url, title, await module.actions.autoNameTicket(id));
  expect((await module.source.node(id)).title).toBe(title);
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
});
it('ignores unsuitable titles and external changes; persists provenance across module instances', async () => {
  const id = await module.actions.add({ url: 'example.com', title: '' });
  const peer = create();
  expect(await peer.actions.autoNameTicket(id)).toEqual(await module.actions.autoNameTicket(id));
  const ticket = await module.actions.autoNameTicket(id);
  for (const title of [
    '',
    'example.com',
    'https://example.com/',
    'Error loading page',
    'Just a moment...',
    'x'.repeat(4097),
  ]) {
    await module.actions.applyCapturedTitle(id, 'https://example.com/', title, ticket);
    expect((await module.source.node(id)).title).toBe('example.com');
  }
  await api.update(id, { title: 'External name' });
  await module.actions.applyCapturedTitle(id, 'https://example.com/', 'Page', ticket);
  expect((await module.source.node(id)).title).toBe('External name');
  await expect(
    module.actions.edit({
      id,
      url: 'https://new.example/',
      title: 'Changed',
      titleEdited: true,
      expected: {
        url: 'https://example.com/',
        title: 'example.com',
        parentId: 'other',
      },
    }),
  ).rejects.toThrowLocalized('другом окне');
});
it('consumes combined Chrome and split Firefox events without deleting our new fallback marker', async () => {
  for (const split of [false, true]) {
    const id = await module.actions.add({ url: 'old.example', title: '' });
    await module.actions.edit({
      id,
      url: 'https://new.example/',
      title: 'old.example',
      titleEdited: false,
    });
    const ticket = await module.actions.autoNameTicket(id);
    if (split) {
      await new AutoNameStore(db).invalidate(id, { url: 'https://new.example/' });
      await new AutoNameStore(db).invalidate(id, { title: 'new.example' });
    } else
      await new AutoNameStore(db).invalidate(id, {
        url: 'https://new.example/',
        title: 'new.example',
      });
    expect((await module.actions.autoNameTicket(id))?.token).toBe(ticket?.token);
    await new AutoNameStore(db).invalidate(id, { title: 'new.example' });
    expect(await module.actions.autoNameTicket(id)).toBeUndefined();
  }
});
it('preserves pending automatic names and assets when only the folder changes', async () => {
  const id = await module.actions.add({ url: 'example.com', title: '' });
  const ticket = await module.actions.autoNameTicket(id);
  const folder = await api.create({ parentId: 'other', title: 'Work' });
  expect(
    await module.actions.edit({
      id,
      url: 'https://example.com/',
      title: 'example.com',
      parentId: folder.id,
      titleEdited: false,
    }),
  ).toBe(false);
  expect((await module.actions.autoNameTicket(id))?.token).toBe(ticket?.token);
  expect((await module.source.node(id)).parentId).toBe(folder.id);
});
it.each(['chrome://settings/', 'about:config', 'file:///C:/Manual%20v2.pdf'])(
  'renames and moves a native bookmark while preserving %s',
  async (url) => {
    const folder = await api.create({ parentId: 'other', title: 'Work' });
    const { id } = await api.create({ parentId: 'other', url, title: 'Original' });
    const update = vi.spyOn(api, 'update');
    const edit = { id, url, title: 'Renamed', parentId: folder.id };

    await expect(module.actions.edit(edit)).resolves.toBe(false);
    expect(update).toHaveBeenCalledExactlyOnceWith(id, { title: 'Renamed' });
    expect(await module.source.node(id)).toMatchObject({
      url,
      title: 'Renamed',
      parentId: folder.id,
    });
    expect(await module.actions.autoNameTicket(id)).toBeUndefined();

    await expect(module.actions.edit({ ...edit, url: 'about:downloads' })).rejects.toThrowLocalized(
      'Разрешены только HTTP/HTTPS адреса',
    );
    expect(update).toHaveBeenCalledTimes(1);
  },
);
it('preserves automatic titles through native intermediate URL/title change events', async () => {
  for (const titleFirst of [true, false]) {
    const id = await module.actions.add({ url: 'old.example', title: '' });
    await module.actions.edit({
      id,
      url: 'https://new.example/',
      title: 'old.example',
      titleEdited: false,
    });
    const ticket = await module.actions.autoNameTicket(id);
    await new AutoNameStore(db).invalidate(
      id,
      titleFirst
        ? { title: 'new.example', url: 'https://old.example/' }
        : { title: 'old.example', url: 'https://new.example/' },
    );
    expect((await module.actions.autoNameTicket(id))?.token).toBe(ticket?.token);
    await new AutoNameStore(db).invalidate(id, {
      title: 'new.example',
      url: 'https://new.example/',
    });
    expect((await module.actions.autoNameTicket(id))?.token).toBe(ticket?.token);
    await module.actions.applyCapturedTitle(
      id,
      'https://new.example/',
      'Native captured title',
      ticket,
    );
    expect((await module.source.node(id)).title).toBe('Native captured title');
  }
});
it('still invalidates provenance for an external change during a pending URL edit', async () => {
  const id = await module.actions.add({ url: 'old.example', title: '' });
  await module.actions.edit({
    id,
    url: 'https://new.example/',
    title: 'old.example',
    titleEdited: false,
  });
  await new AutoNameStore(db).invalidate(id, { title: 'new.example', url: 'https://old.example/' });
  await new AutoNameStore(db).invalidate(id, {
    title: 'External title',
    url: 'https://old.example/',
  });
  expect(await module.actions.autoNameTicket(id)).toBeUndefined();
});
