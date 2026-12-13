import Dexie, { type Table } from 'dexie';
import type { SharedAssetRecord, TileAssetRecord } from './models';
export class DialDatabase extends Dexie {
  autoNames!: Table<
    {
      bookmarkId: string;
      url: string;
      token: string;
      pendingEdit?: { url: boolean; title: boolean; previousUrl?: string; previousTitle?: string };
    },
    string
  >;
  tileAssets!: Table<TileAssetRecord, [string, string]>;
  assets!: Table<SharedAssetRecord, string>;
  constructor(name = 'SpeedDialX') {
    super(name);
    this.version(3).stores({
      assets: 'key',
      tileAssets: '[bookmarkId+url],bookmarkId',
      autoNames: 'bookmarkId',
    });
  }
}
