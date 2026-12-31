import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { connect } from 'net';
import * as path from 'path';
import { app, BrowserWindow, Event as ElectronEvent } from '@theia/core/electron-shared/electron';
import type { LaunchArguments } from '@theia/core/lib/common/launch-arguments';
import { MaybePromise } from '@theia/core/lib/common/types';
import { DEFAULT_WINDOW_HASH } from '@theia/core/lib/common/window';
import { ElectronMainApplication, ElectronMainCommandOptions } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';
import { inject, injectable } from '@theia/core/shared/inversify';
import { KeepWarmExtensionInstallerServiceImpl } from './keep-warm-extension-installer-service';
import { ParsedVscodeCliArgs, VSCODE_COMPAT_HELP, getWindowTarget, getWindowTargetIndices, getWindowTargets, hasWindowTarget, parseGotoTarget, parseVscodeCliArgs } from './vscode-cli';
import { runWaitController } from './wait-controller';
import { resolveDiffFileTarget } from './diff-file-target';
import { deferEditorWindowRevealUntilShown, revealEditorWindow } from './window-attention';
import { selectExistingEditorWindow } from './editor-window-selection';
import { resolveWindowPathTarget } from './window-path-target';

const KEEP_WARM_FLAG = '--keep-warm';
const KEEP_WARMER_FLAG = '--keep-warmer';
const DAEMON_FLAG = '--daemon';
const QUIT_FLAG = '--quit';

interface ResolvedPathTarget {
	path: string;
	isWorkspace: boolean;
	exists: boolean;
}

@injectable()
export class KeepWarmElectronMainApplication extends ElectronMainApplication {
	@inject(KeepWarmExtensionInstallerServiceImpl)
	protected readonly extensionInstaller!: KeepWarmExtensionInstallerServiceImpl;

	protected keepWarm = false;
	protected keepWarmer = false;
	protected suppressInitialEmptyWindow = false;
	protected warmRenderer: BrowserWindow | undefined;
	protected warmRendererCreation: Promise<void> | undefined;
	protected quitting = false;
	protected pendingWaitRequests = 0;
	protected sessionRestorePending = true;
	protected restoreInProgress: Promise<boolean> | undefined;
	protected readonly knownWorkspaceWindows = new Map<number, { window: BrowserWindow; workspacePath: string }>();
	// Windows asked to reload into a workspace whose reload has not finished loading yet.
	protected readonly reloadingWindows = new WeakSet<BrowserWindow>();
	protected startupCliArgs: ParsedVscodeCliArgs | undefined;
	protected readonly pendingSecondInstanceCliArgs: ParsedVscodeCliArgs[] = [];

	override async start(config: Parameters<ElectronMainApplication['start']>[0]): Promise<void> {
		const applicationArgs = this.processArgv.getProcessArgvWithoutBin(process.argv);
		let cliArgs: ParsedVscodeCliArgs;

		try {
			cliArgs = parseVscodeCliArgs(applicationArgs);
		} catch (error) {
			this.failCli(error);
			return;
		}

		if (cliArgs.help) {
			process.stdout.write(VSCODE_COMPAT_HELP);
			app.exit(0);
			return;
		}

		if (cliArgs.wait) {
			if (applicationArgs.includes(DAEMON_FLAG) || applicationArgs.includes(QUIT_FLAG)) {
				this.failCli(new Error('--wait cannot be combined with --daemon or --quit'));
				return;
			}
			try {
				app.exit(await runWaitController(applicationArgs));
			} catch (error) {
				console.error(error);
				app.exit(1);
			}
			return;
		}

		if (applicationArgs.includes(DAEMON_FLAG)) {
			this.spawnDetached(applicationArgs.filter(arg => arg !== DAEMON_FLAG));
			app.exit(0);
			return;
		}

		if (cliArgs.userDataDir && this.hasElectronUserDataArg(cliArgs.remainingArgs)) {
			this.failCli(new Error('--user-data-dir cannot be combined with --electronUserData'));
			return;
		}

		if (cliArgs.userDataDir) {
			cliArgs.userDataDir = await this.configureUserDataDir(cliArgs.userDataDir, process.cwd());
		}

		if (cliArgs.disableGpu) {
			app.disableHardwareAcceleration();
		}

		this.startupCliArgs = cliArgs;


		const wantsKeepWarmer = applicationArgs.includes(KEEP_WARMER_FLAG);
		const wantsKeepWarm = wantsKeepWarmer || applicationArgs.includes(KEEP_WARM_FLAG);
		const wantsQuit = applicationArgs.includes(QUIT_FLAG);
		const useSingleInstanceLock = !cliArgs.disableGpu || wantsKeepWarm || wantsQuit;
		let ownsSingleInstanceLock = true;

		if (useSingleInstanceLock) {
			ownsSingleInstanceLock = app.requestSingleInstanceLock(process.argv as unknown as Record<string, unknown>);
		}

		if (!ownsSingleInstanceLock) {
			app.quit();
			return;
		}

		if (wantsQuit) {
			if (useSingleInstanceLock) {
				app.releaseSingleInstanceLock();
			}
			app.exit(0);
			return;
		}

		this.keepWarm = wantsKeepWarm;
		this.keepWarmer = wantsKeepWarmer;
		this.suppressInitialEmptyWindow = wantsKeepWarm;

		app.once('before-quit', () => {
			this.quitting = true;
		});

		if (this.keepWarm) {
			process.once('SIGINT', () => this.requestStop());
		}

		this.replaceProcessApplicationArgs(applicationArgs, this.getSuperArgs(cliArgs, true));
		await super.start(config);
	}


