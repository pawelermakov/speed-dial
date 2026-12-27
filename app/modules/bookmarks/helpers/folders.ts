import type { BookmarkNode, FolderChoice, FolderIdentity } from '../entities/models';
import type { BookmarkPresentation } from '../services/interfaces';

export function isBookmark(node: BookmarkNode): boolean {
  return !!node.url && node.type !== 'separator' && node.type !== 'folder';
}
export function isFolder(node: BookmarkNode): boolean {
  return !node.url && node.type !== 'separator' && node.type !== 'bookmark';
}
// System folders are valid sources, but their own nodes remain protected.
export function selectable(node: BookmarkNode): boolean {
  return isFolder(node) && !!node.parentId && !node.unmodifiable && node.folderType !== 'managed';
}
export const firefoxTypes: Record<string, string> = {
  menu________: 'menu',
  toolbar_____: 'bookmarks-bar',
  unfiled_____: 'other',
  mobile______: 'mobile',
};
function folderDisplayName(name: string, translate: BookmarkPresentation['translate']) {
  return name.trim().replace(/\s+/g, ' ') || translate('folders.display.unnamed');
}
export function folderTitle(
  node: Pick<BookmarkNode, 'title' | 'folderType'>,
  translate: BookmarkPresentation['translate'],
) {
  switch (node.folderType) {
    case 'bookmarks-bar':
      return translate('folders.system.toolbar');
    case 'other':
      return translate('folders.system.other');
    case 'mobile':
      return translate('folders.system.mobile');
    case 'menu':
      return translate('folders.system.menu');
    default:
      return folderDisplayName(node.title, translate);
  }
}
// Tabs and bookmark destinations must resolve collisions in the same order.
export function childFolderLabels(
  rootTitle: string,
  children: BookmarkNode[],
  translate: BookmarkPresentation['translate'],
) {
  return folderOptionLabels(
    children.map((node) => {
      const title = folderDisplayName(node.title, translate);
      const path =
        title === rootTitle
          ? translate('folders.display.duplicate_root_name', { folder_name: rootTitle })
          : title;
      return { node, path };
    }),
    [rootTitle],
  );
}
export function destinationOptions(
  folders: BookmarkNode[],
  translate: BookmarkPresentation['translate'],
) {
  const [root, ...children] = folders;
  if (!root) return [];
  const title = folderTitle(root, translate);
  return [
    { id: root.id, title },
    ...childFolderLabels(title, children, translate).map(({ node, label }) => ({
      id: node.id,
      title: label,
    })),
  ];
}
function folderLocation(
  standard: boolean,
  syncing: boolean | undefined,
  translate: BookmarkPresentation['translate'],
) {
  if (!standard || syncing === undefined) return '';
  return syncing ? translate('folders.location.account') : translate('folders.location.local');
}

// Choices are in parent-first order. Rebuild the preview in the current locale
// without changing which native folders were present when the file was opened.
export function localizedFolderLabels(
  choices: FolderChoice[],
  translate: BookmarkPresentation['translate'],
) {
  const paths = new Map<string, string>();
  return folderOptionLabels(
    choices.map(({ id, native, folderType, standard, syncing }) => {
      const name = folderTitle({ title: native.title, folderType }, translate);
      const parent = native.parentId && paths.get(native.parentId);
      const path = [parent, name + folderLocation(standard, syncing, translate)]
        .filter(Boolean)
        .join(' / ');
      paths.set(id, path);
      return { id, path };
    }),
  );
}
export function folderChoices(
  tree: BookmarkNode[],
  translate: BookmarkPresentation['translate'],
): FolderChoice[] {
  const result: FolderChoice[] = [];
  const roots = new Set(tree.map((node) => node.id));
  const stack = tree
    .slice()
    .reverse()
    .map((node) => ({ node, path: '', blocked: false }));
  while (stack.length) {
    const { node, path, blocked } = stack.pop()!;
    const managed = blocked || !!node.unmodifiable || node.folderType === 'managed';
    if (managed || !isFolder(node)) continue;
    const technical = roots.has(node.id);
    const standard = !technical && roots.has(node.parentId!);
    const firefoxType =
      standard && node.parentId === 'root________' ? firefoxTypes[node.id] : undefined;
    const folderType = node.folderType || firefoxType;
    // Native option labels collapse whitespace. Disambiguate what users see.
    const title = folderTitle({ title: node.title, folderType }, translate);
    const location = folderLocation(standard, node.syncing, translate);
    const next = technical ? '' : [path, title + location].filter(Boolean).join(' / ');
    if (!technical && selectable(node))
      result.push({
        id: node.id,
        native: { id: node.id, parentId: node.parentId, title: node.title },
        title,
        path: next,
        syncing: node.syncing,
        standard,
        folderType,
        writableChildren: true,
      });
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--)
      stack.push({ node: children[i]!, path: next, blocked: managed });
  }
  return result;
}
export function matchesFolder(node: BookmarkNode, expected: FolderIdentity) {
  return (
    isFolder(node) &&
    !node.unmodifiable &&
    node.id === expected.id &&
    node.parentId === expected.parentId &&
    node.title === expected.title
  );
}

// Build the selected branch only. Translated labels and sibling order aren't identity.
export function folderTrail(choices: FolderChoice[], id: string): FolderIdentity[] {
  const byId = new Map(choices.map((choice) => [choice.id, choice.native]));
  const trail: FolderIdentity[] = [];
  for (let node = byId.get(id); node; node = node.parentId ? byId.get(node.parentId) : undefined) {
    trail.push(node);
    byId.delete(node.id);
  }
  return trail.reverse();
}
export function defaultFolderId(choices: FolderChoice[]): string | null {
  const others = choices.filter(
    (choice) => choice.folderType === 'other' && choice.writableChildren,
  );
  const account = others.filter((choice) => choice.syncing === true);
  return account.length === 1 ? account[0]!.id : others.length === 1 ? others[0]!.id : null;
}
// Display labels only: native folder names and IDs remain unchanged.
export function folderOptionLabels<T extends { path: string }>(
  choices: T[],
  reserved: string[] = [],
): Array<T & { label: string }> {
  const names = new Set(choices.map((row) => row.path)),
    used = new Set(reserved),
    nextSuffix = new Map<string, number>();
  return choices.map((row) => {
    const base = row.path;
    let label = base;
    if (used.has(label)) {
      // Taken labels never become available during this pass.
      let index = nextSuffix.get(base) ?? 2;
      do {
        label = base + ' (' + index + ')';
        index++;
      } while (names.has(label) || used.has(label));
      nextSuffix.set(base, index);
    }
    used.add(label);
    return { ...row, label };
  });
}
