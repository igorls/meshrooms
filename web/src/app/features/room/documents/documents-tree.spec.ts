import {
  MAX_VISUAL_DEPTH,
  ancestorFolderPaths,
  buildDisplayTree,
  buildDocTree,
  collectAllFolderPaths,
  filterDocuments,
  findFolderNode,
  flattenVisibleTree,
  folderBreadcrumbs,
  parentFolderPath,
  splitHighlightSegments,
  splitPathHighlightSegments,
  type DocTreeItem,
} from './documents-tree';

function doc(nodeId: string, path: string, updatedAt = 1000): DocTreeItem {
  return { nodeId, path, updatedAt };
}

describe('documents-tree', () => {
  it('builds a hierarchical tree with sorted folders, recursive file counts, and root files', () => {
    const tree = buildDocTree([
      doc('1', 'zebra.md', 100),
      doc('2', 'plans/roadmap.md', 200),
      doc('3', 'demos/live-dashboard/index.html', 500),
      doc('4', 'demos/live-dashboard/data.json', 300),
      doc('5', 'demos/notes.md', 400),
      doc('6', 'alpha.md', 150),
    ]);

    expect(tree.hasFolders).toBe(true);
    expect(tree.totalFiles).toBe(6);
    expect(tree.files.map(f => f.path)).toEqual(['alpha.md', 'zebra.md']);
    expect(tree.folders.map(f => f.name)).toEqual(['demos', 'plans']);

    const demos = tree.folders[0]!;
    expect(demos.path).toBe('demos');
    expect(demos.fileCount).toBe(3);
    expect(demos.latestUpdatedAt).toBe(500);
    expect(demos.files.map(f => f.path)).toEqual(['demos/notes.md']);
    expect(demos.folders.map(f => f.name)).toEqual(['live-dashboard']);
    expect(demos.folders[0]!.fileCount).toBe(2);
    expect(demos.folders[0]!.files.map(f => f.path)).toEqual([
      'demos/live-dashboard/data.json',
      'demos/live-dashboard/index.html',
    ]);
  });

  it('keeps folder keys strictly case-sensitive matching canonical VFS paths', () => {
    const tree = buildDocTree([
      doc('1', 'Demos/a.md', 10),
      doc('2', 'demos/b.md', 20),
    ]);

    expect(tree.folders).toHaveLength(2);
    expect(tree.folders.map(f => f.path).sort()).toEqual(['Demos', 'demos']);
    expect(findFolderNode(tree, 'Demos')?.files.map(f => f.path)).toEqual(['Demos/a.md']);
    expect(findFolderNode(tree, 'demos')?.files.map(f => f.path)).toEqual(['demos/b.md']);
  });

  it('compacts single-child folder chains by default and respects expand/collapse state', () => {
    const tree = buildDocTree([
      doc('1', 'reviews/pr294/round2/probes/probe-a.md', 100),
      doc('2', 'reviews/pr294/round2/probes/probe-b.md', 200),
      doc('3', 'README.md', 50),
    ]);

    const collapsed = flattenVisibleTree(tree, new Set());
    expect(collapsed).toEqual([
      {
        kind: 'folder',
        path: 'reviews/pr294/round2/probes',
        label: 'reviews/pr294/round2/probes',
        depth: 0,
        visualDepth: 0,
        fileCount: 2,
        latestUpdatedAt: 200,
        expanded: false,
      },
      {
        kind: 'file',
        doc: doc('3', 'README.md', 50),
        depth: 0,
        visualDepth: 0,
      },
    ]);

    const expanded = flattenVisibleTree(tree, new Set(['reviews/pr294/round2/probes']));
    expect(expanded.map(r => (r.kind === 'folder' ? `F:${r.label}` : `D:${r.doc.path}`))).toEqual([
      'F:reviews/pr294/round2/probes',
      'D:reviews/pr294/round2/probes/probe-a.md',
      'D:reviews/pr294/round2/probes/probe-b.md',
      'D:README.md',
    ]);
  });

  it('caps visual indentation depth at MAX_VISUAL_DEPTH for arbitrarily deep trees', () => {
    // Give each level a direct file so single-child compacting does not collapse the chain.
    const docs: DocTreeItem[] = [
      doc('0', 'a/f0.md', 1),
      doc('1', 'a/b/f1.md', 2),
      doc('2', 'a/b/c/f2.md', 3),
      doc('3', 'a/b/c/d/f3.md', 4),
      doc('4', 'a/b/c/d/e/f4.md', 5),
      doc('5', 'a/b/c/d/e/f/f5.md', 6),
      doc('6', 'a/b/c/d/e/f/g/f6.md', 7),
    ];
    const tree = buildDocTree(docs);
    const allExpanded = collectAllFolderPaths(tree);
    const rows = flattenVisibleTree(tree, allExpanded);

    const deepestFile = rows.find(r => r.kind === 'file' && r.doc.path === 'a/b/c/d/e/f/g/f6.md');
    expect(deepestFile).toBeTruthy();
    expect(deepestFile!.depth).toBe(7);
    expect(deepestFile!.visualDepth).toBe(MAX_VISUAL_DEPTH);
    expect(Math.max(...rows.map(r => r.visualDepth))).toBe(MAX_VISUAL_DEPTH);
  });

  it('handles root-only documents cleanly with hasFolders=false', () => {
    const tree = buildDocTree([doc('1', 'b.md', 10), doc('2', 'a.md', 20)]);
    expect(tree.hasFolders).toBe(false);
    expect(tree.folders).toEqual([]);
    expect(tree.files.map(f => f.path)).toEqual(['a.md', 'b.md']);
  });

  it('filters documents case-insensitively across filenames and full paths with relevance ranking', () => {
    const docs = [
      doc('1', 'demos/dashboard/readme.md', 100),
      doc('2', 'notes/dashboard.html', 200),
      doc('3', 'plans/live-dashboard-spec.md', 300),
      doc('4', 'dashboard', 50),
      doc('5', 'unrelated/file.md', 900),
    ];

    const matches = filterDocuments(docs, 'DASHBOARD');
    expect(matches.map(d => d.path)).toEqual([
      'dashboard', // exact filename match
      'notes/dashboard.html', // filename starts with query
      'plans/live-dashboard-spec.md', // filename contains query
      'demos/dashboard/readme.md', // folder contains query
    ]);

    expect(filterDocuments(docs, 'demos/dashboard')).toHaveLength(1);
    expect(filterDocuments(docs, 'does-not-exist')).toEqual([]);
  });

  it('computes ancestor paths, parent folder path, and breadcrumb segments', () => {
    expect(ancestorFolderPaths('demos/live-dashboard/index.html')).toEqual(['demos', 'demos/live-dashboard']);
    expect(ancestorFolderPaths('demos/live-dashboard', true)).toEqual(['demos', 'demos/live-dashboard']);
    expect(ancestorFolderPaths('root.md')).toEqual([]);

    expect(parentFolderPath('demos/live-dashboard/index.html')).toBe('demos/live-dashboard');
    expect(parentFolderPath('root.md')).toBe('');

    expect(folderBreadcrumbs('reviews/pr294/round2')).toEqual([
      { label: 'reviews', path: 'reviews' },
      { label: 'pr294', path: 'reviews/pr294' },
      { label: 'round2', path: 'reviews/pr294/round2' },
    ]);
    expect(folderBreadcrumbs('')).toEqual([]);
  });

  it('splits highlight segments safely preserving original case', () => {
    expect(splitHighlightSegments('demos/Live-Dashboard/index.html', 'dashboard')).toEqual([
      { text: 'demos/Live-', match: false },
      { text: 'Dashboard', match: true },
      { text: '/index.html', match: false },
    ]);
    expect(splitHighlightSegments('a/b/a', 'a')).toEqual([
      { text: 'a', match: true },
      { text: '/b/', match: false },
      { text: 'a', match: true },
    ]);
    expect(splitHighlightSegments('notes.md', '')).toEqual([{ text: 'notes.md', match: false }]);
  });

  it('normalizes Unicode NFC in search and highlights length-changing case folds and cross-boundary matches', () => {
    const nfcDoc = doc('1', 'café/x.md', 10);
    const nfdDoc = doc('2', 'cafe\u0301/y.md', 20);
    // Folder tree keeps NFC and NFD paths distinct.
    const tree = buildDocTree([nfcDoc, nfdDoc]);
    expect(tree.folders).toHaveLength(2);
    // Search normalizes both sides to NFC so either form finds both.
    expect(filterDocuments([nfcDoc, nfdDoc], 'café').map(d => d.nodeId)).toEqual(['2', '1']);
    expect(filterDocuments([nfcDoc, nfdDoc], 'cafe\u0301').map(d => d.nodeId)).toEqual(['2', '1']);
    expect(splitHighlightSegments('cafe\u0301/y.md', 'café').filter(s => s.match).map(s => s.text)).toEqual(['cafe\u0301']);

    // Turkish dotted capital I expands to two code units when lowercased.
    expect(splitHighlightSegments('İstanbul.md', 'stan').filter(s => s.match).map(s => s.text)).toEqual(['stan']);

    // Query spanning folder + '/' + filename highlights both halves cleanly.
    const cross = splitPathHighlightSegments('notes/plan.md', 'es/pl');
    expect(cross.folder.filter(s => s.match).map(s => s.text)).toEqual(['es/']);
    expect(cross.name.filter(s => s.match).map(s => s.text)).toEqual(['pl']);

    // Display tree assigns unique safe DOM group ids even for hostile/confusable folder paths.
    const display = buildDisplayTree(buildDocTree([nfcDoc, nfdDoc, doc('3', '<svg onload=1>/a.md', 30)]));
    const ids = display.folders.map(f => f.groupId);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every(id => /^[a-z0-9-]+$/i.test(id))).toBe(true);
  });

  it('scales cleanly to 1000 nested documents', () => {
    const docs: DocTreeItem[] = [];
    for (let i = 0; i < 1000; i++) {
      docs.push(doc(`n-${String(i)}`, `area-${String(i % 10)}/sub-${String(i % 25)}/doc-${String(i)}.md`, i));
    }
    const tree = buildDocTree(docs);
    expect(tree.totalFiles).toBe(1000);
    expect(tree.folders).toHaveLength(10);
    expect(tree.folders.reduce((sum, f) => sum + f.fileCount, 0)).toBe(1000);
  });
});
