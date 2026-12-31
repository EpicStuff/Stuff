export interface AttentiveWindow {
	isDestroyed(): boolean;
	isMinimized(): boolean;
	isVisible(): boolean;
	isFocused(): boolean;
	restore(): void;
	show(): void;
	focus(): void;
	flashFrame(flag: boolean): void;
	once(event: 'focus' | 'closed' | 'show', listener: () => void): unknown;
}

const awaitingFocus = new WeakSet<AttentiveWindow>();
const awaitingNativeShow = new WeakSet<AttentiveWindow>();

// Do not bypass Theia’s splash screen or ready-to-show handling for a new window.
export function deferEditorWindowRevealUntilShown(window: AttentiveWindow): void {
	if (!window.isDestroyed() && !window.isVisible()) {
		awaitingNativeShow.add(window);
		window.once('show', () => awaitingNativeShow.delete(window));
	}
}

export function revealEditorWindow(window: AttentiveWindow): void {
	if (window.isDestroyed() || awaitingNativeShow.has(window)) {
		return;
	}
	if (window.isMinimized()) {
		window.restore();
	}
	if (!window.isVisible()) {
		window.show();
	}
	window.focus();

	if (!window.isFocused() && !awaitingFocus.has(window)) {
		awaitingFocus.add(window);
		window.once('focus', () => {
			awaitingFocus.delete(window);
			if (!window.isDestroyed()) {
				window.flashFrame(false);
			}
		});
		window.once('closed', () => awaitingFocus.delete(window));
		window.flashFrame(true);
	}
}
