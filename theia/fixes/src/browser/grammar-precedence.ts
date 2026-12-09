// Extension ordering adapted from Microsoft VS Code, extensionDescriptionRegistry.ts.
// Copyright (c) Microsoft Corporation. Licensed under the MIT License.
// https://github.com/microsoft/vscode/blob/main/src/vs/workbench/services/extensions/common/extensionDescriptionRegistry.ts

export interface GrammarOrder {
	readonly bucket: number;
	readonly folder: string;
}

export const nativeGrammarOrder: GrammarOrder = { bucket: -1, folder: '' };

export function extensionGrammarOrder(builtin: boolean, underDevelopment: boolean, packagePath: string): GrammarOrder {
	return {
		bucket: builtin ? 0 : underDevelopment ? 2 : 1,
		folder: packagePath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1) ?? ''
	};
}

// As in VS Code, builtins precede installed extensions, then development
// extensions; within each group the extension directory name determines order.
export function compareGrammarOrder(a: GrammarOrder, b: GrammarOrder): number {
	if (a.bucket !== b.bucket) {
		return a.bucket - b.bucket;
	}
	if (a.folder < b.folder) {
		return -1;
	}
	if (a.folder > b.folder) {
		return 1;
	}
	return 0;
}

interface Entry<V> {
	readonly value: V;
	readonly order: GrammarOrder;
}

export class OrderedGrammarEntries<V> {
	private readonly entries = new Map<string, Entry<V>[]>();

	constructor(private readonly onChange: () => void) {}

	add(key: string, value: V, order: GrammarOrder): () => void {
		const entries = this.entries.get(key) ?? [];
		const entry = { value, order };
		entries.push(entry);
		entries.sort((a, b) => compareGrammarOrder(a.order, b.order));
		this.entries.set(key, entries);
		this.onChange();

		return () => {
			const index = entries.indexOf(entry);
			if (index < 0) {
				return;
			}
			entries.splice(index, 1);
			if (!entries.length) {
				this.entries.delete(key);
			}
			this.onChange();
		};
	}

	get(key: string): V | undefined {
		return this.entries.get(key)?.at(-1)?.value;
	}

	values(key: string): V[] {
		return (this.entries.get(key) ?? []).map(entry => entry.value);
	}

	keys(): IterableIterator<string> {
		return this.entries.keys();
	}
}
