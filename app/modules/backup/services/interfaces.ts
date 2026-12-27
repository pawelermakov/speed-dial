import type { Settings, ISettingsService } from '../../settings';
import type { IAppearanceService } from '../../appearance';
import type { BookmarksDataPort, BookmarkNode, FolderChoice } from '../../bookmarks';
import type { MessageText } from '../../../common/i18n/contracts';
import type { BackupSelection, ImportData, ImportReport } from '../entities/models';

export interface BackupPorts {
  supportsAboutPages: boolean;
  source: {
    readonly rootId: string | null;
    rootNode(): Promise<BookmarkNode>;
    folder(id: string, preview?: FolderChoice[]): Promise<BookmarkNode>;
    node(id: string): Promise<BookmarkNode>;
    nodes(ids: string[]): Promise<Map<string, BookmarkNode>>;
  };
  cache(
    id: string,
    url: string,
    resource: 'favicon' | 'thumbnail',
    blob: Blob,
    validateBeforeWrite: () => Promise<void>,
  ): Promise<void>;
  data: BookmarksDataPort;
  settings: Pick<ISettingsService, 'getValue' | 'saveSettings' | 'sync'>;
  appearance: Pick<IAppearanceService, 'readStored' | 'save'>;
  validate(input: unknown): Settings;
  error(message: MessageText): Error;
  errorText(error: unknown): MessageText;
}

export interface IBackupService {
  reset(syncScope?: string | null): Promise<void>;
  exportData(
    warning?: (message: MessageText) => void,
    selection?: BackupSelection,
  ): Promise<ImportData>;
  importData(
    data: ImportData,
    destination: string,
    expectedSettings?: Settings,
    selection?: BackupSelection,
    syncScope?: string | null,
    preview?: FolderChoice[],
  ): Promise<ImportReport>;
}
