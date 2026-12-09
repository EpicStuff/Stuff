import { FrontendApplicationContribution, ShellLayoutRestorer, ViewContainer, ViewContainerIdentifier } from '@theia/core/lib/browser';
import { CommandContribution } from '@theia/core/lib/common';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommonFrontendContribution } from '@theia/core/lib/browser/common-frontend-contribution';
import { ElectronIpcConnectionProvider } from '@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source';
import { ContainerModule } from '@theia/core/shared/inversify';
import { EditorNavigationContribution } from '@theia/editor/lib/browser/editor-navigation-contribution';
import { EditorPreviewManager } from '@theia/editor-preview/lib/browser/editor-preview-manager';
import { KeymapsFrontendContribution } from '@theia/keymaps/lib/browser/keymaps-frontend-contribution';
import { KeybindingWidget } from '@theia/keymaps/lib/browser/keybindings-widget';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';
import { FileNavigatorTree } from '@theia/navigator/lib/browser/navigator-tree';
import { createFileNavigatorContainer } from '@theia/navigator/lib/browser/navigator-container';
import { CodeFoldingPersistenceContribution } from './code-folding-persistence';
import { TripleClickLineSelectionContribution } from './triple-click-line-selection';
import { HotExitBackupService, HotExitBackupServicePath } from '../common/hot-exit-protocol';
import { HotExitCommonFrontendContribution } from './hot-exit-common-frontend-contribution';
import { HotExitContribution } from './hot-exit-contribution';
import { CompareOnConflictFileResourceResolver } from './save-conflict-resolver';
import { ElevatedSaveMonacoTextModelService } from './elevated-save-model';
import { ElevatedFilesystemSaveableService } from './elevated-saveable-service';
import { ElevatedSaveService, ElevatedSaveServicePath } from '../common/elevated-save-protocol';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { SaveableService } from '@theia/core/lib/browser/saveable-service';
import { FilesystemSaveableService } from '@theia/filesystem/lib/browser/filesystem-saveable-service';
import { FileResourceResolver } from '@theia/filesystem/lib/browser/file-resource';
import { VSCodeWordWrapNavigationContribution } from './vscode-word-wrap-navigation';
import { VSCodeDiffPreviewManager } from './vscode-diff-preview-manager';
import { VSCodeNaturalFileNavigatorTree } from './vscode-natural-file-navigator-tree';
import { VSCodeDiffSwapContribution } from './vscode-diff-swap';
import { TabbedKeymapsFrontendContribution } from './tabbed-keymaps-frontend-contribution';
import { VSCodeKeybindingWidget } from './vscode-keybinding-widget';
import { SecondaryWindowService } from '@theia/core/lib/browser/window/secondary-window-service';
import { DraggableWindowsContribution } from './draggable-windows-contribution';
import { DraggableWindowPlacementPath, DraggableWindowPlacementService } from '../common/window-placement-protocol';
import { CursorPositionedSecondaryWindowService } from '../electron-browser/cursor-positioned-secondary-window-service';
import { SharedViewContainer, SharedWorkbenchLayout, SharedWorkbenchLayoutRestorer } from './shared-workbench-layout';

import { MonacoTextmateService, TextmateRegistry } from '@theia/monaco/lib/browser/textmate';
import { PluginContributionHandler } from '@theia/plugin-ext/lib/main/browser/plugin-contribution-handler';
import { VSCodeTextmateRegistry } from './vscode-textmate-registry';
import { VSCodeTextmateService } from './vscode-textmate-service';
import { VSCodeGrammarContributionHandler } from './vscode-grammar-contribution-handler';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
	rebind(TextmateRegistry).to(VSCodeTextmateRegistry).inSingletonScope();
	rebind(MonacoTextmateService).to(VSCodeTextmateService).inSingletonScope();
	rebind(PluginContributionHandler).to(VSCodeGrammarContributionHandler).inSingletonScope();

	bind(SharedWorkbenchLayout).toSelf().inSingletonScope();
	bind(FrontendApplicationContribution).toService(SharedWorkbenchLayout);
	rebind(ShellLayoutRestorer).to(SharedWorkbenchLayoutRestorer).inSingletonScope();
	rebind(ViewContainer.Factory).toFactory(context => (options: ViewContainerIdentifier) => {
		const child = context.container.createChild();
		child.bind(ViewContainerIdentifier).toConstantValue(options);
		child.bind(SharedViewContainer).toSelf().inSingletonScope();
		const container = child.get(SharedViewContainer);
		context.container.get(SharedWorkbenchLayout).register(container);
		return container;
	});

	bind(CodeFoldingPersistenceContribution).toSelf().inSingletonScope();
	bind(FrontendApplicationContribution).toService(CodeFoldingPersistenceContribution);
	bind(TripleClickLineSelectionContribution).toSelf().inSingletonScope();
	bind(FrontendApplicationContribution).toService(TripleClickLineSelectionContribution);
	bind(HotExitBackupService).toDynamicValue(context => ElectronIpcConnectionProvider.createProxy(context.container, HotExitBackupServicePath)).inSingletonScope();
	bind(HotExitContribution).toSelf().inSingletonScope();
	bind(FrontendApplicationContribution).toService(HotExitContribution);
	rebind(CommonFrontendContribution).to(HotExitCommonFrontendContribution).inSingletonScope();
	rebind(FileResourceResolver).to(CompareOnConflictFileResourceResolver).inSingletonScope();
	bind(ElevatedSaveService).toDynamicValue(context => ElectronIpcConnectionProvider.createProxy(context.container, ElevatedSaveServicePath)).inSingletonScope();
	rebind(MonacoTextModelService).to(ElevatedSaveMonacoTextModelService).inSingletonScope();
	rebind(FilesystemSaveableService).to(ElevatedFilesystemSaveableService).inSingletonScope();
	rebind(SaveableService).toService(FilesystemSaveableService);
	rebind(EditorNavigationContribution).to(VSCodeWordWrapNavigationContribution).inSingletonScope();
	rebind(EditorPreviewManager).to(VSCodeDiffPreviewManager).inSingletonScope();
	rebind(KeymapsFrontendContribution).to(TabbedKeymapsFrontendContribution).inSingletonScope();
	rebind(KeybindingWidget).to(VSCodeKeybindingWidget).inSingletonScope();
	bind(VSCodeDiffSwapContribution).toSelf().inSingletonScope();
	bind(CommandContribution).toService(VSCodeDiffSwapContribution);
	bind(TabBarToolbarContribution).toService(VSCodeDiffSwapContribution);
	rebind(FileNavigatorWidget).toDynamicValue(context => {
		const child = createFileNavigatorContainer(context.container);
		child.rebind(FileNavigatorTree).to(VSCodeNaturalFileNavigatorTree).inSingletonScope();
		return child.get(FileNavigatorWidget);
	});

	bind(DraggableWindowPlacementService).toDynamicValue(context =>
		ElectronIpcConnectionProvider.createProxy(context.container, DraggableWindowPlacementPath)
	).inSingletonScope();

	bind(CursorPositionedSecondaryWindowService).toSelf().inSingletonScope();
	rebind(SecondaryWindowService).toService(CursorPositionedSecondaryWindowService);

	bind(DraggableWindowsContribution).toSelf().inSingletonScope();
	bind(FrontendApplicationContribution).toService(DraggableWindowsContribution);
});
