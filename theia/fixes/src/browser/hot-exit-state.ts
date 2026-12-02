import { HotExitBackup } from '../common/hot-exit-protocol';

export type RecoveryDecision = 'restore' | 'restore-over-disk' | 'unchanged' | 'keep-current';

export function decideHotExitRecovery(backup: HotExitBackup, currentContent: string, dirty: boolean): RecoveryDecision {
	if (dirty) {
		return 'keep-current';
	}
	if (currentContent === backup.content) {
		return 'unchanged';
	}
	return currentContent === backup.baseContent ? 'restore' : 'restore-over-disk';
}

/** Picks the newest backup of each file; the older ones are superseded. */
export function selectHotExitBackups(backups: readonly HotExitBackup[]): { selected: Map<string, HotExitBackup>; superseded: HotExitBackup[] } {
	const selected = new Map<string, HotExitBackup>();
	const superseded: HotExitBackup[] = [];
	for (const backup of backups) {
		const current = selected.get(backup.uri);
		if (current && (current.savedAt ?? 0) >= (backup.savedAt ?? 0)) {
			superseded.push(backup);
		} else {
			if (current) {
				superseded.push(current);
			}
			selected.set(backup.uri, backup);
		}
	}
	return { selected, superseded };
}
