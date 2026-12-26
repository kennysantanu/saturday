// Explicit non-local allowlists for Settings SSR, SvelteKit data, action responses and scoped update views.
import { capabilityNames } from '../application/capabilities.js';

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHORT_SHA_RE = /^[a-f0-9]{7,12}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,180}$/;
const SAFE_BACKUP_KIND_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SAFE_PHONE_URL_RE = /^http:\/\/\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,64}$/;
const SAFE_VERSION_RE = /^[0-9A-Za-z.+-]{1,64}$/;

const ALLOWED_SERVER_STATUSES = new Set([
	'starting',
	'running',
	'restarting',
	'stopping',
	'stopped',
	'failed',
	'unavailable'
]);

const ALLOWED_UPDATE_STATES = new Set([
	'idle',
	'checking',
	'available',
	'up_to_date',
	'blocked',
	'updating',
	'restarting',
	'ready',
	'failed',
	'restart_failed',
	'recovery_required'
]);

const ALLOWED_ACTIVE_PHASES = new Set([
	'queued',
	'staging',
	'waiting_for_disconnect',
	'backing_up',
	'publishing',
	'migrating',
	'restarting',
	'removing'
]);

const ALLOWED_OPERATION_STATUSES = new Set([
	...ALLOWED_ACTIVE_PHASES,
	'complete',
	'failed',
	'interrupted',
	'restart_failed',
	'recovery_required'
]);

const ALLOWED_OUTCOMES = new Set([
	'available',
	'same_version_ahead',
	'up_to_date',
	'unknown',
	'installed_ahead',
	'diverged',
	'held_release'
]);

const ALLOWED_BLOCKED_REASONS = new Set([
	'unknown_commit',
	'installed_ahead',
	'diverged',
	'held_release',
	'check_expired',
	'check_superseded',
	'local_dirty',
	'strict_port_unsupported',
	'launcher_unsupported',
	'lan_restart_required',
	'web_unmanaged',
	'assistant_old_runtime',
	'assistant_unverified'
]);

const HOST_ONLY_CAPABILITIES = new Set([
	'host.files',
	'host.controls',
	'host.installation',
	'assistant.stdio'
]);

const RECORD_COUNT_KEYS = [
	'job_count',
	'update_count',
	'network_count',
	'network_link_count',
	'network_update_count',
	'reminder_count',
	'job_tag_count',
	'network_tag_count',
	'job_tag_assignment_count',
	'network_tag_assignment_count'
];

function safeIsoString(value) {
	if (typeof value !== 'string' || !value || value.length > 64) return null;
	return Number.isFinite(Date.parse(value)) ? value : null;
}

function safeGithubUrl(value) {
	if (typeof value !== 'string' || value.length > 512) return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && url.hostname === 'github.com' ? url.toString() : null;
	} catch {
		return null;
	}
}

function safeShortCommit(value) {
	return typeof value === 'string' && SHORT_SHA_RE.test(value) ? value : null;
}

function safeRef(value) {
	return typeof value === 'string' && SAFE_REF_RE.test(value) && !value.includes('..')
		? value
		: null;
}

function safeVersion(value) {
	return typeof value === 'string' && SAFE_VERSION_RE.test(value) ? value : null;
}

function formatSafeDisplay({ version, release, ref, shortCommit } = {}) {
	const ver = safeVersion(release) || safeVersion(version);
	const cleanRef = safeRef(ref);
	const short = safeShortCommit(shortCommit);
	if (ver && cleanRef && short) return `${ver} (${cleanRef}@${short})`;
	if (ver && short) return `${ver} (${short})`;
	if (ver) return ver;
	if (cleanRef && short) return `${cleanRef}@${short}`;
	if (short) return short;
	return 'unknown';
}

function safeFilename(value) {
	if (typeof value === 'string' && SAFE_FILENAME_RE.test(value) && !value.includes('..'))
		return value;
	return 'saturday-backup';
}

function safeBackupKind(value) {
	return typeof value === 'string' && SAFE_BACKUP_KIND_RE.test(value) ? value : 'manual';
}

