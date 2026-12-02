import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// folder-policy.ts imports without an extension, as the module bundler resolves it.
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (e) { if (specifier.startsWith('.')) return next(`${specifier}.ts`, context); throw e; }
} });
const { chainInputs, folderChain, folderName, subtreeDepth, tagList, tagName, wouldCycle } = await import('./folder-policy.ts');

test('tags normalize, dedupe and cap', () => {
  assert.equal(tagName('  #PCI '), 'pci');
  assert.equal(tagName('Q4 Plan'), 'q4 plan');
  assert.throws(() => tagName(''), /tag rule/);
  assert.throws(() => tagName('x'.repeat(33)), /tag rule/);
  assert.throws(() => tagName('a\u0007b'), /tag rule/);
  assert.deepEqual(tagList(['PCI', 'pci', ' q4']), ['pci', 'q4']);
  assert.throws(() => tagList(Array.from({ length: 11 }, (_, i) => `t${i}`)), /tag rule/);
});
test('folder names follow the workspace name rule', () => {
  assert.equal(folderName('  Payments '), 'Payments');
  assert.throws(() => folderName(''), /folder rule/);
});
test('folder chain stops at depth 5, loops, gaps and other workspaces', () => {
  const rows = new Map([1n,2n,3n,4n,5n,6n,7n].map((id, i, a) => [id, { id, workspaceId: 9n, parentId: a[i + 1] ?? 0n, defaultRole: 'none' }]));
  assert.deepEqual(folderChain(id => rows.get(id), 1n, 9n).map(f => f.id), [1n,2n,3n,4n,5n]);
  rows.set(2n, { ...rows.get(2n), parentId: 1n });
  assert.deepEqual(folderChain(id => rows.get(id), 1n, 9n).map(f => f.id), [1n,2n]);
  assert.deepEqual(folderChain(id => rows.get(id), 1n, 8n), []);
  assert.deepEqual(folderChain(id => rows.get(id), 99n, 9n), []);
});
test('chain inputs take the strongest of each kind', () => {
  const chain = [{ id: 1n, workspaceId: 9n, parentId: 2n, defaultRole: 'none' }, { id: 2n, workspaceId: 9n, parentId: 0n, defaultRole: 'viewer' }];
  const grants = id => id === 1n ? { direct: 'viewer', team: '' } : { direct: 'editor', team: 'manager' };
  assert.deepEqual(chainInputs(chain, grants), { workspace: 'viewer', team: 'manager', direct: 'editor' });
});
test('a folder cannot move under itself or its descendants', () => {
  const rows = new Map([[1n, { id: 1n, workspaceId: 9n, parentId: 0n, defaultRole: 'none' }], [2n, { id: 2n, workspaceId: 9n, parentId: 1n, defaultRole: 'none' }]]);
  assert.equal(wouldCycle(id => rows.get(id), 1n, 2n), true);
  assert.equal(wouldCycle(id => rows.get(id), 1n, 1n), true);
  assert.equal(wouldCycle(id => rows.get(id), 2n, 0n), false);
});
test('subtree depth counts levels including the folder', () => {
  const kids = { 1n: [2n, 3n], 2n: [4n] };
  assert.equal(subtreeDepth(id => kids[id] ?? [], 1n), 3);
  assert.equal(subtreeDepth(id => kids[id] ?? [], 3n), 1);
});
