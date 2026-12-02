import { Command, CommandContribution, CommandRegistry, Disposable, Emitter, MenuContribution, MenuModelRegistry, URI } from '@theia/core';
import { ApplicationShell, codicon, QuickInputService, StorageService } from '@theia/core/lib/browser';
import { KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ContentWidgetPositionPreference, ICodeEditor, IContentWidget } from '@theia/monaco-editor-core/esm/vs/editor/browser/editorBrowser';
import { CellKind } from '@theia/notebook/lib/common';
import { NotebookMenus } from '@theia/notebook/lib/browser/contributions/notebook-actions-contribution';
import { NotebookCellActionContribution, NotebookCellCommands } from '@theia/notebook/lib/browser/contributions/notebook-cell-actions-contribution';
import { NotebookEditorWidget } from '@theia/notebook/lib/browser/notebook-editor-widget';
import { NotebookCellEditorService } from '@theia/notebook/lib/browser/service/notebook-cell-editor-service';
import { NotebookEditorWidgetService } from '@theia/notebook/lib/browser/service/notebook-editor-widget-service';
import { NotebookService } from '@theia/notebook/lib/browser/service/notebook-service';
import { NotebookCodeCellRenderer } from '@theia/notebook/lib/browser/view/notebook-code-cell-view';
import { observeCellHeight } from '@theia/notebook/lib/browser/view/notebook-cell-list-view';
import { NotebookMarkdownCellRenderer } from '@theia/notebook/lib/browser/view/notebook-markdown-cell-view';
import { NotebookEditorFindMatch, NotebookEditorFindMatchOptions } from '@theia/notebook/lib/browser/view/notebook-find-widget';
import { NotebookCellToolbarProps } from '@theia/notebook/lib/browser/view/notebook-cell-toolbar';
import { NotebookCellToolbarFactory } from '@theia/notebook/lib/browser/view/notebook-cell-toolbar-factory';
import { NotebookCellModel } from '@theia/notebook/lib/browser/view-model/notebook-cell-model';
import { NotebookModel } from '@theia/notebook/lib/browser/view-model/notebook-model';

const INPUT_COLLAPSE_STORAGE_KEY = 'theia-webview-context-fix.notebook-input-collapse';

type PersistedInputCollapseState = Record<string, number[]>;

const inputCollapseState = new WeakMap<NotebookCellModel, boolean>();
const inputCollapseStateTouched = new WeakSet<NotebookCellModel>();
const notebookByCell = new WeakMap<NotebookCellModel, NotebookModel>();
const trackedNotebooks = new WeakSet<NotebookModel>();
const notebooksReloadingFromDisk = new WeakSet<NotebookModel>();
const inputCollapseStateChangedEmitter = new Emitter<NotebookCellModel>();
const instrumentedFindMatches = new WeakSet<object>();

let autoExpandedFindCell: NotebookCellModel | undefined;
let notebookCellEditorService: NotebookCellEditorService | undefined;
let notebookKeybindingRegistry: KeybindingRegistry | undefined;

const collapsedCodeCellHiddenAreaSource = {};
const collapsedCodeCellMoreWidgets = new WeakMap<NotebookCellModel, { editor: ICodeEditor; widget: IContentWidget }>();
const focusScrollPatchedNativeEditContexts = new WeakSet<HTMLElement>();

function preventNotebookEditorFocusScroll(editor: ICodeEditor): void {
	const nativeEditContext = editor.getDomNode()?.querySelector<HTMLElement>('.native-edit-context');
	if (!nativeEditContext || focusScrollPatchedNativeEditContexts.has(nativeEditContext)) {
		return;
	}

	const originalFocus = nativeEditContext.focus.bind(nativeEditContext);
	nativeEditContext.focus = options => originalFocus({ ...options, preventScroll: true });
	focusScrollPatchedNativeEditContexts.add(nativeEditContext);
}

let inputCollapseStorageService: StorageService | undefined;
let persistedInputCollapseState: PersistedInputCollapseState = {};
let inputCollapseStorageReady: Promise<void> = Promise.resolve();

function notebookStorageKey(notebook: NotebookModel): string {
	return notebook.uri.toString();
}

function trackNotebook(notebook: NotebookModel): void {
	for (const cell of notebook.cells) {
		notebookByCell.set(cell, notebook);
	}

	void inputCollapseStorageReady.then(() => restoreNotebookInputCollapseState(notebook));
	if (trackedNotebooks.has(notebook)) {
		return;
	}
	trackedNotebooks.add(notebook);

	notebook.onDidAddOrRemoveCell(() => {
		for (const cell of notebook.cells) {
			notebookByCell.set(cell, notebook);
		}
		if (!notebooksReloadingFromDisk.has(notebook)) {
			void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
		}
	});
}

