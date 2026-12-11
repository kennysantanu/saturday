import { z } from 'zod';
import { id } from './shapes.js';

export function backups(app) {
	return [
		{
			name: 'import_backup_bundle',
			operation: 'importBackupPath',
			description:
				'Import a user-requested local combined backup ZIP into managed history. Validates both artifacts; does not restore live data. Preview and authorize a separate restore.',
			inputSchema: z.object({ source: z.string().min(1) }),
			execute: async ({ source }) => await app.importBackupPath(source),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'create_backup',
			operation: 'createManualBackup',
			description:
				'Create a local Saturday backup. Contains private career data; returns an ID, not file contents.',
			inputSchema: z.object({ contents: z.enum(['all', 'database', 'files']).optional() }),
			execute: async ({ contents = 'database' }) => await app.createManualBackup({ contents }),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'list_backups',
			operation: 'listBackups',
			description:
				'List database backup artifacts, including retained older backups and recovery snapshots. Use list_backup_history for grouped database/files entries.',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(50).optional(),
				offset: z.number().int().min(0).optional()
			}),
			execute: async (input) => await app.listBackups(input),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'prepare_restore',
			operation: 'prepareRestore',
			description:
				'Preview replacement of all jobs, people, relationships and both histories from a backup. Show current/incoming counts and file-dataset warnings to the user and obtain explicit authorization before restore_backup. Preview expires after ten minutes.',
			inputSchema: z.object({ backup_id: z.string().uuid() }),
			execute: async ({ backup_id }) => await app.prepareRestore(backup_id),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'restore_backup',
			operation: 'restoreBackup',
			description:
				'DESTRUCTIVE: replace current records using a prepared restore. Call only after showing the preview and obtaining explicit user authorization. Creates a recovery backup first. Never automatically retry.',
			inputSchema: z.object({ restore_id: z.string().uuid(), confirm: z.literal(true) }),
			execute: async ({ restore_id, confirm }) => await app.restoreBackup(restore_id, confirm),
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'list_backup_history',
			operation: 'listBackupHistory',
			description:
				'List manual database/files/both backup entries with persisted status, sizes and recovery backups. Core backups exclude extension databases.',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(50).optional(),
				offset: z.number().int().min(0).optional()
			}),
			execute: app.listBackupHistory,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'delete_backup',
			operation: 'deleteManualBackup',
			description:
				'Permanently delete a selected local backup entry and its artifacts, preserving live data. Obtain explicit user authorization. Active restore sources cannot be deleted.',
			inputSchema: z.object({
				backup_id: z.string().uuid(),
				contents: z.enum(['all', 'database', 'files']),
				confirm: z.literal(true)
			}),
			execute: app.deleteManualBackup,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'export_backup',
			operation: 'exportManualBackup',
			description:
				'Export a managed backup to a new local file requested by the user. Combined entries export one importable ZIP. Never overwrite an existing file.',
			inputSchema: z.object({
				backup_id: z.string().uuid(),
				contents: z.enum(['all', 'database', 'files']),
				destination: z.string().min(1)
			}),
			execute: async ({ destination, ...input }) =>
				await app.exportManualBackup(input, destination),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'create_backup_pair',
			operation: 'createBackupPair',
			description: 'Create coordinated separate database/file artifacts.',
			inputSchema: z.object({}),
			execute: app.createBackupPair,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'prepare_backup_pair_restore',
			operation: 'prepareBackupPairRestore',
			description:
				'Preview coordinated database/file replacement. Show both previews before authorization.',
			inputSchema: z.object({ file_backup_id: id }),
			execute: app.prepareBackupPairRestore,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'restore_backup_pair',
			operation: 'restoreBackupPair',
			description:
				'Apply a coordinated restore only with explicit authorization. Interrupted sessions block writers until offline recovery. Never retry automatically.',
			inputSchema: z.object({ restore_id: id, confirm: z.literal(true) }),
			execute: app.restoreBackupPair,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		}
	];
}

export function fileBackups(app) {
	return [
		{
			name: 'create_file_backup',
			operation: 'createFileBackup',
			description:
				'Create managed ZIP of files/manifest only; no total-size cap. Returns metadata, not bytes.',
			inputSchema: z.object({}),
			execute: async () => await app.createFileBackup(),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'list_file_backups',
			operation: 'listFileBackups',
			description: 'List managed file backup metadata.',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(100).optional(),
				offset: z.number().int().min(0).optional()
			}),
			execute: app.listFileBackups,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false
			}
		},
		{
			name: 'prepare_file_restore',
			operation: 'prepareFileRestore',
			description:
				'Validate and preview add-missing or replace file recovery. Show effects and obtain authorization before restore_files.',
			inputSchema: z.object({ backup_id: id, mode: z.enum(['add', 'replace']).optional() }),
			execute: app.prepareFileRestore,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false
			}
		},
		{
			name: 'restore_files',
			operation: 'restoreFiles',
			description:
				'Restore files from an unexpired single-use preview only after explicit authorization. Creates recovery first. Never automatically retry.',
			inputSchema: z.object({ restore_id: id, confirm: z.literal(true) }),
			execute: app.restoreFiles,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false
			}
		}
	];
}
