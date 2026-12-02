import { DiffUris, open, OpenerService } from '@theia/core/lib/browser';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { MessageService } from '@theia/core/lib/common/message-service';
import { MEMORY_TEXT_READONLY } from '@theia/core/lib/common/resource';
import { URI } from '@theia/core/lib/common/uri';
import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable } from '@theia/core/shared/inversify';
import { FileResourceResolver } from '@theia/filesystem/lib/browser/file-resource';

/** Offers Compare next to Overwrite when a save would replace a newer file, as in VS Code. */
@injectable()
export class CompareOnConflictFileResourceResolver extends FileResourceResolver {
	@inject(MessageService)
	protected readonly messages!: MessageService;

	@inject(OpenerService)
	protected readonly openerService!: OpenerService;

	protected override async shouldOverwrite(uri: URI): Promise<boolean> {
		const compare = nls.localizeByDefault('Compare');
		const overwrite = nls.localizeByDefault('Overwrite');
		const name = this.labelProvider.getName(uri);
		const answer = await this.messages.warn(nls.localizeByDefault("Failed to save '{0}': The content of the file is newer. Please compare your version with the file contents or overwrite the content of the file with your changes.", name), compare, overwrite);
		if (answer === compare) {
			// A read-only snapshot of the file on disk on the left; the unsaved editor model on the right stays editable.
			const { value } = await this.fileService.read(uri);
			const onDisk = new URI().withScheme(MEMORY_TEXT_READONLY).withPath(uri.path).withQuery(value);
			await open(this.openerService, DiffUris.encode(onDisk, uri, nls.localizeByDefault('{0} (in file) ↔ {1} (in {2}) - Resolve save conflict', name, name, FrontendApplicationConfigProvider.get().applicationName)));
		}
		return answer === overwrite;
	}
}