function safeRecordCounts(counts) {
	const result = {};
	for (const key of RECORD_COUNT_KEYS) {
		const value = counts?.[key];
		result[key] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
	}
	return result;
}

function safeDesignations(value) {
	if (!value || typeof value !== 'object') return {};
	const out = {};
	for (const [key, item] of Object.entries(value)) {
		if (typeof key !== 'string' || !/^[a-z0-9_]{1,40}$/.test(key)) continue;
		if (typeof item === 'string' && SAFE_FILENAME_RE.test(item)) out[key] = item;
		else if (item === null) out[key] = null;
	}
	return out;
}

export function sanitizeLanAccess(access) {
	return {
		password_enabled: Boolean(access?.password_enabled),
		authenticated: Boolean(access?.authenticated),
		idle_timeout_seconds:
			access?.idle_timeout_seconds === null
				? null
				: Number.isSafeInteger(access?.idle_timeout_seconds)
					? access.idle_timeout_seconds
					: 3600,
		local: false
	};
}

export function sanitizeLanNetwork(network) {
	return {
		saved_allow_lan: Boolean(network?.saved_allow_lan),
		effective_allow_lan:
			typeof network?.effective_allow_lan === 'boolean' ? network.effective_allow_lan : null,
		restart_required: Boolean(network?.restart_required),
		phone_addresses: Array.isArray(network?.phone_addresses)
			? network.phone_addresses
					.filter(
						(entry) => entry && typeof entry.url === 'string' && SAFE_PHONE_URL_RE.test(entry.url)
					)
					.map((entry) => ({
						interface:
							typeof entry.interface === 'string' && /^[A-Za-z0-9._ -]{1,64}$/.test(entry.interface)
								? entry.interface
								: 'network',
						url: entry.url,
						virtual: Boolean(entry.virtual)
					}))
			: []
	};
}

export function sanitizeLanServer(server) {
	return {
		managed: Boolean(server?.managed),
		status: ALLOWED_SERVER_STATUSES.has(server?.status) ? server.status : 'unavailable',
		controlsAvailable: false
	};
}

export function sanitizeLanLoginStartup(loginStartup) {
	return {
		available: false,
		enabled: Boolean(loginStartup?.enabled)
	};
}

export function sanitizeLanCapabilities(capabilities) {
	return Object.fromEntries(
		capabilityNames.map((name) => [
			name,
			HOST_ONLY_CAPABILITIES.has(name) ? false : Boolean(capabilities?.[name])
		])
	);
}

export function sanitizeLanDiagnostics(diagnostics) {
	if (!diagnostics || typeof diagnostics !== 'object') return null;
	return {
		databaseVersion: Number.isSafeInteger(diagnostics.databaseVersion)
			? diagnostics.databaseVersion
			: null,
		databaseFormat:
			typeof diagnostics.databaseFormat === 'string' ? diagnostics.databaseFormat : null,
		manifestVersion: Number.isSafeInteger(diagnostics.manifestVersion)
			? diagnostics.manifestVersion
			: null,
		manifestFormat:
			typeof diagnostics.manifestFormat === 'string' ? diagnostics.manifestFormat : null
	};
}

export function sanitizeLanFileSummary(fileSummary) {
	if (!fileSummary || typeof fileSummary !== 'object') return null;
	return {
		count:
			Number.isSafeInteger(fileSummary.count) && fileSummary.count >= 0 ? fileSummary.count : 0,
		bytes:
			Number.isSafeInteger(fileSummary.bytes) && fileSummary.bytes >= 0 ? fileSummary.bytes : 0,
		dataset_matches_database: Boolean(fileSummary.dataset_matches_database),
		unmatched: Array.isArray(fileSummary.unmatched)
			? fileSummary.unmatched.filter((id) => typeof id === 'string' && /^[1-9]\d*$/.test(id))
			: []
	};
}

export function sanitizeLanFileBackups(fileBackups) {
	if (!Array.isArray(fileBackups)) return [];
	return fileBackups
		.filter((b) => b && typeof b.backup_id === 'string' && UUID_RE.test(b.backup_id))
		.map((b) => ({
			backup_id: b.backup_id,
			kind: safeBackupKind(b.kind),
			created_at: safeIsoString(b.created_at) ?? '',
			file_count: Number.isSafeInteger(b.file_count) && b.file_count >= 0 ? b.file_count : 0,
			bytes: Number.isSafeInteger(b.bytes) && b.bytes >= 0 ? b.bytes : 0
		}));
}

