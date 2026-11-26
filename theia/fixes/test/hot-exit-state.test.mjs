import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideHotExitRecovery } from '../lib/browser/hot-exit-state.js';

const backup = { workspace: '/project', uri: 'file:///project/test.ts', baseContent: 'initial', content: 'unsaved changes' };

test('restores backed up content if disk content has not changed', () => {
	assert.equal(decideHotExitRecovery(backup, 'initial', false), 'restore');
});

test('does not apply backup if file contents already match', () => {
	assert.equal(decideHotExitRecovery(backup, 'unsaved changes', false), 'unchanged');
});

test('restores backed up content over external modifications', () => {
	assert.equal(decideHotExitRecovery(backup, 'external edits', false), 'restore-over-disk');
});

test('never overwrites a model already containing new unsaved changes', () => {
	assert.equal(decideHotExitRecovery(backup, 'initial', true), 'keep-current');
});

test('the newest of several window versions is recovered', async () => {
	const { selectHotExitBackups } = await import('../lib/browser/hot-exit-state.js');
	const legacy = { ...backup, content: 'legacy' };
	const newer = { ...backup, owner: 'run-a:1', content: 'window one', savedAt: 2 };
	const older = { ...backup, owner: 'run-a:2', content: 'window two', savedAt: 1 };
	const { selected, superseded } = selectHotExitBackups([legacy, newer, older]);
	assert.equal(selected.get(backup.uri), newer);
	assert.deepEqual(superseded, [legacy, older]);
});

test('unambiguous files can recover independently', async () => {
	const { selectHotExitBackups } = await import('../lib/browser/hot-exit-state.js');
	const other = { ...backup, uri: 'file:///project/other.ts', owner: 'run-a:2' };
	const { selected, superseded } = selectHotExitBackups([backup, other]);
	assert.equal(selected.size, 2);
	assert.equal(superseded.length, 0);
});
