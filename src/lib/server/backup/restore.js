import { randomUUID } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	unlinkSync
} from 'node:fs';
import { join } from 'node:path';
import { getInstallation } from '../installation.js';
import {
	assertDatabaseAvailable,
	assertFileStorageCompatible,
	inTransaction,
	reserveJobFileIds
} from '../database.js';
import { applyMigrations } from '../migrations.js';
import { snapshot } from './create.js';
import {
	UUID,
	atomicJSON,
	digest,
	fail,
	getBackupFile,
	id,
	json,
	publicBackupError,
	root,
	safe,
	storage,
	syncDirectory,
	syncFile
} from './io.js';
import {
	allocatedTables,
	allocatorState,
	columns,
	connect,
	dataHash,
	dataset,
	fingerprint,
	locked,
	navigationColumns,
	summary,
	validate
} from './schema.js';

function insertData(db, data, preserveCounters = false) {
	const sameDataset =
		db.prepare('SELECT dataset_id FROM app_metadata WHERE id=1').get()?.dataset_id ===
		data.app_metadata[0].dataset_id;
	const previous = preserveCounters && sameDataset ? allocatorState(db) : {};
	db.exec('DELETE FROM app_metadata; DELETE FROM workflow_stages');
	for (const [table, fields] of Object.entries(columns)) {
		const statement = db.prepare(
			`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`
		);
		for (const row of data[table]) statement.run(...fields.map((key) => row[key]));
	}
	db.exec(
		'DELETE FROM recent_job_views; DELETE FROM recent_network_views; DELETE FROM navigation_settings;'
	);
	for (const [table, fields] of Object.entries(navigationColumns)) {
		const statement = db.prepare(
			`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`
		);
		for (const row of data[table]) statement.run(...fields.map((key) => row[key]));
	}
	db.exec('DELETE FROM sqlite_sequence');
	const sequence = db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
	for (const table of allocatedTables)
		sequence.run(table, Math.max(data.$sequence[table], previous[table] ?? 0));
}
function cleanup(now) {
	const p = storage();
	for (const name of readdirSync(p.restore).filter(
		(n) => n.endsWith('.json') && UUID.test(n.slice(0, -5))
	)) {
		const restoreId = name.slice(0, -5);
		if (existsSync(join(p.restore, `${restoreId}.claim`))) continue;
		try {
			if (Date.parse(json(join(p.restore, name)).expires_at) <= now) {
				rmSync(join(p.restore, `${restoreId}.sqlite`), { force: true });
				unlinkSync(join(p.restore, name));
			}
		} catch {
			/* An incomplete preparation is never usable. */
		}
	}
}
export function prepareRestore(backupId, { now = Date.now() } = {}) {
	return safe(() =>
		locked((db) => {
			cleanup(now);
			const p = storage();
			const source = getBackupFile(backupId);
			const restoreId = randomUUID();
			const stagePath = join(p.restore, `${restoreId}.sqlite`);
			let stage, incoming;
			try {
				incoming = connect(source.path);
				validate(incoming);
				stage = connect(stagePath, false);
				applyMigrations(stage);
				inTransaction(stage, () => insertData(stage, dataset(incoming)), { checkFiles: false });
				const incomingSummary = validate(stage);
				const unmatchedJobFolders = fileFolderImpact(stage);
				stage.close();
				stage = null;
				chmodSync(stagePath, 0o600);
				syncFile(stagePath);
				const preview = {
					restore_id: restoreId,
					backup_id: backupId,
					expires_at: new Date(now + 600000).toISOString(),
					current: summary(db),
					file_dataset_id: fileDatasetId(),
					files_match_incoming: fileDatasetId() === incomingSummary.dataset_id,
					unmatched_job_folders: unmatchedJobFolders,
					incoming: incomingSummary,
					requires_confirmation: true,
					warning:
						'Restoring replaces all current jobs, people, relationships, tags, reminders and history. A complete recovery backup will be created first.' +
						(fileDatasetId() && fileDatasetId() !== incomingSummary.dataset_id
							? ' Current job files belong to another dataset and will be blocked until matching files are restored. Matching folder numbers do not establish ownership.'
							: '')
				};
				atomicJSON(join(p.restore, `${restoreId}.json`), {
					...preview,
					target: root(),
					sha256: digest(stagePath),
					fingerprint: fingerprint(db)
				});
				return preview;
			} catch (error) {
				rmSync(stagePath, { force: true });
				throw error;
			} finally {
				incoming?.close();
				stage?.close();
			}
		})
	);
}
export function restoreBackup(restoreId, confirm, { now = Date.now(), beforeCommit } = {}) {
	return safe(() => {
		if (confirm !== true)
			fail(
				'confirmation_required',
				'Explicit confirmation is required after reviewing the restore preview.'
			);
		const p = storage();
		id(restoreId);
		const recordPath = join(p.restore, `${restoreId}.json`);
		if (!existsSync(recordPath)) fail('not_found', 'Prepare the restore first.');
		const claim = join(p.restore, `${restoreId}.claim`);
		try {
			mkdirSync(claim, { mode: 0o700 });
			syncDirectory(p.restore);
		} catch (error) {
			if (error.code === 'EEXIST')
				fail('restore_consumed', 'This restore has already been attempted. Prepare again.');
			throw error;
		}
		const record = json(recordPath);
		const stagePath = join(p.restore, `${restoreId}.sqlite`);
		try {
			if (Date.parse(record.expires_at) <= now)
				fail('restore_expired', 'This preview has expired. Prepare again.');
			if (record.target !== root() || digest(stagePath) !== record.sha256)
				fail('restore_stale', 'The restore source or target has changed. Prepare again.');
			const stage = connect(stagePath);
			let result;
			try {
				validate(stage);
				const incoming = dataset(stage);
				const expectedHash = dataHash(stage);
				result = locked((db) => {
					if (fileDatasetId() !== record.file_dataset_id)
						fail('restore_stale', 'File dataset changed after the preview. Prepare again.');
					if (fingerprint(db) !== record.fingerprint)
						fail('restore_stale', 'Current records changed after the preview. Prepare again.');
					const recovery = snapshot('recovery', now);
					db.exec(
						'DELETE FROM job_tag_assignments; DELETE FROM network_tag_assignments; DELETE FROM job_tags; DELETE FROM network_tags; DELETE FROM reminders; DELETE FROM network_updates; DELETE FROM job_networks; DELETE FROM job_updates; DELETE FROM networks; DELETE FROM jobs; DELETE FROM workflow_stages;'
					);
					insertData(db, incoming, true);
					reserveJobFileIds(db);
					beforeCommit?.();
					validate(db);
					if (dataHash(db) !== expectedHash)
						fail('invalid_backup', 'Restored records did not match the backup.');
					return { restore_id: restoreId, ...summary(db), recovery_backup_id: recovery.backup_id };
				});
			} finally {
				stage.close();
			}
			// Commit already succeeded. Cleanup failure must not report a rolled-back restore.
			try {
				atomicJSON(recordPath, { ...record, status: 'completed', result });
				rmSync(stagePath, { force: true });
			} catch (error) {
				result.cleanup_warning =
					'Records were restored, but temporary-file cleanup failed. Do not retry this restore.';
			}
			return result;
		} catch (error) {
			try {
				atomicJSON(recordPath, {
					...record,
					status: 'failed_or_uncertain',
					error: publicBackupError(error)
				});
			} catch {}
			throw error;
		}
	});
}

