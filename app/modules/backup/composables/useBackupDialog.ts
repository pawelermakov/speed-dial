import { useUiI18n } from '../../../common/i18n';
import { joinMessages, message } from '../../../common/i18n/messages';
import { LocalizedError, errorMessage } from '../../../common/i18n/errors';
import { type MessageText } from '../../../common/i18n/contracts';
import { computed, nextTick, onMounted, ref, shallowRef } from 'vue';

import { folderOptionLabels, folderTrail } from '../../bookmarks/folders';

import { allBackupSections, type BackupSelection } from '../entities/models';
import type { FolderChoice, FolderIdentity } from '../../bookmarks';
import type { ImportData, ImportReport, PreparedExport } from '../entities/models';
import type { Settings } from '../../settings';

export interface BackupDialogProps {
  rootId: string | null;
  settings: Settings;
  choices: () => Promise<FolderChoice[]>;
  prepareExport: () => Promise<PreparedExport>;
  exportData: (
    selection: BackupSelection,
    prepared: PreparedExport,
  ) => Promise<{ text: string; warnings: MessageText[] }>;
  importData: (
    data: ImportData,
    id: string,
    expected: Settings,
    selection: BackupSelection,
    expectedPath?: FolderIdentity[],
  ) => Promise<ImportReport>;
  resetData: () => Promise<void>;
}
export function useBackupDialog(
  props: BackupDialogProps,
  {
    backupLimits,
    parseImport,
    validateImportImages,
    downloadExport,
  }: {
    backupLimits: { file: number };
    parseImport(text: string): ImportData;
    validateImportImages(data: ImportData): Promise<void>;
    downloadExport(text: string): void;
  },
) {
  const { t } = useUiI18n();

  const stage = ref<'home' | 'export' | 'import' | 'reset' | 'result'>('home'),
    busy = ref(false),
    status = ref<MessageText>(''),
    error = ref<MessageText>(''),
    folderError = ref<MessageText>('');
  const result = shallowRef<{
    title: MessageText;
    warning: boolean;
    summary?: MessageText;
    stats?: Pick<ImportReport, 'bookmarks' | 'folders' | 'images'>;
  }>();
  const resultStats = computed(() =>
    [
      {
        get label() {
          return t('bookmarks.title');
        },
        value: result.value?.stats?.bookmarks ?? 0,
      },
      {
        get label() {
          return t('folders.title');
        },
        value: result.value?.stats?.folders ?? 0,
      },
      {
        get label() {
          return t('images.title');
        },
        value: result.value?.stats?.images ?? 0,
      },
    ].filter((row) => row.value > 0),
  );
  const done = ref<HTMLButtonElement>();
  const fileInput = ref<HTMLInputElement>(),
    heading = ref<HTMLElement>(),
    homeAction = ref<HTMLButtonElement>();
  const folders = ref<FolderChoice[]>([]),
    destination = ref(props.rootId ?? '');
  const prepared = shallowRef<PreparedExport>();
  const transferData = computed(() =>
    stage.value === 'export' ? prepared.value?.data : data.value,
  );
  const data = shallowRef<ImportData>(),
    expected = shallowRef<Settings>();
  const folderLabels = computed(() => folderOptionLabels(folders.value));
  const selection = ref<BackupSelection>({ ...allBackupSections });
  const options = [
    {
      key: 'bookmarks',
      get label() {
        return t('backup.sections.bookmarks_and_folders');
      },
    },
    {
      key: 'images',
      get label() {
        return t('backup.sections.bookmark_images');
      },
    },
    {
      key: 'settings',
      get label() {
        return t('settings.title');
      },
    },
    {
      key: 'background',
      get label() {
        return t('background.title');
      },
    },
  ] as const;
  const available = computed<BackupSelection>(() =>
    stage.value === 'export'
      ? { ...allBackupSections, images: rows.value.some((row) => row.thumbnail || row.favicon) }
      : {
          bookmarks: data.value?.bookmarks !== false,
          images: rows.value.some((row) => row.thumbnail || row.favicon),
          settings: !!data.value?.settings,
          background: data.value?.background !== undefined,
        },
  );
  const hasSelection = computed(() =>
    options.some((row) => selection.value[row.key] && available.value[row.key]),
  );
  const needsDestination = computed(() => selection.value.bookmarks || selection.value.images);
  const appliedMessage = (report: ImportReport) =>
    report.settings && report.background
      ? message('backup.result.settings_and_background_applied')
      : report.settings
        ? message('backup.result.settings_applied')
        : report.background
          ? message('backup.result.background_applied')
          : '';
  async function chooseExport() {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    status.value = '';
    try {
      prepared.value = await props.prepareExport();
      stage.value = 'export';
      selection.value = { ...available.value };
    } catch (cause) {
      error.value = errorMessage(cause);
    } finally {
      busy.value = false;
      await focus();
    }
  }
  const rows = computed(
    () => transferData.value?.entries.flatMap((row) => ('url' in row ? [row] : row.children)) ?? [],
  );
  const counts = computed(() => ({
    bookmarks: rows.value.length,
    folders: transferData.value?.entries.filter((row) => !('url' in row)).length ?? 0,
    thumbnails: rows.value.filter((row) => row.thumbnail).length,
    favicons: rows.value.filter((row) => row.favicon).length,
  }));
  async function loadFolders() {
    try {
      folders.value = await props.choices();
      folderError.value = '';
      // Never redirect a retry to an unrelated folder when the selected ID is gone.
      if (!folders.value.some((row) => row.id === destination.value)) destination.value = '';
    } catch {
      folderError.value = message('backup.import.errors.load_destinations');
    }
  }

  async function focus() {
    await nextTick();
    if (stage.value === 'result') done.value?.focus();
    else heading.value?.focus();
  }
  function complete(
    title: MessageText,
    warning = false,
    summary?: MessageText,
    stats?: Pick<ImportReport, 'bookmarks' | 'folders' | 'images'>,
  ) {
    result.value = { title, warning, summary, stats };
    stage.value = 'result';
  }
  async function back() {
    if (busy.value) return;
    stage.value = 'home';
    data.value = undefined;
    prepared.value = undefined;
    result.value = undefined;
    error.value = '';
    status.value = '';
    await nextTick();
    homeAction.value?.focus();
  }
  async function exportFile() {
    if (busy.value || !hasSelection.value || !prepared.value) return;
    busy.value = true;
    error.value = '';
    status.value = message('backup.export.status.creating');
    try {
      const backup = await props.exportData({ ...selection.value }, prepared.value);
      const exported = JSON.parse(backup.text),
        rows = exported.entries.flatMap(
          (row: { url?: string; children?: Array<{ thumbnail?: string; favicon?: string }> }) =>
            row.url ? [row] : (row.children ?? []),
        );
      const stats = {
        bookmarks: selection.value.bookmarks ? rows.length : 0,
        folders: selection.value.bookmarks
          ? exported.entries.filter((row: { url?: string }) => !row.url).length
          : 0,
        images: rows.reduce(
          (sum: number, row: { thumbnail?: string; favicon?: string }) =>
            sum + Number(!!row.thumbnail) + Number(!!row.favicon),
          0,
        ),
      };
      // Serialization may have skipped the last damaged or unreadable image.
      if (
        !stats.images &&
        !stats.bookmarks &&
        !stats.folders &&
        !exported.settings &&
        !Object.hasOwn(exported, 'background')
      )
        throw new LocalizedError(
          joinMessages([...backup.warnings, message('backup.export.errors.no_data')]),
        );
      downloadExport(backup.text);
      status.value = joinMessages([
        stats.bookmarks
          ? message('backup.export.result.bookmarks', { count: stats.bookmarks })
          : '',
        stats.folders ? message('backup.export.result.folders', { count: stats.folders }) : '',
        stats.images ? message('backup.export.result.images', { count: stats.images }) : '',
        exported.settings ? message('backup.export.result.settings_included') : '',
        Object.hasOwn(exported, 'background')
          ? message('backup.export.result.background_included')
          : '',
        message('backup.export.result.download_started'),
      ]);
      if (backup.warnings.length) error.value = joinMessages(backup.warnings);
      complete(
        backup.warnings.length
          ? message('backup.export.result.with_warnings')
          : message('backup.export.result.complete'),
        !!backup.warnings.length,
        message('backup.export.result.download_started'),
        stats,
      );
    } catch (cause) {
      status.value = '';
      error.value = errorMessage(cause);
    } finally {
      busy.value = false;
      await focus();
    }
  }
  async function read(event: Event) {
    const input = event.target as HTMLInputElement,
      file = input.files?.[0];
    input.value = '';
    if (!file || busy.value) return;
    busy.value = true;
    error.value = '';
    status.value = '';
    try {
      if (file.size > backupLimits.file)
        throw new LocalizedError(message('backup.errors.file_too_large'));
      const parsed = parseImport(await file.text());
      await validateImportImages(parsed);
      await loadFolders();
      data.value = parsed;
      expected.value = { ...props.settings };
      stage.value = 'import';
      selection.value = { ...available.value };
      if (!hasSelection.value) {
        stage.value = 'home';
        throw new LocalizedError(message('backup.import.errors.no_data'));
      }
    } catch (cause) {
      error.value = errorMessage(cause);
    } finally {
      busy.value = false;
      await focus();
    }
  }
  async function importFile() {
    if (
      busy.value ||
      !data.value ||
      !hasSelection.value ||
      (needsDestination.value && (!destination.value || !!folderError.value)) ||
      !expected.value
    )
      return;
    busy.value = true;
    error.value = '';
    status.value = message('backup.import.status.importing');
    try {
      const expectedPath = needsDestination.value
        ? folderTrail(folders.value, destination.value)
        : undefined;
      if (needsDestination.value && !expectedPath?.length)
        throw new LocalizedError(message('backup.import.errors.destination_unavailable'));
      const report = await props.importData(
        data.value,
        destination.value,
        expected.value,
        {
          ...selection.value,
        },
        expectedPath,
      );
      status.value = joinMessages([
        report.bookmarks
          ? message('backup.import.result.bookmarks', { count: report.bookmarks })
          : '',
        report.folders ? message('backup.import.result.folders', { count: report.folders }) : '',
        report.images ? message('backup.import.result.images', { count: report.images }) : '',
        appliedMessage(report),
        report.skipped
          ? message('backup.import.result.unmatched_bookmarks', { count: report.skipped })
          : '',
      ]);
      if (report.error || report.warnings.length)
        error.value = message('backup.import.result.partial_data_kept', {
          error: joinMessages([report.error, ...report.warnings.slice(0, 3)]),
        });
      complete(
        report.error
          ? message('backup.import.result.interrupted')
          : report.warnings.length
            ? message('backup.import.result.with_warnings')
            : message('backup.import.result.complete'),
        !!report.error || !!report.warnings.length,
        report.error
          ? report.bookmarks || report.folders || report.images
            ? message('backup.import.result.some_data_restored')
            : message('backup.import.result.no_data_added')
          : joinMessages([
              report.warnings.length ? message('backup.import.result.some_data_failed') : '',
              appliedMessage(report),
              report.skipped
                ? message('backup.import.result.unmatched_bookmarks', { count: report.skipped })
                : '',
            ]) ||
              (report.images || report.bookmarks || report.folders
                ? message('backup.import.result.selected_data_restored')
                : message('backup.import.result.no_new_data')),
        { bookmarks: report.bookmarks, folders: report.folders, images: report.images },
      );
      data.value = undefined;
    } catch (cause) {
      status.value = '';
      error.value = errorMessage(cause);
      if (needsDestination.value) {
        await loadFolders();
        if (!destination.value && !folderError.value)
          error.value = message('folders.errors.destination_changed');
      }
    } finally {
      busy.value = false;
      await focus();
    }
  }
  async function reset() {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    status.value = message('backup.reset.status.resetting');
    try {
      await props.resetData();
      status.value = message('backup.reset.result.full_summary');
      complete(
        message('backup.reset.result.complete'),
        false,
        message('backup.reset.result.summary'),
      );
    } catch (cause) {
      status.value = '';
      const failure = errorMessage(cause);
      if (
        typeof failure !== 'string' &&
        'key' in failure &&
        failure.key === 'backup.reset.errors.sync_account_changed'
      ) {
        error.value = failure;
      } else {
        error.value = message('backup.reset.errors.partial_failure', { error: failure });
        complete(message('backup.reset.result.incomplete'), true);
      }
    } finally {
      busy.value = false;
      await focus();
    }
  }

  onMounted(loadFolders);

  return {
    focus,
    stage,
    busy,
    status,
    error,
    folderError,
    result,
    resultStats,
    done,
    fileInput,
    heading,
    homeAction,
    folders,
    destination,
    prepared,
    data,
    folderLabels,
    selection,
    options,
    available,
    hasSelection,
    needsDestination,
    chooseExport,
    counts,
    back,
    exportFile,
    read,
    importFile,
    reset,
  };
}