export function sanitizeLanBackupHistory(backupHistory) {
	if (!Array.isArray(backupHistory)) return [];
	return backupHistory
		.filter((b) => b && typeof b.backup_id === 'string' && UUID_RE.test(b.backup_id))
		.map((b) => {
			const contents = ['all', 'database', 'files'].includes(b.contents) ? b.contents : 'database';
			return {
				backup_id: b.backup_id,
				kind: safeBackupKind(b.kind),
				created_at: safeIsoString(b.created_at) ?? '',
				status: b.status === 'partial' ? 'partial' : 'complete',
				contents,
				bytes: Number.isSafeInteger(b.bytes) && b.bytes >= 0 ? b.bytes : 0,
				filename: safeFilename(b.filename),
				...(contents === 'files'
					? {
							file_count: Number.isSafeInteger(b.file_count) && b.file_count >= 0 ? b.file_count : 0
						}
					: {
							job_count: Number.isSafeInteger(b.job_count) && b.job_count >= 0 ? b.job_count : 0
						}),
				files: b.files
					? {
							file_count:
								Number.isSafeInteger(b.files.file_count) && b.files.file_count >= 0
									? b.files.file_count
									: 0,
							bytes: Number.isSafeInteger(b.files.bytes) && b.files.bytes >= 0 ? b.files.bytes : 0
						}
					: null
			};
		});
}

export function sanitizeLanPdfStatus(pdfStatus) {
	if (!pdfStatus || typeof pdfStatus !== 'object') return null;
	const ready = Boolean(pdfStatus.ready);
	return {
		ready,
		message: ready
			? 'PDF renderer is installed.'
			: 'PDF renderer is not installed on the server computer.'
	};
}

export function sanitizeLanRestorePreview(preview) {
	if (!preview || typeof preview !== 'object') return null;
	const mismatch = preview.files_match_incoming === false && preview.file_dataset_id !== null;
	return {
		restore_id:
			typeof preview.restore_id === 'string' && UUID_RE.test(preview.restore_id)
				? preview.restore_id
				: '',
		expires_at: safeIsoString(preview.expires_at) ?? '',
		current: safeRecordCounts(preview.current),
		incoming: safeRecordCounts(preview.incoming),
		unmatched_job_folders: Array.isArray(preview.unmatched_job_folders)
			? preview.unmatched_job_folders.filter(
					(id) => typeof id === 'string' && /^[1-9]\d*$/.test(id)
				)
			: [],
		warning:
			'Restoring replaces all current jobs, people, relationships, tags, reminders and history. A complete recovery backup will be created first.' +
			(mismatch
				? ' Current job files belong to another dataset and will be blocked until matching files are restored. Matching folder numbers do not establish ownership.'
				: '')
	};
}

export function sanitizeLanFilePreview(preview) {
	if (!preview || typeof preview !== 'object') return null;
	const baseWarning =
		preview.mode === 'add'
			? 'Add missing files; existing files are preserved. Conflicts block restore.'
			: 'Replace the entire file collection. A complete recovery backup is created first.';
	const mismatch = preview.files_match_database === false;
	return {
		restore_id:
			typeof preview.restore_id === 'string' && UUID_RE.test(preview.restore_id)
				? preview.restore_id
				: '',
		expires_at: safeIsoString(preview.expires_at) ?? '',
		current_count: Number.isSafeInteger(preview.current_count) ? preview.current_count : 0,
		incoming_count: Number.isSafeInteger(preview.incoming_count) ? preview.incoming_count : 0,
		result_count: Number.isSafeInteger(preview.result_count) ? preview.result_count : 0,
		removed: Number.isSafeInteger(preview.removed) ? preview.removed : 0,
		designations_before: safeDesignations(preview.designations_before),
		designations_after: safeDesignations(preview.designations_after),
		warning: mismatch
			? `${baseWarning} Job files will be unavailable until a database from the same dataset is restored. User documents remain accessible.`
			: baseWarning
	};
}

