import { ConfirmDialog, Saveable } from '@theia/core/lib/browser';
import { PostCreationSaveableWidget, SaveableWidget } from '@theia/core/lib/browser/saveable';
import { injectable } from '@theia/core/shared/inversify';
import { FilesystemSaveableService } from '@theia/filesystem/lib/browser/filesystem-saveable-service';
import { ElevatedSaveMonacoEditorModel } from './elevated-save-model';

@injectable()
export class ElevatedFilesystemSaveableService extends FilesystemSaveableService {
	protected override async closeWithSaving(widget: PostCreationSaveableWidget, options?: SaveableWidget.CloseOptions): Promise<void> {
		await super.closeWithSaving(widget, options);
		const model = Saveable.get(widget);
		if (widget.isDisposed || !Saveable.isDirty(widget) || !(model instanceof ElevatedSaveMonacoEditorModel) || !model.lastSaveError) {
			return;
		}
		const discard = await new ConfirmDialog({
			title: 'Unable to save ' + (widget.title.label || widget.title.caption),
			msg: 'The file could not be saved. Discard unsaved changes and close this tab?',
			ok: "Don't Save",
			cancel: 'Keep Open'
		}).open();
		if (discard === true && !widget.isDisposed) {
			await widget.closeWithoutSaving();
		}
	}
}
