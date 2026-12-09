// Grammar registration is adapted from Eclipse Theia's PluginContributionHandler
// (v1.75.0), Copyright (C) 2018-2026 Theia contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { inject, injectable } from '@theia/core/shared/inversify';
import { Disposable, DisposableCollection } from '@theia/core/lib/common';
import { MonacoTextmateService, TextmateRegistry, getEncodedLanguageId } from '@theia/monaco/lib/browser/textmate';
import { TextmateGrammarConfiguration } from '@theia/monaco/lib/browser/textmate/textmate-registry';
import { PluginContributionHandler } from '@theia/plugin-ext/lib/main/browser/plugin-contribution-handler';
import { DeployedPlugin, PluginType } from '@theia/plugin-ext/lib/common/plugin-protocol';
import { extensionGrammarOrder } from './grammar-precedence';
import { VSCodeTextmateRegistry } from './vscode-textmate-registry';

@injectable()
export class VSCodeGrammarContributionHandler extends PluginContributionHandler {
	@inject(TextmateRegistry)
	private readonly priorityRegistry!: VSCodeTextmateRegistry;

	@inject(MonacoTextmateService)
	private readonly textmateService!: MonacoTextmateService;

	override handleContributions(clientId: string, plugin: DeployedPlugin): Disposable {
		const grammars = plugin.contributes?.grammars;
		if (!grammars?.length) {
			return super.handleContributions(clientId, plugin);
		}

		// Let Theia register every other contribution normally, including language
		// IDs and configuration. Only the grammar block needs explicit ownership.
		const toDispose = new DisposableCollection(Disposable.create(() => {}));
		toDispose.push(super.handleContributions(clientId, {
			...plugin,
			contributes: { ...plugin.contributes, grammars: undefined }
		}));
		const order = extensionGrammarOrder((plugin.type ?? PluginType.System) === PluginType.System, !!plugin.metadata.isUnderDevelopment, plugin.metadata.model.packagePath);

		const register = (id: string, contribute: () => Disposable): void => {
			if (toDispose.disposed) {
				return;
			}
			try {
				toDispose.push(contribute());
			} catch (error) {
				this.logger.error(`[${clientId}][${plugin.metadata.model.id}]: Failed to load '${id}' contribution.`, error);
			}
		};

		for (const grammar of grammars) {
			for (const target of grammar.injectTo ?? []) {
				register(`grammar.injectTo.${target}`, () => this.priorityRegistry.registerInjection(target, grammar.scope, order));
			}
			register(`grammar.textmate.scope.${grammar.scope}`, () => this.priorityRegistry.registerTextmateGrammarScope(grammar.scope, {
				getGrammarDefinition: async () => ({
					format: grammar.format,
					content: grammar.grammar || '',
					location: grammar.grammarLocation
				})
			}, order));
		}

		// Keep Theia's deferred language mapping/activation so other extensions
		// can register embedded language IDs in the current tick.
		setTimeout(() => {
			if (toDispose.disposed) {
				return;
			}
			for (const grammar of grammars) {
				const language = grammar.language;
				if (!language) {
					continue;
				}
				register(`grammar.language.${language}.scope`, () => this.priorityRegistry.mapLanguageIdToTextmateGrammar(language, grammar.scope, order));
				register(`grammar.language.${language}.configuration`, () => {
					const config: TextmateGrammarConfiguration = {
						balancedBracketSelectors: grammar.balancedBracketScopes ?? ['*'],
						unbalancedBracketSelectors: grammar.unbalancedBracketScopes ?? []
					};
					if (grammar.embeddedLanguages) {
						const embedded: NonNullable<TextmateGrammarConfiguration['embeddedLanguages']> = Object.create(null);
						for (const [scope, id] of Object.entries(grammar.embeddedLanguages)) {
							embedded[scope] = getEncodedLanguageId(id);
							if (!embedded[scope]) {
								this.logger.warn(`[${clientId}][${plugin.metadata.model.id}]: Language for '${scope}' not found.`);
							}
						}
						config.embeddedLanguages = embedded;
					}
					if (grammar.tokenTypes) {
						const tokens: NonNullable<TextmateGrammarConfiguration['tokenTypes']> = Object.create(null);
						for (const [scope, type] of Object.entries(grammar.tokenTypes)) {
							switch (type) {
								case 'other': tokens[scope] = 0; break;
								case 'comment': tokens[scope] = 1; break;
								case 'string': tokens[scope] = 2; break;
							}
						}
						config.tokenTypes = tokens;
					}
					return this.priorityRegistry.registerGrammarConfiguration(language, config, order);
				});
			}
			setTimeout(() => {
				for (const grammar of grammars) {
					const language = grammar.language;
					if (language) {
						register(`grammar.language.${language}.activation`, () => this.textmateService.activateLanguage(language));
					}
				}
			});
		});

		return toDispose;
	}
}