function restoreNotebookInputCollapseState(notebook: NotebookModel): void {
	const stored = persistedInputCollapseState[notebookStorageKey(notebook)];
	if (!stored) {
		return;
	}

	const collapsedIndices = new Set(stored);
	notebook.cells.forEach((cell, index) => {
		notebookByCell.set(cell, notebook);
		if (!isInputCollapsibleCell(cell) || inputCollapseStateTouched.has(cell)) {
			return;
		}

		const collapsed = collapsedIndices.has(index);
		if (isInputCollapsed(cell) !== collapsed) {
			inputCollapseState.set(cell, collapsed);
			inputCollapseStateChangedEmitter.fire(cell);
		}
	});
}

async function persistNotebookInputCollapseState(notebook: NotebookModel): Promise<void> {
	if (!inputCollapseStorageService) {
		return;
	}

	const collapsedIndices = notebook.cells.flatMap((cell, index) =>
		isInputCollapsibleCell(cell) && isInputCollapsed(cell) ? [index] : []
	);
	const key = notebookStorageKey(notebook);
	const nextState = { ...persistedInputCollapseState };
	if (collapsedIndices.length > 0) {
		nextState[key] = collapsedIndices;
	} else {
		delete nextState[key];
	}
	persistedInputCollapseState = nextState;
	await inputCollapseStorageService.setData(INPUT_COLLAPSE_STORAGE_KEY, nextState);
}

function initializeInputCollapsePersistence(storageService: StorageService, notebookEditorWidgetService: NotebookEditorWidgetService): void {
	inputCollapseStorageService = storageService;
	inputCollapseStorageReady = storageService.getData<PersistedInputCollapseState>(INPUT_COLLAPSE_STORAGE_KEY, {}).then(state => {
		persistedInputCollapseState = state ?? {};
		for (const editor of notebookEditorWidgetService.getNotebookEditors()) {
			if (editor.model) {
				trackNotebook(editor.model);
			}
		}
	});

	notebookEditorWidgetService.onDidAddNotebookEditor(editor => {
		if (editor.model) {
			trackNotebook(editor.model);
		}
	});
}

export function readNotebookCellInputCollapseState(cell: NotebookCellModel): boolean {
	const stored = inputCollapseState.get(cell);
	if (stored !== undefined) {
		return stored;
	}

	const collapsed = cell.getData().collapseState?.inputCollapsed ?? false;
	inputCollapseState.set(cell, collapsed);
	return collapsed;
}

const isInputCollapsed = readNotebookCellInputCollapseState;

function isInputCollapsibleCell(cell: NotebookCellModel): boolean {
	return cell.cellKind === CellKind.Code || cell.cellKind === CellKind.Markup;
}

function getCodeCellEditor(cell: NotebookCellModel) {
	return notebookCellEditorService?.allCellEditors.find(editor => editor.uri.toString() === cell.uri.toString());
}

function getExpandCellInputTitle(): string {
	const binding = notebookKeybindingRegistry?.getKeybindingsForCommand(NotebookCellInputCollapseCommands.EXPAND.id)[0];
	if (!binding || !notebookKeybindingRegistry) {
		return 'Expand Cell Input';
	}
	const accelerator = notebookKeybindingRegistry.acceleratorFor(binding, '+').join(' ');
	return accelerator ? `Expand Cell Input (${accelerator})` : 'Expand Cell Input';
}

function removeCollapsedCodeCellMoreWidget(cell: NotebookCellModel): void {
	const existing = collapsedCodeCellMoreWidgets.get(cell);
	if (!existing) {
		return;
	}
	existing.editor.removeContentWidget(existing.widget);
	collapsedCodeCellMoreWidgets.delete(cell);
}

function ensureCollapsedCodeCellMoreWidget(cell: NotebookCellModel, editor: ICodeEditor): void {
	const model = editor.getModel();
	if (!model) {
		return;
	}

	const existing = collapsedCodeCellMoreWidgets.get(cell);
	if (existing?.editor === editor) {
		editor.layoutContentWidget(existing.widget);
		return;
	}
	if (existing) {
		existing.editor.removeContentWidget(existing.widget);
	}

	const domNode = document.createElement('span');
	domNode.className = `${codicon('more')} theia-notebook-cell-toolbar-item`;
	domNode.title = getExpandCellInputTitle();
	domNode.style.alignItems = 'center';
	domNode.style.borderRadius = '5px';
	domNode.style.color = 'var(--theia-descriptionForeground)';
	domNode.style.cursor = 'pointer';
	domNode.style.display = 'flex';
	domNode.style.height = '18px';
	domNode.style.justifyContent = 'center';
	domNode.style.marginLeft = '4px';
	domNode.style.width = '18px';
	domNode.addEventListener('mousedown', event => {
		event.preventDefault();
		event.stopPropagation();
	});
	domNode.addEventListener('click', event => {
		event.preventDefault();
		event.stopPropagation();
		setInputCollapsed(cell, false);
	});

	const widget: IContentWidget = {
		getDomNode: () => domNode,
		getId: () => `notebook-cell-collapse-more-${cell.handle}`,
		getPosition: () => ({
			position: {
				lineNumber: 1,
				column: model.getLineMaxColumn(1)
			},
			preference: [ContentWidgetPositionPreference.EXACT]
		})
	};
	editor.addContentWidget(widget);
	editor.layoutContentWidget(widget);
	collapsedCodeCellMoreWidgets.set(cell, { editor, widget });
}

