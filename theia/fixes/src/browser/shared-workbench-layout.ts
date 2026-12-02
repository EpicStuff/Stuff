import {
	ApplicationShell, FrontendApplication, FrontendApplicationContribution, Navigatable,
	ShellLayoutRestorer, ViewContainer, ViewContainerPart, Widget, WidgetManager, addEventListener
} from '@theia/core/lib/browser';
import { CommandRegistry, Disposable, DisposableCollection, ILogger } from '@theia/core/lib/common';
import { inject, injectable, named } from '@theia/core/shared/inversify';

const STORAGE_KEY = 'theia:fixes:shared-workbench-layout';
const PANEL_AREAS = ['left', 'right', 'bottom'] as const;
type PanelArea = typeof PANEL_AREAS[number];

interface PanelPlacement {
	area: PanelArea;
	order: number;
}

interface SectionPlacement {
	container: string;
	order: number;
}

interface SharedLayout {
	panels: Record<string, PanelPlacement>;
	sections: Record<string, SectionPlacement>;
	visibility: Record<string, boolean>;
	sizes: Partial<Record<PanelArea, number>>;
}

function emptyLayout(): SharedLayout {
	return { panels: {}, sections: {}, visibility: {}, sizes: {} };
}

function orderBySavedPosition<T>(items: readonly T[], position: (item: T) => number | undefined): T[] {
	const ranked = items.filter(item => position(item) !== undefined);
	ranked.sort((left, right) => position(left)! - position(right)!);
	let next = 0;
	return items.map(item => position(item) === undefined ? item : ranked[next++]);
}

function mergeChanges<T>(saved: Record<string, T>, before: Record<string, T>, after: Record<string, T>): boolean {
	let changed = false;
	for (const [id, value] of Object.entries(after)) {
		if (JSON.stringify(value) === JSON.stringify(before[id])) {
			continue;
		}
		if (!Object.hasOwn(before, id) && Object.hasOwn(saved, id)) {
			continue;
		}
		saved[id] = value;
		changed = true;
	}
	return changed;
}

@injectable()
export class SharedViewContainer extends ViewContainer {
	protected override doRestoreState(state: ViewContainer.State): void {
		super.doRestoreState(state);
		if (this.pendingPartSizes) {
			// A shared order can be applied before this workspace's saved sizes are used.
			const sizes = new Map(state.parts.map(part => [part.partId, part.relativeSize]));
			this.pendingPartSizes = () => this.getParts().map(part => sizes.get(part.partId));
		}
	}

	adoptPart(part: ViewContainerPart, source: SharedViewContainer): void {
		this.attachNewPart(part);
		part.onPartMoved(this);
		source.removeWidget(part.wrapped);
	}

	restoreSharedOrder(saved: SharedLayout['sections']): void {
		const original = this.getParts().slice();
		const ordered = orderBySavedPosition(original, part => {
			const placement = saved[part.id];
			return placement?.container === this.id ? placement.order : undefined;
		});
		ordered.forEach((part, index) => {
			if (this.getParts()[index] !== part) {
				this.containerLayout.insertWidget(index, part);
			}
		});
		this.getParts().forEach(part => this.refreshMenu(part));
		this.updateSplitterVisibility();
	}
}

@injectable()
export class SharedWorkbenchLayout implements FrontendApplicationContribution {
	@inject(WidgetManager) protected readonly widgetManager!: WidgetManager;
	@inject(CommandRegistry) protected readonly commands!: CommandRegistry;
	@inject(ILogger) @named('theia-fixes:SharedWorkbenchLayout') protected readonly logger!: ILogger;

	private readonly containers = new Set<SharedViewContainer>();
	private readonly restoredPanels = new WeakSet<Widget>();
	private readonly restoredSections = new WeakSet<ViewContainerPart>();
	private readonly toDispose = new DisposableCollection();
	private shell: ApplicationShell | undefined;
	private baseline: SharedLayout | undefined;
	private visibilityBeforeCommand: SharedLayout['visibility'] | undefined;
	private restoreTimer: number | undefined;
	private saveTimer: number | undefined;
	private hasStoredLayout = false;
	private restoring = false;
	private restoreAgain = false;
	private reset = false;

	register(container: SharedViewContainer): void {
		this.containers.add(container);
		const subscription = container.onDidChangeTrackableWidgets(() => this.queueRestore());
		container.disposed.connect(() => {
			subscription.dispose();
			this.containers.delete(container);
		});
		this.queueRestore();
	}

