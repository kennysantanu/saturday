import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { reminderInputShape } from '../../domain/reminders.js';
import { normalizeStageName } from '../../domain/workflow.js';
import { jobColumns, jobFields } from '../../job-fields.js';
import { canonicalTagPattern, tagColorPattern } from '../../tags.js';
import { storageCompatibility } from '../compatibility.js';
import { assertFileStorageCompatible, inTransaction } from '../database.js';
import { applyMigrations, assertMigrationHistory } from '../migrations.js';
import {
	networkIdSchema,
	networkInputSchema,
	networkLinkShape,
	networkUpdateShape,
	parseAssessment,
	parseJobInput,
	parseSchema,
	parseUpdateInput,
	recordIdSchema,
	validDate
} from '../validation.js';
import { BackupError, fail, paths } from './io.js';

export function connect(path, readOnly = true) {
	const db = new DatabaseSync(path, { readOnly, allowExtension: false });
	db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;');
	return db;
}
function databaseVersion(db) {
	return Number(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version);
}
export const columns = {
	app_metadata: ['id', 'format', 'dataset_id'],
	workflow_stages: [
		'id',
		'name',
		'sort_order',
		'is_closed',
		'is_archived',
		'created_at',
		'updated_at'
	],
	jobs: jobColumns(),
	job_updates: [
		'id',
		'job_id',
		'stage_id',
		'event_date',
		'note',
		'created_via',
		'created_at',
		'updated_at'
	],
	networks: [
		'id',
		'name',
		'role',
		'organization',
		'phone',
		'email',
		'link',
		'notes',
		'created_via',
		'created_at',
		'updated_at'
	],
	job_networks: ['job_id', 'network_id', 'notes', 'created_via', 'created_at', 'updated_at'],
	reminders: [
		'id',
		'job_id',
		'network_id',
		'note',
		'scheduled_at',
		'is_active',
		'dismissed_at',
		'created_via',
		'created_at',
		'updated_at'
	],
	job_tags: ['id', 'name', 'color', 'created_at', 'updated_at'],
	network_tags: ['id', 'name', 'color', 'created_at', 'updated_at'],
	job_tag_assignments: ['job_id', 'tag_id'],
	network_tag_assignments: ['network_id', 'tag_id'],
	network_updates: [
		'id',
		'network_id',
		'interaction_date',
		'note',
		'created_via',
		'created_at',
		'updated_at'
	]
};
export const navigationColumns = {
	navigation_settings: ['id', 'recents_enabled', 'recent_limit'],
	recent_job_views: ['job_id', 'viewed_at'],
	recent_network_views: ['network_id', 'viewed_at']
};
export const allocatedTables = [
	'workflow_stages',
	'jobs',
	'job_updates',
	'networks',
	'network_updates',
	'reminders',
	'job_tags',
	'network_tags'
];
export function allocatorState(db) {
	const rows = db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all();
	const seen = new Set();
	for (const row of rows) {
		if (
			!allocatedTables.includes(row.name) ||
			seen.has(row.name) ||
			!Number.isSafeInteger(row.seq) ||
			row.seq < 0
		)
			fail('invalid_backup', 'Invalid record ID allocation state.');
		seen.add(row.name);
	}
	return Object.fromEntries(
		allocatedTables.map((table) => {
			const seq = rows.find((row) => row.name === table)?.seq ?? 0;
			const maximum = db.prepare(`SELECT MAX(id) AS maximum FROM ${table}`).get().maximum ?? 0;
			if (seq < maximum)
				fail('invalid_backup', 'Record ID allocation state is behind stored records.');
			return [table, seq];
		})
	);
}
export function dataset(db) {
	return {
		...Object.fromEntries(
			Object.entries(navigationColumns).map(([table, fields]) => [
				table,
				db.prepare(`SELECT ${fields.join(',')} FROM ${table} ORDER BY ${fields[0]}`).all()
			])
		),
		...Object.fromEntries(
			Object.entries(columns).map(([table, fields]) => [
				table,
				db
					.prepare(
						`SELECT ${fields.join(',')} FROM ${table} ORDER BY ${table === 'job_networks' ? 'job_id, network_id' : table.endsWith('_tag_assignments') ? (table.startsWith('job') ? 'job_id,tag_id' : 'network_id,tag_id') : 'id'}`
					)
					.all()
			])
		),
		$sequence: allocatorState(db)
	};
}
export function dataHash(db) {
	return createHash('sha256')
		.update(
			JSON.stringify(
				// Browsing during a restore preview must not make the career records stale.
				Object.fromEntries(
					Object.entries(dataset(db)).filter(
						([key]) => key !== '$sequence' && !key.startsWith('recent_')
					)
				)
			)
		)
		.digest('hex');
}
export function fingerprint(db) {
	return createHash('sha256')
		.update(dataHash(db))
		.update(JSON.stringify(allocatorState(db)))
		.update(JSON.stringify(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()))
		.digest('hex');
}
export function summary(db) {
	return {
		schema_version: databaseVersion(db),
		database_format: db.prepare('SELECT format FROM app_metadata WHERE id=1').get().format,
		dataset_id: db.prepare('SELECT dataset_id FROM app_metadata WHERE id=1').get().dataset_id,
		stage_count: Number(db.prepare('SELECT COUNT(*) AS n FROM workflow_stages').get().n),
		job_count: Number(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n),
		update_count: Number(db.prepare('SELECT COUNT(*) AS n FROM job_updates').get().n),
		...Object.fromEntries(
			Object.entries({
				network_count: 'networks',
				network_link_count: 'job_networks',
				network_update_count: 'network_updates',
				reminder_count: 'reminders',
				job_tag_count: 'job_tags',
				network_tag_count: 'network_tags',
				job_tag_assignment_count: 'job_tag_assignments',
				network_tag_assignment_count: 'network_tag_assignments'
			}).map(([key, table]) => [
				key,
				Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
			])
		)
	};
}
export function validateSchema(db) {
	try {
		if (
			!db
				.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'")
				.get()
		)
			fail('invalid_backup', 'The file is not a Saturday database.');
		assertMigrationHistory(db);
		const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
		if (
			versions.length < storageCompatibility.database.minimumVersion ||
			versions.length > storageCompatibility.database.currentVersion
		)
			fail(
				'unsupported_schema',
				'This backup schema is not supported by this version of Saturday.'
			);
	} catch (error) {
		if (error instanceof BackupError) throw error;
		if (String(error.message).includes('Unsupported database schema'))
			fail('unsupported_schema', 'This database schema is not supported. Update Saturday.');
		fail('invalid_backup', 'The file is not a valid Saturday backup.');
	}
}
export function validate(db) {
	try {
		validateSchema(db);
		if (
			db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
			db.prepare('PRAGMA foreign_key_check').all().length
		)
			fail('invalid_backup', 'The backup failed database integrity or relationship checks.');
		const data = dataset(db);
		if (
			data.navigation_settings.length !== 1 ||
			data.navigation_settings[0].id !== 1 ||
			![0, 1].includes(data.navigation_settings[0].recents_enabled) ||
			![5, 10, 20].includes(data.navigation_settings[0].recent_limit)
		)
			throw new Error('navigation settings');
		for (const table of ['recent_job_views', 'recent_network_views']) {
			if (
				data[table].length > 50 ||
				data[table].some((row) => !Number.isSafeInteger(row.viewed_at) || row.viewed_at <= 0)
			)
				throw new Error('recent views');
		}
		const jobIds = new Set();
		const stageIds = new Map(data.workflow_stages.map((row) => [row.id, row]));
		const names = new Set();
		for (const stage of data.workflow_stages) {
			parseSchema(recordIdSchema, stage.id);
			if (
				typeof stage.name !== 'string' ||
				!stage.name.trim() ||
				stage.name !== stage.name.trim() ||
				stage.name.length > 80 ||
				!Number.isSafeInteger(stage.sort_order) ||
				stage.sort_order < 0 ||
				![0, 1].includes(stage.is_closed) ||
				![0, 1].includes(stage.is_archived)
			)
				throw new Error('stage');
			if (!stage.is_archived) {
				const name = normalizeStageName(stage.name);
				if (names.has(name)) throw new Error('stage name');
				names.add(name);
			}
		}
		if (!data.workflow_stages.some((row) => !row.is_closed && !row.is_archived))
			throw new Error('starting stage');
		for (const job of data.jobs) {
			parseSchema(recordIdSchema, job.id);
			parseJobInput({
				...job,
				...Object.fromEntries(
					jobFields
						.filter((field) => field.type === 'boolean')
						.map((field) => [field.name, Boolean(job[field.name])])
				)
			});
			for (const field of jobFields.filter((field) => field.type === 'boolean')) {
				if (![0, 1].includes(job[field.name])) throw new Error('boolean');
			}
			parseAssessment(job);
			jobIds.add(job.id);
			if (!stageIds.has(job.current_stage_id) || stageIds.get(job.current_stage_id).is_archived)
				throw new Error('current stage');
			if (
				!data.job_updates.some(
					(update) => update.job_id === job.id && update.stage_id === job.current_stage_id
				)
			)
				throw new Error('current stage evidence');
		}
		for (const update of data.job_updates) {
			parseSchema(recordIdSchema, update.id);
			parseUpdateInput(update);
			if (
				!jobIds.has(update.job_id) ||
				(update.stage_id !== null && !stageIds.has(update.stage_id))
			)
				throw new Error('history reference');
		}
		for (const row of data.networks ?? []) {
			parseSchema(networkIdSchema, row.id);
			parseSchema(networkInputSchema, row);
		}
		for (const table of ['job_tags', 'network_tags'])
			for (const row of data[table] ?? []) {
				parseSchema(recordIdSchema, row.id);
				if (
					typeof row.name !== 'string' ||
					row.name.length > 50 ||
					!canonicalTagPattern.test(row.name) ||
					typeof row.color !== 'string' ||
					!tagColorPattern.test(row.color) ||
					!['created_at', 'updated_at'].every(
						(key) => typeof row[key] === 'string' && Number.isFinite(Date.parse(row[key]))
					)
				)
					throw new Error('tag definition');
			}
		for (const table of ['job_tag_assignments', 'network_tag_assignments'])
			for (const row of data[table] ?? []) {
				parseSchema(recordIdSchema, row.tag_id);
				parseSchema(recordIdSchema, row[table.startsWith('job') ? 'job_id' : 'network_id']);
			}
		for (const row of data.reminders ?? []) {
			parseSchema(recordIdSchema, row.id);
			parseSchema(z.object(reminderInputShape), row);
			if (
				(row.job_id !== null) === (row.network_id !== null) ||
				![0, 1].includes(row.is_active) ||
				(row.is_active
					? row.dismissed_at !== null
					: typeof row.dismissed_at !== 'string' || !Number.isFinite(Date.parse(row.dismissed_at)))
			)
				throw new Error('reminder');
		}
		for (const row of data.job_networks ?? []) parseSchema(z.object(networkLinkShape), row);
		for (const row of data.network_updates ?? []) {
			parseSchema(networkIdSchema, row.id);
			// Historical records remain recoverable if the host calendar moved backwards.
			parseSchema(
				z.object({ ...networkUpdateShape, interaction_date: z.string().refine(validDate) }),
				row
			);
		}
		for (const row of Object.entries(data)
			.filter(
				([table]) =>
					![
						'app_metadata',
						...Object.keys(navigationColumns),
						'$sequence',
						'workflow_stages',
						'job_tags',
						'network_tags',
						'job_tag_assignments',
						'network_tag_assignments'
					].includes(table)
			)
			.flatMap(([, rows]) => rows)) {
			if (
				!['manual', 'assistant'].includes(row.created_via) ||
				!['created_at', 'updated_at'].every(
					(key) => typeof row[key] === 'string' && Number.isFinite(Date.parse(row[key]))
				)
			)
				throw new Error('metadata');
		}
		for (const row of data.workflow_stages)
			if (
				!['created_at', 'updated_at'].every(
					(key) => typeof row[key] === 'string' && Number.isFinite(Date.parse(row[key]))
				)
			)
				throw new Error('stage timestamp');
		return summary(db);
	} catch (error) {
		if (error instanceof BackupError) throw error;
		if (String(error.message).includes('Unsupported database schema'))
			fail('unsupported_schema', 'This database schema is not supported. Update Saturday.');
		fail('invalid_backup', 'The file is not a valid Saturday backup.');
	}
}
export function locked(operation, validateRecords = true) {
	if (!existsSync(paths().database))
		fail('not_found', 'Saturday database not found. Run setup first.');
	const db = connect(paths().database, false);
	try {
		assertFileStorageCompatible();
		applyMigrations(db);
		return inTransaction(db, () => {
			if (validateRecords) validate(db);
			else validateSchema(db);
			return operation(db);
		});
	} finally {
		db.close();
	}
}
