import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { BrowserWindow } from '@theia/core/electron-shared/electron';
import { EncodingService } from '@theia/core/lib/common/encoding-service';
import { FileUri } from '@theia/core/lib/common/file-uri';
import URI from '@theia/core/lib/common/uri';
import { injectable } from '@theia/core/shared/inversify';
import { ElevatedSaveService } from '../common/elevated-save-protocol';

@injectable()
export class ElevatedSaveServiceImpl implements ElevatedSaveService {
	private readonly encodingService = new EncodingService();

	async write(uriString: string, content: string, encoding: string, expectedMtime: number, windowId: number): Promise<void> {
		if (process.platform !== 'linux') {
			throw new Error('Elevated saving is only available on Linux.');
		}
		if (!Number.isSafeInteger(windowId) || windowId <= 0 || !BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.webContents.id === windowId)) {
			throw new Error('Invalid or closed editor window.');
		}
		const uri = new URI(uriString);
		if (uri.scheme !== 'file' || uri.authority || typeof content !== 'string' || typeof encoding !== 'string' || !Number.isFinite(expectedMtime)) {
			throw new Error('Invalid local file save request.');
		}
		const filename = FileUri.fsPath(uri);
		if (!path.isAbsolute(filename)) {
			throw new Error('Elevated saves require an absolute local path.');
		}
		const before = await fs.lstat(filename);
		if (!before.isFile()) {
			throw new Error('Elevated saving only supports regular files, not links or directories.');
		}
		if (before.mtime.getTime() !== expectedMtime) {
			throw new Error('The file changed on disk since it was opened. Compare its contents before overwriting.');
		}
		if (!this.encodingService.exists(encoding)) {
			throw new Error('Unsupported file encoding: ' + encoding);
		}
		const options = await this.encodingService.toResourceEncoding(encoding, {
			read: async length => {
				const handle = await fs.open(filename, 'r');
				try {
					const buffer = Buffer.alloc(length);
					const result = await handle.read(buffer, 0, length, 0);
					return buffer.subarray(0, result.bytesRead);
				} finally {
					await handle.close();
				}
			}
		});
		const bytes = Buffer.from(this.encodingService.encode(content, options).buffer);
		await this.writeWithPolkit(filename, bytes);
	}

	private writeWithPolkit(filename: string, bytes: Buffer): Promise<void> {
		return new Promise((resolve, reject) => {
			// Never invoke a shell or pass user-controlled content through command arguments.
			const child = spawn('/usr/bin/pkexec', ['/usr/bin/tee', '--', filename], { stdio: ['pipe', 'ignore', 'pipe'] });
			let errors = '';
			const stdin = child.stdin;
			const stderr = child.stderr;
			if (!stdin || !stderr) {
				child.kill();
				reject(new Error('Unable to open streams for elevated save.'));
				return;
			}
			stderr.on('data', (data: Buffer) => {
				errors = (errors + data.toString('utf8')).slice(-2048);
			});
			stdin.on('error', () => {
				// A rejected authentication can close stdin before the content has been sent.
			});
			child.on('error', reject);
			child.on('close', code => {
				if (code === 0) {
					resolve();
				} else {
					reject(new Error(errors.trim() || 'Privilege authorization failed or was cancelled (exit ' + String(code) + ').'));
				}
			});
			stdin.end(bytes);
		});
	}
}
