import { injectable } from '@theia/core/shared/inversify';
import { Disposable, Emitter } from '@theia/core/lib/common';
import { GrammarDefinitionProvider, TextmateGrammarConfiguration, TextmateRegistry } from '@theia/monaco/lib/browser/textmate/textmate-registry';
import { GrammarOrder, nativeGrammarOrder, OrderedGrammarEntries } from './grammar-precedence';

@injectable()
export class VSCodeTextmateRegistry extends TextmateRegistry {
	private readonly changed = new Emitter<void>();
	readonly onDidChangeGrammars = this.changed.event;
	private readonly providers = new OrderedGrammarEntries<GrammarDefinitionProvider>(() => this.changed.fire(undefined));
	private readonly scopes = new OrderedGrammarEntries<string>(() => this.changed.fire(undefined));
	private readonly configurations = new OrderedGrammarEntries<TextmateGrammarConfiguration>(() => this.changed.fire(undefined));
	private readonly injections = new OrderedGrammarEntries<string>(() => this.changed.fire(undefined));

	override get languages(): IterableIterator<string> {
		return this.scopes.keys();
	}

	override registerTextmateGrammarScope(scope: string, provider: GrammarDefinitionProvider, order: GrammarOrder = nativeGrammarOrder): Disposable {
		return Disposable.create(this.providers.add(scope, provider, order));
	}

	override getProvider(scope: string): GrammarDefinitionProvider | undefined {
		const provider = this.providers.get(scope);
		if (!provider) {
			return undefined;
		}
		return {
			getGrammarDefinition: () => provider.getGrammarDefinition(),
			getInjections: target => [...new Set([...(provider.getInjections?.(target) ?? []), ...this.injections.values(target)])]
		};
	}

	override mapLanguageIdToTextmateGrammar(languageId: string, scope: string, order: GrammarOrder = nativeGrammarOrder): Disposable {
		return Disposable.create(this.scopes.add(languageId, scope, order));
	}

	override getScope(languageId: string): string | undefined {
		return this.scopes.get(languageId);
	}

	override getLanguageId(scope: string): string | undefined {
		for (const language of this.languages) {
			if (this.getScope(language) === scope) {
				return language;
			}
		}
		return undefined;
	}

	override registerGrammarConfiguration(languageId: string, config: TextmateGrammarConfiguration, order: GrammarOrder = nativeGrammarOrder): Disposable {
		return Disposable.create(this.configurations.add(languageId, config, order));
	}

	override getGrammarConfiguration(languageId: string): TextmateGrammarConfiguration {
		return this.configurations.get(languageId) ?? {};
	}

	registerInjection(target: string, scope: string, order: GrammarOrder): Disposable {
		return Disposable.create(this.injections.add(target, scope, order));
	}
}
