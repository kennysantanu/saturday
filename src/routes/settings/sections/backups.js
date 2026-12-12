import {
	getBackupMetadata,
	listFileBackups,
	prepareFileRestore,
	restoreFiles,
	storageSummary,
	createManualBackup,
	listBackupHistory,
	deleteManualBackup,
	prepareBackupPairRestore,
	restoreBackupPair,
	createBackup,
	importBackupBytes,
	prepareRestore,
	restoreBackup
} from '$lib/server/application.js';
import { localPlatform } from '$lib/server/platform.js';
import { fail, redirect } from '@sveltejs/kit';
import { settled } from '$lib/server/settled.js';
import { publicBackupError, MAX_BACKUP_BYTES, BackupError } from '$lib/server/backups.js';
function actionFailure(error) {
	const detail =
		error.code && !(error instanceof BackupError)
			? { code: error.code, message: error.message }
			: publicBackupError(error);
	return fail(detail.code === 'backup_too_large' ? 413 : 400, { backupError: detail.message });
}
// Bound multipart buffering in development too; production also has BODY_SIZE_LIMIT.
async function boundedForm(request) {
	const max = MAX_BACKUP_BYTES + 1024 * 1024;
	const reader = request.body?.getReader();
	if (!reader) throw new Error('Missing body');
	const chunks = [];
	let bytes = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > max) {
				await reader.cancel();
				throw new BackupError('backup_too_large', 'Backups must be no larger than 100 MiB.');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return new Response(Buffer.concat(chunks), {
		headers: { 'content-type': request.headers.get('content-type') ?? '' }
	}).formData();
}
export async function loadFileStore() {
	let filesError = null,
		fileSummary = null,
		fileBackups = [];
	try {
		fileSummary = await storageSummary();
		fileBackups = (await listFileBackups()).backups;
	} catch (e) {
		filesError = e.code ? e.message : 'File store unavailable.';
	}
	return { filesError, fileSummary, fileBackups };
}
export async function loadBackupHistory(url, fileSummary) {
	const requestedPage = Number(url.searchParams.get('backup_page') ?? 1);
	let backupPage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
	let history = await listBackupHistory({ offset: (backupPage - 1) * 50 });
	const backupPages = Math.max(1, Math.ceil(history.total / 50));
	if (backupPage > backupPages) {
		backupPage = backupPages;
		history = await listBackupHistory({ offset: (backupPage - 1) * 50 });
	}
	const backupHistory = history.backups;
	const diagnostics = localPlatform.storageDiagnostics(fileSummary);
	return {
		backupHistory,
		backupPage,
		backupPages,
		backupTotal: history.total,
		diagnostics
	};
}
export const backupActions = {
	backup: async (event) => {
		try {
			const values = await event.request.formData();
			const contents = values.get('contents') ?? 'all';
			if (!['all', 'database', 'files'].includes(String(contents)))
				return fail(400, {
					backupError: 'Choose database and files, database only, or files only.'
				});
			await createManualBackup({ contents: String(contents) });
		} catch (error) {
			return actionFailure(error);
		}
		return settled(event, { backupSaved: true }, '/settings?saved=backup#backups');
	},
	filePairPrepare: async ({ request }) => {
		try {
			const v = await request.formData();
			return {
				filePairPreview: await prepareBackupPairRestore({
					file_backup_id: String(v.get('file_backup_id'))
				})
			};
		} catch (e) {
			return fail(400, { fileError: e.code ? e.message : 'Coordinated preview failed.' });
		}
	},
	filePairRestore: async (event) => {
		try {
			const v = await event.request.formData();
			await restoreBackupPair({
				restore_id: String(v.get('restore_id')),
				confirm: v.get('confirm') === 'true'
			});
		} catch (e) {
			return fail(400, {
				fileError: e.code
					? e.message
					: 'Coordinated restore failed. Inspect recovery state before retrying.'
			});
		}
		return settled(event, { restored: true }, '/settings?saved=restored#backups');
	},
	fileBackup: async (event) => {
		try {
			await createManualBackup({ contents: 'files' });
		} catch (e) {
			return fail(400, { fileError: e.code ? e.message : 'File backup failed. Check disk space.' });
		}
		return settled(event, { fileBackupSaved: true }, '/settings?saved=file-backup#backups');
	},
	filePrepare: async ({ request }) => {
		try {
			const v = await request.formData();
			return {
				filePreview: await prepareFileRestore({
					backup_id: String(v.get('backup_id')),
					mode: String(v.get('mode'))
				})
			};
		} catch (e) {
			return fail(400, { fileError: e.code ? e.message : 'File restore preview failed.' });
		}
	},
	fileRestore: async (event) => {
		try {
			const v = await event.request.formData();
			await restoreFiles({
				restore_id: String(v.get('restore_id')),
				confirm: v.get('confirm') === 'true'
			});
		} catch (e) {
			return fail(400, {
				fileError: e.code
					? e.message
					: 'File restore failed. Inspect recovery state before retrying.'
			});
		}
		return settled(event, { restored: true }, '/settings?saved=restored#backups');
	},
	// Database-only backup and download action (retained for compatibility and tests; no UI form submits here).
	download: async () => {
		let backup;
		try {
			backup = await createBackup();
		} catch (error) {
			return actionFailure(error);
		}
		redirect(303, `/settings/backups/${backup.backup_id}`);
	},
	// One-click export: create a coordinated database + files backup, then stream the verified ZIP.
	exportSnapshot: async () => {
		let backup;
		try {
			backup = await createManualBackup({ contents: 'all' });
		} catch (error) {
			return actionFailure(error);
		}
		// createBackupPair identifies the set by its database artifact; the download route resolves
		// that id together with contents=all into the three-entry ZIP.
		redirect(303, `/settings/backups/${backup.database_backup_id}?contents=all`);
	},
	deleteBackup: async (event) => {
		try {
			const values = await event.request.formData();
			await deleteManualBackup({
				backup_id: String(values.get('backup_id')),
				contents: String(values.get('contents')),
				confirm: values.get('confirm') === 'true'
			});
		} catch (e) {
			return actionFailure(e);
		}
		return settled(event, { backupDeleted: true }, '/settings?saved=backup-deleted#backups');
	},
	prepare: async ({ request }) => {
		try {
			const values = await boundedForm(request);
			let backupId = values.get('backup_id');
			const file = values.get('backup_file');
			if (file && typeof file !== 'string' && file.size) {
				if (file.size > MAX_BACKUP_BYTES)
					return fail(413, { backupError: 'Backups must be no larger than 100 MiB.' });
				backupId = (await importBackupBytes(new Uint8Array(await file.arrayBuffer()))).backup_id;
			}
			if (typeof backupId !== 'string' || !backupId)
				return fail(400, { backupError: 'Choose a backup file or a saved backup.' });
			if (backupId.startsWith('all:')) {
				const database = await getBackupMetadata(backupId.slice(4));
				const fileId =
					database.file_backup_id ??
					(await listFileBackups({ limit: 100 })).backups.find(
						(b) => b.database_backup_id === database.backup_id
					)?.backup_id;
				if (!fileId)
					return fail(400, {
						backupError:
							'The file artifact is unavailable. Download its database archive and import it separately.'
					});
				return {
					filePairPreview: await prepareBackupPairRestore({
						file_backup_id: fileId
					})
				};
			}
			if (backupId.startsWith('files:'))
				return {
					filePreview: await prepareFileRestore({ backup_id: backupId.slice(6), mode: 'replace' })
				};
			if (backupId.startsWith('database:')) backupId = backupId.slice(9);
			return { preview: await prepareRestore(backupId) };
		} catch (error) {
			return actionFailure(error);
		}
	},
	restore: async (event) => {
		let result;
		try {
			const values = await event.request.formData();
			result = await restoreBackup(
				String(values.get('restore_id') ?? ''),
				values.get('confirm') === 'true'
			);
		} catch (error) {
			return actionFailure(error);
		}
		return settled(
			event,
			{ restored: true, recoveryBackupId: result.recovery_backup_id },
			`/settings?recovery=${result.recovery_backup_id}&saved=restored#backups`
		);
	}
};
