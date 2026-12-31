export interface CandidateWindow {
	isDestroyed(): boolean;
	isVisible(): boolean;
}

export function selectExistingEditorWindow<T extends CandidateWindow>(activeWindowStack: readonly number[], windows: ReadonlyMap<number, { window: T }>, ...excludedWindows: (T | undefined)[]): T | undefined {
	let hiddenCandidate: T | undefined;
	for (const id of activeWindowStack) {
		const window = windows.get(id)?.window;
		if (!window || window.isDestroyed() || excludedWindows.includes(window)) {
			continue;
		}
		if (window.isVisible()) {
			return window;
		}
		hiddenCandidate ??= window;
	}
	return hiddenCandidate;
}
