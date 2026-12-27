import type { BackupPorts } from './services/interfaces';
import { validateSettings } from '../settings/schema';
import { LocalizedError, errorMessage } from '../../common/i18n/errors';
import { BackupService } from './services/backup';

export interface BackupDependencies {
  bookmarks: {
    source: BackupPorts['source'];
    data: BackupPorts['data'];
    actions: { restoreAsset: BackupPorts['cache'] };
  };
  settings: BackupPorts['settings'];
  appearance: BackupPorts['appearance'];
}

export function New({ bookmarks, settings, appearance }: BackupDependencies) {
  return new BackupService({
    supportsAboutPages: import.meta.env.BROWSER !== 'chrome',
    source: bookmarks.source,
    cache: bookmarks.actions.restoreAsset.bind(bookmarks.actions),
    data: bookmarks.data,
    settings,
    appearance,
    validate: validateSettings,
    error: (message) => new LocalizedError(message),
    errorText: errorMessage,
  });
}

export * from './entities';
export * from './services';