function applyCollapsedCodeEditorState(cell: NotebookCellModel, collapsed: boolean): void {
	if (cell.cellKind !== CellKind.Code) {
		return;
	}

	const editor = getCodeCellEditor(cell)?.getControl();
	const model = editor?.getModel();
	if (!editor || !model) {
		return;
	}

	preventNotebookEditorFocusScroll(editor);

	const lineCount = model.getLineCount();
	if (collapsed && lineCount > 1) {
		editor.setHiddenAreas([{
			startLineNumber: 2,
			startColumn: 1,
			endLineNumber: lineCount,
			endColumn: model.getLineMaxColumn(lineCount)
		}], collapsedCodeCellHiddenAreaSource, true);
		editor.setScrollTop(0);
		ensureCollapsedCodeCellMoreWidget(cell, editor);
	} else if (collapsed) {
		editor.setHiddenAreas([], collapsedCodeCellHiddenAreaSource, true);
		ensureCollapsedCodeCellMoreWidget(cell, editor);
	} else {
		editor.setHiddenAreas([], collapsedCodeCellHiddenAreaSource, true);
		removeCollapsedCodeCellMoreWidget(cell);
	}
}

function selectCollapsedCodeCellInput(cell: NotebookCellModel): boolean {
	if (cell.cellKind !== CellKind.Code || !isInputCollapsed(cell)) {
		return false;
	}

	const editor = getCodeCellEditor(cell)?.getControl();
	const model = editor?.getModel();
	if (!editor || !model) {
		return false;
	}

	editor.setSelection(model.getFullModelRange());
	return true;
}

export async function reloadNotebookPreservingInputCollapseState(notebook: NotebookModel): Promise<void> {
	const collapsedIndices = new Set(notebook.cells.flatMap((cell, index) =>
		isInputCollapsibleCell(cell) && isInputCollapsed(cell) ? [index] : []
	));

	notebooksReloadingFromDisk.add(notebook);
	try {
		await notebook.revert();
		notebook.cells.forEach((cell, index) => {
			notebookByCell.set(cell, notebook);
			if (isInputCollapsibleCell(cell)) {
				setInputCollapsed(cell, collapsedIndices.has(index), false);
			}
		});
		await inputCollapseStorageReady;
		await persistNotebookInputCollapseState(notebook);
	} finally {
		notebooksReloadingFromDisk.delete(notebook);
	}
}

function setInputCollapsed(cell: NotebookCellModel, collapsed: boolean, persist: boolean = true): void {
	inputCollapseStateTouched.add(cell);
	if (persist && autoExpandedFindCell === cell) {
		autoExpandedFindCell = undefined;
	}
	if (isInputCollapsed(cell) === collapsed) {
		return;
	}

	inputCollapseState.set(cell, collapsed);
	inputCollapseStateChangedEmitter.fire(cell);

	if (persist) {
		const notebook = notebookByCell.get(cell);
		if (notebook) {
			void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
		}
	}
}

