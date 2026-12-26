import {
	getNavigationSettings,
	setNavigationSettings,
	clearRecentViews,
	listTags,
	listWorkflowStages,
	addWorkflowStage,
	renameWorkflowStage,
	setWorkflowStageClosed,
	reorderWorkflowStage,
	archiveWorkflowStage,
	restoreWorkflowStage,
	pdfReadiness
} from '$lib/server/application.js';
import { localCapabilities, localPlatform } from '$lib/server/platform.js';
import { ServiceError, ValidationError } from '$lib/server/validation.js';
import { sameOrigin } from '$lib/server/access-settings.js';
import { fail } from '@sveltejs/kit';
import { assistantConfiguration, getInstallation } from '$lib/server/installation.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getDatabasePath, getProjectRoot } from '$lib/server/database.js';
import { applicationVersion, buildInfo, storageCompatibility } from '$lib/server/compatibility.js';
import { loadAccess, accessActions } from './sections/access.js';
import { loadServer, loadInstallationState, installationActions } from './sections/installation.js';
import { loadExtensionSettings, extensionActions } from './sections/extensions.js';
import { loadFileStore, loadBackupHistory, backupActions } from './sections/backups.js';
const { loginStartupStatus } = localPlatform;
export async function load(event) {
	const { setHeaders, url } = event;
	setHeaders({ 'x-saturday-build': buildInfo.id });
	const files = await loadFileStore();
	const extensionSettings = await loadExtensionSettings();
	const server = loadServer(event);
	const databasePath = getDatabasePath();
	const installation = getInstallation();
	const nodePath = installation.node_path;
	const mcpPath = join(getProjectRoot(), 'build', 'mcp', 'index.js');
	const config = assistantConfiguration(installation);
	const backups = await loadBackupHistory(url, files.fileSummary);
	const accessState = loadAccess(event);
	const authorizedLoopback = Boolean(
		accessState.access?.local && accessState.access?.authenticated && server.controlsAvailable
	);
	const installationState = await loadInstallationState(installation, server, {
		authorizedLoopback,
		network: accessState.network
	});
	let workflowStages = [],
		workflowError = null;
	let navigationSettings = null;
	try {
		navigationSettings = await getNavigationSettings();
	} catch {
		// Keep diagnostics and recovery available when storage cannot be opened normally.
	}
	try {
		workflowStages = await listWorkflowStages();
	} catch {
		workflowError =
			'Workflow is unavailable. Repair storage before editing stages; diagnostics and recovery remain available.';
	}
	const tagCollections = workflowError
		? null
		: {
				job: await listTags({ collection: 'job' }),
				person: await listTags({ collection: 'person' })
			};
	return {
		navigationSettings,
		tagCollections,
		access: accessState.access,
		workflowStages,
		workflowError,
		network: accessState.network,
		...(authorizedLoopback
			? {
					installationOperation: installationState.installationOperation,
					updateCheck: installationState.updateCheck,
					updateCheckExpired: installationState.updateCheckExpired,
					...(installationState.updateView ? { updateView: installationState.updateView } : {})
				}
			: {
					installationOperation: null,
					updateCheck: null,
					updateCheckExpired: false
				}),
		branchSwitch: installationState.branchSwitch,
		assistantConnected: installationState.assistantConnected,
		assistantNotice: installationState.assistantNotice,
		installationError: installationState.installationError,
		deleteDataPaths: installationState.deleteDataPaths,
		deletionUnavailable: installationState.deletionUnavailable,
		extensionsEnabled: extensionSettings.extensionsEnabled,
		extensionsError: extensionSettings.extensionsError,
		diagnostics: backups.diagnostics,
		installation,
		server,
		loginStartup: await loginStartupStatus(),
		folderSupported: ['darwin', 'win32', 'linux'].includes(process.platform),
		backupHistory: backups.backupHistory,
		backupPage: backups.backupPage,
		backupPages: backups.backupPages,
		backupTotal: backups.backupTotal,
		buildInfo,
		applicationVersion,
		storageCompatibility,
		databasePath,
		filesError: files.filesError,
		fileSummary: files.fileSummary,
		capabilities: localCapabilities,
		fileBackups: files.fileBackups,
		pdfStatus: await pdfReadiness(),
		mcpPath,
		mcpReady: existsSync(mcpPath),
		configuration: config.json,
		configurationToml: config.toml
	};
}
export const actions = {
	navigation: async (event) => {
		if (!sameOrigin(event))
			return fail(403, {
				navigationError: 'Use Saturday’s own page to change navigation settings.'
			});
		try {
			const form = await event.request.formData();
			if (form.get('kind') === 'clear') {
				await clearRecentViews();
				return { navigationMessage: 'Recently viewed cleared.' };
			}
			await setNavigationSettings({
				enabled: form.get('enabled') === '1',
				limit: Number(form.get('limit'))
			});
			return { navigationMessage: 'Navigation settings saved.' };
		} catch (e) {
			return fail(400, {
				navigationError:
					e instanceof ValidationError
						? 'Choose 5, 10, or 20 items per list.'
						: 'Navigation settings could not be saved. Try again.'
			});
		}
	},
	workflow: async (event) => {
		if (!sameOrigin(event))
			return fail(403, { workflowError: 'Use this Saturday browser to save workflow changes.' });
		const values = Object.fromEntries(
			Array.from((await event.request.formData()).entries(), ([key, value]) => [
				key,
				typeof value === 'string' ? value : ''
			])
		);
		const options = { confirm_starting_stage: values.confirm_starting_stage === '1' };
		try {
			switch (values.kind) {
				case 'add':
					await addWorkflowStage({ name: values.name, is_closed: values.is_closed === '1' });
					break;
				case 'rename':
					await renameWorkflowStage(values.stage_id, values.name);
					break;
				case 'closure':
					await setWorkflowStageClosed(values.stage_id, values.is_closed === '1', options);
					break;
				case 'reorder':
					await reorderWorkflowStage(values.stage_id, values.direction, options);
					break;
				case 'archive':
					await archiveWorkflowStage(values.stage_id, options);
					break;
				case 'restore':
					await restoreWorkflowStage(values.stage_id);
					break;
				default:
					throw new ServiceError('Choose an available workflow action.');
			}
			return { workflowSaved: true };
		} catch (error) {
			if (error instanceof ServiceError && error.code === 'starting_stage_confirmation')
				return fail(400, { workflowConfirm: values, workflowValues: values });
			if (error instanceof ValidationError)
				return fail(400, {
					workflowError: 'Check the workflow fields.',
					workflowErrors: error.fieldErrors,
					workflowValues: values
				});
			if (error instanceof ServiceError)
				return fail(400, { workflowError: error.message, workflowValues: values });
			console.error('Workflow setting could not be saved:', error);
			return fail(500, {
				workflowError: 'Workflow could not be saved. Try again.',
				workflowValues: values
			});
		}
	},
	...accessActions,
	...installationActions,
	...extensionActions,
	...backupActions
};