export function sanitizeLanFilePairPreview(preview) {
	if (!preview || typeof preview !== 'object') return null;
	return {
		restore_id:
			typeof preview.restore_id === 'string' && UUID_RE.test(preview.restore_id)
				? preview.restore_id
				: '',
		expires_at: safeIsoString(preview.expires_at) ?? '',
		database: {
			current: safeRecordCounts(preview.database?.current),
			incoming: safeRecordCounts(preview.database?.incoming),
			warning: 'Replacing the database keeps a complete recovery backup.'
		},
		files: {
			current_count: Number.isSafeInteger(preview.files?.current_count)
				? preview.files.current_count
				: 0,
			result_count: Number.isSafeInteger(preview.files?.result_count)
				? preview.files.result_count
				: 0,
			removed: Number.isSafeInteger(preview.files?.removed) ? preview.files.removed : 0,
			warning: 'Replace the entire file collection. A complete recovery backup is created first.'
		}
	};
}

function sanitizeLanOperationStep(operation) {
	if (!operation || typeof operation !== 'object') return null;
	const status = operation.status;
	const drain = operation.drain;
	switch (status) {
		case 'queued':
			return operation.operation === 'repair'
				? 'Preparing repair'
				: operation.operation === 'uninstall'
					? 'Preparing uninstall'
					: 'Preparing update';
		case 'staging':
			return operation.operation === 'repair'
				? 'Preparing repair candidate'
				: 'Downloading and building the checked candidate';
		case 'waiting_for_disconnect':
			if (drain?.phase === 'stopping_web') return 'Stopping Saturday web server before backup';
			if (drain?.phase === 'retiring') return 'Disconnecting connected assistants before backup';
			if (drain?.phase === 'draining' && Number.isSafeInteger(drain.total) && drain.total > 0) {
				const quiet = Number.isSafeInteger(drain.quiet) ? Math.max(0, drain.quiet) : 0;
				return `Waiting for active work and connected assistants to finish (${quiet}/${drain.total} quiet)`;
			}
			return 'Waiting for active work to finish';
		case 'backing_up':
			return 'Capturing verified database, files and extension recovery';
		case 'publishing':
			return 'Publishing verified code with retained previous build';
		case 'migrating':
			return 'Verifying storage and migrations';
		case 'restarting':
			return 'Restarting and verifying Saturday';
		case 'removing':
			return 'Removing owned application and integrations';
		case 'complete':
			return operation.operation === 'repair'
				? 'Repair complete'
				: operation.operation === 'uninstall'
					? 'Saturday uninstalled'
					: 'Update ready';
		case 'restart_failed':
			return 'Restart verification failed';
		case 'recovery_required':
			return 'Repair needed on the server computer';
		case 'interrupted':
			return 'Operation interrupted';
		case 'failed':
			return 'Operation failed';
		default:
			return null;
	}
}