function escapeFindPattern(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countCollapsedSourceMatches(cell: NotebookCellModel, options: NotebookEditorFindMatchOptions): number {
	if (!options.search) {
		return 0;
	}

	let pattern = options.regex ? options.search : escapeFindPattern(options.search);
	if (options.wholeWord) {
		pattern = `\\b(?:${pattern})\\b`;
	}

	let expression: RegExp;
	try {
		expression = new RegExp(pattern, options.matchCase ? 'g' : 'gi');
	} catch {
		return 0;
	}

	let count = 0;
	let match: RegExpExecArray | null;
	while ((match = expression.exec(cell.source)) !== null) {
		count++;
		if (match[0].length === 0) {
			expression.lastIndex++;
		}
	}
	return count;
}

function finishAutoExpandedFindCell(cell: NotebookCellModel): void {
	if (autoExpandedFindCell !== cell) {
		return;
	}
	autoExpandedFindCell = undefined;

	const notebook = notebookByCell.get(cell);
	if (notebook) {
		void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
	}
}

function prepareFindJump(cell: NotebookCellModel): boolean {
	if (autoExpandedFindCell && autoExpandedFindCell !== cell) {
		const previous = autoExpandedFindCell;
		autoExpandedFindCell = undefined;
		if (!isInputCollapsed(previous)) {
			setInputCollapsed(previous, true, false);
		}
	}

	if (!isInputCollapsed(cell)) {
		return false;
	}

	setInputCollapsed(cell, false, false);
	autoExpandedFindCell = cell;
	return true;
}

function afterCellExpansion(callback: () => void): void {
	requestAnimationFrame(() => requestAnimationFrame(callback));
}

function instrumentFindMatch(cell: NotebookCellModel, match: NotebookEditorFindMatch): NotebookEditorFindMatch {
	const matchObject = match as object;
	if (instrumentedFindMatches.has(matchObject)) {
		return match;
	}
	instrumentedFindMatches.add(matchObject);

	const originalShow = match.show.bind(match);
	match.show = () => {
		const expandedForFind = prepareFindJump(cell);
		if (expandedForFind) {
			afterCellExpansion(originalShow);
		} else {
			originalShow();
		}
	};
	return match;
}

function revealCollapsedSourceMatch(
	cell: NotebookCellModel,
	options: NotebookEditorFindMatchOptions,
	index: number,
	originalFindMatches: (this: NotebookCellModel, options: NotebookEditorFindMatchOptions) => NotebookEditorFindMatch[]
): void {
	prepareFindJump(cell);

	const reveal = () => {
		afterCellExpansion(() => {
			const matches = originalFindMatches.call(cell, options);
			const match = matches[index] ?? matches[0];
			if (match) {
				match.selected = true;
				match.show();
			} else if (cell.cellKind === CellKind.Code) {
				cell.requestCenterEditor();
			}
		});
	};

	if (cell.cellKind === CellKind.Code) {
		void cell.resolveTextModel().then(reveal);
	} else {
		reveal();
	}
}

let findPatched = false;

function patchNotebookFindForCollapsedCells(): void {
	if (findPatched) {
		return;
	}
	findPatched = true;

	const originalFindMatches = NotebookCellModel.prototype.findMatches;
	NotebookCellModel.prototype.findMatches = function (
		this: NotebookCellModel,
		options: NotebookEditorFindMatchOptions
	): NotebookEditorFindMatch[] {
		if (isInputCollapsed(this) && this.cellKind === CellKind.Markup) {
			const count = countCollapsedSourceMatches(this, options);
			return Array.from({ length: count }, (_, index): NotebookEditorFindMatch => ({
				selected: false,
				show: () => revealCollapsedSourceMatch(this, options, index, originalFindMatches)
			}));
		}

		const matches = originalFindMatches.call(this, options);
		if (matches.length > 0 || !isInputCollapsed(this)) {
			return matches.map(match => instrumentFindMatch(this, match));
		}

		const count = countCollapsedSourceMatches(this, options);
		return Array.from({ length: count }, (_, index): NotebookEditorFindMatch => ({
			selected: false,
			show: () => revealCollapsedSourceMatch(this, options, index, originalFindMatches)
		}));
	};
}

interface CollapsibleCodeCellInputProps {
	cell: NotebookCellModel;
	renderExpanded: () => React.ReactNode;
}

interface CollapsibleCodeCellInputState {
	collapsed: boolean;
}

class CollapsibleCodeCellInput extends React.Component<CollapsibleCodeCellInputProps, CollapsibleCodeCellInputState> {
	protected stateSubscription?: Disposable;
	protected editorSubscription?: Disposable;
	protected contentSubscription?: Disposable;

	constructor(props: CollapsibleCodeCellInputProps) {
		super(props);
		this.state = { collapsed: isInputCollapsed(props.cell) };
	}

	override componentDidMount(): void {
		this.stateSubscription = inputCollapseStateChangedEmitter.event(cell => {
			if (cell === this.props.cell) {
				const collapsed = isInputCollapsed(cell);
				this.setState({ collapsed });
				applyCollapsedCodeEditorState(cell, collapsed);
			}
		});
		this.editorSubscription = notebookCellEditorService?.onDidChangeCellEditors(() => {
			applyCollapsedCodeEditorState(this.props.cell, this.state.collapsed);
		});
		this.contentSubscription = this.props.cell.onDidChangeContent(() => {
			if (this.state.collapsed) {
				requestAnimationFrame(() => applyCollapsedCodeEditorState(this.props.cell, true));
			}
		});
		requestAnimationFrame(() => applyCollapsedCodeEditorState(this.props.cell, this.state.collapsed));
	}

	override componentDidUpdate(_prevProps: CollapsibleCodeCellInputProps, prevState: CollapsibleCodeCellInputState): void {
		if (prevState.collapsed !== this.state.collapsed) {
			requestAnimationFrame(() => applyCollapsedCodeEditorState(this.props.cell, this.state.collapsed));
		}
	}

	override componentWillUnmount(): void {
		this.stateSubscription?.dispose();
		this.editorSubscription?.dispose();
		this.contentSubscription?.dispose();
		applyCollapsedCodeEditorState(this.props.cell, false);
	}

	override render(): React.ReactNode {
		const expanded = this.props.renderExpanded();
		if (!React.isValidElement<{ children?: React.ReactNode; onMouseDown?: React.MouseEventHandler<HTMLElement> }>(expanded)) {
			return expanded;
		}

		const outerChildren = React.Children.toArray(expanded.props.children);
		if (outerChildren.length !== 1 || !React.isValidElement<{ children?: React.ReactNode }>(outerChildren[0])) {
			return expanded;
		}

		const editorContainer = outerChildren[0];
		const editorChildren = React.Children.toArray(editorContainer.props.children);
		if (editorChildren.length < 2) {
			return expanded;
		}

		const [editor, ...persistentChildren] = editorChildren;
		const displayedEditor = this.state.collapsed
			? React.createElement(
				'div',
				{
					style: {
						maxHeight: '37px',
						overflow: 'hidden'
					}
				},
				editor
			)
			: editor;

		return React.cloneElement(
			expanded,
			{
				onMouseDown: event => {
					expanded.props.onMouseDown?.(event);
					finishAutoExpandedFindCell(this.props.cell);
				}
			},
			React.cloneElement(
				editorContainer,
				{},
				displayedEditor,
				...persistentChildren
			)
		);
	}
}

class CollapsibleMarkdownCellInput extends React.Component<CollapsibleCodeCellInputProps, CollapsibleCodeCellInputState> {
	protected stateSubscription?: Disposable;

	constructor(props: CollapsibleCodeCellInputProps) {
		super(props);
		this.state = { collapsed: isInputCollapsed(props.cell) };
	}

	override componentDidMount(): void {
		this.stateSubscription = inputCollapseStateChangedEmitter.event(cell => {
			if (cell === this.props.cell) {
				this.setState({ collapsed: isInputCollapsed(cell) });
			}
		});
	}

	override componentWillUnmount(): void {
		this.stateSubscription?.dispose();
	}

	override render(): React.ReactNode {
		if (!this.state.collapsed) {
			const expanded = this.props.renderExpanded();
			if (!React.isValidElement<{ onMouseDown?: React.MouseEventHandler<HTMLElement> }>(expanded)) {
				return expanded;
			}
			return React.cloneElement(expanded, {
				onMouseDown: event => {
					expanded.props.onMouseDown?.(event);
					finishAutoExpandedFindCell(this.props.cell);
				}
			});
		}

		const preview = this.props.cell.source.replace(/\s+/g, ' ').trim() || 'Empty markdown cell';
		return React.createElement(
			'div',
			{
				className: 'theia-notebook-markdown-content',
				title: 'Double-click to Expand Cell Input',
				onDoubleClick: () => setInputCollapsed(this.props.cell, false),
				ref: (node: HTMLDivElement | null) => observeCellHeight(node, this.props.cell),
				style: {
					alignItems: 'center',
					cursor: 'default',
					display: 'flex',
					minHeight: '24px',
					opacity: 0.7,
					overflow: 'hidden',
					padding: '0 10px'
				}
			},
			React.createElement('span', {
				className: codicon('chevron-right'),
				onClick: (event: React.MouseEvent<HTMLSpanElement>) => {
					event.stopPropagation();
					setInputCollapsed(this.props.cell, false);
				},
				style: { cursor: 'pointer', flexShrink: 0, marginRight: '6px' },
				title: 'Expand Cell Input'
			}),
			React.createElement('span', {
				style: {
					overflow: 'hidden',
					textOverflow: 'ellipsis',
					whiteSpace: 'nowrap'
				}
			}, preview)
		);
	}
}

interface DynamicCellToolbarProps {
	cell: NotebookCellModel;
	renderToolbar: () => React.ReactNode;
}

interface DynamicCellToolbarState {
	collapsed: boolean;
}

class DynamicCellToolbar extends React.Component<DynamicCellToolbarProps, DynamicCellToolbarState> {
	protected stateSubscription?: Disposable;

	constructor(props: DynamicCellToolbarProps) {
		super(props);
		this.state = { collapsed: isInputCollapsed(props.cell) };
	}

	override componentDidMount(): void {
		this.stateSubscription = inputCollapseStateChangedEmitter.event(cell => {
			if (cell === this.props.cell) {
				this.setState({ collapsed: isInputCollapsed(cell) });
			}
		});
	}

	override componentWillUnmount(): void {
		this.stateSubscription?.dispose();
	}

	override render(): React.ReactNode {
		const toolbar = this.props.renderToolbar();
		if (!React.isValidElement<NotebookCellToolbarProps>(toolbar)) {
			return toolbar;
		}

		return React.cloneElement(toolbar, {
			key: this.state.collapsed ? 'collapsed' : 'expanded'
		});
	}
}

let toolbarPatched = false;

export function patchNotebookCellToolbarInputCollapseIcon(): void {
	if (toolbarPatched) {
		return;
	}
	toolbarPatched = true;

	const originalRenderCellToolbar = NotebookCellToolbarFactory.prototype.renderCellToolbar;
	NotebookCellToolbarFactory.prototype.renderCellToolbar = function (
		this: NotebookCellToolbarFactory,
		menuPath: string[],
		cell: NotebookCellModel,
		itemOptions
	): React.ReactNode {
		return React.createElement(DynamicCellToolbar, {
			cell,
			renderToolbar: () => {
				const toolbar = originalRenderCellToolbar.call(this, menuPath, cell, itemOptions);
				if (!React.isValidElement<NotebookCellToolbarProps>(toolbar)) {
					return toolbar;
				}

				const getMenuItems = toolbar.props.getMenuItems;
				return React.cloneElement(toolbar, {
					getMenuItems: () => getMenuItems().map(item => {
						if (item.id !== NotebookCellInputCollapseCommands.TOGGLE.id) {
							return item;
						}

						const collapsed = isInputCollapsed(cell);
						return {
							...item,
							icon: codicon(collapsed ? 'unfold' : 'fold'),
							label: collapsed ? 'Expand Cell Input' : 'Collapse Cell Input'
						};
					})
				});
			}
		});
	};
}

const codeFoldingEnabledCells = new WeakSet<NotebookCellModel>();
let rendererPatched = false;

function enableCodeFolding(cell: NotebookCellModel): void {
	if (codeFoldingEnabledCells.has(cell)) {
		return;
	}
	codeFoldingEnabledCells.add(cell);

	cell.editorOptions = {
		...cell.editorOptions,
		folding: true,
		showFoldingControls: 'always'
	};
}

export function patchNotebookCodeCellInputCollapse(): void {
	patchNotebookFindForCollapsedCells();
	if (rendererPatched) {
		return;
	}
	rendererPatched = true;

	const originalRender = NotebookCodeCellRenderer.prototype.render;
	const originalMarkdownRender = NotebookMarkdownCellRenderer.prototype.render;
	NotebookCodeCellRenderer.prototype.render = function (
		this: NotebookCodeCellRenderer,
		notebookModel: NotebookModel,
		cell: NotebookCellModel,
		handle: number
	): React.ReactNode {
		trackNotebook(notebookModel);
		notebookByCell.set(cell, notebookModel);
		enableCodeFolding(cell);
		return React.createElement(CollapsibleCodeCellInput, {
			cell,
			renderExpanded: () => originalRender.call(this, notebookModel, cell, handle)
		});
	};

	NotebookMarkdownCellRenderer.prototype.render = function (
		this: NotebookMarkdownCellRenderer,
		notebookModel: NotebookModel,
		cell: NotebookCellModel
	): React.ReactNode {
		trackNotebook(notebookModel);
		notebookByCell.set(cell, notebookModel);
		return React.createElement(CollapsibleMarkdownCellInput, {
			cell,
			renderExpanded: () => originalMarkdownRender.call(this, notebookModel, cell)
		});
	};

}

export namespace NotebookCellInputCollapseCommands {
	export const COLLAPSE: Command = {
		id: 'notebook.cell.collapseCellInput',
		label: 'Collapse Cell Input',
		category: 'Notebook'
	};

	export const EXPAND: Command = {
		id: 'notebook.cell.expandCellInput',
		label: 'Expand Cell Input',
		category: 'Notebook'
	};

	export const TOGGLE: Command = {
		id: 'notebook.cell.toggleCellInput',
		label: 'Toggle Cell Input',
		category: 'Notebook'
	};

	export const COLLAPSE_ALL_INPUTS: Command = {
		id: 'notebook.cell.collapseAllCellInputs',
		label: 'Collapse All Cell Inputs',
		category: 'Notebook'
	};

	export const COLLAPSE_ALL_CODE_INPUTS: Command = {
		id: 'notebook.cell.collapseAllCodeCell',
		label: 'Collapse All Code Cell Inputs',
		category: 'Notebook'
	};

	export const COLLAPSE_ALL_MARKDOWN_INPUTS: Command = {
		id: 'notebook.cell.collapseAllMarkdownCell',
		label: 'Collapse All Markdown Cell Inputs',
		category: 'Notebook'
	};

	export const COLLAPSE_ALL_OUTPUTS: Command = {
		id: 'notebook.cell.collapseAllCellOutputs',
		label: 'Collapse All Cell Outputs',
		category: 'Notebook'
	};

	export const COLLAPSE_ALL: Command = {
		id: 'notebook.cell.collapseAllCells',
		label: 'Collapse All Cell Inputs and Outputs',
		category: 'Notebook'
	};

	export const COLLAPSE_PICKER: Command = {
		id: 'notebook.cell.collapseAllPicker',
		label: 'Collapse All...',
		category: 'Notebook'
	};

	export const EXPAND_ALL_INPUTS: Command = {
		id: 'notebook.cell.expandAllCellInputs',
		label: 'Expand All Cell Inputs',
		category: 'Notebook'
	};

	export const EXPAND_ALL_OUTPUTS: Command = {
		id: 'notebook.cell.expandAllCellOutputs',
		label: 'Expand All Cell Outputs',
		category: 'Notebook'
	};

}

@injectable()
export class NotebookCellInputCollapseContribution implements CommandContribution, MenuContribution {
	@inject(NotebookEditorWidgetService)
	protected readonly notebookEditorWidgetService!: NotebookEditorWidgetService;

	@inject(NotebookCellEditorService)
	protected readonly notebookCellEditorService!: NotebookCellEditorService;

	@inject(KeybindingRegistry)
	protected readonly keybindingRegistry!: KeybindingRegistry;

	@inject(ApplicationShell)
	protected readonly applicationShell!: ApplicationShell;

	@inject(StorageService)
	protected readonly storageService!: StorageService;

	@inject(QuickInputService)
	protected readonly quickInputService!: QuickInputService;

	@inject(NotebookService)
	protected readonly notebookService!: NotebookService;

	@inject(CommandRegistry)
	protected readonly commandRegistry!: CommandRegistry;

	@postConstruct()
	protected init(): void {
		notebookCellEditorService = this.notebookCellEditorService;
		notebookKeybindingRegistry = this.keybindingRegistry;
		initializeInputCollapsePersistence(this.storageService, this.notebookEditorWidgetService);
		document.addEventListener('keydown', this.handleNotebookEditorKeyDown, true);
	}

	protected readonly handleNotebookEditorKeyDown = (event: KeyboardEvent): void => {
		if (event.isComposing) {
			return;
		}

		const editor = this.notebookEditorWidgetService.focusedEditor;
		const notebook = editor?.model;
		const target = event.target;
		if (!editor || !notebook || !(target instanceof Element) || !editor.node.contains(target)) {
			return;
		}
		if (!target.closest('.theia-notebook-cell-editor')) {
			return;
		}

		const cellNode = target.closest<HTMLElement>('.theia-notebook-cell[data-cell-handle]');
		if (!cellNode || !editor.node.contains(cellNode)) {
			return;
		}

		const handle = Number(cellNode.dataset.cellHandle);
		if (!Number.isInteger(handle)) {
			return;
		}
		const cell = notebook.getCellByHandle(handle);
		if (cell?.cellKind !== CellKind.Code) {
			return;
		}

		if (event.key.toLowerCase() === 'a' && event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && selectCollapsedCodeCellInput(cell)) {
			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			return;
		}

		if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && isInputCollapsed(cell)) {
			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			return;
		}

		if (event.key !== 'Enter' || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) {
			return;
		}

		event.preventDefault();
		event.stopPropagation();
		event.stopImmediatePropagation();
		void this.commandRegistry.executeCommand(NotebookCellCommands.EXECUTE_SINGLE_CELL_COMMAND.id, notebook, cell);
	};

	registerCommands(commands: CommandRegistry): void {
		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE, {
			isEnabled: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				return !!cell && isInputCollapsibleCell(cell) && !isInputCollapsed(cell);
			},
			isVisible: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				return !!cell && isInputCollapsibleCell(cell) && !isInputCollapsed(cell);
			},
			execute: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				if (cell && isInputCollapsibleCell(cell)) {
					setInputCollapsed(cell, true);
				}
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.EXPAND, {
			isEnabled: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				return !!cell && isInputCollapsibleCell(cell) && isInputCollapsed(cell);
			},
			isVisible: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				return !!cell && isInputCollapsibleCell(cell) && isInputCollapsed(cell);
			},
			execute: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				if (cell && isInputCollapsibleCell(cell)) {
					setInputCollapsed(cell, false);
				}
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.TOGGLE, {
			isEnabled: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				return !!cell && isInputCollapsibleCell(cell);
			},
			isVisible: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				return !!cell && isInputCollapsibleCell(cell);
			},
			execute: (first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel) => {
				const cell = this.resolveCell(first, second);
				if (cell && isInputCollapsibleCell(cell)) {
					setInputCollapsed(cell, !isInputCollapsed(cell));
				}
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.EXPAND_ALL_INPUTS, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => isInputCollapsibleCell(cell) && isInputCollapsed(cell));
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				if (!notebook) {
					return;
				}

				trackNotebook(notebook);
				for (const cell of notebook.cells) {
					if (isInputCollapsibleCell(cell)) {
						setInputCollapsed(cell, false, false);
					}
				}
				void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.EXPAND_ALL_OUTPUTS, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => cell.cellKind === CellKind.Code && cell.outputs.length > 0 && !cell.outputVisible);
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				if (!notebook) {
					return;
				}

				for (const cell of notebook.cells) {
					if (cell.cellKind === CellKind.Code && cell.outputs.length > 0) {
						cell.outputVisible = true;
					}
				}
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE_ALL_INPUTS, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => isInputCollapsibleCell(cell) && !isInputCollapsed(cell));
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				if (!notebook) {
					return;
				}

				trackNotebook(notebook);
				for (const cell of notebook.cells) {
					if (isInputCollapsibleCell(cell)) {
						setInputCollapsed(cell, true, false);
					}
				}
				void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE_ALL_CODE_INPUTS, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => cell.cellKind === CellKind.Code && !isInputCollapsed(cell));
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				this.collapseAllOnly(item, CellKind.Code);
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE_ALL_MARKDOWN_INPUTS, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => cell.cellKind === CellKind.Markup && !isInputCollapsed(cell));
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				this.collapseAllOnly(item, CellKind.Markup);
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE_ALL_OUTPUTS, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => cell.cellKind === CellKind.Code && cell.outputs.length > 0 && cell.outputVisible);
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				if (!notebook) {
					return;
				}

				for (const cell of notebook.cells) {
					if (cell.cellKind === CellKind.Code && cell.outputs.length > 0) {
						cell.outputVisible = false;
					}
				}
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE_ALL, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => (isInputCollapsibleCell(cell) && !isInputCollapsed(cell)) || (cell.cellKind === CellKind.Code && cell.outputs.length > 0 && cell.outputVisible));
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				if (!notebook) {
					return;
				}

				trackNotebook(notebook);
				for (const cell of notebook.cells) {
					if (isInputCollapsibleCell(cell)) {
						setInputCollapsed(cell, true, false);
					}
					if (cell.cellKind === CellKind.Code && cell.outputs.length > 0) {
						cell.outputVisible = false;
					}
				}
				void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
			}
		});

		commands.registerCommand(NotebookCellInputCollapseCommands.COLLAPSE_PICKER, {
			isEnabled: (item?: URI | NotebookModel) => {
				const notebook = this.resolveNotebook(item);
				return !!notebook?.cells.some(cell => (isInputCollapsibleCell(cell) && !isInputCollapsed(cell)) || (cell.cellKind === CellKind.Code && cell.outputs.length > 0 && cell.outputVisible));
			},
			isVisible: (item?: URI | NotebookModel) => !!this.resolveNotebook(item),
			execute: async (item?: URI | NotebookModel) => {
				// Only options with something left to collapse, since a disabled command cannot be executed.
				const selected = await this.quickInputService.showQuickPick([
					{ label: 'Cells', commandId: NotebookCellInputCollapseCommands.COLLAPSE_ALL.id },
					{ label: 'Input Cells', commandId: NotebookCellInputCollapseCommands.COLLAPSE_ALL_INPUTS.id },
					{ label: 'Code Cells', commandId: NotebookCellInputCollapseCommands.COLLAPSE_ALL_CODE_INPUTS.id },
					{ label: 'Markdown Cells', commandId: NotebookCellInputCollapseCommands.COLLAPSE_ALL_MARKDOWN_INPUTS.id },
					{ label: 'Output Cells', commandId: NotebookCellInputCollapseCommands.COLLAPSE_ALL_OUTPUTS.id }
				].filter(choice => commands.isEnabled(choice.commandId, item)), { placeholder: 'Collapse All' });
				if (selected) {
					await commands.executeCommand(selected.commandId, item);
				}
			}
		});

	}

	registerMenus(menus: MenuModelRegistry): void {
		menus.registerMenuAction(NotebookCellActionContribution.ACTION_MENU, {
			commandId: NotebookCellInputCollapseCommands.TOGGLE.id,
			label: 'Toggle Cell Input',
			icon: codicon('fold'),
			order: '25'
		});
		menus.registerMenuAction(NotebookMenus.NOTEBOOK_MAIN_TOOLBAR_EXECUTION_GROUP, {
			commandId: NotebookCellInputCollapseCommands.COLLAPSE_PICKER.id,
			label: 'Collapse All...',
			icon: codicon('fold'),
			order: '20'
		});
	}

	protected collapseAllOnly(item: URI | NotebookModel | undefined, cellKind: CellKind): void {
		const notebook = this.resolveNotebook(item);
		if (!notebook) {
			return;
		}

		trackNotebook(notebook);
		for (const cell of notebook.cells) {
			if (cell.cellKind === cellKind) {
				setInputCollapsed(cell, true, false);
			}
		}
		void inputCollapseStorageReady.then(() => persistNotebookInputCollapseState(notebook));
	}

	protected resolveCell(first?: NotebookModel | NotebookCellModel, second?: NotebookCellModel): NotebookCellModel | undefined {
		if (first instanceof NotebookCellModel) {
			return first;
		}
		if (second) {
			return second;
		}

		const currentWidget = this.applicationShell.currentWidget;
		return currentWidget instanceof NotebookEditorWidget ? currentWidget.viewModel.selectedCell : undefined;
	}

	protected resolveNotebook(item?: URI | NotebookModel): NotebookModel | undefined {
		if (item instanceof NotebookModel) {
			return item;
		}
		if (item instanceof URI) {
			return this.notebookService.getNotebookEditorModel(item);
		}

		const currentWidget = this.applicationShell.currentWidget;
		return currentWidget instanceof NotebookEditorWidget ? currentWidget.model : undefined;
	}
}