	async onDidInitializeLayout(app: FrontendApplication): Promise<void> {
		this.shell = app.shell;
		this.toDispose.push(app.shell.onDidAddWidget(widget => {
			if (this.isPanelView(widget)) {
				this.queueRestore();
			}
		}));
		await this.restoreNewWidgets(app.shell, true);

		// An explicit Hide or Show choice is distinct from an extension's context driven visibility.
		this.toDispose.push(this.commands.onWillExecuteCommand(({ commandId }) => {
			if (commandId.includes(':toggle-visibility')) {
				this.visibilityBeforeCommand = this.captureSections().visibility;
			}
		}));
		this.toDispose.push(this.commands.onDidExecuteCommand(({ commandId }) => {
			if (commandId.includes(':toggle-visibility')) {
				this.save(this.visibilityBeforeCommand);
				this.visibilityBeforeCommand = undefined;
			}
		}));

		let dragStart: { x: number; y: number } | undefined;
		this.toDispose.push(addEventListener(app.shell.node, 'pointerdown', event => {
			dragStart = { x: event.clientX, y: event.clientY };
		}, true));
		const finishDrag = (event: PointerEvent): void => {
			if (dragStart && Math.hypot(event.clientX - dragStart.x, event.clientY - dragStart.y) > 3) {
				this.queueSave();
			}
			dragStart = undefined;
		};
		const cancelDrag = (): void => { dragStart = undefined; };
		window.addEventListener('pointerup', finishDrag, true);
		window.addEventListener('pointercancel', cancelDrag, true);
		this.toDispose.push(Disposable.create(() => {
			window.removeEventListener('pointerup', finishDrag, true);
			window.removeEventListener('pointercancel', cancelDrag, true);
		}));
	}

	onStop(): void {
		this.toDispose.dispose();
		window.clearTimeout(this.restoreTimer);
		window.clearTimeout(this.saveTimer);
		this.save();
	}

	resetLayout(): void {
		this.reset = true;
		try {
			window.localStorage.removeItem(STORAGE_KEY);
		} catch (error) {
			this.logger.warn('Could not clear shared workbench layout', error);
		}
	}

	private queueRestore(): void {
		if (this.restoring) {
			this.restoreAgain = true;
		} else if (this.shell && this.restoreTimer === undefined && !this.reset) {
			this.restoreTimer = window.setTimeout(() => {
				this.restoreTimer = undefined;
				this.restoreNewWidgets(this.shell!, false).catch(error => this.logger.warn('Could not restore shared workbench layout', error));
			}, 0);
		}
	}

	private queueSave(): void {
		if (this.saveTimer === undefined) {
			this.saveTimer = window.setTimeout(() => {
				this.saveTimer = undefined;
				this.save();
			}, 0);
		}
	}

	private load(): SharedLayout | undefined {
		try {
			const stored = window.localStorage.getItem(STORAGE_KEY);
			if (stored !== null) {
				const parsed = JSON.parse(stored) as Partial<SharedLayout> | null;
				return {
					panels: parsed?.panels ?? {},
					sections: parsed?.sections ?? {},
					visibility: parsed?.visibility ?? {},
					sizes: parsed?.sizes ?? {}
				};
			}
		} catch (error) {
			this.logger.warn('Could not read shared workbench layout', error);
		}
		return undefined;
	}

	private panelTabs(shell: ApplicationShell, area: PanelArea) {
		if (area === 'bottom') {
			return shell.bottomAreaTabBars;
		}
		const tabBar = shell.getTabBarFor(area);
		return tabBar ? [tabBar] : [];
	}

	private isPanelView(widget: Widget): boolean {
		const description = this.widgetManager.getDescription(widget);
		return !Navigatable.is(widget) && !!description && (widget instanceof ViewContainer || description.options === undefined);
	}

	private captureSections(): Pick<SharedLayout, 'sections' | 'visibility'> {
		const sections: SharedLayout['sections'] = {};
		const visibility: SharedLayout['visibility'] = {};
		for (const container of this.containers) {
			if (container.isAttached) {
				container.getParts().forEach((part, order) => {
					sections[part.id] = { container: container.id, order };
					visibility[part.id] = part.isHidden;
				});
			}
		}
		return { sections, visibility };
	}

