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
import { localBrowser } from '$lib/server/access-settings.js';
import {
	sanitizeLanBackupHistory,
	sanitizeLanDiagnostics,
	sanitizeLanFileBackups,
	sanitizeLanFilePairPreview,
	sanitizeLanFilePreview,
	sanitizeLanFileSummary,
	sanitizeLanRestorePreview
} from '$lib/server/settings-filter.js';
import { fail, redirect } from '@sveltejs/kit';
import { settled } from '$lib/server/settled.js';
import { publicBackupError, MAX_BACKUP_BYTES, BackupError } from '$lib/server/backups.js';
import { publicFileError } from '$lib/server/files/store.js';
function actionFailure(event, error) {
	const local = localBrowser(event);
	const detail =
		local && error?.code && !(error instanceof BackupError)
			? { code: error.code, message: error.message }
			: publicBackupError(error);
	return fail(detail.code === 'backup_too_large' ? 413 : 400, { backupError: detail.message });
}
function fileActionFailure(event, error, fallback) {
	if (localBrowser(event)) {
		return fail(400, { fileError: error?.code ? error.message : fallback });
	}
	if (error instanceof BackupError) {
		return fail(400, { fileError: publicBackupError(error).message });
	}
	return fail(400, { fileError: publicFileError(error).message });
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
export async function loadFileStore({ local = true } = {}) {
	let filesError = null,
		fileSummary = null,
		fileBackups = [];
	try {
		fileSummary = await storageSummary();
		fileBackups = (await listFileBackups()).backups;
	} catch (e) {
		filesError = local && e.code ? e.message : 'File store unavailable.';
	}
	if (!local) {
		return {
			filesError,
			fileSummary: sanitizeLanFileSummary(fileSummary),
			fileBackups: sanitizeLanFileBackups(fileBackups),
			manifestSummary: fileSummary
				? { format: fileSummary.format, format_version: fileSummary.format_version }
				: null
		};
	}
	return { filesError, fileSummary, fileBackups, manifestSummary: fileSummary };
}
export async function loadBackupHistory(url, fileSummary, { local = true } = {}) {
	const requestedPage = Number(url.searchParams.get('backup_page') ?? 1);
	let backupPage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
	let history = await listBackupHistory({ offset: (backupPage - 1) * 50 });
	const backupPages = Math.max(1, Math.ceil(history.total / 50));
	if (backupPage > backupPages) {
		backupPage = backupPages;
		history = await listBackupHistory({ offset: (backupPage - 1) * 50 });
	}
	const backupHistory = local ? history.backups : sanitizeLanBackupHistory(history.backups);
	const rawDiagnostics = localPlatform.storageDiagnostics(fileSummary);
	const diagnostics = local ? rawDiagnostics : sanitizeLanDiagnostics(rawDiagnostics);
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
			return actionFailure(event, error);
		}
		return settled(event, { backupSaved: true }, '/settings?saved=backup#backups');
	},
	filePairPrepare: async (event) => {
		try {
			const v = await event.request.formData();
			const preview = await prepareBackupPairRestore({
				file_backup_id: String(v.get('file_backup_id'))
			});
			return {
				filePairPreview: localBrowser(event) ? preview : sanitizeLanFilePairPreview(preview)
			};
		} catch (e) {
			return fileActionFailure(event, e, 'Coordinated preview failed.');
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
			return fileActionFailure(
				event,
				e,
				'Coordinated restore failed. Inspect recovery state before retrying.'
			);
		}
		return settled(event, { restored: true }, '/settings?saved=restored#backups');
	},
	fileBackup: async (event) => {
		try {
			await createManualBackup({ contents: 'files' });
		} catch (e) {
			return fileActionFailure(event, e, 'File backup failed. Check disk space.');
		}
		return settled(event, { fileBackupSaved: true }, '/settings?saved=file-backup#backups');
	},
	filePrepare: async (event) => {
		try {
			const v = await event.request.formData();
			const preview = await prepareFileRestore({
				backup_id: String(v.get('backup_id')),
				mode: String(v.get('mode'))
			});
			return {
				filePreview: localBrowser(event) ? preview : sanitizeLanFilePreview(preview)
			};
		} catch (e) {
			return fileActionFailure(event, e, 'File restore preview failed.');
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
			return fileActionFailure(
				event,
				e,
				'File restore failed. Inspect recovery state before retrying.'
			);
		}
		return settled(event, { restored: true }, '/settings?saved=restored#backups');
	},
	// Database-only backup and download action (retained for compatibility and tests; no UI form submits here).
	download: async (event) => {
		let backup;
		try {
			backup = await createBackup();
		} catch (error) {
			return actionFailure(event, error);
		}
		redirect(303, `/settings/backups/${backup.backup_id}`);
	},
	// One-click export: create a coordinated database + files backup, then stream the verified ZIP.
	exportSnapshot: async (event) => {
		let backup;
		try {
			backup = await createManualBackup({ contents: 'all' });
		} catch (error) {
			return actionFailure(event, error);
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
			return actionFailure(event, e);
		}
		return settled(event, { backupDeleted: true }, '/settings?saved=backup-deleted#backups');
	},
	prepare: async (event) => {
		try {
			const local = localBrowser(event);
			const values = await boundedForm(event.request);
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
				const pairPreview = await prepareBackupPairRestore({
					file_backup_id: fileId
				});
				return {
					filePairPreview: local ? pairPreview : sanitizeLanFilePairPreview(pairPreview)
				};
			}
			if (backupId.startsWith('files:')) {
				const filePreview = await prepareFileRestore({
					backup_id: backupId.slice(6),
					mode: 'replace'
				});
				return {
					filePreview: local ? filePreview : sanitizeLanFilePreview(filePreview)
				};
			}
			if (backupId.startsWith('database:')) backupId = backupId.slice(9);
			const preview = await prepareRestore(backupId);
			return { preview: local ? preview : sanitizeLanRestorePreview(preview) };
		} catch (error) {
			return actionFailure(event, error);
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
			return actionFailure(event, error);
		}
		return settled(
			event,
			{ restored: true, recoveryBackupId: result.recovery_backup_id },
			`/settings?recovery=${result.recovery_backup_id}&saved=restored#backups`
		);
	}
};
