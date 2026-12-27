import { describe, expect, it, vi } from 'vitest';
import { t } from '../../helpers/i18n';
import { createTranslationContext } from '../../../common/i18n';
import {
  childFolderLabels,
  folderChoices as choices,
  folderOptionLabels,
  defaultFolderId,
} from '../../../modules/bookmarks/helpers/folders';
import type { BookmarkNode } from '../../../modules/bookmarks/entities/models';
const folderChoices = (tree: BookmarkNode[]) => choices(tree, t);

it('numbers duplicate folders without restarting the suffix search', () => {
  const choices = Array.from({ length: 200 }, (_, i) => ({ path: i % 2 ? 'Home' : 'Work' }));
  choices.push({ path: 'Work (2)' }, { path: 'Home (4)' });
  // Bound lookups instead of relying on machine-specific timings.
  const lookups = vi.spyOn(Set.prototype, 'has');
  let labels: string[], count: number;
  try {
    labels = folderOptionLabels(choices, ['Work', 'Home (2)']).map((row) => row.label);
    count = lookups.mock.calls.length;
  } finally {
    lookups.mockRestore();
  }
  expect(count).toBeLessThan(5 * choices.length);
  expect(labels.slice(0, 6)).toEqual([
    'Work (3)',
    'Home',
    'Work (4)',
    'Home (3)',
    'Work (5)',
    'Home (5)',
  ]);
  expect(labels.slice(-4)).toEqual(['Work (102)', 'Home (102)', 'Work (2)', 'Home (4)']);
  expect(new Set(labels).size).toBe(labels.length);
});

describe('bookmark source folders', () => {
  it.each([
    ['ru', 'Team (папка)'],
    ['en', 'Team (folder)'],
    ['es', 'Team (carpeta)'],
  ] as const)('keeps root aliases distinct from literal names in %s', (language, alias) => {
    const translations = createTranslationContext({ language, mirror: false });
    try {
      const children = [' Team ', alias, 'Team / Team', alias + ' (2)'].map((title, i) => ({
        id: String(i),
        title,
      }));
      const labels = childFolderLabels('Team', children, translations.t);
      expect(labels.map(({ node, label }) => [node.id, label])).toEqual([
        ['0', alias],
        ['1', alias + ' (3)'],
        ['2', 'Team / Team'],
        ['3', alias + ' (2)'],
      ]);
    } finally {
      translations.dispose();
    }
  });
  it('excludes Firefox separators from folder choices', () => {
    expect(
      folderChoices([
        {
          id: 'root',
          title: '',
          children: [
            { id: 'separator', parentId: 'root', title: '', type: 'separator' },
            { id: 'folder', parentId: 'root', title: 'Folder', type: 'folder' },
          ],
        },
      ]).map((row) => row.id),
    ).toEqual(['folder']);
  });
  it('uses types and account metadata, never titles or fixed Chrome IDs', () => {
    const tree = [
      {
        id: 'technical',
        title: '',
        children: [
          {
            id: 'local-other',
            parentId: 'technical',
            title: 'Other',
            folderType: 'other',
            syncing: false,
          },
          {
            id: 'account-other',
            parentId: 'technical',
            title: 'Andere',
            folderType: 'other',
            syncing: true,
          },
          { id: 'fake', parentId: 'technical', title: 'Other bookmarks' },
        ],
      },
    ];
    expect(defaultFolderId(folderChoices(tree))).toBe('account-other');
    tree[0]!.children[1]!.syncing = false;
    expect(defaultFolderId(folderChoices(tree))).toBeNull();
    expect(
      defaultFolderId(
        folderChoices([
          { id: '0', title: '', children: [{ id: '2', parentId: '0', title: 'Other bookmarks' }] },
        ]),
      ),
    ).toBeNull();
  });
  it('recognizes Firefox unfiled only in the Firefox root structure', () => {
    const tree = [
      {
        id: 'root________',
        title: '',
        children: [
          { id: 'toolbar_____', parentId: 'root________', title: 'Bookmarks Toolbar' },
          { id: 'unfiled_____', parentId: 'root________', title: 'Other Bookmarks' },
        ],
      },
    ];
    expect(defaultFolderId(folderChoices(tree))).toBe('unfiled_____');
    expect(folderChoices(tree).map((row) => row.path)).toEqual([
      'Панель закладок',
      'Другие закладки',
    ]);
    expect(
      defaultFolderId(
        folderChoices([
          { id: '0', title: '', children: [{ id: 'unfiled_____', parentId: '0', title: 'Other' }] },
        ]),
      ),
    ).toBeNull();
  });
  it('keeps natural order, full paths and distinct IDs, excluding protected branches', () => {
    const tree = [
      {
        id: 'root',
        title: '',
        children: [
          {
            id: 'a',
            parentId: 'root',
            title: 'Other',
            folderType: 'other',
            syncing: true,
            children: [
              {
                id: 'work-a',
                parentId: 'a',
                title: 'Работа',
                children: [{ id: 'deep', parentId: 'work-a', title: 'Проекты' }],
              },
              { id: 'url', parentId: 'a', title: 'Link', url: 'https://example.com' },
              {
                id: 'managed',
                parentId: 'a',
                title: 'Managed',
                unmodifiable: 'managed',
                children: [{ id: 'blocked', parentId: 'managed', title: 'Hidden' }],
              },
            ],
          },
          {
            id: 'b',
            parentId: 'root',
            title: 'Other',
            folderType: 'other',
            syncing: false,
            children: [{ id: 'work-b', parentId: 'b', title: 'Работа' }],
          },
        ],
      },
    ];
    const choices = folderChoices(tree);
    expect(choices.map((row) => row.id)).toEqual(['a', 'work-a', 'deep', 'b', 'work-b']);
    expect(choices[2]!.path).toBe('Другие закладки (аккаунт) / Работа / Проекты');
    expect(choices[4]!.path).toBe('Другие закладки (локально) / Работа');
  });
  it('walks thousands of nested folders without recursion', () => {
    const root: BookmarkNode = { id: 'root', title: '', children: [] };
    let parent = root;
    for (let i = 0; i < 2000; i++) {
      const node: BookmarkNode = {
        id: String(i),
        parentId: parent.id,
        title: 'F' + i,
        children: [],
      };
      parent.children!.push(node);
      parent = node;
    }
    const choices = folderChoices([root]);
    expect(choices).toHaveLength(2000);
    expect(choices.at(-1)!.path).toContain('F1998 / F1999');
  });
});

it('keeps duplicate folder labels unique even when native names already contain numbered suffixes', () => {
  const paths = ['Root / Work', 'Root / Work', 'Root / Work', 'Root / Work (2)', 'Root / Work (3)'];
  const choices = paths.map((path, index) => ({
    id: String(index),
    title: path,
    path,
    standard: false,
    writableChildren: true,
  }));
  expect(folderOptionLabels(choices).map((row) => row.label)).toEqual([
    'Root / Work',
    'Root / Work (4)',
    'Root / Work (5)',
    'Root / Work (2)',
    'Root / Work (3)',
  ]);
  expect(folderOptionLabels(choices).map((row) => row.id)).toEqual(choices.map((row) => row.id));
  expect(choices.map((row) => row.path)).toEqual(paths);
  expect(
    folderOptionLabels([choices[0]!, { ...choices[0]!, id: 'other' }]).map((row) => row.label),
  ).toEqual(['Root / Work', 'Root / Work (2)']);
});
