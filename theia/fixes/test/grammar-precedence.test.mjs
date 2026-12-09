import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extensionGrammarOrder, nativeGrammarOrder, OrderedGrammarEntries } from '../lib/browser/grammar-precedence.js';

const builtin = extensionGrammarOrder(true, false, '/plugins/vscode.yaml');
const user = extensionGrammarOrder(false, false, '/extensions/redhat.vscode-yaml');
const dev = extensionGrammarOrder(false, true, '/workspace/vscode-yaml');

test('user YAML grammar wins in either registration order', () => {
	for (const entries of [[['builtin', builtin], ['user', user]], [['user', user], ['builtin', builtin]]]) {
		const registry = new OrderedGrammarEntries(() => {});
		for (const [name, order] of entries) {
			registry.add('source.yaml', name, order);
		}
		assert.equal(registry.get('source.yaml'), 'user');
	}
});

test('development grammar wins and unloading restores the next provider', () => {
	const registry = new OrderedGrammarEntries(() => {});
	const removeUser = registry.add('source.yaml', 'user', user);
	registry.add('source.yaml', 'builtin', builtin);
	const removeDev = registry.add('source.yaml', 'dev', dev);
	assert.equal(registry.get('source.yaml'), 'dev');
	removeDev();
	assert.equal(registry.get('source.yaml'), 'user');
	removeUser();
	assert.equal(registry.get('source.yaml'), 'builtin');
});

test('same bucket sorts by folder name, not timing', () => {
	const registry = new OrderedGrammarEntries(() => {});
	registry.add('yaml', 'z', extensionGrammarOrder(false, false, 'C:\\plugins\\z'));
	registry.add('yaml', 'a', extensionGrammarOrder(false, false, '/plugins/a'));
	assert.equal(registry.get('yaml'), 'z');
});

test('native grammar falls back and duplicate scope values dispose independently', () => {
	const registry = new OrderedGrammarEntries(() => {});
	const native = registry.add('yaml', 'source.native', nativeGrammarOrder);
	const removeUser = registry.add('yaml', 'source.yaml', user);
	const removeBuiltin = registry.add('yaml', 'source.yaml', builtin);
	removeBuiltin();
	assert.equal(registry.get('yaml'), 'source.yaml');
	removeUser();
	assert.equal(registry.get('yaml'), 'source.native');
	native();
	assert.equal(registry.get('yaml'), undefined);
	assert.deepEqual([...registry.keys()], []);
});

test('every effective registration and removal can invalidate cached grammars', () => {
	let changes = 0;
	const registry = new OrderedGrammarEntries(() => changes++);
	const remove = registry.add('source.yaml', 'user', user);
	remove();
	remove();
	assert.equal(changes, 2);
});
