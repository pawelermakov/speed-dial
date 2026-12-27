import type {
  IBookmarkActions,
  BookmarkActionsDependencies,
  EditBookmarkInput,
} from './interfaces';
import { message } from '../../../common/i18n/messages';
import { errorMessage } from '../../../common/i18n/errors';
import type { AutoNameTicket, BookmarkNode } from '../entities/models';
import { isBookmark, isFolder, matchesFolder } from '../helpers/folders';

function isErrorTitle(title: string) {
  // A numeric prefix alone can be a legitimate title, e.g. "500 best films".
  const status = /^(http(?:\/[\d.]+)?\s+)?[45]\d{2}(?:\s*[-–—:|]\s*|\s+|$)/i.exec(title);
  const text = status ? title.slice(status[0].length) : title;
  if (status?.[1] && !text) return true;
  if (/^(?:error|ошибка)(?![\p{L}\p{M}\p{N}\p{Pc}])/iu.test(text)) return true;
  if (!status) return false;
  return (
    /^(?:bad request|unauthorized|forbidden|(?:page )?not found|request time-?out|too many requests|internal server error|bad gateway|service (?:temporarily )?unavailable|gateway time-?out)\b/i.test(
      text,
    ) ||
    /^(?:доступ запрещ[её]н|страница не найдена|внутренняя ошибка сервера|сервис (?:временно )?недоступен|servicio no disponible|página no encontrada)(?![\p{L}\p{M}\p{N}\p{Pc}])/iu.test(
      text,
    )
  );
}
function matchesBookmark(
  node: BookmarkNode,
  expected?: Pick<BookmarkNode, 'url' | 'title' | 'parentId'>,
) {
  return (
    !expected ||
    (node.url === expected.url &&
      node.title === expected.title &&
      node.parentId === expected.parentId)
  );
}
// A sibling can change the folder's index without changing the tree being deleted.
// Compare the ordered children, including hidden descendants and separators.
function sameTree(node: BookmarkNode, expected: BookmarkNode): boolean {
  const children = node.children ?? [];
  const previous = expected.children ?? [];
  return (
    node.id === expected.id &&
    node.type === expected.type &&
    node.unmodifiable === expected.unmodifiable &&
    node.folderType === expected.folderType &&
    matchesBookmark(node, expected) &&
    children.length === previous.length &&
    children.every((child, index) => sameTree(child, previous[index]!))
  );
}
// The left-to-right pass already handles backward drags in one move. For a
// forward drag, simulate moving the source once, including all hidden slots.
function forwardInsertion(current: string[], desired: string[]) {
  const from = current.findIndex((id, index) => id !== desired[index]);
  if (from < 0) return;
  const id = current[from]!;
  const to = desired.indexOf(id);
  const result = current.slice();
  result.splice(from, 1);
  result.splice(to, 0, id);
  return result.every((item, index) => item === desired[index]) ? id : undefined;
}
export class BookmarkActions implements IBookmarkActions {
  constructor(private readonly ports: BookmarkActionsDependencies) {}
  private async destination(id?: string, expected?: EditBookmarkInput['expectedParent']) {
    const parent = await this.ports.source.parent(id, expected?.folders);
    if (expected && !matchesFolder(parent, expected))
      throw this.ports.presentation.error(message('folders.errors.destination_changed'));
    return parent;
  }
  async add(input: Parameters<IBookmarkActions['add']>[0]) {
    const parent = await this.destination(input.parentId, input.expectedParent);
    const url = this.ports.normalizeUrl(input.url);
    const title = input.title.trim() ? input.title : '';
    const id = (
      await this.ports.api.create({
        parentId: parent.id,
        url,
        title: title || new URL(url).hostname,
      })
    ).id;
    if (!title) await this.markAutoName(id, url);
    return id;
  }
  private async markAutoName(
    bookmarkId: string,
    url: string,
    pendingEdit?: AutoNameTicket['pendingEdit'],
  ) {
    // Optional provenance: failure must never turn a saved bookmark into a failed submit.
    const token = crypto.randomUUID();
    return this.ports.metadata.put({ bookmarkId, url, token, pendingEdit }).then(
      () => token,
      () => undefined,
    );
  }
  async edit({
    id,
    url,
    title,
    parentId,
    titleEdited = true,
    expected,
    expectedParent,
  }: EditBookmarkInput) {
    const before = await this.ports.source.bookmark(id);
    if (!matchesBookmark(before, expected))
      throw this.ports.presentation.error(message('bookmarks.errors.changed_in_another_window'));
    let webUrl = true;
    try {
      url = this.ports.normalizeUrl(url);
    } catch (error) {
      // An existing browser bookmark can keep its address during a title edit or move.
      if (before.url !== url) throw error;
      webUrl = false;
    }
    if (!titleEdited) title = before.title;
    else if (!title.trim()) title = '';
    if (parentId) await this.destination(parentId, expectedParent);
    const marker = webUrl ? await this.ports.metadata.get(id).catch(() => undefined) : undefined;
    const automatic =
      webUrl &&
      ((!title && titleEdited) ||
        (!titleEdited &&
          marker?.url === before.url &&
          before.title === new URL(before.url!).hostname));
    const nextTitle = automatic ? new URL(url).hostname : title;
    const capture = before.url !== url;
    const changed = capture || before.title !== nextTitle;
    let pendingToken: string | undefined;
    if (changed) {
      await this.ports.metadata.delete(id).catch(() => {});
      if (automatic)
        pendingToken = await this.markAutoName(id, url, {
          url: capture,
          title: before.title !== nextTitle,
          previousUrl: before.url,
          previousTitle: before.title,
        });
    }
    try {
      if (changed) {
        if (expectedParent) await this.destination(parentId, expectedParent);
        // The browser editor is not covered by our lock. Recheck after metadata I/O.
        const latest = await this.ports.source.node(id);
        if (latest.unmodifiable || !matchesBookmark(latest, before))
          throw this.ports.presentation.error(
            message('bookmarks.errors.changed_in_another_window'),
          );
        await this.ports.api.update(id, {
          ...(capture ? { url } : {}),
          ...(before.title !== nextTitle ? { title: nextTitle } : {}),
        });
      }
    } catch (error) {
      // Moving the bookmark invalidates the edit, but not the provenance of its title.
      const latest = await this.ports.source.node(id).catch(() => undefined);
      const previous =
        latest &&
        latest.id === before.id &&
        isBookmark(latest) &&
        latest.url === before.url &&
        latest.title === before.title
          ? marker
          : undefined;
      await this.ports.metadata.replaceIfCurrent(id, pendingToken, previous).catch(() => {});
      throw error;
    }
    if (parentId && parentId !== before.parentId) {
      const saved = { url, title: nextTitle, parentId: before.parentId! };
      try {
        if (!matchesBookmark(await this.ports.source.bookmark(id), saved))
          throw this.ports.presentation.error(
            message('bookmarks.errors.changed_in_another_window'),
          );
        await this.destination(parentId, expectedParent);
        if (expectedParent && !matchesBookmark(await this.ports.source.node(id), saved))
          throw this.ports.presentation.error(
            message('bookmarks.errors.changed_in_another_window'),
          );
        await this.ports.api.move(id, { parentId });
      } catch (error) {
        if (!changed) throw error;
        return { saved, capture, error: errorMessage(error) };
      }
    }
    // With no native update, defer metadata-only edits until a requested move succeeds.
    if (!changed && titleEdited) {
      if (automatic) await this.markAutoName(id, url);
      else await this.ports.metadata.delete(id).catch(() => {});
    }
    return capture;
  }
  async autoNameTicket(id: string) {
    return this.ports.metadata.get(id).catch(() => undefined);
  }
  async applyCapturedTitle(
    id: string,
    url: string,
    title: string,
    ticket: AutoNameTicket | undefined,
  ) {
    title = title.replace(/\s+/g, ' ').trim();
    if (
      !ticket ||
      !title ||
      title.length > 4096 ||
      // eslint-disable-next-line no-control-regex -- Reject control characters in imported titles.
      /[\u0000-\u001f\u007f]/.test(title) ||
      isErrorTitle(title) ||
      /^(about:|chrome:|edge:|moz-extension:|https?:\/\/|access denied|just a moment|attention required)/i.test(
        title,
      ) ||
      title.toLowerCase().replace(/^www\./, '') ===
        new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    )
      return;
    await this.ports.lock(async () => {
      let node: BookmarkNode;
      try {
        node = await this.ports.source.bookmark(id);
      } catch {
        return;
      }
      if (node.url !== url || node.title !== new URL(url).hostname) return;
      const marker = await this.autoNameTicket(id);
      if (marker?.token !== ticket.token || marker.url !== url) return;
      const latest = await this.ports.source.node(id);
      if (latest.url !== url || latest.title !== node.title) {
        await this.ports.metadata.replaceIfCurrent(id, ticket.token);
        return;
      }
      if (latest.unmodifiable || latest.parentId !== node.parentId) return;
      // A failed native write must leave the ticket available for a later capture.
      await this.ports.api.update(id, { title });
      await this.ports.metadata.replaceIfCurrent(id, ticket.token);
    });
  }
  cache: IBookmarkActions['cache'] = (id, url, resource, source, expected) =>
    this.ports.assets.put(
      id,
      url,
      resource,
      source,
      (write) => this.ports.lock(() => this.commitAsset(id, url, expected, write)),
      resource === 'favicon' && !expected && typeof source === 'function',
    );