export function sanitizeLanUpdateView(view) {
	if (!view || typeof view !== 'object') return null;
	const state = ALLOWED_UPDATE_STATES.has(view.state) ? view.state : 'idle';
	const phase = ALLOWED_ACTIVE_PHASES.has(view.phase) ? view.phase : null;
	const outcome = ALLOWED_OUTCOMES.has(view.outcome) ? view.outcome : null;
	const blockedReason = ALLOWED_BLOCKED_REASONS.has(view.blockedReason) ? view.blockedReason : null;

	const installed = {
		version: safeVersion(view.installed?.version),
		release: safeVersion(view.installed?.release),
		trackingRef: safeRef(view.installed?.trackingRef),
		shortCommit: safeShortCommit(view.installed?.shortCommit),
		display: formatSafeDisplay({
			version: view.installed?.version,
			release: view.installed?.release,
			shortCommit: view.installed?.shortCommit
		})
	};

	const target = view.target
		? {
				kind: ['release', 'development'].includes(view.target.kind) ? view.target.kind : null,
				version: safeVersion(view.target.version),
				release: safeVersion(view.target.release),
				ref: safeRef(view.target.ref),
				shortCommit: safeShortCommit(view.target.shortCommit),
				url: safeGithubUrl(view.target.url),
				compareUrl: safeGithubUrl(view.target.compareUrl),
				notes: typeof view.target.notes === 'string' ? view.target.notes.slice(0, 8000) : '',
				direction: ['ahead', 'behind', 'diverged', 'same'].includes(view.target.direction)
					? view.target.direction
					: null,
				heldBack: view.target.heldBack
					? 'This installation is kept on its current build until a newer compatible release is published.'
					: null,
				available: typeof view.target.available === 'boolean' ? view.target.available : null,
				display: formatSafeDisplay({
					version: view.target.version,
					release: view.target.release,
					ref: view.target.kind === 'development' ? view.target.ref : null,
					shortCommit: view.target.shortCommit
				})
			}
		: null;

	const actionableCheckId =
		state === 'available' &&
		typeof (view.action?.checkId ?? view.check?.id) === 'string' &&
		UUID_RE.test(view.action?.checkId ?? view.check?.id)
			? (view.action?.checkId ?? view.check?.id)
			: null;

	const check = view.check
		? {
				...(actionableCheckId ? { id: actionableCheckId } : {}),
				checkedAt: safeIsoString(view.check.checkedAt),
				expired: Boolean(view.check.expired),
				localUnknown: Boolean(view.check.localUnknown)
			}
		: null;

	const rawOp = view.operation;
	const opStatus = ALLOWED_OPERATION_STATUSES.has(rawOp?.status) ? rawOp.status : null;
	const opKind = ['update', 'repair', 'uninstall'].includes(rawOp?.operation)
		? rawOp.operation
		: 'update';
	const opStep = sanitizeLanOperationStep(rawOp);
	const operation =
		rawOp && typeof rawOp.id === 'string' && UUID_RE.test(rawOp.id) && opStatus
			? {
					id: rawOp.id,
					revision:
						Number.isSafeInteger(rawOp.revision) && rawOp.revision >= 1 ? rawOp.revision : 1,
					operation: opKind,
					status: opStatus,
					step: opStep,
					startedAt: safeIsoString(rawOp.startedAt),
					completedAt: safeIsoString(rawOp.completedAt)
				}
			: null;

	const trackedRef = target?.ref || installed.trackingRef || 'main';
	let tone = view.tone === 'error' ? 'error' : 'info';
	let title = 'Not checked yet';
	let reason = 'Check manually to see whether a newer compatible build is available.';
	let step = null;
	let action = { kind: 'check', label: 'Check for updates' };
	let assistantWarning = null;

	if (state === 'recovery_required') {
		tone = 'error';
		if (view.liveSetupActive) {
			title = 'Repair waiting for storage setup';
			reason =
				'Storage setup is still running on the server computer. Wait for it to finish, then check status again or use an already configured host-admin connection for Repair.';
			action = { kind: 'refresh', label: 'Check status again' };
		} else {
			title = 'Repair needed';
			reason =
				'The operation stopped partway and needs host Repair. Use an already configured host-admin connection on the server computer to check status or run Repair; your data is preserved.';
			action = { kind: 'none' };
		}
	} else if (state === 'restart_failed') {
		tone = 'error';
		title = 'Restart failed';
		reason = `Saturday installed ${target?.display || installed.display}, but could not verify its restart on the original address. Use an already configured host-admin connection on the server computer for status, Retry start or Repair.`;
		action = { kind: 'none' };
	} else if (state === 'updating' || state === 'restarting') {
		tone = 'info';
		title =
			state === 'restarting'
				? 'Restarting and verifying Saturday'
				: opKind === 'repair'
					? 'Repairing installation'
					: opKind === 'uninstall'
						? 'Uninstalling Saturday'
						: 'Updating Saturday';
		step = opStep || title;
		reason = step;
		action = { kind: 'none' };
	} else if (state === 'checking') {
		tone = 'info';
		title = 'Checking for updates';
		reason = 'Checking GitHub for a verified, compatible Saturday build.';
		action = { kind: 'none' };
	} else if (state === 'ready') {
		tone = 'info';
		if (opKind === 'uninstall') {
			title = 'Saturday uninstalled';
			reason = 'Saturday was uninstalled on the server computer.';
			action = { kind: 'none' };
		} else {
			title = opKind === 'repair' ? 'Repair complete' : 'Update ready';
			reason = `Saturday is ready on ${installed.display}. If your assistant did not reconnect automatically, reconnect it on the server computer.`;
			action = { kind: 'check', label: 'Check for updates' };
		}
	} else if (state === 'failed') {
		tone = 'error';
		action = { kind: 'check', label: 'Check again' };
		const code = rawOp?.errorCode;
		if (code === 'DRAIN_TIMEOUT') {
			title = 'Active work did not finish in time';
			reason =
				'Active work or a connected assistant did not finish within the drain window. Your installed build and data are unchanged. Wait for work to finish, then check again.';
		} else if (code === 'OLD_RUNTIME_CONNECTED') {
			title = 'Older assistant runtime connected';
			reason =
				'An older assistant runtime is connected on the server computer without cooperative update support. Disconnect it on the server computer, then check again.';
		} else if (code === 'UNMANAGED_WEB_RUNTIME') {
			title = 'Unmanaged Saturday server running';
			reason =
				'Another Saturday server process is running on the server computer. Stop it on the server computer, then check again.';
		} else if (code === 'UNVERIFIED_RUNTIME') {
			title = 'Assistant connection unverified';
			reason =
				'Could not verify connected runtimes on the server computer. Inspect status on the server computer, then check again.';
		} else if (code === 'RETIRE_FAILED') {
			title = 'Assistant disconnect incomplete';
			reason =
				'Connected assistant runtimes did not finish disconnecting in time. Saturday was not changed; some assistant connectors may need reconnecting on the server computer.';
		} else if (code === 'LAN_ACCESS_REVOKED' || code === 'LAN_RESTART_REQUIRED') {
			title = 'LAN access changed before update';
			reason =
				'Saved access settings changed before updating. Review access settings on the server computer, then check again.';
		} else if (code === 'SERVER_GENERATION_MISMATCH') {
			title = 'Saturday restarted before update';
			reason = 'Saturday restarted while preparing the update. Refresh Settings and check again.';
		} else if (code === 'MCP_CONNECTED') {
			title = 'Assistant still connected';
			reason =
				'An assistant is connected on the server computer. Disconnect it on the server computer, then check again.';
		} else if (view.title === 'Update interrupted before changes') {
			title = 'Update interrupted before changes';
			reason =
				'The update stopped before changing Saturday. Your installed build and data are unchanged.';
		} else if (view.title === 'Update check failed') {
			title = 'Update check failed';
			reason =
				'Saturday could not check GitHub for updates. Check connectivity on the server computer and try again.';
		} else {
			title = 'Update failed';
			reason =
				'The update could not be completed. Use an already configured host-admin connection on the server computer for details, or check again.';
		}
	} else if (state === 'blocked') {
		tone = [
			'strict_port_unsupported',
			'launcher_unsupported',
			'web_unmanaged',
			'assistant_old_runtime',
			'assistant_unverified'
		].includes(blockedReason || '')
			? 'error'
			: 'info';
		action = { kind: 'check', label: 'Check again' };
		switch (blockedReason) {
			case 'unknown_commit':
				title = `Cannot compare this build with ${trackedRef}`;
				reason =
					'Saturday cannot compare this build with the tracked branch. Use the server computer for branch changes or repair.';
				action = { kind: 'check', label: 'Check for updates' };
				break;
			case 'installed_ahead':
				title = `This build is ahead of ${trackedRef}`;
				reason = `This installation is ahead of ${trackedRef} and is not updated automatically. Use the server computer for branch changes.`;
				action = { kind: 'check', label: 'Check for updates' };
				break;
			case 'diverged':
				title = `This build has diverged from ${trackedRef}`;
				reason = `This installation has diverged from ${trackedRef} and is not updated automatically. Use the server computer for branch changes.`;
				action = { kind: 'check', label: 'Check for updates' };
				break;
			case 'held_release':
				title = 'Staying on this build';
				reason =
					'This installation is kept on its current build until a newer compatible release is published.';
				action = { kind: 'check', label: 'Check for updates' };
				break;
			case 'check_expired':
				title = 'Check expired';
				reason = 'This check is more than 15 minutes old. Check again before updating.';
				break;
			case 'check_superseded':
				title = 'Check superseded';
				reason = 'This installation changed after the last check. Check again before updating.';
				break;
			case 'local_dirty':
				title = 'Local changes retained';
				reason = 'Local source changes on the server computer block updating.';
				break;
			case 'strict_port_unsupported':
				title = 'Update incompatible';
				reason =
					'This candidate does not support strict-port update restarts. Keep the current build or check again.';
				break;
			case 'launcher_unsupported':
				title = 'Update incompatible';
				reason =
					'This candidate does not support the installed managed MCP launcher contract. Keep the current build or check again.';
				break;
			case 'lan_restart_required':
				title = 'Restart required before updating';
				reason =
					'Saved LAN access differs from the running server. Restart Saturday from the server computer before updating.';
				action = { kind: 'none' };
				break;
			case 'web_unmanaged':
				title = 'Unmanaged Saturday server running';
				reason =
					'Another Saturday server is running on the server computer. Stop it on the server computer before updating.';
				break;
			case 'assistant_old_runtime':
				title = 'Older assistant runtime connected';
				reason =
					'An older assistant runtime is connected on the server computer without cooperative update support. Disconnect it on the server computer, then check again.';
				break;
			case 'assistant_unverified':
				title = 'Assistant connection unverified';
				reason =
					'Could not verify connected runtimes on the server computer. Resolve it on the server computer before updating.';
				break;
			default:
				title = 'Update blocked';
				reason = 'This installation cannot update right now. Check status on the server computer.';
				break;
		}
	} else if (state === 'up_to_date') {
		tone = 'info';
		title =
			target?.kind === 'development' ? `You’re up to date on ${trackedRef}` : 'You’re up to date';
		reason = `Installed build ${installed.display} matches the latest checked build.`;
		action = { kind: 'check', label: 'Check for updates' };
	} else if (state === 'available') {
		tone = 'info';
		const equalVersionAhead = outcome === 'same_version_ahead';
		title =
			target?.kind === 'release' && target.release
				? `Release ${target.release} available`
				: equalVersionAhead
					? `Newer ${trackedRef} build available`
					: `Update available on ${trackedRef}`;
		reason = equalVersionAhead
			? `A newer ${trackedRef} build (${target?.display || 'latest'}) is available for ${installed.display}.`
			: `Update from ${installed.display} to ${target?.display || 'the checked build'}.`;
		action = actionableCheckId
			? { kind: 'update', label: 'Update Saturday', checkId: actionableCheckId }
			: { kind: 'check', label: 'Check again' };
		if (view.assistantWarning) {
			assistantWarning = {
				title: 'Assistant connected',
				message:
					'An assistant is connected on the server computer. Saturday will wait for active work to finish, then disconnect it automatically before updating.'
			};
		}
	}

	return {
		scope: 'lan',
		installed,
		target,
		operation,
		check,
		assistantWarning,
		outcome,
		blockedReason,
		tone,
		state,
		phase,
		title,
		reason,
		step,
		action
	};
}

