import { inject, injectable } from '@theia/core/shared/inversify';
import { Disposable } from '@theia/core/lib/common';
import { MonacoTextmateService, TextmateRegistry } from '@theia/monaco/lib/browser/textmate';
import { VSCodeTextmateRegistry } from './vscode-textmate-registry';

interface Activation {
	readonly requests: Set<object>;
	tokenizer?: Disposable;
}

@injectable()
export class VSCodeTextmateService extends MonacoTextmateService {
	@inject(TextmateRegistry)
	private readonly priorityRegistry!: VSCodeTextmateRegistry;

	private readonly activations = new Map<string, Activation>();
	private refreshPending = false;

	override initialize(): void {
		super.initialize();
		if (this.grammarRegistry) {
			this.priorityRegistry.onDidChangeGrammars(() => this.scheduleRefresh());
		}
	}

	override activateLanguage(language: string): Disposable {
		let activation = this.activations.get(language);
		const request = {};
		if (!activation) {
			activation = { requests: new Set([request]) };
			this.activations.set(language, activation);
			activation.tokenizer = super.activateLanguage(language);
		} else {
			activation.requests.add(request);
		}
		const entry = activation;

		return Disposable.create(() => {
			if (entry.requests.delete(request) && !entry.requests.size) {
				entry.tokenizer?.dispose();
				this.activations.delete(language);
			}
		});
	}

	private scheduleRefresh(): void {
		if (this.refreshPending) {
			return;
		}
		this.refreshPending = true;
		setTimeout(() => {
			this.refreshPending = false;
			this.refreshGrammars();
		});
	}

	private refreshGrammars(): void {
		// Like VS Code's TextMateTokenizationFeature._handleGrammarsExtPoint,
		// discard the cached grammar factory and tokenizer registrations when
		// grammar contributions change, then recreate previously requested modes.
		// All languages must be refreshed because grammar includes/injections
		// can cross language boundaries (for example Markdown fenced YAML).
		const previous = this.grammarRegistry;
		this.grammarRegistry = this.registryFactory(this.monacoThemeRegistry.getThemeData(this.currentEditorTheme));
		for (const activation of this.activations.values()) {
			activation.tokenizer?.dispose();
			activation.tokenizer = undefined;
		}
		previous.dispose();
		for (const [language, activation] of this.activations) {
			activation.tokenizer = super.activateLanguage(language);
		}
	}
}
