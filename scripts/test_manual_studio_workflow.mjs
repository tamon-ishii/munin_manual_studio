import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function loadTsModule(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`);
}

// 1. ThumbnailCache bounded eviction, deduplication, and obsolete-request rejection
const { ThumbnailCache } = await loadTsModule('../apps/manual-studio/src/thumbnailCache.ts');
{
  const cache = new ThumbnailCache(2);
  cache.retain(['a', 'b', 'c']);

  let callsA = 0;
  let releasePending;
  const pendingFirst = cache.load('a', () => {
    callsA++;
    return new Promise((resolve) => { releasePending = resolve; });
  });
  const pendingSecond = cache.load('a', () => {
    callsA++;
    return Promise.resolve('should-not-run');
  });
  assert.equal(callsA, 1, 'concurrent duplicate thumbnail requests must coalesce');
  releasePending('data:a');
  assert.equal(await pendingFirst, 'data:a');
  assert.equal(await pendingSecond, 'data:a');
  assert.equal(await cache.load('a', () => Promise.reject(new Error('must hit cache'))), 'data:a');

  await cache.load('b', () => Promise.resolve('data:b'));
  // Touch 'a' so 'b' becomes LRU before adding 'c'.
  await cache.load('a', () => Promise.resolve('unused'));
  await cache.load('c', () => Promise.resolve('data:c'));

  let evictedReloaded = false;
  assert.equal(await cache.load('b', () => { evictedReloaded = true; return Promise.resolve('data:b2'); }), 'data:b2');
  assert.equal(evictedReloaded, true, 'LRU entry past cache bound is evicted');

  // Obsolete in-flight request after retain() drops its key must not repopulate cache.
  let finishObsolete;
  const obsoletePromise = cache.load('z', () => new Promise((resolve) => { finishObsolete = resolve; }));
  cache.retain(['a', 'c']);
  finishObsolete('stale');
  assert.equal(await obsoletePromise, 'stale');
  cache.retain(['z']);
  let reloadedZ = false;
  await cache.load('z', () => { reloadedZ = true; return Promise.resolve('fresh-z'); });
  assert.equal(reloadedZ, true, 'obsolete response must not populate cache');
}

// 2. SelectableDiff line diffing, partial acceptance, and 3-way document merging
const { diffLines, diffParts, acceptDiff, mergeDocumentChanges } = await loadTsModule('../apps/manual-studio/src/selectableDiff.ts');
{
  const lines = diffLines('one\ntwo\nthree', 'one\nTWO\nthree\nfour');
  assert.equal(lines.some((l) => l.kind === 'remove' && l.text === 'two'), true);
  assert.equal(lines.some((l) => l.kind === 'add' && l.text === 'TWO'), true);
  assert.equal(lines.some((l) => l.kind === 'add' && l.text === 'four'), true);

  const before = 'intro\n\nold A\n\nmiddle\n\nold B\n';
  const after = 'intro\n\nnew A\n\nmiddle\n\nnew B\n';
  const parts = diffParts(before, after);
  const changeIndices = parts.flatMap((part, idx) => (part.kind === 'change' ? [idx] : []));
  assert.equal(changeIndices.length, 2, 'two isolated hunks detected');

  const partial = acceptDiff(parts, new Set([changeIndices[0]]));
  assert.equal(partial, 'intro\n\nnew A\n\nmiddle\n\nold B\n');

  const merged = mergeDocumentChanges('top\nmid\nbottom\n', 'TOP\nmid\nbottom\n', 'top\nmid\nBOTTOM\n');
  assert.equal(merged, 'TOP\nmid\nBOTTOM\n');
  const conflict = mergeDocumentChanges('same\n', 'mine\n', 'theirs\n');
  assert.equal(conflict, null, 'overlapping external edits return null conflict');
}

// 3. InsertionContext freshness checks & Markdown image link formatting
const {
  captureInsertionContext,
  isInsertionCurrent,
  formatAssetMarkdownPath,
  formatAssetMarkdownReference,
} = await loadTsModule('../apps/manual-studio/src/insertionContext.ts');
{
  const doc1 = { page: 'index.md' };
  const origin = captureInsertionContext({ document: doc1, root: '/proj', content: 'abc', documentSession: 1 });
  assert.equal(isInsertionCurrent(origin, { document: doc1, root: '/proj', content: 'abc', documentSession: 1 }), true);
  assert.equal(isInsertionCurrent(origin, { document: doc1, root: '/proj', content: 'abcd', documentSession: 1 }), false);
  assert.equal(isInsertionCurrent(origin, { document: doc1, root: '/proj', content: 'abc', documentSession: 2 }), false);

  assert.equal(formatAssetMarkdownPath('assets/clean.png'), 'assets/clean.png');
  assert.equal(formatAssetMarkdownPath('assets/my shot (1).png'), '<assets/my shot (1).png>');
  assert.equal(formatAssetMarkdownReference('docs/assets/clean.png', 'assets/clean.png', '説明 [1]'), '![説明 \\[1\\]](assets/clean.png)');
  assert.equal(formatAssetMarkdownReference('docs/assets/my shot.png', 'assets/my shot.png'), '![my shot.png](<assets/my shot.png>)');
  assert.equal(formatAssetMarkdownReference('docs/assets/clean.png', 'assets/clean.png', ''), '![](assets/clean.png)');
}

// 4. Keyboard shortcuts consistency (Ctrl/Cmd+K direct link binding without settings chord conflict)
const { defaultBindings, validateBindings } = await loadTsModule('../apps/manual-studio/src/keyboardShortcuts.ts');
{
  const bindings = defaultBindings();
  assert.deepEqual(bindings.link, ['Mod+K']);
  assert.deepEqual(bindings.settings, ['Mod+,']);
  assert.equal(validateBindings(bindings), null, 'default shortcut bindings must be conflict-free');
  const conflicting = { ...bindings, settings: ['Mod+K Mod+S'] };
  assert.notEqual(validateBindings(conflicting), null, 'prefix chord conflicting with Mod+K must be rejected');
}

console.log('Manual Studio frontend workflow checks passed.');