  // Import already holds the data lock for the entire restore.
  restoreAsset: IBookmarkActions['restoreAsset'] = async (
    id,
    url,
    resource,
    blob,
    validateBeforeWrite,
  ) => {
    const saved = await this.ports.assets.put(id, url, resource, blob, async (write) => {
      // Decoding may have yielded to a native edit of the bookmark or any ancestor.
      await validateBeforeWrite();
      return write();
    });
    if (!saved)
      throw this.ports.presentation.error(message('bookmarks.errors.changed_before_saving_image'));
  };

  private async commitAsset(
    id: string,
    url: string,
    expected: { title: string; parentId?: string } | undefined,
    write: () => Promise<boolean>,
  ) {
    const node = await this.ports.source.node(id);
    if (
      node.url !== url ||
      (expected && (node.title !== expected.title || node.parentId !== expected.parentId))
    )
      throw this.ports.presentation.error(message('bookmarks.errors.changed_before_saving_image'));
    return write();
  }
  async remove(expected: BookmarkNode) {
    const { id } = expected;
    await this.ports.source.parent(expected.parentId);
    const current = await this.ports.source.node(id);
    if (
      !isBookmark(current) ||
      !current.parentId ||
      current.unmodifiable ||
      !matchesBookmark(current, expected)
    )
      throw this.ports.presentation.error(message('bookmarks.errors.changed_in_another_window'));
    await this.ports.api.remove(id);
    // The native removal already succeeded. Attempt both local cleanups even
    // if IndexedDB is temporarily unavailable.
    await Promise.allSettled([this.ports.assets.remove(id), this.ports.metadata.delete(id)]);
  }
  private async sortChildren(
    parentId: string,
    ids: string[],
    folders: boolean,
    expected?: string[],
  ) {
    const sourceRoot = this.ports.source.rootId;
    const original = await this.ports.api.getChildren(parentId);
    const nodes = original.filter((node) =>
      folders ? isFolder(node) && !node.unmodifiable : isBookmark(node),
    );
    const order = nodes.map((node) => node.id);
    const movable = new Set(order);
    if (
      new Set(ids).size !== ids.length ||
      ids.length !== order.length ||
      ids.some((id) => !movable.has(id)) ||
      (expected && expected.join() !== order.join())
    )
      throw this.ports.presentation.error(message('bookmarks.errors.list_changed_before_drop'));
    let cursor = 0;
    const desired = original.map((node) => (movable.has(node.id) ? ids[cursor++]! : node.id));
    const current = original.map((node) => node.id);
    const initial = new Map(original.map((node) => [node.id, node]));
    const forward = forwardInsertion(current, desired);
    for (let i = 0; i < desired.length; i++) {
      while (current[i] !== desired[i]) {
        await this.ports.source.parent(parentId);
        const actual = await this.ports.api.getChildren(parentId);
        if (
          this.ports.source.rootId !== sourceRoot ||
          actual.map((node) => node.id).join() !== current.join() ||
          actual.some(
            (node) =>
              node.url !== initial.get(node.id)?.url || node.title !== initial.get(node.id)?.title,
          )
        )
          throw this.ports.presentation.error(message('bookmarks.errors.list_changed_before_drop'));
        const id = forward ?? (movable.has(desired[i]!) ? desired[i]! : current[i]!);
        const target = desired[i] === id ? i : desired.indexOf(id);
        // Chromium counts the destination before removing the source; Firefox
        // and the test port count its final position in the resulting children.
        const index = this.ports.moveIndex(current.indexOf(id), target);
        await this.ports.api.move(id, { parentId, index });
        current.splice(current.indexOf(id), 1);
        current.splice(target, 0, id);
      }
    }
    if (
      (await this.ports.api.getChildren(parentId)).map((node) => node.id).join() !== desired.join()
    )
      throw this.ports.presentation.error(message('bookmarks.notices.order_changed'));
  }
  async reorder(ids: string[], expected?: string[], parentId = this.ports.source.activeId) {
    if (parentId !== this.ports.source.activeId)
      throw this.ports.presentation.error(message('folders.errors.changed_before_drop'));
    const parent = await this.ports.source.parent(parentId ?? undefined);
    await this.sortChildren(parent.id, ids, false, expected);
  }
  async reorderFolders(ids: string[], expected?: string[]) {
    const root = await this.ports.source.rootNode();
    await this.sortChildren(root.id, ids, true, expected);
  }
  async createFolder(title: string) {
    const root = await this.ports.source.rootNode();
    if (!title.trim()) throw this.ports.presentation.error(message('validation.name.required'));
    const node = await this.ports.api.create({ parentId: root.id, title: title.trim() });
    this.ports.source.activeId = node.id;
  }
  async childFolder(id: string): Promise<BookmarkNode> {
    const node = await this.ports.source.parent(id);
    if (id === this.ports.source.rootId)
      throw this.ports.presentation.error(message('folders.errors.protected_root'));
    return node;
  }
  async renameFolder(expected: BookmarkNode, title: string) {
    if (!title.trim()) throw this.ports.presentation.error(message('validation.name.required'));
    const current = await this.childFolder(expected.id);
    if (current.title !== expected.title || current.parentId !== expected.parentId)
      throw this.ports.presentation.error(message('folders.errors.changed_in_another_window'));
    if (current.title !== title.trim())
      await this.ports.api.update(expected.id, { title: title.trim() });
  }
  async folderForRemoval(id: string) {
    const folder = await this.childFolder(id);
    const [tree] = await this.ports.api.getSubTree(id);
    if (
      !tree ||
      tree.id !== id ||
      !isFolder(tree) ||
      tree.unmodifiable ||
      tree.folderType ||
      (tree.parentId !== undefined && tree.parentId !== folder.parentId)
    )
      throw this.ports.presentation.error(message('folders.errors.changed_in_another_window'));
    return { ...tree, parentId: folder.parentId };
  }
  async removeFolder(expected: BookmarkNode) {
    const current = await this.folderForRemoval(expected.id);
    if (!sameTree(current, expected))
      throw this.ports.presentation.error(message('folders.errors.changed_in_another_window'));
    await this.ports.api.removeTree(expected.id);
  }
  async moveFolder(id: string, beforeId: string) {
    await this.childFolder(id);
    const target = await this.childFolder(beforeId);
    await this.ports.api.move(id, {
      parentId: this.ports.source.rootId!,
      index: target.index ?? 0,
    });
  }
}