	private capture(shell: ApplicationShell): SharedLayout {
		const panels: SharedLayout['panels'] = {};
		for (const area of PANEL_AREAS) {
			let order = 0;
			for (const tabBar of this.panelTabs(shell, area)) {
				for (const { owner } of tabBar.titles) {
					if (this.isPanelView(owner)) {
						panels[owner.id] = { area, order: order++ };
					}
				}
			}
		}

		const { leftPanel, rightPanel, bottomPanel } = shell.getLayoutData();
		const sizes: SharedLayout['sizes'] = {};
		for (const [area, size] of Object.entries({ left: leftPanel?.size, right: rightPanel?.size, bottom: bottomPanel?.size })) {
			if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
				sizes[area as PanelArea] = size;
			}
		}
		return { panels, sizes, ...this.captureSections() };
	}

	private async restoreNewWidgets(shell: ApplicationShell, initialize: boolean): Promise<void> {
		if (this.restoring || this.reset) {
			return;
		}
		this.restoring = true;
		try {
			const before = this.capture(shell);
			const layout = this.load();
			if (layout) {
				this.hasStoredLayout = true;
				await this.restorePanels(shell, layout.panels);
				this.restoreSections(layout);
				if (initialize) {
					for (const area of PANEL_AREAS) {
						const size = layout.sizes[area];
						if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
							shell.resize(size, area);
						}
					}
				}
				await shell.pendingUpdates;
			}
			const after = this.capture(shell);
			if (!this.baseline) {
				this.baseline = after;
			} else {
				// Only rebase properties actually changed by restoration, or newly available views.
				this.rebaseRestoredLayout(this.baseline, before, after);
			}
		} finally {
			this.restoring = false;
			if (this.restoreAgain) {
				this.restoreAgain = false;
				this.queueRestore();
			}
		}
	}

	private async restorePanels(shell: ApplicationShell, saved: SharedLayout['panels']): Promise<void> {
		const affectedAreas = new Set<PanelArea>();
		const collapsed = new Set(PANEL_AREAS.filter(area => !shell.isExpanded(area)));
		for (const area of PANEL_AREAS) {
			for (const widget of shell.getWidgets(area)) {
				if (!this.isPanelView(widget) || this.restoredPanels.has(widget)) {
					continue;
				}
				this.restoredPanels.add(widget);
				const position = saved[widget.id];
				if (position && PANEL_AREAS.includes(position.area)) {
					affectedAreas.add(position.area);
					if (position.area !== area) {
						const reveal = shell.isExpanded(area) && shell.getTabBarFor(widget)?.currentTitle === widget.title;
						await shell.addWidget(widget, { area: position.area });
						if (reveal) {
							collapsed.delete(position.area);
							await shell.revealWidget(widget.id);
						}
					}
				}
			}
		}

		for (const area of affectedAreas) {
			for (const tabBar of this.panelTabs(shell, area)) {
				const ordered = orderBySavedPosition(tabBar.titles, title => {
					const position = saved[title.owner.id];
					return position?.area === area ? position.order : undefined;
				});
				ordered.forEach((title, index) => {
					if (tabBar.titles[index] !== title) {
						tabBar.insertTab(index, title);
					}
				});
			}
			if (collapsed.has(area) && shell.isExpanded(area)) {
				await shell.collapsePanel(area);
			}
		}
	}

	private restoreSections(saved: SharedLayout): void {
		const attached = new Map([...this.containers].filter(container => container.isAttached).map(container => [container.id, container]));
		const affected = new Set<SharedViewContainer>();
		for (const source of attached.values()) {
			for (const part of source.getParts().slice()) {
				if (this.restoredSections.has(part)) {
					continue;
				}
				const position = saved.sections[part.id];
				const hidden = saved.visibility[part.id];
				if (typeof hidden === 'boolean') {
					part.setHidden(hidden);
				}
				const target = position ? attached.get(position.container) : source;
				if (!target) {
					continue;
				}
				this.restoredSections.add(part);
				if (target !== source) {
					target.adoptPart(part, source);
				}
				if (position) {
					affected.add(target);
				}
			}
		}
		for (const container of affected) {
			container.restoreSharedOrder(saved.sections);
		}
	}

	private rebaseRestoredLayout(baseline: SharedLayout, before: SharedLayout, after: SharedLayout): void {
		const rebase = <T>(original: Record<string, T>, previous: Record<string, T>, restored: Record<string, T>): void => {
			for (const [id, value] of Object.entries(restored)) {
				if (!Object.hasOwn(original, id) || JSON.stringify(previous[id]) !== JSON.stringify(value)) {
					original[id] = value;
				}
			}
		};
		rebase(baseline.panels, before.panels, after.panels);
		rebase(baseline.sections, before.sections, after.sections);
		rebase(baseline.sizes, before.sizes, after.sizes);
	}

	private save(visibilityBefore?: SharedLayout['visibility']): void {
		const shell = this.shell;
		if (!shell || !this.baseline || this.reset || this.restoring) {
			return;
		}
		const current = this.capture(shell);
		const existing = this.load();
		const saved = existing ?? emptyLayout();
		const baseline = existing || this.hasStoredLayout ? this.baseline : emptyLayout();
		const panelsChanged = mergeChanges(saved.panels, baseline.panels, current.panels);
		const sectionsChanged = mergeChanges(saved.sections, baseline.sections, current.sections);
		const sizesChanged = mergeChanges(saved.sizes, baseline.sizes, current.sizes);
		let visibilityChanged = false;
		if (visibilityBefore) {
			for (const [id, hidden] of Object.entries(current.visibility)) {
				if (Object.hasOwn(visibilityBefore, id) && hidden !== visibilityBefore[id]) {
					saved.visibility[id] = hidden;
					visibilityChanged = true;
				}
			}
		}
		if (panelsChanged || sectionsChanged || sizesChanged || visibilityChanged) {
			try {
				window.localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
				this.hasStoredLayout = true;
			} catch (error) {
				this.logger.warn('Could not save shared workbench layout', error);
				return;
			}
		}
		this.baseline = current;
	}
}

@injectable()
export class SharedWorkbenchLayoutRestorer extends ShellLayoutRestorer {
	@inject(SharedWorkbenchLayout) protected readonly sharedLayout!: SharedWorkbenchLayout;

	override storeLayout(app: FrontendApplication): void {
		if (!this.shouldStoreLayout) {
			this.sharedLayout.resetLayout();
		}
		super.storeLayout(app);
	}
}
