import { message } from '../../../../common/i18n/messages';
import { LocalizedError } from '../../../../common/i18n/errors';
import type { DialDatabase } from '../../../../common/infrastructure/database';
import type { AssetsPort, AssetSource } from '../../services/interfaces';
import type { BookmarkAssets } from '../../entities/models';
import { readFaviconColor } from '../api/faviconColor';
function valid(blob: unknown): blob is Blob {
  return (
    blob instanceof Blob &&
    /^image\/(png|jpeg|webp|gif|bmp|avif|x-icon|vnd.microsoft.icon)$/.test(blob.type) &&
    blob.size <= 20 * 1024 * 1024
  );
}
// Optional, reproducible tile resources. This store never reads or mutates browser bookmarks.
export class BookmarkAssetStore implements AssetsPort {
  constructor(
    private db: DialDatabase,
    private colorOf = readFaviconColor,
  ) {}
  async getStored(bookmarkId: string, url: string): Promise<BookmarkAssets | undefined> {
    return this.db.tileAssets.get([bookmarkId, url]);
  }
  async get(bookmarkId: string, url: string): Promise<BookmarkAssets | undefined> {
    try {
      return await this.prepare(await this.db.tileAssets.get([bookmarkId, url]));
    } catch {
      return undefined;
    }
  }
  async getMany(keys: Array<[string, string]>): Promise<Array<BookmarkAssets | undefined>> {
    if (!keys.length) return [];
    try {
      // bulkGet shares one readonly transaction instead of opening one per tile.
      const rows = await this.db.tileAssets.bulkGet(keys);
      return await Promise.all(rows.map((row) => this.prepare(row)));
    } catch {
      return keys.map(() => undefined);
    }
  }
  private async prepare(row: BookmarkAssets | undefined): Promise<BookmarkAssets | undefined> {
    try {
      if (!row) return undefined;
      const { bookmarkId, url } = row;
      if (row && valid(row.favicon)) {
        if (row.faviconColor === undefined) {
          let resolved = false;
          try {
            row.faviconColor = (await this.colorOf(row.favicon)) ?? null;
            resolved = true;
          } catch {
            row.faviconColor = undefined;
          }
          // Retry unresolved colors without overwriting an icon updated during decoding.
          if (resolved)
            await this.db
              .transaction('rw', this.db.tileAssets, async () => {
                const latest = await this.db.tileAssets.get([bookmarkId, url]);
                if (latest && latest.faviconUpdatedAt === row.faviconUpdatedAt)
                  await this.db.tileAssets.update([bookmarkId, url], {
                    faviconColor: row.faviconColor,
                  });
              })
              .catch(() => {});
        }
      } else if (row) row.faviconColor = null;
      return row
        ? {
            ...row,
            thumbnail: valid(row.thumbnail) ? row.thumbnail : undefined,
            favicon: valid(row.favicon) ? row.favicon : undefined,
          }
        : undefined;
    } catch {
      return undefined;
    }
  }
  async put(
    bookmarkId: string,
    url: string,
    resource: 'thumbnail' | 'favicon',
    source: AssetSource,
    commit: (write: () => Promise<boolean>) => Promise<boolean> = (write) => write(),
    onlyIfMissing = false,
  ) {
    const table = this.db.tileAssets;
    const key: [string, string] = [bookmarkId, url];
    const request = resource === 'favicon' ? 'faviconRequest' : 'thumbnailRequest';
    // Missing icons are fetched on every cold start. Avoid creating a cache
    // entry for them until an actual image arrives.
    const token = onlyIfMissing ? await this.resetToken() : crypto.randomUUID();
    if (!onlyIfMissing) {
      // A newer refresh, import or cleanup invalidates this reservation.
      await this.db.transaction('rw', table, async () => {
        const current = await table.get(key);
        await table.put({ ...current, bookmarkId, url, [request]: token });
      });
    }
    let finished = false;
    try {
      const blob = typeof source === 'function' ? await source() : source;
      if (!blob) return false;
      if (!valid(blob)) throw new LocalizedError(message('images.errors.unsupported'));
      let color: string | null | undefined;
      if (resource === 'favicon') {
        try {
          color = (await this.colorOf(blob)) ?? null;
        } catch {
          /* Retry a transient decoder failure on a subsequent read. */
        }
      }
      const saved = await commit(() =>
        this.db.transaction('rw', table, this.db.assets, async () => {
          const row = (await table.get(key)) ?? { bookmarkId, url };
          if (onlyIfMissing) {
            if (valid(row[resource]) || (await this.resetToken()) !== token) return false;
          } else {
            if (row[request] !== token) return false;
            delete row[request];
          }
          const updatedAt = resource === 'favicon' ? 'faviconUpdatedAt' : 'thumbnailUpdatedAt';
          row[resource] = blob;
          row[updatedAt] = Math.max(Date.now(), (row[updatedAt] ?? 0) + 1);
          if (resource === 'favicon') row.faviconColor = color;
          await table.put(row);
          return true;
        }),
      );
      finished = true;
      return saved;
    } finally {
      if (!finished && !onlyIfMissing)
        await this.db.transaction('rw', table, async () => {
          const row = await table.get(key);
          if (!row || row[request] !== token) return;
          delete row[request];
          if (!row.thumbnail && !row.favicon && !row.thumbnailRequest && !row.faviconRequest)
            await table.delete(key);
          else await table.put(row);
        });
    }
  }
  async remove(bookmarkId: string, keepUrl?: string) {
    const rows = this.db.tileAssets.where('bookmarkId').equals(bookmarkId);
    if (keepUrl !== undefined) await rows.and((row) => row.url !== keepUrl).delete();
    else await rows.delete().catch(() => {});
  }
  async removeMissing(liveIds: ReadonlySet<string>) {
    const orphaned = (await this.db.tileAssets.orderBy('bookmarkId').uniqueKeys()).filter(
      (id): id is string => typeof id === 'string' && !liveIds.has(id),
    );
    if (orphaned.length) await this.db.tileAssets.where('bookmarkId').anyOf(orphaned).delete();
  }
  private async resetToken() {
    const row = await this.db.assets.get('tileCacheReset');
    return row && 'token' in row ? row.token : undefined;
  }
  async clear() {
    await this.db.transaction('rw', this.db.tileAssets, this.db.assets, async () => {
      await this.db.tileAssets.clear();
      await this.db.assets.put({ key: 'tileCacheReset', token: crypto.randomUUID() });
    });
  }
}
