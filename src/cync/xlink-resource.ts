import { randomBytes, createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class XlinkIdentityError extends Error {
	constructor() {
		super('Xlink identity storage is unavailable or already in use. '
			+ 'Check private storage, unique platform names/child usernames, legacy duplicate slots and conflicting processes.');
	}
}
/** Unique platform names / child usernames select stable slots, independent of construction order. */
export function platformResourceScope(config: { name?: string; _bridge?: unknown }): string {
	const bridge = config._bridge && typeof config._bridge === 'object' ? config._bridge as Record<string, unknown> : {};
	const base = typeof bridge.username === 'string' ? `child:${bridge.username.toLowerCase()}` : `main:${config.name ?? 'CyncApp'}`;
	// Preserve the original first-instance slot. Never allocate an occurrence-based identity.
	return `${base}:0`;
}
export class XlinkResourceStore {
	private readonly directory: string;
	private readonly file: string;
	private readonly legacyDuplicateFile?: string;
	private readonly nonce = randomBytes(16).toString('hex');
	private pending?: Promise<string>;
	private resource?: string;
	constructor(storage: string, scope: string) {
		this.directory = path.join(storage, 'homebridge-cync-app', 'xlink-identities');
		this.file = path.join(this.directory, `${createHash('sha256').update(scope).digest('hex')}.json`);
		if (scope.endsWith(':0')) {
			const duplicateScope = `${scope.slice(0, -2)}:1`;
			this.legacyDuplicateFile = path.join(this.directory, `${createHash('sha256').update(duplicateScope).digest('hex')}.json`);
		}
	}
	private async locked<T>(fn: () => Promise<T>): Promise<T> {
		await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
		const lock = `${this.file}.lock`;
		let held = false;
		for (let attempt = 0; attempt < 200; attempt++) {
			try {
				await fs.mkdir(lock, { mode: 0o700 }); held = true; break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
					throw error;
				}
				await delay(10);
			}
		}
		if (!held) {
			throw new XlinkIdentityError();
		}
		try {
			return await fn();
		} finally {
			await fs.rmdir(lock);
		}
	}
	private async read(file: string): Promise<Record<string, unknown> | null> {
		let handle;
		try {
			handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return null;
			} throw error;
		}
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077) !== 0) {
				throw new XlinkIdentityError();
			}
			const value: unknown = JSON.parse(await handle.readFile('utf8'));
			if (!value || typeof value !== 'object' || Array.isArray(value)) {
				throw new XlinkIdentityError();
			}
			return value as Record<string, unknown>;
		} finally {
			await handle.close();
		}
	}
	private async atomic(file: string, value: unknown): Promise<void> {
		const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
		try {
			const handle = await fs.open(temporary, 'wx', 0o600);
			try {
				await handle.writeFile(JSON.stringify(value)); await handle.sync();
			} finally {
				await handle.close();
			}
			await fs.rename(temporary, file);
		} finally {
			await fs.unlink(temporary).catch(() => {});
		}
	}
	public acquire(): Promise<string> {
		if (this.resource) {
			return Promise.resolve(this.resource);
		}
		if (!this.pending) {
			this.pending = this.locked(async () => {
				// A previous occurrence-based duplicate cannot be mapped safely to a
				// stable instance. Preserve both files and require explicit resolution.
				if (this.legacyDuplicateFile && await this.read(this.legacyDuplicateFile)) {
					throw new XlinkIdentityError();
				}
				const lease = await this.read(`${this.file}.lease`);
				if (lease) {
					if (!Number.isInteger(lease.pid) || Number(lease.pid) <= 0 || typeof lease.nonce !== 'string') {
						throw new XlinkIdentityError();
					}
					let alive = true;
					try {
						process.kill(Number(lease.pid), 0);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
							alive = false;
						}
					}
					if (alive) {
						throw new XlinkIdentityError();
					}
				}
				const stored = await this.read(this.file);
				if (stored && (stored.version !== 1 || typeof stored.resource !== 'string' || !/^[0-9a-f]{16}$/.test(stored.resource))) {
					throw new XlinkIdentityError();
				}
				const resource = stored ? stored.resource as string : randomBytes(8).toString('hex');
				if (!stored) {
					await this.atomic(this.file, { version: 1, resource });
				}
				await this.atomic(`${this.file}.lease`, { pid: process.pid, nonce: this.nonce });
				this.resource = resource;
				return resource;
			}).catch(() => {
				this.resource = undefined;
				throw new XlinkIdentityError();
			}).finally(() => {
				this.pending = undefined;
			});
		}
		return this.pending;
	}
	public async release(): Promise<void> {
		await this.pending?.catch(() => {});
		if (!this.resource) {
			return;
		}
		try {
			await this.locked(async () => {
				const lease = await this.read(`${this.file}.lease`);
				if (lease?.pid === process.pid && lease.nonce === this.nonce) {
					await fs.unlink(`${this.file}.lease`);
				}
			});
		} catch {
			throw new XlinkIdentityError();
		} finally {
			this.resource = undefined;
		}
	}
}
