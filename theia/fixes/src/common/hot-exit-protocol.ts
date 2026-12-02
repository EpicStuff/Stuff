/** The `mtime` and `etag` of the file version that `baseContent` was read from, as in Theia's `FileResourceVersion`. */
export interface HotExitFileVersion {
	mtime: number;
	etag: string;
}

export interface HotExitBackup {
	workspace: string;
	uri: string;
	baseContent: string;
	baseVersion?: HotExitFileVersion;
	content: string;
	/** Identifier of the window that wrote the backup, assigned by the Electron main process. */
	owner?: string;
	/** Write time in milliseconds, assigned by the Electron main process. */
	savedAt?: number;
}

export const HotExitBackupService = Symbol('HotExitBackupService');
export const HotExitBackupServicePath = '/services/theia-fixes/hot-exit';

export interface HotExitBackupService {
	list(workspace: string, windowId: number): Promise<HotExitBackup[]>;
	write(backup: HotExitBackup, windowId: number): Promise<void>;
	remove(workspace: string, uri: string, windowId: number): Promise<void>;
	removeRecovered(backup: HotExitBackup, windowId: number): Promise<void>;
}