export function sanitizeLanUpdateActionError(error) {
	if (error?.name === 'AccessError' && typeof error.message === 'string') return error.message;
	switch (error?.code) {
		case 'CONFIRM_REQUIRED':
			return 'Confirm the update before starting.';
		case 'OPERATION_BUSY':
			return 'An installation operation is already running.';
		case 'RECOVERY_REQUIRED':
			return 'Host Repair is required on the server computer before updating.';
		case 'CHECK_PURPOSE':
		case 'CHECK_SUPERSEDED':
		case 'CHECK_CONSUMED':
		case 'CHECK_STALE':
			return 'The update check is stale or superseded. Check again.';
		case 'NO_UPDATE':
			return 'No checked update is available.';
		case 'LOCAL_DIRTY':
			return 'Local source changes on the server computer block updating.';
		case 'CANDIDATE_METADATA':
			return 'This candidate does not support the required update or launcher compatibility contract.';
		case 'SERVER_GENERATION_MISMATCH':
			return 'Saturday restarted since this page loaded. Refresh Settings and try again.';
		case 'LAN_RESTART_REQUIRED':
			return 'Saved LAN access differs from the running server. Restart Saturday on the server computer before updating.';
		case 'LAN_ACCESS_REVOKED':
			return 'LAN updates require saved and running LAN mode with password login enabled.';
		case 'OLD_RUNTIME_CONNECTED':
			return 'An older assistant runtime is connected on the server computer without cooperative update support. Disconnect it on the server computer, then retry.';
		case 'UNMANAGED_WEB_RUNTIME':
			return 'Another Saturday server is running on the server computer. Stop it on the server computer, then retry.';
		case 'UNVERIFIED_RUNTIME':
			return 'Could not verify connected runtimes on the server computer. Inspect status on the server computer before retrying.';
		default:
			if (/update check is already running/i.test(error?.message || ''))
				return 'An update check is already running.';
			return 'The update action could not be completed. Try again or check status on the server computer.';
	}
}

