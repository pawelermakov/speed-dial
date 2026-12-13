import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DialDatabase } from '../../common/infrastructure/database';
import { withDataLock } from '../../common/infrastructure/browser/dataLock';
import * as decoder from '../../modules/bookmarks/adapters/api/faviconColor';
import { BookmarkAssetStore } from '../../modules/bookmarks/adapters/storage/assets';
import { createDialFixture, type DialFixture } from '../helpers/dialFixture';
import { MockBookmarks } from '../helpers/bookmarksMock';
let db: DialDatabase, api: MockBookmarks, fixture: DialFixture;
beforeEach(async () => {
  vi.spyOn(decoder, 'readFaviconColor').mockResolvedValue('#123456');
  db = new DialDatabase('names-' + crypto.randomUUID());
  api = new MockBookmarks();
  fixture = createDialFixture(
    db,
    {
      getValue: async () => null,
      prepareWrite: async () => ({ commit: async () => async () => {} }),
    },
    api,
    { getValue: async () => 'other', setValue: async () => {} },
  );
  await fixture.snapshots.initialize();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete();
});

const image = (content: string) => new Blob([content], { type: 'image/png' });
it.each(['delete', 'change URL', 'reset', 'import', 'replace'])(
  'does not revive a stale favicon when a second writer performs %s during decode',
  async (operation) => {
    const url = 'https://example.com/';
    const { actions, source } = fixture.bookmarks;
    const id = await actions.add({ url, title: 'Test' });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    vi.mocked(decoder.readFaviconColor).mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const stale = actions.cache(id, url, 'favicon', image('old'));
    await entered.promise;
    const peer = new DialDatabase(db.name);
    try {
      const store = new BookmarkAssetStore(peer);
      await withDataLock(async () => {
        switch (operation) {
          case 'delete':
            await actions.remove(await source.bookmark(id));
            break;
          case 'change URL':
            await api.update(id, { url: 'https://updated.example/' });
            await store.remove(id, 'https://updated.example/');
            break;
          case 'reset':
            await fixture.backup.reset();
            break;
          case 'import':
            await fixture.backup.importData(
              {
                entries: [{ title: 'Test', url, favicon: image('new') }],
              },
              'other',
            );
            break;
          case 'replace':
            await store.put(id, url, 'favicon', image('new'));
            break;
        }
      });
      release.resolve('#999999');
      if (operation === 'delete' || operation === 'change URL')
        await expect(stale).rejects.toThrow();
      else await expect(stale).resolves.toBe(false);
      const row = await store.getStored(id, url);
      if (operation === 'import' || operation === 'replace') {
        expect(await row?.favicon?.text()).toBe('new');
        expect(row?.faviconColor).toBe('#123456');
      } else expect(row).toBeUndefined();
    } finally {
      release.resolve('#999999');
      peer.close();
    }
  },
);

it('rechecks the live bookmark after decode even before native cleanup runs', async () => {
  const { actions } = fixture.bookmarks;
  const url = 'https://example.com/';
  const id = await actions.add({ url, title: 'Test' });
  vi.mocked(decoder.readFaviconColor).mockImplementationOnce(async () => {
    await api.update(id, { url: 'https://updated.example/' });
    return '#123456';
  });
  await expect(actions.cache(id, url, 'favicon', image('old'))).rejects.toThrowLocalized(
    'изменена',
  );
  expect(await db.tileAssets.count()).toBe(0);
});

it('invalidates an initial fetch on reset and lets a manual icon win while it is loading', async () => {
  const { actions } = fixture.bookmarks;
  const url = 'https://example.com/';
  const id = await actions.add({ url, title: 'Test' });
  for (const step of ['reset', 'refresh']) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Blob>();
    const initial = actions.cache(id, url, 'favicon', () => {
      entered.resolve();
      return release.promise;
    });
    await entered.promise;
    expect(await db.tileAssets.count()).toBe(0);
    if (step === 'reset') await withDataLock(() => fixture.backup.reset());
    else await actions.cache(id, url, 'favicon', image('manual'));
    release.resolve(image('initial'));
    expect(await initial).toBe(false);
    const row = await db.tileAssets.get([id, url]);
    if (step === 'reset') expect(row).toBeUndefined();
    else expect(await row?.favicon?.text()).toBe('manual');
  }
});
it('rejects delayed images after moving or renaming and clears provenance on reset', async () => {
  const id = await fixture.bookmarks.actions.add({ url: 'example.com', title: '' });
  const expected = await fixture.bookmarks.source.bookmark(id);
  await api.update(id, { title: 'External' });
  await expect(
    fixture.bookmarks.actions.cache(
      id,
      expected.url!,
      'thumbnail',
      new Blob(['x'], { type: 'image/png' }),
      expected,
    ),
  ).rejects.toThrowLocalized('изменена');
  await fixture.backup.reset();
  expect(await fixture.bookmarks.actions.autoNameTicket(id)).toBeUndefined();
});
