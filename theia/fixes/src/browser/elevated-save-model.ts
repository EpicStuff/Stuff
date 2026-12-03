import { MessageService, MaybePromise, Resource } from '@theia/core';
import { SaveOptions } from '@theia/core/lib/browser/saveable';
import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { inject, injectable } from '@theia/core/shared/inversify';
import { FileOperationError, FileOperationResult } from '@theia/filesystem/lib/common/files';
import { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { ElevatedSaveService } from '../common/elevated-save-protocol';

export class ElevatedSaveMonacoEditorModel extends MonacoEditorModel {
	lastSaveError: unknown;
	private reportingError = false;
	private readonly messages: MessageService;
	private readonly elevatedSave: ElevatedSaveService;

	constructor(resource: Resource, m2p: ConstructorParameters<typeof MonacoEditorModel>[1], p2m: ConstructorParameters<typeof MonacoEditorModel>[2], logger: ConstructorParameters<typeof MonacoEditorModel>[3], preferences: ConstructorParameters<typeof MonacoEditorModel>[4], messages: MessageService, elevatedSave: ElevatedSaveService) {
		super(resource, m2p, p2m, logger, preferences);
		this.messages = messages;
		this.elevatedSave = elevatedSave;
	}

	protected override async doSave(token: CancellationToken, overwriteEncoding?: boolean, options?: SaveOptions): Promise<void> {
		try {
			await super.doSave(token, overwriteEncoding, options);
			if (!this.dirty) {
				this.lastSaveError = undefined;
			}
		} catch (error) {
			this.lastSaveError = error;
			if (!this.reportingError) {
				this.reportingError = true;
				void this.reportSaveFailure(error).catch(failure => console.error('Unable to handle save error:', failure)).finally(() => {
					this.reportingError = false;
				});
			}
			throw error;
		}
	}

	private async reportSaveFailure(error: unknown): Promise<void> {
		const permissionDenied = error instanceof FileOperationError && error.fileOperationResult === FileOperationResult.FILE_PERMISSION_DENIED;
		const name = this.resource.uri.path.base;
		const message = permissionDenied
			? 'Failed to save ' + name + ': Insufficient permissions.'
			: 'Failed to save ' + name + ': ' + String(error);
		const retry = 'Retry as Sudo';
		const action = permissionDenied ? await this.messages.error(message, retry) : await this.messages.error(message);
		if (action === retry) {
			try {
				await this.retryElevated();
			} catch (failure) {
				await this.messages.error('Unable to save ' + name + ' as root: ' + String(failure));
			}
		}
	}

	private async retryElevated(): Promise<void> {
		if (!this.dirty || !this.lastSaveError) {
			return;
		}
		const version = this.resourceVersion as { mtime?: number } | undefined;
		const mtime = version?.mtime;
		if (typeof mtime !== 'number' || !Number.isFinite(mtime)) {
			throw new Error('The original file version is unavailable. Refusing to overwrite it.');
		}
		const content = this.textEditorModel.getValue();
		const modelVersion = this.textEditorModel.getAlternativeVersionId();
		const pendingChanges = this.contentChanges.length;
		const windowId = Number(window.electronTheiaCore.WindowMetadata.webcontentId);
		await this.elevatedSave.write(this.uri, content, this.getEncoding() ?? 'utf8', mtime, windowId);
		const onDisk = await this.resource.readContents({ encoding: this.getEncoding() });
		if (onDisk !== content) {
			throw new Error('The elevated write could not be verified. The editor remains modified.');
		}
		this.resourceVersion = this.resource.version;
		this.contentChanges.splice(0, pendingChanges);
		if (this.textEditorModel.getAlternativeVersionId() === modelVersion) {
			this.setDirty(false);
		} else {
			this.bufferSavedVersionId = modelVersion;
		}
		this.lastSaveError = undefined;
		this.fireDidSaveModel();
	}
}

@injectable()
export class ElevatedSaveMonacoTextModelService extends MonacoTextModelService {
	@inject(MessageService) protected readonly messages!: MessageService;
	@inject(ElevatedSaveService) protected readonly elevatedSave!: ElevatedSaveService;

	protected override createModel(resource: Resource): MaybePromise<MonacoEditorModel> {
		if (resource.uri.scheme !== 'file') {
			return super.createModel(resource);
		}
		return new ElevatedSaveMonacoEditorModel(resource, this.m2p, this.p2m, this.logger, this.editorPreferences, this.messages, this.elevatedSave);
	}
}
