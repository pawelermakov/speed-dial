import type { BackupPorts, IBackupService } from './interfaces';
import { message } from '../../../common/i18n/messages';
import { defaults, type Settings } from '../../settings';
import type { BookmarkNode, FolderChoice, FolderIdentity } from '../../bookmarks';
import { folderTrail, isBookmark, isFolder, matchesFolder } from '../../bookmarks/folders';
import {
  allBackupSections,
  type BackupSelection,
  type BackupBookmark,
  type ImportData,
  type ImportReport,
} from '../entities/models';
import type { MessageText } from '../../../common/i18n/contracts';
import { backupBookmarkUrl, isWebBookmarkUrl } from '../url';
export class BackupService implements IBackupService {
  constructor(private readonly ports: BackupPorts) {}

  private async resolveSyncScope(captured: string | null | undefined, mismatch: MessageText) {
    if (captured === null) return null;
    const current = (await this.ports.settings.sync.getStatus()).scope;
    if (captured !== undefined && captured !== current) throw this.ports.error(mismatch);
    return current;
  }

  reset = async (syncScope?: string | null) => {
    const scope = await this.resolveSyncScope(
      syncScope,
      message('backup.reset.errors.sync_account_changed'),
    );
    await this.ports.settings.saveSettings({
      settings: { ...defaults },
      background: null,
      replace: true,
      syncScope: scope,
    });
    await this.ports.data.clearAssets();
    await this.ports.data.clearAutoNames();
  };
  exportData = async (
    warning: (message: MessageText) => void = () => {},
    selection: BackupSelection = allBackupSections,
  ): Promise<ImportData> => {
    const children =
      (selection.bookmarks || selection.images) && this.ports.source.rootId
        ? await this.ports.data.getChildren((await this.ports.source.rootNode()).id)
        : [];
    const row = async (node: BookmarkNode): Promise<BackupBookmark | undefined> => {
      try {
        backupBookmarkUrl(node.url);
      } catch {
        warning(
          message('backup.export.warnings.unsupported_bookmark_url', { item_name: node.title }),
        );
        return;
      }
      const result: BackupBookmark = { title: node.title, url: node.url! };
      try {
        const cache = selection.images
          ? await this.ports.data.readAssets(node.id, node.url!)
          : undefined;
        for (const key of ['thumbnail', 'favicon'] as const)
          if (cache?.[key]) {
            result[key] = cache[key];
          }
        const marker = await this.ports.data.readAutoName(node.id);
        if (
          selection.bookmarks &&
          isWebBookmarkUrl(result.url) &&
          marker?.url === node.url &&
          node.title === new URL(node.url!).hostname
        )
          result.autoName = true;
      } catch {
        warning(
          message('backup.export.warnings.assets_or_name_unreadable', { item_name: node.title }),
        );
      }
      return result;
    };
    const entries: ImportData['entries'] = [];
    for (const node of children) {
      if (isBookmark(node)) {
        const bookmark = await row(node);
        if (bookmark) entries.push(bookmark);
      } else if (isFolder(node) && !node.unmodifiable) {
        const nested = await this.ports.data.getChildren(node.id),
          rows = [];
        if (nested.some(isFolder))
          warning(
            message('backup.export.warnings.nested_folders_excluded', { item_name: node.title }),
          );
        for (const child of nested.filter(isBookmark)) {
          const bookmark = await row(child);
          if (bookmark) rows.push(bookmark);
        }
        entries.push({ title: node.title, children: rows });
      }
    }
    return {
      entries,
      ...(!selection.bookmarks ? { bookmarks: false as const } : {}),
      ...(selection.settings
        ? { settings: this.ports.validate((await this.ports.settings.getValue())?.value) }
        : {}),
      ...(selection.background
        ? { background: (await this.ports.appearance.readStored())?.blob ?? null }
        : {}),
    };
  };
  importData = async (
    data: ImportData,
    destination: string,
    expectedSettings?: Settings,
    selection: BackupSelection = allBackupSections,
    syncScope?: string | null,
    preview?: FolderChoice[],
  ): Promise<ImportReport> => {
    const settings = selection.settings ? data.settings : undefined;
    const background = selection.background ? data.background : undefined;
    const scope = settings
      ? await this.resolveSyncScope(syncScope, message('backup.import.errors.sync_account_changed'))
      : undefined;
    const includeBookmarks = selection.bookmarks && data.bookmarks !== false;
    const includeImages = selection.images;
    const target =
      includeBookmarks || includeImages
        ? await this.ports.source.folder(destination, preview)
        : undefined;
    const report: ImportReport = { bookmarks: 0, folders: 0, images: 0, warnings: [] };
    const path = preview ? folderTrail(preview, destination) : target ? [target] : [];
    const pathIds = path.map((folder) => folder.id);
    const checkBookmark = (
      node: BookmarkNode | undefined,
      expected: Pick<BookmarkNode, 'parentId' | 'title' | 'url'>,
    ) => {
      if (
        !node ||
        !isBookmark(node) ||
        node.unmodifiable ||
        node.parentId !== expected.parentId ||
        node.title !== expected.title ||
        node.url !== expected.url
      )
        throw this.ports.error(message('backup.import.errors.bookmark_changed'));
    };
    const checkDestination = async (child?: FolderIdentity, bookmark?: BookmarkNode) => {
      // Validate the native branch shown in the preview, not a new baseline
      // taken after confirmation. Labels can coincide or change with locale.
      if (path.at(-1)?.id !== destination)
        throw this.ports.error(message('backup.import.errors.destination_unavailable'));
      const ids = [...pathIds];
      if (child) ids.push(child.id);
      if (bookmark) ids.push(bookmark.id);
      const nodes = await this.ports.source.nodes(ids);
      for (const expected of path) {
        const actual = nodes.get(expected.id);
        if (!actual || !matchesFolder(actual, expected))
          throw this.ports.error(message('backup.import.errors.folder_changed'));
      }
      if (child) {
        const actual = nodes.get(child.id);
        if (!actual || !isFolder(actual) || actual.unmodifiable || actual.parentId !== destination)
          throw this.ports.error(message('backup.import.errors.folder_moved_or_deleted'));
        if (actual.title !== child.title)
          throw this.ports.error(message('backup.import.errors.folder_changed'));
      }
      if (bookmark) checkBookmark(nodes.get(bookmark.id), bookmark);
    };
    if (settings && expectedSettings) {
      const currentSettings = this.ports.validate((await this.ports.settings.getValue())?.value);
      if (
        (Object.keys(defaults) as Array<keyof Settings>).some(
          (key) => currentSettings[key] !== expectedSettings[key],
        )
      )
        throw this.ports.error(message('backup.import.errors.settings_changed'));
    }
    if (target && preview) await checkDestination();
    // Consume existing siblings once, preserving intentional repeated entries in the backup.
    const siblings = new Map<string, BookmarkNode[]>();
    const take = async (parentId: string, title: string, url?: string) => {
      if (!siblings.has(parentId))
        siblings.set(parentId, await this.ports.data.getChildren(parentId));
      const nodes = siblings.get(parentId)!;
      const index = nodes.findIndex(
        (node) =>
          !node.unmodifiable &&
          node.title === title &&
          (url === undefined ? isFolder(node) : isBookmark(node) && node.url === url),
      );
      return index < 0 ? undefined : nodes.splice(index, 1)[0];
    };
    const add = async (row: BackupBookmark, folder?: FolderIdentity) => {
      // Chromium rewrites Firefox about: URLs to unrelated chrome: pages on create.
      if (includeBookmarks && !this.ports.supportsAboutPages && /^about:/i.test(row.url)) {
        report.warnings.push(
          message('backup.export.warnings.unsupported_bookmark_url', { item_name: row.title }),
        );
        return;
      }
      const parentId = folder?.id ?? destination;
      const existing = await take(parentId, row.title, row.url);
      if (!existing && !includeBookmarks) {
        if (row.thumbnail || row.favicon) report.skipped = (report.skipped ?? 0) + 1;
        return;
      }
      await checkDestination(folder);
      const node = existing
        ? await this.ports.source.node(existing.id)
        : await this.ports.data.create({ parentId, title: row.title, url: row.url });
      if (!existing) report.bookmarks++;
      checkBookmark(node, { parentId, title: row.title, url: row.url });
      // A retry reuses this bookmark and must never infer automatic naming for existing rows.
      if (row.autoName && !existing)
        try {
          await this.ports.data.saveAutoName({
            bookmarkId: node.id,
            url: row.url,
            token: crypto.randomUUID(),
          });
        } catch {
          report.warnings.push(
            message('backup.import.warnings.auto_name_save_failed', { item_name: row.title }),
          );
        }
      for (const key of ['thumbnail', 'favicon'] as const)
        if (includeImages && row[key]) {
          const validate = () => checkDestination(folder, node);
          await validate();
          try {
            await this.ports.cache(node.id, row.url, key, row[key], validate);
            report.images++;
          } catch {
            // A changed target interrupts the batch. An isolated cache failure is recoverable.
            await validate();
            report.warnings.push(
              message('backup.import.warnings.image_save_failed', {
                bookmark_name: row.title,
                image_type: key,
              }),
            );
          }
        }
    };
    try {
      for (const entry of includeBookmarks || includeImages ? data.entries : []) {
        if ('url' in entry) await add(entry);
        else {
          const existing = await take(destination, entry.title);
          await checkDestination();
          if (!existing && !includeBookmarks) {
            const missing = entry.children.filter((row) => row.thumbnail || row.favicon).length;
            if (missing) report.skipped = (report.skipped ?? 0) + missing;
            continue;
          }
          const folder = existing
            ? await this.ports.source.node(existing.id)
            : await this.ports.data.create({ parentId: destination, title: entry.title });
          if (!existing) report.folders++;
          if (
            !isFolder(folder) ||
            folder.unmodifiable ||
            folder.parentId !== destination ||
            folder.title !== entry.title
          )
            throw this.ports.error(message('backup.import.errors.folder_changed'));
          for (const child of entry.children) await add(child, folder);
        }
      }
      if (settings)
        await this.ports.settings.saveSettings({
          settings,
          background,
          replace: true,
          syncScope: scope,
        });
      else if (background !== undefined) {
        await this.ports.appearance.save(background);
      }
      if (settings) report.settings = true;
      if (background !== undefined) report.background = true;
    } catch (error) {
      if (preview && !report.bookmarks && !report.folders && !report.images) throw error;
      report.error = message('backup.import.errors.interrupted', {
        error: this.ports.errorText(error),
      });
    }
    return report;
  };
}
