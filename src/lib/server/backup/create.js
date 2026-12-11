import { randomUUID } from 'node:crypto';
import {
	chmodSync,
	constants,
	copyFileSync,
	existsSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { applicationVersion, buildInfo } from '../compatibility.js';
import { getInstallation } from '../installation.js';
import {
	BackupError,
	MAX_BACKUP_BYTES,
	UUID,
	atomicJSON,
	digest,
	fail,
	getBackupFile,
	id,
	json,
	paths,
	regular,
	safe,
	storage,
	syncFile
} from './io.js';
import { connect, locked, validate, validateSchema } from './schema.js';

function inspectPath(path) {
	regular(path);
	let db;
	try {
		db = connect(path);
		return validate(db);
	} catch (error) {
		if (error instanceof BackupError) throw error;
		fail('invalid_backup', 'The file is not a readable SQLite backup.');
	} finally {
		db?.close();
	}
}
function publish(temp, kind, now) {
	const p = storage();
	const counts = inspectPath(temp);
	const backupId = randomUUID();
	const metadata = {
		backup_id: backupId,
		filename: `saturday-${kind}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.sqlite`,
		kind,
		created_at: new Date(now).toISOString(),
		app_version: applicationVersion,
		creator_build: buildInfo.id,
		...counts,
		bytes: regular(temp).size,
		sha256: digest(temp)
	};
	chmodSync(temp, 0o600);
	syncFile(temp);
	renameSync(temp, join(p.backups, `${backupId}.sqlite`));
	try {
		atomicJSON(join(p.backups, `${backupId}.json`), metadata);
	} catch (error) {
		unlinkSync(join(p.backups, `${backupId}.sqlite`));
		throw error;
	}
	return metadata;
}
export function snapshot(kind, now = Date.now()) {
	const p = storage();
	const temp = join(p.backups, `${randomUUID()}.tmp`);
	let db;
	try {
		db = connect(p.database);
		validateSchema(db);
		db.prepare('VACUUM INTO ?').run(temp);
		db.close();
		db = null;
		return publish(temp, kind, now);
	} finally {
		db?.close();
		if (existsSync(temp)) unlinkSync(temp);
	}
}
export function createBackup() {
	return safe(() => snapshot('manual'));
}
export function importBackup(source) {
	return safe(() => {
		regular(source);
		const p = storage();
		const temp = join(p.backups, `${randomUUID()}.tmp`);
		try {
			copyFileSync(source, temp, constants.COPYFILE_EXCL);
			return publish(temp, 'imported', Date.now());
		} finally {
			if (existsSync(temp)) unlinkSync(temp);
		}
	});
}
export function importBackupBytes(bytes) {
	return safe(() => {
		if (bytes.length > MAX_BACKUP_BYTES)
			fail('backup_too_large', 'Backups must be no larger than 100 MiB.');
		const p = storage();
		const temp = join(p.backups, `${randomUUID()}.tmp`);
		try {
			writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
			return publish(temp, 'imported', Date.now());
		} finally {
			if (existsSync(temp)) unlinkSync(temp);
		}
	});
}
export function listBackups({ limit = 20, offset = 0 } = {}) {
	return safe(() => {
		if (
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > 50 ||
			!Number.isInteger(offset) ||
			offset < 0
		)
			fail('invalid_request', 'Invalid backup pagination.');
		const p = storage();
		const all = readdirSync(p.backups)
			.filter((n) => UUID.test(n.replace(/\.json$/, '')) && n.endsWith('.json'))
			.flatMap((name) => {
				try {
					const m = json(join(p.backups, name));
					if (m.backup_id !== name.slice(0, -5)) return [];
					regular(join(p.backups, `${m.backup_id}.sqlite`));
					return [m];
				} catch {
					return [];
				}
			})
			.sort(
				(a, b) => b.created_at.localeCompare(a.created_at) || b.backup_id.localeCompare(a.backup_id)
			);
		return {
			backups: all.slice(offset, offset + limit),
			next_offset: all.length > offset + limit ? offset + limit : null
		};
	});
}
export function inspectBackup(backupId) {
	return safe(() => inspectPath(getBackupFile(backupId).path));
}
// Publish pair membership only after both independently downloadable artifacts exist.
export function completeBackupPair(backupId, pair, kind, now) {
	const metadata = getBackupFile(backupId).metadata;
	atomicJSON(join(dirname(getBackupFile(backupId).path), `${id(backupId)}.json`), {
		...metadata,
		kind,
		created_at: new Date(now).toISOString(),
		status: 'complete',
		contents: 'all',
		backup_set_id: pair.backup_set_id,
		file_backup_id: pair.file_backup_id
	});
}
export function exportBackup(backupId, destination) {
	return safe(() => {
		const target = resolve(destination);
		const p = paths();
		if (
			target === p.database ||
			target.startsWith(`${p.database}-`) ||
			target === p.backups ||
			target.startsWith(`${p.backups}/`) ||
			target === p.restore ||
			target.startsWith(`${p.restore}/`)
		)
			fail('destination_exists', 'Choose a new destination outside Saturday database storage.');
		const file = getBackupFile(backupId);
		try {
			copyFileSync(file.path, target, constants.COPYFILE_EXCL);
			syncFile(target);
		} catch (error) {
			if (error.code === 'EEXIST')
				fail('destination_exists', 'The destination already exists. Choose a new filename.');
			throw error;
		}
		return target;
	});
}

export function markIncompleteBackup(backupId, message) {
	const file = getBackupFile(backupId);
	atomicJSON(join(dirname(file.path), `${id(backupId)}.json`), {
		...file.metadata,
		contents: 'all',
		status: 'partial',
		error: message
	});
}
export const inspectBackupPath = (path) => safe(() => inspectPath(path));
export function assertBackupDeletionAllowed(backupId) {
	const pairSession = join(getInstallation().files_state, 'pair-session.json');
	if (existsSync(pairSession) && json(pairSession).recovery_database_id === backupId)
		fail('database_busy', 'This backup is required for interrupted restore recovery.');

	const file = getBackupFile(backupId, { verify: false }),
		p = storage();
	for (const name of readdirSync(p.restore).filter(
		(n) => UUID.test(n.slice(0, -5)) && n.endsWith('.json')
	)) {
		const preview = json(join(p.restore, name));
		if (
			preview.backup_id === backupId &&
			((!preview.status && existsSync(join(p.restore, `${preview.restore_id}.claim`))) ||
				(!preview.status && Date.parse(preview.expires_at) > Date.now()))
		)
			fail(
				'database_busy',
				'This backup has an active restore preview. Wait for it to expire before deleting.'
			);
		if (preview.recovery_backup_id === backupId && preview.status === 'failed_or_uncertain')
			fail('database_busy', 'This backup is required for interrupted restore recovery.');
	}
	return file;
}
export function deleteBackup(backupId, confirm) {
	if (confirm !== true) fail('confirmation_required', 'Confirm deletion of the selected backup.');
	return locked(() => {
		const file = assertBackupDeletionAllowed(backupId);
		unlinkSync(file.path);
		unlinkSync(join(dirname(file.path), `${id(backupId)}.json`));
		return { deleted: true };
	}, false);
}
