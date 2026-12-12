import { createHash, randomUUID } from 'node:crypto';
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { BackupError, publicBackupError } from '../../domain/recovery.js';
import { assertDatabaseAvailable, getDatabasePath } from '../database.js';
import { getInstallation } from '../installation.js';

export { BackupError, publicBackupError };

export const MAX_BACKUP_BYTES = 100 * 1024 * 1024;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const fail = (code, message) => {
	throw new BackupError(code, message);
};
export function safe(operation) {
	try {
		assertDatabaseAvailable();
		return operation();
	} catch (error) {
		const result = publicBackupError(error);
		throw new BackupError(result.code, result.message);
	}
}
export function root() {
	const p = getDatabasePath();
	return existsSync(p) ? realpathSync(p) : resolve(p);
}
export function paths() {
	const p = root();
	return {
		database: p,
		backups: getInstallation().database_backups,
		restore: getInstallation().database_restore
	};
}
export function getBackupPaths() {
	return paths();
}
function privateDir(path) {
	if (existsSync(path) && (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()))
		fail('io_error', 'Backup storage must be a regular directory.');
	mkdirSync(path, { recursive: true, mode: 0o700 });
	return path;
}
export function storage() {
	const p = paths();
	privateDir(p.backups);
	privateDir(p.restore);
	return p;
}
export function id(value) {
	if (typeof value !== 'string' || !UUID.test(value))
		fail('not_found', 'Backup or restore ID not found.');
	return value;
}
export function regular(path) {
	if (!existsSync(path)) fail('not_found', 'Backup file not found.');
	const s = lstatSync(path);
	if (s.isSymbolicLink() || !s.isFile())
		fail('invalid_backup', 'Select a regular SQLite backup file.');
	if (s.size > MAX_BACKUP_BYTES)
		fail('backup_too_large', 'Backups must be no larger than 100 MiB.');
	if (!s.size) fail('invalid_backup', 'The backup is empty.');
	return s;
}
export function syncFile(path) {
	const fd = openSync(path, 'r+');
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
export function syncDirectory(path) {
	let fd;
	try {
		fd = openSync(path, 'r');
		fsyncSync(fd);
	} catch (error) {
		if (
			process.platform !== 'win32' ||
			!['EPERM', 'EACCES', 'EISDIR', 'EINVAL'].includes(error.code)
		)
			throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
export function atomicJSON(path, data) {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
		syncFile(temp);
		renameSync(temp, path);
		syncDirectory(dirname(path));
	} finally {
		if (existsSync(temp)) unlinkSync(temp);
	}
}
export function json(path) {
	return JSON.parse(readFileSync(path, 'utf8'));
}
export function digest(path) {
	regular(path);
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function backupPath(backupId) {
	const name = `${id(backupId)}.sqlite`;
	const p = storage();
	return join(p.backups, name);
}
export function getBackupFile(backupId, { verify = true } = {}) {
	return safe(() => {
		const p = backupPath(backupId);
		const metadataPath = join(dirname(p), `${id(backupId)}.json`);
		if (!existsSync(metadataPath)) fail('not_found', 'Backup file not found.');
		const metadata = json(metadataPath);
		if (verify && digest(p) !== metadata.sha256)
			fail('invalid_backup', 'The backup file has changed.');
		return { path: p, metadata };
	});
}
