import { message } from '../common/i18n/messages';
import { LocalizedError, errorMessage } from '../common/i18n/errors';
import { type MessageText } from '../common/i18n/contracts';
import { ref, shallowRef, watch } from 'vue';
import type { DialState } from './screenTypes';
import type { Ref } from 'vue';
import type { ContextState } from './screenTypes';
import type { BookmarkNode, IBookmarksSource, IBookmarkActions } from '../modules/bookmarks';
import type { useConfirmation } from './useConfirmation';
export function useFolderActions({
  editorVersion,
  source,
  bookmarkActions,
  snapshot,
  disabled,
  notice,
  run,
  refresh,
  revision,
  context,
  bookmarkMode,
  closeSearch,
  askConfirmation,
}: Pick<DialState, 'snapshot' | 'notice' | 'run' | 'refresh' | 'revision'> & {
  editorVersion: Ref<number>;
  source: Pick<IBookmarksSource, 'selectFolder'>;
  bookmarkActions: Pick<
    IBookmarkActions,
    | 'childFolder'
    | 'renameFolder'
    | 'createFolder'
    | 'folderForRemoval'
    | 'removeFolder'
    | 'reorderFolders'
  >;
  disabled: Readonly<Ref<boolean>>;
  context: Ref<ContextState | undefined>;
  bookmarkMode: Readonly<Ref<boolean>>;
  closeSearch(): void;
  askConfirmation: ReturnType<typeof useConfirmation>['askConfirmation'];
}) {
  const folderDialogError = ref<MessageText>('');
  const creatingFolder = ref(false);
  const editingFolder = shallowRef<BookmarkNode>();

  watch(
    () => snapshot.value.rootId,
    () => {
      creatingFolder.value = false;
      editingFolder.value = undefined;
    },
  );
  async function selectFolder(id: string) {
    if (bookmarkMode.value) closeSearch();
    source.selectFolder(id);
    try {
      await refresh();
    } catch (error) {
      notice.value = errorMessage(error);
    }
  }
  async function beginFolder() {
    if (disabled.value || !snapshot.value.rootId) return;
    editorVersion.value++;
    context.value = undefined;
    editingFolder.value = undefined;
    folderDialogError.value = '';
    creatingFolder.value = true;
  }
  async function cancelFolder() {
    if (disabled.value) return;
    creatingFolder.value = false;
    editingFolder.value = undefined;
  }
  async function saveFolder(title: string) {
    if (disabled.value || (!creatingFolder.value && !editingFolder.value)) return;
    const selected = editingFolder.value;
    folderDialogError.value = '';
    if (
      await run(() =>
        selected
          ? bookmarkActions.renameFolder(selected, title)
          : bookmarkActions.createFolder(title),
      )
    )
      await cancelFolder();
    else {
      folderDialogError.value = notice.value;
      notice.value = '';
    }
  }
  async function folderAction(name: 'create' | 'rename' | 'delete', id = snapshot.value.activeId) {
    if (name === 'create') {
      await beginFolder();
      return;
    }
    if (!id || id === snapshot.value.rootId) return;
    if (name === 'rename') {
      if (disabled.value || editingFolder.value || creatingFolder.value) return;
      const request = ++editorVersion.value;
      let folder: BookmarkNode;
      try {
        folder = await bookmarkActions.childFolder(id);
      } catch (error) {
        if (request === editorVersion.value) notice.value = errorMessage(error);
        return;
      }
      if (request !== editorVersion.value || disabled.value) return;
      creatingFolder.value = false;
      folderDialogError.value = '';
      editingFolder.value = folder;
    }
    if (name === 'delete') {
      const request = editorVersion.value;
      const selected = snapshot.value.folders.find((row) => row.id === id);
      const folder = await bookmarkActions.folderForRemoval(id);
      if (request !== editorVersion.value) return;
      if (!selected || selected.nativeTitle !== folder.title) {
        notice.value = message('folders.errors.changed_in_another_window');
        return;
      }
      askConfirmation(
        message('folders.delete.title'),
        message('folders.delete.description', { folder_name: selected.title }),
        () => run(() => bookmarkActions.removeFolder(folder)),
      );
    }
  }
  async function reorderFolders(ids: string[], expected: string[], dragRevision: number) {
    await run(() => {
      if (dragRevision !== revision.value)
        throw new LocalizedError(message('bookmarks.errors.list_changed_before_drop'));
      return bookmarkActions.reorderFolders(ids, expected);
    });
  }

  return {
    folderDialogError,
    creatingFolder,
    editingFolder,
    selectFolder,
    beginFolder,
    cancelFolder,
    saveFolder,
    folderAction,
    reorderFolders,
  };
}