export function sanitizeLanSettingsData({
	navigationSettings,
	tagCollections,
	access,
	workflowStages,
	workflowError,
	network,
	server,
	setupRequired,
	installationMode,
	loginStartup,
	extensionsEnabled,
	extensionsError,
	diagnostics,
	backupHistory,
	backupPage,
	backupPages,
	backupTotal,
	applicationVersion,
	buildInfo,
	storageCompatibility,
	filesError,
	fileSummary,
	capabilities,
	fileBackups,
	pdfStatus,
	updateView = null
}) {
	return {
		navigationSettings: navigationSettings
			? {
					enabled: Boolean(navigationSettings.enabled),
					limit: Number.isSafeInteger(navigationSettings.limit) ? navigationSettings.limit : 10
				}
			: null,
		tagCollections: tagCollections ?? null,
		access: sanitizeLanAccess(access),
		workflowStages: Array.isArray(workflowStages) ? workflowStages : [],
		workflowError: workflowError
			? 'Workflow is unavailable. Repair storage on the server computer before editing stages.'
			: null,
		network: sanitizeLanNetwork(network),
		server: sanitizeLanServer(server),
		setupRequired: Boolean(setupRequired),
		installationMode: installationMode === 'managed' ? 'managed' : 'source',
		loginStartup: sanitizeLanLoginStartup(loginStartup),
		folderSupported: false,
		extensionsEnabled: Boolean(extensionsEnabled),
		extensionsError: extensionsError ? 'Extensions are unavailable.' : null,
		diagnostics: sanitizeLanDiagnostics(diagnostics),
		backupHistory: sanitizeLanBackupHistory(backupHistory),
		backupPage: Number.isSafeInteger(backupPage) && backupPage > 0 ? backupPage : 1,
		backupPages: Number.isSafeInteger(backupPages) && backupPages > 0 ? backupPages : 1,
		backupTotal: Number.isSafeInteger(backupTotal) && backupTotal >= 0 ? backupTotal : 0,
		applicationVersion: safeVersion(applicationVersion) ?? 'unknown',
		buildInfo: {
			id:
				typeof buildInfo?.id === 'string' && SAFE_VERSION_RE.test(buildInfo.id)
					? buildInfo.id
					: 'development'
		},
		storageCompatibility: {
			database: {
				format: storageCompatibility?.database?.format ?? null,
				currentVersion: storageCompatibility?.database?.currentVersion ?? null
			},
			manifest: {
				format: storageCompatibility?.manifest?.format ?? null,
				version: storageCompatibility?.manifest?.version ?? null
			}
		},
		filesError: filesError ? 'File store unavailable.' : null,
		fileSummary: sanitizeLanFileSummary(fileSummary),
		capabilities: sanitizeLanCapabilities(capabilities),
		fileBackups: sanitizeLanFileBackups(fileBackups),
		pdfStatus: sanitizeLanPdfStatus(pdfStatus),
		...(updateView ? { updateView: sanitizeLanUpdateView(updateView) } : {})
	};
}
