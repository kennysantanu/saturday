import { localPlatform } from '$lib/server/platform.js';
import { createManualBackup } from '$lib/server/application.js';
import {
	ownedRemovalTargets,
	assistantConnectionNotice,
	CHECK_TTL_MS
} from '$lib/server/installation-operations.js';
import {
	accessCookieName,
	localBrowser,
	readAccessSettings,
	sameOrigin
} from '$lib/server/access-settings.js';
import { reserveUpdateCheck, updateAccess } from '$lib/server/access-auth.js';
import {
	sanitizeLanServer,
	sanitizeLanUpdateActionError,
	sanitizeLanUpdateView
} from '$lib/server/settings-filter.js';
import { validServerSession, networkSummary } from '$lib/server/server-lifecycle.js';
import { getInstallation } from '$lib/server/installation.js';
import { applicationVersion, buildInfo } from '$lib/server/compatibility.js';
import { fail } from '@sveltejs/kit';
import { publicBackupError, BackupError } from '$lib/server/backups.js';
const {
	checkUpdates,
	readUpdateView,
	installedCheck,
	operationStatus,
	inspectLiveSetup,
	queueOperation,
	queueCheckedUpdate,
	retryUpdateStart,
	listBranches,
	branchCompatibility,
	queueBranchSwitch,
	validateSwitchCheckForExport,
	beginSwitchExport,
	readSwitchExport,
	serverSummary,
	controlServer,
	setLoginStartup
} = localPlatform;
export function loadServer(event) {
	const local = localBrowser(event);
	const controlsAvailable = Boolean(process.env.SATURDAY_SERVER_TOKEN) && local;
	let server;
	try {
		const summary = serverSummary();
		if (!local) {
			server = sanitizeLanServer(summary);
		} else {
			server = controlsAvailable
				? { ...summary, controlsAvailable: true }
				: {
						managed: summary.managed,
						status: summary.status,
						controlsAvailable: false,
						error: summary.error
					};
		}
	} catch (e) {
		server = local
			? { managed: false, status: 'unavailable', controlsAvailable: false, error: e.message }
			: { managed: false, status: 'unavailable', controlsAvailable: false };
	}
	return server;
}
async function buildAuthorizedUpdateView(
	event,
	{ installation, server, network, assistantConnection } = {}
) {
	const resolvedInstallation = installation || getInstallation();
	let resolvedServer = server;
	if (!resolvedServer) {
		try {
			resolvedServer = serverSummary();
		} catch {
			resolvedServer = null;
		}
	}
	let resolvedNetwork = network;
	if (!resolvedNetwork) {
		try {
			resolvedNetwork = networkSummary(readAccessSettings(), Number(event?.url?.port || 80));
		} catch {
			resolvedNetwork = null;
		}
	}
	let resolvedAssistant = assistantConnection;
	if (resolvedAssistant === undefined) {
		try {
			resolvedAssistant = await assistantConnectionNotice(resolvedInstallation);
		} catch {
			resolvedAssistant = null;
		}
	}
	let liveSetupActive = false;
	try {
		liveSetupActive = (await inspectLiveSetup(resolvedInstallation)).active;
	} catch {
		liveSetupActive = false;
	}
	return readUpdateView(resolvedInstallation, {
		currentBuild: { ...buildInfo, version: applicationVersion },
		currentGeneration: process.env.SATURDAY_SERVER_GENERATION ?? resolvedServer?.generation ?? null,
		assistantConnection: resolvedAssistant,
		network: resolvedNetwork,
		server: resolvedServer,
		liveSetupActive
	});
}
export async function loadInstallationState(
	installation,
	server,
	{ authorizedLoopback = false, updateScope = null, network = null } = {}
) {
	const scope = updateScope ?? (authorizedLoopback ? 'local' : 'none');
	let installationOperation = null,
		rawCheck = null,
		updateCheck = null,
		updateCheckExpired = false,
		assistantConnected = false,
		assistantNotice = null,
		assistantConnection = null,
		updateView = null,
		installationError = null,
		deleteDataPaths = [],
		deletionUnavailable = null;
	if (scope === 'local' || scope === 'lan') {
		try {
			try {
				const connection = await assistantConnectionNotice(installation);
				assistantConnection = connection;
				if (scope === 'local') {
					assistantConnected = connection.connected;
					assistantNotice = connection.notice;
				}
			} catch {
				// Lease inspection is advisory; the controller still enforces disconnection.
			}
			let liveSetupActive = false;
			try {
				liveSetupActive = (await inspectLiveSetup(installation)).active;
			} catch {
				liveSetupActive = false;
			}
			let resolvedServer = server;
			if (scope === 'lan') {
				try {
					resolvedServer = serverSummary();
				} catch {
					resolvedServer = server;
				}
			}
			const rawView = readUpdateView(installation, {
				currentBuild: { ...buildInfo, version: applicationVersion },
				currentGeneration:
					process.env.SATURDAY_SERVER_GENERATION ?? resolvedServer?.generation ?? null,
				assistantConnection,
				network,
				server: resolvedServer,
				liveSetupActive
			});
			if (scope === 'local') {
				installationOperation = operationStatus();
				rawCheck = installedCheck();
				updateCheck =
					rawCheck && (!rawCheck.purpose || rawCheck.purpose === 'update') ? rawCheck : null;
				updateCheckExpired = Boolean(
					updateCheck?.checked_at && Date.now() - Date.parse(updateCheck.checked_at) > CHECK_TTL_MS
				);
				updateView = rawView;
				deleteDataPaths = ownedRemovalTargets(installation, true);
			} else {
				updateView = rawView;
			}
		} catch (e) {
			if (scope === 'local') deletionUnavailable = e.message;
		}
	}
	let branchSwitch = null;
	if (
		authorizedLoopback &&
		installation.mode === 'managed' &&
		installation.descriptor_path &&
		server.controlsAvailable
	) {
		const currentRef = installation.tracking_ref ?? (installation.release ? null : 'main');
		let review = null;
		let reviewExpired = false;
		if (
			rawCheck?.purpose === 'branch-switch' &&
			!rawCheck.error &&
			rawCheck.installation_id === installation.installation_id
		) {
			reviewExpired = Boolean(
				rawCheck.checked_at && Date.now() - Date.parse(rawCheck.checked_at) > CHECK_TTL_MS
			);
			if (!reviewExpired) review = rawCheck;
		}
		let exportReceipt = null;
		let exportError = null;
		try {
			const candidate = readSwitchExport();
			if (
				candidate &&
				review &&
				candidate.check_id === review.id &&
				candidate.ref === review.target?.ref &&
				candidate.commit === review.target?.commit
			) {
				exportReceipt = candidate;
			}
		} catch (e) {
			exportError = e.message;
		}
		branchSwitch = {
			currentRef,
			branches: null,
			branchesError: null,
			review,
			reviewExpired,
			export: exportReceipt,
			exportError
		};
	}
	return {
		installationOperation,
		updateCheck,
		updateCheckExpired,
		updateView,
		branchSwitch,
		assistantConnected,
		assistantNotice,
		installationError,
		deleteDataPaths,
		deletionUnavailable
	};
}
function installationAuthorized(event) {
	const { request, cookies, url } = event;
	return (
		request.headers.get('origin') === url.origin &&
		localBrowser(event) &&
		validServerSession(cookies.get(accessCookieName('control')))
	);
}
const BRANCH_DOMAIN_CODES = new Set([
	'BRANCH_MODE',
	'BRANCH_REF',
	'BRANCH_LOOKUP',
	'BRANCH_RESPONSE',
	'BRANCH_MISSING',
	'BRANCH_IDENTITY',
	'CANDIDATE_METADATA',
	'STORAGE_UNAVAILABLE',
	'SWITCH_CHECK',
	'BRANCH_CHANGED',
	'SWITCH_CONFIRM',
	'SWITCH_TYPED_CONFIRM',
	'EXPORT_REQUIRED',
	'EXPORT_STATE',
	'CHECK_PURPOSE',
	'OPERATION_BUSY',
	'RESET_OWNERSHIP',
	'RESET_UNSAFE',
	'RESET_FAILED',
	'MCP_CONNECTED',
	'OLD_RUNTIME_CONNECTED',
	'UNMANAGED_WEB_RUNTIME',
	'UNVERIFIED_RUNTIME',
	'DRAIN_TIMEOUT',
	'RETIRE_FAILED',
	'BUSY'
]);
function authorizeBranchAction(event) {
	if (!installationAuthorized(event) || !sameOrigin(event)) {
		return fail(403, { installationError: 'Use this installation’s local browser session.' });
	}
	if (getInstallation().mode !== 'managed') {
		return fail(409, {
			installationError: 'Branch switching is only available for managed installations.',
			installationCode: 'BRANCH_MODE'
		});
	}
	return null;
}
function branchActionError(e) {
	if (e?.code && BRANCH_DOMAIN_CODES.has(e.code)) {
		return fail(409, { installationError: e.message, installationCode: e.code });
	}
	if (
		e?.message &&
		/Repair the interrupted publication|update check is already running|Run setup before managing installation/i.test(
			e.message
		)
	) {
		return fail(409, { installationError: e.message, installationCode: e.code || 'CONFLICT' });
	}
	console.error('Branch switching action failed:', e);
	return fail(500, { installationError: 'Branch switching could not be completed. Try again.' });
}
export const installationActions = {
	checkUpdates: async (event) => {
		const access = updateAccess(event, { write: true });
		if (!access.allowed) {
			return fail(access.status, {
				...(access.authRequired ? { auth_required: true } : {}),
				installationError: access.authRequired
					? 'Session expired — sign in, then retry.'
					: 'Use this installation’s local browser session or signed-in LAN access.'
			});
		}
		let releaseSlot;
		try {
			releaseSlot = reserveUpdateCheck(event.getClientAddress(), { scope: access.scope });
		} catch (e) {
			let updateView = null;
			try {
				const view = await buildAuthorizedUpdateView(event);
				updateView = access.scope === 'lan' ? sanitizeLanUpdateView(view) : view;
			} catch {
				// Keep action error even if state cannot be read.
			}
			return fail(e.status ?? 429, {
				installationError: access.scope === 'lan' ? sanitizeLanUpdateActionError(e) : e.message,
				...(updateView ? { updateView } : {})
			});
		}
		try {
			await checkUpdates();
			const view = await buildAuthorizedUpdateView(event);
			return {
				updatesChecked: true,
				updateView: access.scope === 'lan' ? sanitizeLanUpdateView(view) : view
			};
		} catch (e) {
			let updateView = null;
			try {
				const view = await buildAuthorizedUpdateView(event);
				updateView = access.scope === 'lan' ? sanitizeLanUpdateView(view) : view;
			} catch {
				// Keep action error even if state cannot be read.
			}
			return fail(409, {
				installationError: access.scope === 'lan' ? sanitizeLanUpdateActionError(e) : e.message,
				...(access.scope === 'local' ? { installationCode: e.code } : {}),
				...(updateView ? { updateView } : {})
			});
		} finally {
			releaseSlot();
		}
	},
	startUpdate: async (event) => {
		const access = updateAccess(event, { write: true });
		if (!access.allowed) {
			return fail(access.status, {
				...(access.authRequired ? { auth_required: true } : {}),
				installationError: access.authRequired
					? 'Session expired — sign in, then retry.'
					: 'Use this installation’s local browser session or signed-in LAN access.'
			});
		}
		try {
			const values = await event.request.formData();
			const rawCheckId = values.get('check_id');
			const checkId = typeof rawCheckId === 'string' ? rawCheckId : '';
			const confirm = values.get('confirm') === 'true';
			if (access.scope === 'lan') {
				const keys = [...values.keys()];
				if (keys.some((key) => key !== 'check_id' && key !== 'confirm')) {
					return fail(400, {
						installationError: 'Invalid update request.'
					});
				}
				const expectedServerGeneration = process.env.SATURDAY_SERVER_GENERATION || '';
				await queueCheckedUpdate(
					{
						checkId,
						confirm,
						waitForDisconnect: true
					},
					{
						expectedServerGeneration,
						initiatedBy: 'lan'
					}
				);
				const view = await buildAuthorizedUpdateView(event);
				return {
					updateView: sanitizeLanUpdateView(view)
				};
			}
			const rawGeneration = values.get('server_generation');
			const expectedServerGeneration =
				typeof rawGeneration === 'string' && rawGeneration
					? rawGeneration
					: process.env.SATURDAY_SERVER_GENERATION || undefined;
			const waitForDisconnect = values.has('wait_for_disconnect')
				? values.get('wait_for_disconnect') === 'true'
				: true;
			const result = await queueCheckedUpdate(
				{
					checkId,
					confirm,
					waitForDisconnect
				},
				{ expectedServerGeneration, initiatedBy: 'local' }
			);
			return {
				installationOperation: result,
				updateView: await buildAuthorizedUpdateView(event)
			};
		} catch (e) {
			let updateView = null;
			try {
				const view = await buildAuthorizedUpdateView(event);
				updateView = access.scope === 'lan' ? sanitizeLanUpdateView(view) : view;
			} catch {
				// Keep action error even if state cannot be read.
			}
			return fail(409, {
				installationError: access.scope === 'lan' ? sanitizeLanUpdateActionError(e) : e.message,
				...(access.scope === 'local' ? { installationCode: e.code } : {}),
				...(updateView ? { updateView } : {})
			});
		}
	},
	retryUpdateStart: async (event) => {
		if (!installationAuthorized(event))
			return fail(403, { installationError: 'Use this installation’s local browser session.' });
		try {
			const values = await event.request.formData();
			const rawOperationId = values.get('operation_id');
			const operationId =
				typeof rawOperationId === 'string' && rawOperationId ? rawOperationId : undefined;
			const result = await retryUpdateStart({ operationId });
			return {
				installationOperation: result,
				updateView: await buildAuthorizedUpdateView(event)
			};
		} catch (e) {
			let updateView = null;
			try {
				updateView = await buildAuthorizedUpdateView(event);
			} catch {
				// Keep action error even if state cannot be read.
			}
			return fail(409, {
				installationError: e.message,
				installationCode: e.code,
				...(updateView ? { updateView } : {})
			});
		}
	},
	branches: async (event) => {
		const denied = authorizeBranchAction(event);
		if (denied) return denied;
		try {
			const branches = await listBranches();
			return { branches };
		} catch (e) {
			return branchActionError(e);
		}
	},
	branchCompatibility: async (event) => {
		const denied = authorizeBranchAction(event);
		if (denied) return denied;
		try {
			const values = await event.request.formData();
			const rawRef = values.get('ref');
			const ref = typeof rawRef === 'string' ? rawRef : '';
			const branchReview = await branchCompatibility({ ref });
			return { branchReview, switchExport: null };
		} catch (e) {
			return branchActionError(e);
		}
	},
	backupForSwitch: async (event) => {
		const denied = authorizeBranchAction(event);
		if (denied) return denied;
		let check_id;
		try {
			const values = await event.request.formData();
			const rawCheckId = values.get('check_id');
			check_id = typeof rawCheckId === 'string' ? rawCheckId : '';
			await validateSwitchCheckForExport(check_id);
		} catch (e) {
			return branchActionError(e);
		}
		let backup;
		try {
			backup = await createManualBackup({ contents: 'all' });
		} catch (error) {
			const detail =
				error.code && !(error instanceof BackupError)
					? { code: error.code, message: error.message }
					: publicBackupError(error);
			return fail(detail.code === 'backup_too_large' ? 413 : 400, {
				installationError: detail.message,
				installationCode: detail.code
			});
		}
		try {
			const switchExport = await beginSwitchExport({
				check_id,
				backup_id: backup.database_backup_id
			});
			return {
				switchExport,
				downloadUrl: `/settings/backups/${backup.database_backup_id}?contents=all&switch_export=${switchExport.id}`
			};
		} catch (e) {
			return branchActionError(e);
		}
	},
	switchExportStatus: async (event) => {
		const denied = authorizeBranchAction(event);
		if (denied) return denied;
		try {
			const values = await event.request.formData();
			const rawExportId = values.get('export_id');
			const export_id = typeof rawExportId === 'string' ? rawExportId : '';
			const receipt = readSwitchExport();
			return { switchExport: receipt && receipt.id === export_id ? receipt : null };
		} catch (e) {
			return branchActionError(e);
		}
	},
	switchBranch: async (event) => {
		const denied = authorizeBranchAction(event);
		if (denied) return denied;
		try {
			const values = await event.request.formData();
			const str = (key) => {
				const v = values.get(key);
				return typeof v === 'string' ? v : '';
			};
			const rawDownloadSha256 = values.get('download_sha256');
			const rawDownloadBytes = values.get('download_bytes');
			const rawExportProof = values.get('export_proof');
			const result = await queueBranchSwitch({
				ref: str('ref'),
				commit: str('commit'),
				check_id: str('check_id'),
				export_id: str('export_id'),
				backup_id: str('backup_id'),
				...(rawDownloadSha256 !== null
					? { download_sha256: typeof rawDownloadSha256 === 'string' ? rawDownloadSha256 : '' }
					: {}),
				...(rawDownloadBytes !== null
					? { download_bytes: typeof rawDownloadBytes === 'string' ? rawDownloadBytes : '' }
					: {}),
				...(rawExportProof !== null
					? { export_proof: typeof rawExportProof === 'string' ? rawExportProof : '' }
					: {}),
				confirm: values.get('confirm') === 'true',
				confirmation: str('confirmation')
			});
			return { installationOperation: result };
		} catch (e) {
			return branchActionError(e);
		}
	},
	installationOperation: async (event) => {
		if (!installationAuthorized(event))
			return fail(403, { installationError: 'Use this installation’s local browser session.' });
		try {
			const values = await event.request.formData(),
				operation = String(values.get('operation')),
				deleteData = values.get('delete_data') === 'on';
			if (deleteData && values.get('confirmation') !== 'DELETE DATA')
				throw new Error('Type DELETE DATA to confirm permanent deletion.');
			const rawGeneration = values.get('server_generation');
			const expectedServerGeneration =
				typeof rawGeneration === 'string' && rawGeneration ? rawGeneration : undefined;
			const result = await queueOperation(operation, {
				check_id: String(values.get('check_id') || ''),
				confirm: values.get('confirm') === 'true',
				delete_data: deleteData,
				retry_pdf: operation === 'repair',
				// Settings updates wait for the assistant to disconnect after staging.
				wait_for_disconnect: values.get('wait_for_disconnect') === 'true',
				expectedServerGeneration
			});
			return {
				installationOperation: result,
				updateView: await buildAuthorizedUpdateView(event)
			};
		} catch (e) {
			let updateView = null;
			try {
				updateView = await buildAuthorizedUpdateView(event);
			} catch {
				// Keep action error even if state cannot be read.
			}
			return fail(409, {
				installationError: e.message,
				installationCode: e.code,
				...(updateView ? { updateView } : {})
			});
		}
	},
	loginStartup: async (event) => {
		const { request } = event;
		if (!installationAuthorized(event))
			return fail(403, {
				loginError: 'Startup controls require this installation’s local browser session.'
			});
		try {
			const values = await request.formData();
			const result = await setLoginStartup(values.get('enabled') === 'on');
			if (!result.available) throw new Error(result.error);
			return { loginSaved: true };
		} catch (e) {
			return fail(409, { loginError: e.message });
		}
	},
	serverControl: async (event) => {
		const { request, setHeaders } = event;
		if (!installationAuthorized(event))
			return fail(403, {
				serverError: 'Server controls require this installation’s local browser session.'
			});
		try {
			const values = await request.formData();
			const operation = String(values.get('operation'));
			if (operation === 'stop' && values.get('confirm') !== 'true')
				throw new Error('Confirm stopping the UI server.');
			const result = await controlServer(operation, { defer: true });
			setHeaders({ 'x-saturday-server-operation': result.generation });
			return { serverOperation: result };
		} catch (e) {
			return fail(409, { serverError: e.message });
		}
	},
	openFolder: async (event) => {
		if (!localBrowser(event) || !sameOrigin(event))
			return fail(403, { storageError: 'Open folders from this computer’s local browser.' });
		try {
			await localPlatform.openDataFolder();
			return { folderOpened: true };
		} catch (e) {
			return fail(400, { storageError: e.message });
		}
	}
};
