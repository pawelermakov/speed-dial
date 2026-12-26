import { message } from '../common/i18n/messages';
import { LocalizedError, errorMessage } from '../common/i18n/errors';
import { type MessageText } from '../common/i18n/contracts';
import { ref, shallowRef } from 'vue';
import type {
  Bookmark,
  Folder,
  IBookmarksSource,
  IBookmarkActions,
  BookmarksDataPort,
  IBookmarkCaptureService,
  PartialBookmarkEdit,
} from '../modules/bookmarks';
import { normalizeUrl } from '../common/helpers/url';
import { folderOptionLabels } from '../modules/bookmarks/folders';
import type { DialState } from './screenTypes';
import type { Ref } from 'vue';

export function useBookmarkActions({
  editorVersion = ref(0),
  source,
  bookmarkActions,
  data,
  loadCapture,
  snapshot,
  disabled,
  notice,
  run,
  refresh,
  announce,
  revision,
  searching,
}: Pick<DialState, 'snapshot' | 'notice' | 'run' | 'refresh' | 'announce' | 'revision'> & {
  editorVersion?: Ref<number>;
  source: Pick<IBookmarksSource, 'rootNode' | 'choices' | 'bookmark' | 'parent'>;
  bookmarkActions: Pick<IBookmarkActions, 'add' | 'edit' | 'reorder'>;
  data: Pick<BookmarksDataPort, 'getChildren'>;
  loadCapture(): Promise<IBookmarkCaptureService>;
  disabled: Readonly<Ref<boolean>>;
  searching: Readonly<Ref<boolean>>;
}) {
  const capturing = ref(false);
  const savingBookmark = ref(false);
  const bookmarkDialog = ref(false);
  const editing = shallowRef<Bookmark>();
  const dialogError = ref<MessageText>('');
  const folderError = ref<MessageText>('');
  const dialogFolders = ref<Folder[]>([]);
  let pendingCapture = false;
  async function openBookmark(bookmark?: Bookmark) {
    if (disabled.value || bookmarkDialog.value) return;
    const request = ++editorVersion.value;
    try {
      const root = await source.rootNode();
      if (request !== editorVersion.value) return;
      const [choices, children, selected] = await Promise.all([
        source.choices(),
        data.getChildren(root.id),
        bookmark && source.bookmark(bookmark.id),
      ]);
      if (request !== editorVersion.value || disabled.value) return;
      const choiceIds = new Set(choices.map((choice) => choice.id));
      const rootTitle = choices.find((row) => row.id === root.id)?.title || root.title;
      dialogFolders.value = folderOptionLabels([
        { id: root.id, path: rootTitle, index: -1 },
        ...children
          .filter((row) => !row.url && choiceIds.has(row.id))
          .map((row) => ({
            id: row.id,
            path: row.title === rootTitle ? rootTitle + ' / ' + row.title : row.title,
            index: row.index ?? 0,
          })),
      ]).map(({ id, label, index }) => ({ id, title: label, index }));
      editing.value = bookmark && selected ? { ...bookmark, ...selected } : undefined;
      pendingCapture = false;
      dialogError.value = '';
      folderError.value = '';
      bookmarkDialog.value = true;
    } catch (error) {
      if (request === editorVersion.value) notice.value = errorMessage(error);
    }
  }

  async function saveBookmark(value: {
    url: string;
    title: string;
    capture: boolean;
    parentId?: string;
    titleEdited: boolean;
  }) {
    if (disabled.value) return;
    savingBookmark.value = true;
    dialogError.value = '';
    folderError.value = '';
    try {
      const selected = editing.value;
      const url = selected?.url === value.url ? value.url : normalizeUrl(value.url);
      try {
        await source.parent(value.parentId);
      } catch (error) {
        folderError.value = errorMessage(error);
        return;
      }
      const idResult = { id: selected?.id ?? '' };
      let capture = !selected && value.capture;
      let partial: PartialBookmarkEdit | undefined;
      if (
        !(await run(async () => {
          if (selected) {
            const result = await bookmarkActions.edit({
              id: selected.id,
              url,
              title: value.title,
              parentId: value.parentId,
              titleEdited: value.titleEdited,
              expected: selected,
            });
            if (typeof result === 'boolean') capture = result || pendingCapture;
            else partial = result;
          } else
            idResult.id = await bookmarkActions.add({
              url,
              title: value.title,
              parentId: value.parentId,
            });
        }))
      ) {
        dialogError.value = notice.value;
        return;
      }
      if (partial && selected) {
        editing.value = { ...selected, ...partial.saved };
        pendingCapture ||= partial.capture;
        dialogError.value = message('bookmarks.errors.saved_but_move_failed', {
          error: partial.error,
        });
        return;
      }
      bookmarkDialog.value = false;
      if (capture) {
        capturing.value = true;
        try {
          await updateImages(idResult.id, normalizeUrl(url));
        } catch (error) {
          notice.value = message('bookmarks.notices.saved_with_warning', {
            error: errorMessage(error),
          });
        } finally {
          capturing.value = false;
        }
      }
    } catch (error) {
      dialogError.value = errorMessage(error);
    } finally {
      savingBookmark.value = false;
    }
  }
  function reorder(ids: string[], expected: string[], dragRevision: number) {
    const parent = snapshot.value.activeId;
    if (!searching.value)
      void run(() => {
        if (dragRevision !== revision.value)
          throw new LocalizedError(message('bookmarks.errors.list_changed_before_drop'));
        return bookmarkActions.reorder(ids, expected, parent);
      });
  }
  async function updateImages(id: string, url: string) {
    let capture: IBookmarkCaptureService;
    try {
      capture = await loadCapture();
    } catch {
      throw new LocalizedError(message('capture.errors.background_interrupted'));
    }
    await capture.updateImages(id, url, { refresh, announce });
  }

  return {
    capturing,
    savingBookmark,
    bookmarkDialog,
    editing,
    dialogError,
    folderError,
    dialogFolders,
    openBookmark,
    saveBookmark,
    reorder,
    updateImages,
  };
}
