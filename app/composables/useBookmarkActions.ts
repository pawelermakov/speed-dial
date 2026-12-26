import { message } from '../common/i18n/messages';
import { LocalizedError, errorMessage } from '../common/i18n/errors';
import { type MessageText } from '../common/i18n/contracts';
import { ref, shallowRef } from 'vue';
import type {
  Bookmark,
  Folder,
  IBookmarksSource,
  IBookmarkActions,
  FolderIdentity,
  IBookmarkCaptureService,
  PartialBookmarkEdit,
} from '../modules/bookmarks';
import { normalizeUrl } from '../common/helpers/url';
import { childFolderLabels, matchesFolder } from '../modules/bookmarks/folders';
import type { Translator } from '../common/i18n';
import type { DialState } from './screenTypes';
import type { Ref } from 'vue';

export function useBookmarkActions({
  editorVersion = ref(0),
  translate,
  source,
  bookmarkActions,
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
  translate: Translator;
  source: Pick<IBookmarksSource, 'rootNode' | 'choices' | 'bookmark' | 'parent'>;
  bookmarkActions: Pick<IBookmarkActions, 'add' | 'edit' | 'reorder'>;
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
  const dialogFolders = shallowRef<(Folder & { native: FolderIdentity })[]>([]);
  async function destinations() {
    const root = await source.rootNode();
    const choices = await source.choices();
    const current = choices.find((row) => row.id === root.id);
    const rootTitle = current?.title ?? root.title;
    const children = choices
      .filter((row) => row.native.parentId === root.id)
      .map((row) => row.native);
    return [
      { id: root.id, title: rootTitle, index: -1, native: current?.native ?? root },
      ...childFolderLabels(rootTitle, children, translate).map(({ node, label }, index) => ({
        id: node.id,
        title: label,
        index,
        native: node,
      })),
    ];
  }
  async function refreshDestinations(reason: MessageText) {
    folderError.value = reason;
    dialogFolders.value = await destinations();
  }
  function changedDestination(reason: MessageText) {
    return (
      typeof reason !== 'string' &&
      'key' in reason &&
      reason.key === 'folders.errors.destination_changed'
    );
  }
  let pendingCapture = false;
  async function openBookmark(bookmark?: Bookmark) {
    if (disabled.value || bookmarkDialog.value) return;
    const request = ++editorVersion.value;
    try {
      const [folders, selected] = await Promise.all([
        destinations(),
        bookmark && source.bookmark(bookmark.id),
      ]);
      if (request !== editorVersion.value || disabled.value) return;
      dialogFolders.value = folders;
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
      const expectedParent = dialogFolders.value.find((row) => row.id === value.parentId)?.native;
      try {
        const parent = await source.parent(value.parentId);
        if (value.parentId && (!expectedParent || !matchesFolder(parent, expectedParent)))
          throw new LocalizedError(message('folders.errors.destination_changed'));
      } catch (error) {
        await refreshDestinations(errorMessage(error));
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
              expectedParent,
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
              expectedParent,
            });
        }))
      ) {
        if (changedDestination(notice.value)) await refreshDestinations(notice.value);
        else dialogError.value = notice.value;
        return;
      }
      if (partial && selected) {
        editing.value = { ...selected, ...partial.saved };
        pendingCapture ||= partial.capture;
        if (changedDestination(partial.error)) await refreshDestinations(partial.error);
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