// The database write gate remains held while the file half is published. Unlike
// inTransaction, this explicitly awaits the coordinated file work before COMMIT.
export async function restoreDatabaseWithFiles(restoreId, fileOperation) {
	const p = storage();
	id(restoreId);
	const recordPath = join(p.restore, `${restoreId}.json`);
	const record = json(recordPath);
	const stagePath = join(p.restore, `${restoreId}.sqlite`);
	if (
		Date.parse(record.expires_at) <= Date.now() ||
		record.target !== root() ||
		digest(stagePath) !== record.sha256
	)
		fail('restore_stale', 'Prepare the coordinated restore again.');
	const claim = join(p.restore, `${restoreId}.claim`);
	try {
		mkdirSync(claim, { mode: 0o700 });
	} catch {
		fail('restore_consumed', 'This restore has already been attempted.');
	}
	const stage = connect(stagePath);
	const db = connect(p.database, false);
	let committed = false;
	try {
		validate(stage);
		db.exec('BEGIN IMMEDIATE');
		assertDatabaseAvailable();
		validate(db);
		assertFileStorageCompatible();
		if (fingerprint(db) !== record.fingerprint)
			fail('restore_stale', 'Current records changed. Prepare again.');
		if (fileDatasetId() !== record.file_dataset_id)
			fail('restore_stale', 'File dataset changed. Prepare again.');
		const recovery = snapshot('recovery');
		const files = await fileOperation(recovery, summary(stage));
		db.exec(
			'DELETE FROM job_tag_assignments; DELETE FROM network_tag_assignments; DELETE FROM job_tags; DELETE FROM network_tags; DELETE FROM reminders; DELETE FROM network_updates; DELETE FROM job_networks; DELETE FROM job_updates; DELETE FROM networks; DELETE FROM jobs; DELETE FROM workflow_stages;'
		);
		insertData(db, dataset(stage), true);
		reserveJobFileIds(db);
		validate(db);
		if (dataHash(db) !== dataHash(stage)) fail('invalid_backup', 'Database verification failed.');
		db.exec('COMMIT');
		committed = true;
		const result = {
			restore_id: restoreId,
			...summary(db),
			recovery_backup_id: recovery.backup_id
		};
		try {
			atomicJSON(recordPath, { ...record, status: 'completed', result });
			rmSync(stagePath, { force: true });
		} catch {}
		return { database: result, files };
	} finally {
		if (!committed) {
			try {
				db.exec('ROLLBACK');
			} catch {}
		}
		db.close();
		stage.close();
	}
}

function fileDatasetId() {
	assertFileStorageCompatible();
	try {
		return JSON.parse(readFileSync(join(getInstallation().files, 'manifest.json'), 'utf8'))
			.dataset_id;
	} catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
}
function fileFolderImpact(incoming) {
	try {
		const root = getInstallation().files;
		const m = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
		const ids = new Set(
			incoming
				.prepare('SELECT id FROM jobs')
				.all()
				.map((j) => String(j.id))
		);
		return [
			...new Set(
				m.documents.filter((d) => d.key.startsWith('jobs/')).map((d) => d.key.split('/')[1])
			)
		].filter(
			(id) =>
				m.dataset_id !==
					incoming.prepare('SELECT dataset_id FROM app_metadata WHERE id=1').get().dataset_id ||
				!ids.has(id)
		);
	} catch {
		return null;
	}
}