	override async createWindow(asyncOptions?: MaybePromise<TheiaBrowserWindowOptions>): Promise<BrowserWindow> {
		const window = await super.createWindow(asyncOptions);
		const windowId = window.webContents.id;

		window.once('closed', () => {
			this.knownWorkspaceWindows.delete(windowId);
			this.extensionInstaller.rejectWindowWaiters(windowId);
			setTimeout(() => {
				if (this.quitting || !this.getActiveVisibleWindow()) {
					return;
				}
				void this.extensionInstaller.forgetWindow(windowId);
			}, 0);
		});

		return window;
	}

	protected failCli(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`theia: ${message}\n\n${VSCODE_COMPAT_HELP}`);
		app.exit(1);
	}

	protected spawnDetached(args: string[]): void {
		const child = spawn(process.execPath, args, {
			cwd: process.cwd(),
			detached: true,
			env: { ...process.env },
			stdio: 'ignore'
		});
		child.unref();
	}

	protected async configureUserDataDir(userDataDir: string, cwd: string): Promise<string> {
		const resolved = path.resolve(cwd, userDataDir);
		await fs.mkdir(resolved, { recursive: true });
		app.setPath('userData', resolved);
		process.env.THEIA_CONFIG_DIR = resolved;
		return resolved;
	}

	protected hasElectronUserDataArg(args: readonly string[]): boolean {
		return args.some(arg => arg === '--electronUserData' || arg.startsWith('--electronUserData='));
	}

	protected getSuperArgs(cliArgs: ParsedVscodeCliArgs, includeUserDataDir: boolean): string[] {
		let args = this.removeControlFlags(cliArgs.remainingArgs);
		if (cliArgs.waitSocket) {
			const extraTargetIndices = new Set(getWindowTargetIndices(args).slice(1));
			args = args.filter((_arg, index) => !extraTargetIndices.has(index));
		}
		if (includeUserDataDir && cliArgs.userDataDir) {
			args.push('--electronUserData', cliArgs.userDataDir);
		}
		return args;
	}

	protected removeControlFlags(args: readonly string[]): string[] {
		return args.filter(arg => arg !== KEEP_WARM_FLAG && arg !== KEEP_WARMER_FLAG && arg !== DAEMON_FLAG && arg !== QUIT_FLAG);
	}

	protected replaceProcessApplicationArgs(oldArgs: readonly string[], newArgs: readonly string[]): void {
		const start = process.argv.length - oldArgs.length;
		process.argv.splice(start, oldArgs.length, ...newArgs);
	}

	protected replaceApplicationArgs(argv: readonly string[], oldArgs: readonly string[], newArgs: readonly string[]): string[] {
		const start = argv.length - oldArgs.length;
		return [...argv.slice(0, start), ...newArgs];
	}


	protected hasWindowAction(cliArgs: ParsedVscodeCliArgs): boolean {
		return cliArgs.newWindow || cliArgs.reuseWindow || cliArgs.gotoTarget !== undefined || cliArgs.diffTargets !== undefined;
	}

	protected override showInitialWindow(urlToOpen: string | undefined): void {
		if (this.keepWarm && !urlToOpen) {
			return;
		}
		super.showInitialWindow(urlToOpen);
	}

	protected override async handleMainCommand(options: ElectronMainCommandOptions): Promise<void> {
		let cliArgs: ParsedVscodeCliArgs | undefined;
		if (options.secondInstance) {
			cliArgs = this.pendingSecondInstanceCliArgs.shift();
		} else {
			// Startup args apply once; later non second instance commands (restart, plain resident invocation) must not replay them.
			cliArgs = this.startupCliArgs;
			this.startupCliArgs = undefined;
		}
		if (options.claimed) {
			if (!options.secondInstance) {
				this.suppressInitialEmptyWindow = false;
			}
			await super.handleMainCommand(options);
			return;
		}

		const hasWindowAction = !!cliArgs && this.hasWindowAction(cliArgs);
		const hasExplicitTarget = hasWindowAction || options.file !== undefined;
		const restoreRequested = cliArgs?.restore === true;

		if (this.suppressInitialEmptyWindow && !options.secondInstance) {
			this.suppressInitialEmptyWindow = false;
			if (options.file === undefined && !hasWindowAction && !restoreRequested) {
				if (this.keepWarmer) {
					await this.ensureWarmRenderer();
				}
				return;
			}
		}

		if (cliArgs?.waitSocket) {
			await this.handleWaitRequest(cliArgs, options, hasExplicitTarget);
			return;
		}

		if (hasExplicitTarget && !restoreRequested && (this.sessionRestorePending || options.secondInstance && !selectExistingEditorWindow(this.activeWindowStack, this.windows, this.warmRenderer, this.initialWindow))) {
			this.sessionRestorePending = false;
			await this.extensionInstaller.replaceSession([]);
		}

		if (restoreRequested) {
			this.sessionRestorePending = false;
			const restored = await this.restoreWindowSession();
			if (!restored && !this.keepWarm && !options.secondInstance) {
				await super.handleMainCommand(options);
			}
			return;
		}

		if ((hasWindowAction || options.file !== undefined) && cliArgs) {
			try {
				await this.handleVscodeWindowCommand(cliArgs, options);
			} catch (error) {
				console.error(error);
			}
			return;
		}

		if (this.sessionRestorePending && options.file === undefined && !options.secondInstance) {
			this.sessionRestorePending = false;
			if (await this.restoreWindowSession()) {
				return;
			}
		}

		await super.handleMainCommand(options);
	}

	protected async handleWaitRequest(cliArgs: ParsedVscodeCliArgs, options: ElectronMainCommandOptions, hasExplicitTarget: boolean): Promise<void> {
		const socket = connect(cliArgs.waitSocket!);
		this.pendingWaitRequests++;
		try {
			await new Promise<void>((resolve, reject) => {
				socket.once('connect', resolve);
				socket.once('error', reject);
			});
			socket.on('error', error => console.error('Theia wait connection failed:', error));
			const disconnected = new Promise<undefined>(resolve => socket.once('close', () => resolve(undefined)));
			const operation = (async (): Promise<string> => {
				try {
					if (hasExplicitTarget && (this.sessionRestorePending || options.secondInstance && !selectExistingEditorWindow(this.activeWindowStack, this.windows, this.warmRenderer, this.initialWindow))) {
						this.sessionRestorePending = false;
						await this.extensionInstaller.replaceSession([]);
					}
					await this.handleVscodeWindowCommand(cliArgs, options);
					return '0';
				} catch (error) {
					console.error(error);
					return `1:${error instanceof Error ? error.message : String(error)}`;
				}
			})();
			const result = await Promise.race([operation, disconnected]);
			if (result === undefined) {
				return;
			}
			await new Promise<void>(resolve => socket.end(result, resolve));
		} catch (error) {
			console.error('Could not complete Theia wait request:', error);
		} finally {
			socket.destroy();
			this.pendingWaitRequests--;
			if (this.pendingWaitRequests === 0 && this.windows.size === 0 && !this.keepWarm) {
				this.requestStop();
			}
		}
	}

	protected listenForWindowEnd(window: BrowserWindow, finish: () => void): () => void {
		if (window.isDestroyed()) {
			finish();
			return () => undefined;
		}
		const contents = window.webContents;
		// Theia confirms a requested reload with the frontend before navigating, so the
		// navigation that loads the requested workspace can start after this listener.
		let ready = !contents.isLoadingMainFrame() && !this.reloadingWindows.has(window);
		const onLoad = (): void => {
			ready = true;
		};
		const cleanup = (): void => {
			window.removeListener('closed', onClosed);
			if (!contents.isDestroyed()) {
				contents.removeListener('did-start-navigation', onNavigate);
				contents.removeListener('did-finish-load', onLoad);
			}
		};
		const onClosed = (): void => {
			cleanup();
			finish();
		};
		const onNavigate = (event: ElectronEvent): void => {
			const navigation = event as ElectronEvent & { isMainFrame?: boolean; isSameDocument?: boolean };
			if (ready && navigation.isMainFrame && !navigation.isSameDocument) {
				cleanup();
				finish();
			}
		};
		window.once('closed', onClosed);
		contents.on('did-start-navigation', onNavigate);
		contents.on('did-finish-load', onLoad);
		return cleanup;
	}

	protected waitForWindowCloseOrReload(window: BrowserWindow): Promise<void> {
		return new Promise(resolve => this.listenForWindowEnd(window, resolve));
	}

	protected async waitForEditorOrWindowClose(window: BrowserWindow, editorClosed: Promise<void>): Promise<void> {
		if (window.isDestroyed()) {
			return;
		}
		let stopListening = (): void => undefined;
		const windowClosed = new Promise<void>(resolve => {
			stopListening = this.listenForWindowEnd(window, resolve);
		});
		try {
			await Promise.race([editorClosed, windowClosed]);
		} finally {
			stopListening();
		}
	}

	protected async openEditorFile(cliArgs: ParsedVscodeCliArgs, window: BrowserWindow, filePath: string, line?: number, column?: number, exists = true): Promise<void> {
		this.revealWindow(window);
		if (cliArgs.waitSocket) {
			const closing = this.extensionInstaller.openFileAndWait(window.webContents.id, filePath, line, column, exists);
			await this.waitForEditorOrWindowClose(window, closing);
		} else {
			await this.extensionInstaller.openFile(window.webContents.id, filePath, line, column, exists);
		}
	}

	protected async handleVscodeWindowCommand(cliArgs: ParsedVscodeCliArgs, options: ElectronMainCommandOptions): Promise<void> {
		if (cliArgs.gotoTarget) {
			await this.openGotoTarget(cliArgs, cliArgs.gotoTarget, options.cwd);
			return;
		}

		if (cliArgs.diffTargets) {
			await this.openDiffTargets(cliArgs, cliArgs.diffTargets, options.cwd);
			return;
		}

		if (options.file !== undefined) {
			const targets = cliArgs.waitSocket ? getWindowTargets(cliArgs.remainingArgs) : [];
			if (targets.length > 1) {
				await this.openFilesAndWait(cliArgs, targets, options.cwd);
				return;
			}
			await this.openPathWithWindowMode(cliArgs, options.file, options.cwd);
			return;
		}

		if (cliArgs.newWindow) {
			const window = await this.openNewEmptyWindow();
			if (cliArgs.waitSocket) {
				await this.waitForWindowCloseOrReload(window);
			}
			return;
		}

		if (cliArgs.reuseWindow) {
			const window = await this.reuseLastWindow();
			if (cliArgs.waitSocket) {
				await this.waitForWindowCloseOrReload(window);
			}
		}
	}

	protected async restoreWindowSession(): Promise<boolean> {
		this.restoreInProgress ??= this.performRestoreWindowSession().finally(() => {
			this.restoreInProgress = undefined;
		});
		return this.restoreInProgress;
	}

	protected async performRestoreWindowSession(): Promise<boolean> {
		const storedWorkspaces = await this.extensionInstaller.getRestorableWorkspaces();
		const workspaces: string[] = [];

		for (const workspacePath of storedWorkspaces) {
			try {
				const stat = await fs.stat(workspacePath);
				const extension = path.extname(workspacePath).toLowerCase();
				if (stat.isDirectory() || stat.isFile() && (extension === '.theia-workspace' || extension === '.code-workspace')) {
					workspaces.push(workspacePath);
				}
			} catch {
				// Ignore workspaces that no longer exist.
			}
		}

		if (workspaces.length !== storedWorkspaces.length) {
			await this.extensionInstaller.pruneUnavailableRestorableWorkspaces(workspaces);
		}
		if (workspaces.length === 0) {
			return false;
		}

		const windowWorkspaces = await this.extensionInstaller.getOpenWindowWorkspaces();
		const alreadyOpen = new Set([...windowWorkspaces.values()].filter((workspacePath): workspacePath is string => workspacePath !== undefined));
		for (const [windowId, known] of this.knownWorkspaceWindows) {
			if (known.window.isDestroyed() || windowWorkspaces.has(windowId) && windowWorkspaces.get(windowId) !== known.workspacePath) {
				this.knownWorkspaceWindows.delete(windowId);
			} else {
				alreadyOpen.add(known.workspacePath);
			}
		}
		const missingWorkspaces = workspaces.filter(workspacePath => !alreadyOpen.has(workspacePath));
		const activeWindow = this.getActiveVisibleWindow();
		const canReuseInitial = !activeWindow || this.initialWindow === activeWindow;
		for (const [index, workspacePath] of missingWorkspaces.entries()) {
			if (index === 0 && canReuseInitial) {
				await this.openWindowWithWorkspace(workspacePath);
			} else {
				await this.openNewWindowWithWorkspace(workspacePath);
			}
		}
		return true;
	}

	protected async openGotoTarget(cliArgs: ParsedVscodeCliArgs, target: string, cwd: string): Promise<void> {
		const parsedTarget = parseGotoTarget(target);
		const resolvedTarget = await resolveDiffFileTarget(parsedTarget.filePath, cwd);
		const window = await this.acquireEditorWindow(cliArgs);
		await this.openEditorFile(cliArgs, window, resolvedTarget.path, parsedTarget.line, parsedTarget.column, resolvedTarget.exists);
	}

	protected async openFilesAndWait(cliArgs: ParsedVscodeCliArgs, paths: readonly string[], cwd: string): Promise<void> {
		const resolved = await Promise.all(paths.map(file => resolveDiffFileTarget(file, cwd)));
		const window = await this.acquireEditorWindow(cliArgs);
		const completion = this.extensionInstaller.openFilesAndWait(window.webContents.id, resolved.map(target => target.path), resolved.map(target => target.exists));
		this.revealWindow(window);
		await this.waitForEditorOrWindowClose(window, completion);
	}

	protected async openDiffTargets(cliArgs: ParsedVscodeCliArgs, targets: [string, string], cwd: string): Promise<void> {
		const [left, right] = await Promise.all(targets.map(target => resolveDiffFileTarget(target, cwd)));
		const window = await this.acquireEditorWindow(cliArgs);
		this.revealWindow(window);
		if (cliArgs.waitSocket) {
			const closing = this.extensionInstaller.openDiffAndWait(window.webContents.id, left.path, right.path, left.exists, right.exists);
			await this.waitForEditorOrWindowClose(window, closing);
		} else {
			await this.extensionInstaller.openDiff(window.webContents.id, left.path, right.path, left.exists, right.exists);
		}
	}

	protected async openPathWithWindowMode(cliArgs: ParsedVscodeCliArgs, inputPath: string, cwd: string): Promise<void> {
		const target = await this.resolvePathTarget(inputPath, cwd);

		if (target.isWorkspace) {
			let window: BrowserWindow;
			if (cliArgs.newWindow) {
				if (!this.getActiveVisibleWindow() && (this.warmRenderer && !this.warmRenderer.isDestroyed() || this.initialWindow && !this.initialWindow.isDestroyed())) {
					window = await this.openWindowWithWorkspace(target.path);
				} else {
					window = await this.openNewWindowWithWorkspace(target.path);
				}
			} else if (cliArgs.reuseWindow) {
				window = await this.openWorkspaceReusingWindow(target.path);
			} else {
				window = await this.openWindowWithWorkspace(target.path);
			}
			if (cliArgs.waitSocket) {
				await this.waitForWindowCloseOrReload(window);
			}
			return;
		}

		const window = await this.acquireEditorWindow(cliArgs);
		await this.openEditorFile(cliArgs, window, target.path, undefined, undefined, target.exists);
	}

	protected async resolvePathTarget(inputPath: string, cwd: string): Promise<ResolvedPathTarget> {
		return resolveWindowPathTarget(inputPath, cwd);
	}

	protected async acquireEditorWindow(cliArgs: ParsedVscodeCliArgs): Promise<BrowserWindow> {
		// The startup window is registered before it has loaded a frontend.
		// Let Theia consume and initialize it instead of sending it editor requests.
		if (this.initialWindow && !this.initialWindow.isDestroyed()) {
			return this.openDefaultEditorWindow();
		}

		if (cliArgs.newWindow) {
			if (!this.getActiveVisibleWindow()) {
				const warmRenderer = this.takeWarmRenderer();
				if (warmRenderer) {
					return warmRenderer;
				}
			}
			return this.openDefaultEditorWindow();
		}

		const activeWindow = selectExistingEditorWindow(this.activeWindowStack, this.windows, this.warmRenderer, this.initialWindow);
		if (activeWindow) {
			return activeWindow;
		}

		const warmRenderer = this.takeWarmRenderer();
		if (warmRenderer) {
			return warmRenderer;
		}

		return this.openDefaultEditorWindow();
	}

	protected async openDefaultEditorWindow(): Promise<BrowserWindow> {
		const window = await super.openDefaultWindow();
		deferEditorWindowRevealUntilShown(window);
		return window;
	}

	protected async openNewEmptyWindow(): Promise<BrowserWindow> {
		if (!this.getActiveVisibleWindow()) {
			const warmRenderer = this.takeWarmRenderer();
			if (warmRenderer) {
				this.revealWindow(warmRenderer);
				return warmRenderer;
			}
		}

		return super.openDefaultWindow();
	}

	protected async reuseLastWindow(): Promise<BrowserWindow> {
		const activeWindow = this.getActiveVisibleWindow();
		if (activeWindow) {
			this.revealWindow(activeWindow);
			return activeWindow;
		}

		const warmRenderer = this.takeWarmRenderer();
		if (warmRenderer) {
			return this.reloadWorkspaceWindow(warmRenderer, '');
		}

		return this.openWindowWithWorkspace('');
	}

	protected async openWorkspaceReusingWindow(workspacePath: string): Promise<BrowserWindow> {
		const activeWindow = this.getActiveVisibleWindow();
		if (activeWindow) {
			return this.reloadWorkspaceWindow(activeWindow, workspacePath);
		}

		const warmRenderer = this.takeWarmRenderer();
		if (warmRenderer) {
			return this.reloadWorkspaceWindow(warmRenderer, workspacePath);
		}

		return this.openWindowWithWorkspace(workspacePath);
	}

	protected getActiveVisibleWindow(): BrowserWindow | undefined {
		for (const id of this.activeWindowStack) {
			const window = this.windows.get(id)?.window;
			if (window && window !== this.initialWindow && !window.isDestroyed() && window.isVisible()) {
				return window;
			}
		}
		return undefined;
	}

	protected takeWarmRenderer(): BrowserWindow | undefined {
		const window = this.warmRenderer;
		if (!window || window.isDestroyed()) {
			this.warmRenderer = undefined;
			return undefined;
		}

		this.warmRenderer = undefined;
		return window;
	}

	protected revealWindow(window: BrowserWindow): void {
		revealEditorWindow(window);
	}

	protected async reloadWorkspaceWindow(window: BrowserWindow, workspacePath: string): Promise<BrowserWindow> {
		const revealAfterLoad = !window.isVisible();
		if (revealAfterLoad) {
			window.webContents.once('did-finish-load', () => this.revealWindow(window));
		}
		this.reloadingWindows.add(window);
		window.webContents.once('did-finish-load', () => this.reloadingWindows.delete(window));

		await this.extensionInstaller.openWorkspace(window.webContents.id, workspacePath);
		this.rememberWorkspace(window, workspacePath);
		if (!revealAfterLoad) {
			this.revealWindow(window);
		}
		return window;
	}

	protected async openNewWindowWithWorkspace(workspacePath: string): Promise<BrowserWindow> {
		const options = await this.getLastWindowOptions();
		const [uri, window] = await Promise.all([this.createWindowUri(), this.createWindow(options)]);
		void window.loadURL(uri.withFragment(encodeURI(workspacePath)).toString(true));
		this.rememberWorkspace(window, workspacePath);
		return window;
	}


	protected rememberWorkspace(window: BrowserWindow, workspacePath: string): void {
		this.knownWorkspaceWindows.set(window.webContents.id, { window, workspacePath });
	}

	protected async createHiddenEmptyRenderer(): Promise<BrowserWindow> {
		const options = await this.getLastWindowOptions();
		const window = await this.createWindow({
			...options,
			show: false,
			preventAutomaticShow: true
		});
		const uri = await this.createWindowUri();
		await window.loadURL(uri.withFragment(DEFAULT_WINDOW_HASH).toString(true));
		return window;
	}

	protected async ensureWarmRenderer(): Promise<void> {
		if (!this.keepWarmer || this.quitting || this.warmRenderer && !this.warmRenderer.isDestroyed()) {
			return;
		}

		this.warmRendererCreation ??= this.createHiddenEmptyRenderer().then(window => {
			this.warmRenderer = window;
		}).finally(() => {
			this.warmRendererCreation = undefined;
		});
		await this.warmRendererCreation;
	}

	protected override async openWindowWithWorkspace(workspacePath: string, launchArgs?: LaunchArguments): Promise<BrowserWindow> {
		// A warm window already loaded its launch metadata. Let Theia supply new options before loading a new window.
		const hasLaunchOptions = launchArgs && (Object.keys(launchArgs.values).length > 0 || launchArgs.negated.length > 0);
		const window = hasLaunchOptions ? undefined : this.takeWarmRenderer();
		if (!window) {
			const opened = await super.openWindowWithWorkspace(workspacePath, launchArgs);
			this.rememberWorkspace(opened, workspacePath);
			return opened;
		}

		return this.reloadWorkspaceWindow(window, workspacePath);
	}

	override requestStop(): void {
		this.quitting = true;
		super.requestStop();
	}

	protected override onWindowAllClosed(event: ElectronEvent): void {
		if (this.quitting) {
			super.onWindowAllClosed(event);
			return;
		}
		if (this.keepWarmer) {
			void this.ensureWarmRenderer();
			return;
		}
		if (this.keepWarm || this.pendingWaitRequests > 0) {
			return;
		}
		super.onWindowAllClosed(event);
	}

	protected override async onSecondInstance(event: ElectronEvent, argv: string[], cwd: string, originalArgv: string[]): Promise<void> {
		const applicationArgs = this.processArgv.getProcessArgvWithoutBin(originalArgv);
		let cliArgs: ParsedVscodeCliArgs;

		try {
			cliArgs = parseVscodeCliArgs(applicationArgs);
		} catch (error) {
			console.error(error);
			return;
		}


		const wantsQuit = applicationArgs.includes(QUIT_FLAG);
		if (wantsQuit) {
			this.requestStop();
			return;
		}

		const wantsKeepWarmer = applicationArgs.includes(KEEP_WARMER_FLAG);
		const wantsKeepWarm = wantsKeepWarmer || applicationArgs.includes(KEEP_WARM_FLAG);
		if (wantsKeepWarm) {
			this.keepWarm = true;
		}
		if (wantsKeepWarmer) {
			this.keepWarmer = true;
		}

		const cleanApplicationArgs = this.getSuperArgs(cliArgs, false);
		const hasWindowAction = this.hasWindowAction(cliArgs);
		const windowTarget = getWindowTarget(cleanApplicationArgs);
		const hasTarget = hasWindowTarget(cleanApplicationArgs);
		const cleanOriginalArgv = this.replaceApplicationArgs(originalArgv, applicationArgs, cleanApplicationArgs);

		if (!hasWindowAction && !cliArgs.waitSocket && !cliArgs.restore) {
			const separator = cleanApplicationArgs.indexOf('--');
			const options = cleanApplicationArgs.slice(0, separator === -1 ? undefined : separator);
			if (options.some(arg => /^--(?:attach-container|session-preference)(?:=|$)/.test(arg))) {
				await super.onSecondInstance(event, argv, cwd, cleanOriginalArgv);
				return;
			}
		}

		if (wantsKeepWarm && !hasTarget && !hasWindowAction && !cliArgs.restore) {
			if (wantsKeepWarmer && !this.getActiveVisibleWindow()) {
				await this.ensureWarmRenderer();
			}
			return;
		}

		if (cliArgs.restore) {
			this.pendingSecondInstanceCliArgs.push(cliArgs);
			await this.handleMainCommand({ cwd, secondInstance: true });
			return;
		}

		if (this.keepWarm && !hasTarget && !hasWindowAction && this.windows.size === (this.warmRenderer ? 1 : 0)) {
			await this.handleMainCommand({
				cwd,
				secondInstance: false
			});
			return;
		}

		if (windowTarget !== undefined || hasWindowAction) {
			this.pendingSecondInstanceCliArgs.push(cliArgs);
			await this.handleMainCommand({
				file: windowTarget,
				cwd,
				secondInstance: true
			});
			return;
		}

		await super.onSecondInstance(event, argv, cwd, cleanOriginalArgv);
	}
}
