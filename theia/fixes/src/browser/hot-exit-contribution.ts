import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import type { TheiaCoreAPI } from '@theia/core/lib/electron-common/electron-api';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { MessageService } from '@theia/core/lib/common/message-service';
import { CorePreferences } from '@theia/core/lib/common/core-preferences';
import { URI } from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';
import { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { HotExitBackup, HotExitBackupService, HotExitFileVersion } from '../common/hot-exit-protocol';
import { decideHotExitRecovery, selectHotExitBackups } from './hot-exit-state';

interface TrackedModel {
	model: MonacoEditorModel;
	baseContent: string;
	baseVersion?: HotExitFileVersion;
}

/** The file version Theia passes when saving; a newer version on disk makes the save ask before overwriting. */
type VersionedModel = { resourceVersion: (HotExitFileVersion & { encoding?: string }) | undefined };

@injectable()
export class HotExitContribution implements FrontendApplicationContribution {
	@inject(HotExitBackupService)
	protected readonly backupService!: HotExitBackupService;

	@inject(MonacoTextModelService)
	protected readonly modelService!: MonacoTextModelService;

	@inject(EditorManager)
	protected readonly editorManager!: EditorManager;

	@inject(FrontendApplicationStateService)
	protected readonly appState!: FrontendApplicationStateService;

	@inject(MessageService)
	protected readonly messages!: MessageService;

	@inject(WindowService)
	protected readonly windowService!: WindowService;

	@inject(CorePreferences)
	protected readonly corePreferences!: CorePreferences;

	private readonly models = new Map<string, TrackedModel>();
	private readonly backups = new Map<string, HotExitBackup>();
	private readonly recovered = new Map<string, HotExitBackup>();
	private windowId = 0;
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly writes = new Map<string, Promise<void>>();
	private shuttingDown = false;
	private workspace = '';

	async onStart(): Promise<void> {
		this.workspace = decodeURI(window.location.hash.slice(1));
		const electronApi: TheiaCoreAPI = window.electronTheiaCore;
		this.windowId = Number(electronApi.WindowMetadata.webcontentId);
		const saved = await this.backupService.list(this.workspace, this.windowId);
		const { selected, superseded } = selectHotExitBackups(saved);
		for (const [uri, backup] of selected) {
			this.backups.set(uri, backup);
		}
		for (const backup of superseded) {
			void this.queue(backup.uri, () => this.backupService.removeRecovered(backup, this.windowId)).catch(error => {
				console.warn('Unable to remove a superseded Hot Exit backup:', backup.uri, error);
			});
		}
		const service = this.windowService as WindowService & { isSafeToShutDown(reason: unknown): Promise<boolean> };
		const original = service.isSafeToShutDown.bind(service);
		service.isSafeToShutDown = async reason => {
			const allowed = await original(reason);
			if (!allowed || this.corePreferences['application.confirmExit'] !== 'never') {
				return allowed;
			}
			return !this.hasPendingWork() || await this.prepareToExit();
		};
		this.modelService.onDidCreate(model => this.track(model));
		for (const model of this.modelService.models) {
			this.track(model);
		}
		void this.appState.reachedState('ready').then(() => this.reopenBackedUpEditors()).catch(error => {
			console.error('Unable to reopen Hot Exit editors:', error);
		});
	}

	hasPendingWork(): boolean {
		return this.timers.size > 0 || this.writes.size > 0 || [...this.models.values()].some(entry => entry.model.dirty);
	}

	canBackUpDirtyEditors(widgets: readonly EditorWidget[]): boolean {
		return widgets.length > 0 && widgets.every(widget =>
			widget.editor instanceof MonacoEditor &&
			this.models.get(widget.editor.document.uri)?.model === widget.editor.document
		);
	}

	async prepareToExit(): Promise<boolean> {
		try {
			for (const timer of this.timers.values()) {
				clearTimeout(timer);
			}
			this.timers.clear();
			const tasks: Promise<void>[] = [];
			for (const [uri, entry] of this.models) {
				if (entry.model.dirty) {
					tasks.push(this.enqueueWrite(uri, entry));
				}
			}
			await Promise.all(tasks);
			await Promise.all(this.writes.values());
			return true;
		} catch (error) {
			this.messages.error('Hot Exit could not back up unsaved changes. Restart or exit cancelled.');
			console.error('Hot Exit backup failed:', error);
			return false;
		}
	}

	onStop(): void {
		this.shuttingDown = true;
	}

	private track(model: MonacoEditorModel): void {
		const uri = model.uri;
		if (this.models.has(uri) || !['file', 'untitled'].includes(new URI(uri).scheme)) {
			return;
		}
		const entry: TrackedModel = { model, baseContent: model.textEditorModel.getValue(), baseVersion: this.fileVersion(model) };
		this.models.set(uri, entry);

		model.onDidChangeContent(() => {
			if (model.dirty) {
				this.scheduleWrite(uri, entry);
			} else {
				// Reloaded from disk while clean.
				entry.baseContent = model.textEditorModel.getValue();
				entry.baseVersion = this.fileVersion(model);
			}
		});
		model.onDirtyChanged(() => {
			if (!model.dirty && !this.shuttingDown) {
				entry.baseContent = model.textEditorModel.getValue();
				entry.baseVersion = this.fileVersion(model);
				this.cancelTimer(uri);
				this.backups.delete(uri);
				this.queue(uri, async () => {
					await this.backupService.remove(this.workspace, uri, this.windowId);
					await this.discardRecovered(uri);
				});
			}
		});
		model.onWillDispose(() => {
			if (this.models.get(uri) === entry) {
				this.models.delete(uri);
			}
			this.cancelTimer(uri);
			if (!this.shuttingDown && !model.dirty) {
				this.backups.delete(uri);
				this.queue(uri, async () => {
					await this.backupService.remove(this.workspace, uri, this.windowId);
					await this.discardRecovered(uri);
				});
			}
		});

		const backup = this.backups.get(uri);
		if (backup) {
			const decision = decideHotExitRecovery(backup, entry.baseContent, model.dirty);
			if (decision === 'restore' || decision === 'restore-over-disk') {
				this.recovered.set(uri, backup);
				if (decision === 'restore-over-disk') {
					// As in VS Code, the changes stay based on the version they were made to, so saving asks before overwriting the newer file.
					// Backups without a version get one older than any file.
					const current = (model as unknown as VersionedModel).resourceVersion;
					if (current) {
						entry.baseContent = backup.baseContent;
						entry.baseVersion = backup.baseVersion ?? { mtime: 0, etag: '' };
						(model as unknown as VersionedModel).resourceVersion = { ...current, ...entry.baseVersion };
					}
				}
				// An undoable edit, so undo brings back the content on disk.
				model.textEditorModel.pushEditOperations([], [{ range: model.textEditorModel.getFullModelRange(), text: backup.content }], () => null);
				this.scheduleWrite(uri, entry);
			} else if (decision === 'keep-current') {
				// The model's own unsaved changes are newer; their backup replaces this one.
				this.recovered.set(uri, backup);
				this.scheduleWrite(uri, entry);
			} else if (decision === 'unchanged') {
				this.backups.delete(uri);
				this.queue(uri, async () => {
					await this.backupService.remove(this.workspace, uri, this.windowId);
					await this.backupService.removeRecovered(backup, this.windowId);
				});
			}
		} else if (model.dirty) {
			this.scheduleWrite(uri, entry);
		}
	}

	private async reopenBackedUpEditors(): Promise<void> {
		for (const backup of this.backups.values()) {
			if (!this.models.has(backup.uri)) {
				try {
					await this.editorManager.open(new URI(backup.uri), { mode: 'open' });
				} catch (error) {
					console.warn('Unable to reopen Hot Exit editor:', backup.uri, error);
				}
			}
		}
	}

	private scheduleWrite(uri: string, entry: TrackedModel): void {
		this.cancelTimer(uri);
		this.timers.set(uri, setTimeout(() => {
			this.timers.delete(uri);
			if (entry.model.dirty) {
				void this.enqueueWrite(uri, entry).catch(error => console.error('Hot Exit backup failed:', error));
			}
		}, 250));
	}

	private cancelTimer(uri: string): void {
		const timer = this.timers.get(uri);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(uri);
		}
	}

	private enqueueWrite(uri: string, entry: TrackedModel): Promise<void> {
		const backup: HotExitBackup = { workspace: this.workspace, uri, baseContent: entry.baseContent, baseVersion: entry.baseVersion, content: entry.model.textEditorModel.getValue() };
		this.backups.set(uri, backup);
		return this.queue(uri, async () => {
			await this.backupService.write(backup, this.windowId);
			await this.discardRecovered(uri);
		});
	}

	private fileVersion(model: MonacoEditorModel): HotExitFileVersion | undefined {
		const version = (model as unknown as VersionedModel).resourceVersion;
		return typeof version?.mtime === 'number' && typeof version.etag === 'string' ? { mtime: version.mtime, etag: version.etag } : undefined;
	}

	private async discardRecovered(uri: string): Promise<void> {
		const backup = this.recovered.get(uri);
		if (backup) {
			await this.backupService.removeRecovered(backup, this.windowId);
			this.recovered.delete(uri);
		}
	}

	private queue(uri: string, operation: () => Promise<void>): Promise<void> {
		const pending = (this.writes.get(uri) ?? Promise.resolve()).catch(() => undefined).then(operation);
		this.writes.set(uri, pending);
		void pending.finally(() => {
			if (this.writes.get(uri) === pending) {
				this.writes.delete(uri);
			}
		}).catch(() => undefined);
		return pending;
	}
}
