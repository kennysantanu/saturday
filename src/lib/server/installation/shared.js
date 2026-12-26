import { compareVersions, validateDistribution } from '../../distribution.js';
import { readAccessSettings } from '../access-settings.js';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { join, dirname, relative, sep, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { BRANCH_REFS, getInstallation, atomicJson, inspectDirectoryLock } from '../installation.js';
import { defaultProbePid, defaultProbeEndpoint } from '../process-leases.js';
const repository = 'kennysantanu/saturday';
const api = `https://api.github.com/repos/${repository}`;
const SHA_RE = /^[a-f0-9]{40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const VERDICTS = new Set(['compatible', 'data_newer', 'candidate_newer']);
const branchError = (code, message) => Object.assign(new Error(message), { code });
function assertManagedMode(config) {
	if (config?.mode !== 'managed')
		throw branchError(
			'BRANCH_MODE',
			'Branch switching is only available for managed installations.'
		);
}
function validateBranchRef(ref) {
	if (typeof ref !== 'string' || !BRANCH_REFS.includes(ref))
		throw branchError('BRANCH_REF', 'Choose main or dev.');
	return ref;
}
function isSafeZipBasename(filename) {
	return (
		typeof filename === 'string' &&
		filename.length > 4 &&
		filename.length <= 200 &&
		filename.endsWith('.zip') &&
		basename(filename) === filename &&
		!filename.includes('..') &&
		!/[/\\\r\n\0]/.test(filename)
	);
}
function currentTrackedRef(config) {
	if (config?.tracking_ref !== undefined) return validateBranchRef(config.tracking_ref);
	return config?.release ? null : 'main';
}
function safeBranchSwitch(value) {
	if (!value || typeof value !== 'object') return null;
	return {
		ref: value.ref,
		commit: value.commit,
		check_id: value.check_id,
		export_id: value.export_id,
		backup_id: value.backup_id,
		filename: value.filename,
		bytes: value.bytes,
		sha256: value.sha256,
		compatibility: value.compatibility,
		from_ref: value.from_ref ?? null,
		from_commit: value.from_commit ?? null
	};
}
// A reviewed check stays valid for 15 minutes; Settings hides Update after that.
export const CHECK_TTL_MS = 15 * 60 * 1000;
// Older previous builds have no restore path; keep only the newest for manual review.
export const PREVIOUS_BUILDS_RETAINED = 1;
const activeStates = [
	'queued',
	'staging',
	'waiting_for_disconnect',
	'backing_up',
	'publishing',
	'migrating',
	'restarting',
	'removing'
];
export function operationPaths(config = getInstallation()) {
	if (!config.descriptor_path) throw new Error('Run setup before managing installation.');
	const root = join(dirname(config.descriptor_path), 'installation.state');
	if (existsSync(root) && (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()))
		throw new Error('Installation operation state must be an owned regular directory.');
	return {
		root,
		status: join(root, 'operation.json'),
		check: join(root, 'check.json'),
		lock: join(root, 'lock'),
		journal: join(root, 'publication.json'),
		live_setup: join(root, 'live-setup.json'),
		switch_export: join(root, 'switch-export.json'),
		switch_export_lock: join(root, 'switch-export.lock')
	};
}
function readJson(path) {
	if (!existsSync(path)) return null;
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
		throw new Error('Unsafe installation operation state. Repair without resetting data.');
	return JSON.parse(readFileSync(path, 'utf8'));
}
const alive = (pid) => {
	if (!Number.isSafeInteger(pid) || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code !== 'ESRCH';
	}
};
function installedPackage(config) {
	try {
		const path = config?.code_root && join(config.code_root, 'package.json');
		return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
	} catch {
		return null;
	}
}
function shortCommit(commit) {
	return typeof commit === 'string' && SHA_RE.test(commit) ? commit.slice(0, 12) : null;
}
function buildSnapshot(config, extra = {}) {
	const pkg = installedPackage(config);
	const commit = extra.commit ?? config?.build?.commit ?? null;
	const id = extra.id ?? config?.build?.id ?? (commit ? `dev.${commit.slice(0, 12)}` : null);
	return {
		version: extra.version ?? config?.release ?? pkg?.version ?? null,
		id,
		commit,
		dirty: extra.dirty ?? config?.build?.dirty ?? null,
		release: extra.release !== undefined ? extra.release : (config?.release ?? null),
		tracking_ref:
			extra.tracking_ref !== undefined
				? extra.tracking_ref
				: (config?.tracking_ref ?? (config?.release ? null : 'main')),
		distribution:
			extra.distribution ?? config?.distribution ?? (config?.release ? 'release' : 'development')
	};
}
function targetSnapshot(target) {
	if (!target || typeof target !== 'object') return null;
	const commit =
		typeof target.commit === 'string' && SHA_RE.test(target.commit) ? target.commit : null;
	return {
		kind: target.kind ?? null,
		version: target.release ?? target.version ?? null,
		release: target.release ?? null,
		ref: target.ref ?? null,
		commit,
		id: target.local_id ?? (commit ? `dev.${commit.slice(0, 12)}` : null),
		url: target.url ?? null,
		compare_url: target.compare_url ?? null,
		direction: target.direction ?? null,
		comparison: target.comparison ?? null,
		held_back: target.held_back ?? null
	};
}
function directoryLockOwnerPids(lockPath) {
	const info = inspectDirectoryLock(lockPath);
	return { present: info.present, livePids: info.livePids, freshEmpty: info.freshEmpty };
}
function isDirectoryLockLive(lockPath) {
	return !inspectDirectoryLock(lockPath).clear;
}
function hasLiveSetupIdentity(record) {
	return Boolean(
		record &&
		typeof record === 'object' &&
		Number.isSafeInteger(record.pid) &&
		record.pid >= 1 &&
		typeof record.instance_id === 'string' &&
		record.instance_id &&
		typeof record.secret === 'string' &&
		SHA256_RE.test(record.secret) &&
		Number.isInteger(record.identity_port) &&
		record.identity_port >= 1 &&
		record.identity_port <= 65535
	);
}
function sanitizeLiveSetup(record) {
	if (!record || typeof record !== 'object') return null;
	const { secret: _secret, ...rest } = record;
	return rest;
}
function activeLiveSetupPid(config, operation = null, journal = null) {
	for (const candidate of [journal?.live_setup?.pid, operation?.live_setup?.pid]) {
		if (alive(candidate)) return candidate;
	}
	if (config?.descriptor_path) {
		const lock = inspectDirectoryLock(`${config.descriptor_path}.lock`);
		if (lock.livePids.length > 0) return lock.livePids[0];
	}
	return null;
}
export async function inspectLiveSetup(
	config = getInstallation(),
	operation = null,
	journal = null,
	{ probePid = defaultProbePid, probeEndpoint = defaultProbeEndpoint } = {}
) {
	let op = operation;
	let jrn = journal;
	let fileIdentity = null;
	if (config?.descriptor_path) {
		const paths = operationPaths(config);
		if (op === null) {
			try {
				op = readJson(paths.status);
			} catch {
				op = null;
			}
		}
		if (jrn === null) {
			try {
				jrn = readJson(paths.journal);
			} catch {
				jrn = null;
			}
		}
		try {
			fileIdentity = readJson(paths.live_setup);
		} catch {
			fileIdentity = null;
		}
	}
	const stalePids = new Set();
	for (const record of [fileIdentity, jrn?.live_setup, op?.live_setup]) {
		if (!hasLiveSetupIdentity(record)) continue;
		const pidState = probePid(record.pid);
		if (pidState === 'dead') {
			stalePids.add(record.pid);
			continue;
		}
		if (pidState === 'eperm') {
			return { active: true, pid: record.pid, verified: false, reason: 'pid_permission_denied' };
		}
		if (pidState !== 'alive') {
			return { active: true, pid: record.pid, verified: false, reason: 'pid_probe_failed' };
		}
		const probe = await probeEndpoint({
			port: record.identity_port,
			pid: record.pid,
			instance_id: record.instance_id,
			secret: record.secret
		});
		if (probe.status === 'genuine') {
			return { active: true, pid: record.pid, verified: true, reason: probe.reason };
		}
		if (probe.status === 'stale') {
			stalePids.add(record.pid);
			continue;
		}
		return { active: true, pid: record.pid, verified: false, reason: probe.reason };
	}
	for (const candidate of [jrn?.live_setup?.pid, op?.live_setup?.pid]) {
		if (!Number.isSafeInteger(candidate) || candidate < 1 || stalePids.has(candidate)) continue;
		if (probePid(candidate) !== 'dead') {
			return { active: true, pid: candidate, verified: false, reason: 'pid_only' };
		}
	}
	if (config?.descriptor_path) {
		const lock = inspectDirectoryLock(`${config.descriptor_path}.lock`);
		for (const pid of lock.livePids) {
			if (!stalePids.has(pid)) {
				return { active: true, pid, verified: false, reason: 'descriptor_lock' };
			}
		}
		if (lock.freshEmpty) {
			return { active: true, pid: null, verified: false, reason: 'descriptor_lock_starting' };
		}
	}
	return { active: false, pid: null, verified: true, reason: 'none' };
}
async function markCheckConsumed(paths, checkId, operationId) {
	if (!checkId) return;
	try {
		const current = readJson(paths.check);
		if (current && current.id === checkId && !current.consumed_at) {
			await atomicJson(paths.check, {
				...current,
				consumed_at: new Date().toISOString(),
				consumed_operation_id: operationId
			});
		}
	} catch {
		// Best-effort check consumption; operation.json remains authoritative.
	}
}
export function operationStatus(config = getInstallation()) {
	const paths = operationPaths(config);
	const state = readJson(paths.status);
	if (!state) return null;
	if (
		state.format !== 'saturday.operation' ||
		state.version !== 1 ||
		state.installation_id !== config.installation_id
	)
		throw new Error('Unsupported installation operation state.');
	const liveSetupPid = activeLiveSetupPid(config, state, null);
	const deadActive =
		activeStates.includes(state.status) && !state.error && state.pid && !alive(state.pid);
	const status = deadActive
		? state.publication?.outcome === 'committed' && !existsSync(paths.journal)
			? 'restart_failed'
			: 'interrupted'
		: state.status;
	const isStillActive = activeStates.includes(status) && !state.error;
	return {
		id: state.id,
		operation: state.operation,
		status,
		revision: Number.isSafeInteger(state.revision) && state.revision >= 1 ? state.revision : 1,
		check_id: state.check_id ?? null,
		consumed_check_id: state.consumed_check_id ?? null,
		step: state.step,
		error: state.error,
		error_code: state.error_code,
		target: state.target,
		previous_build: state.previous_build ?? null,
		target_build: state.target_build ?? null,
		committed_target: state.committed_target ?? null,
		original_endpoint: state.original_endpoint ?? null,
		publication: state.publication ?? null,
		readiness: state.readiness ?? null,
		live_setup: sanitizeLiveSetup(state.live_setup),
		live_setup_active: Boolean(liveSetupPid),
		started_at: state.started_at,
		completed_at: state.completed_at,
		logs: state.log,
		drain: state.drain ?? null,
		recovery: state.recovery,
		reconnect_required: state.reconnect_required,
		configuration_changed: state.configuration_changed,
		warning: state.warning,
		poll_url: isStillActive ? state.poll_url : undefined,
		retained_paths: state.retained_paths,
		url: state.url,
		...(state.reset_data === true
			? { reset_data: true, branch_switch: safeBranchSwitch(state.branch_switch) }
			: {})
	};
}
export function installedCheck(config = getInstallation()) {
	return readJson(operationPaths(config).check);
}
async function github(path) {
	const response = await fetch(`${api}${path}`, {
		headers: { accept: 'application/vnd.github+json', 'user-agent': 'Saturday updater' },
		signal: AbortSignal.timeout(15000)
	});
	if (!response.ok)
		throw Object.assign(
			new Error(
				`GitHub update check failed (${response.status}). Check your connection or rate limit and retry.`
			),
			{ status: response.status }
		);
	return response.json();
}
async function candidateMetadata(
	commit,
	request,
	target,
	{ reset_data = false, config = null } = {}
) {
	if (!SHA_RE.test(commit || ''))
		throw branchError('CANDIDATE_METADATA', 'Candidate package metadata is unavailable.');
	const content = await request(`/contents/package.json?ref=${commit}`);
	if (content?.encoding !== 'base64' || typeof content.content !== 'string')
		throw branchError('CANDIDATE_METADATA', 'Candidate package metadata is unavailable.');
	let pkg;
	try {
		pkg = JSON.parse(Buffer.from(content.content, 'base64').toString('utf8'));
	} catch {
		throw branchError('CANDIDATE_METADATA', 'Candidate package metadata is unavailable.');
	}
	try {
		validateDistribution(pkg?.saturday);
	} catch (e) {
		throw branchError('CANDIDATE_METADATA', e.message);
	}
	if (!reset_data) {
		if (readAccessSettings().allow_lan && pkg.saturday.lan_api !== 1)
			throw branchError(
				'CANDIDATE_METADATA',
				'This candidate does not support saved LAN preferences. Disable LAN and restart before changing to this build.'
			);
		if (readAccessSettings().password && pkg.saturday.access_api !== 1)
			throw branchError(
				'CANDIDATE_METADATA',
				'This candidate does not support password login. Keep the current build or explicitly disable password login before changing to an older build.'
			);
		if (pkg.saturday.strict_port_api !== 1)
			throw branchError(
				'CANDIDATE_METADATA',
				'This candidate does not support strict-port update restarts. Keep the current build or choose a newer build.'
			);
		let liveConfig = config;
		if (!liveConfig) {
			try {
				liveConfig = getInstallation();
			} catch {
				liveConfig = null;
			}
		}
		if (
			liveConfig?.mode === 'managed' &&
			liveConfig?.mcp_launcher &&
			pkg.saturday.mcp_launcher_api !== liveConfig.mcp_launcher.contract_version
		)
			throw branchError(
				'CANDIDATE_METADATA',
				'This candidate does not support the installed managed MCP launcher contract. Keep the current build or choose a compatible build.'
			);
	}
	if (
		pkg.name !== 'saturday' ||
		pkg.engines?.node !== `>=${pkg.saturday.node_minimum}` ||
		(target?.kind === 'release' && pkg.version !== target.release)
	)
		throw branchError(
			'CANDIDATE_METADATA',
			'Candidate package/version/runtime metadata does not match the selected Saturday build.'
		);
	if (
		compareVersions(process.versions.node, pkg.saturday.node_minimum) < 0 &&
		!pkg.saturday.runtime
	)
		throw branchError(
			'CANDIDATE_METADATA',
			'This candidate needs a newer runtime. Use a compatible installer/runtime before updating.'
		);
	return { requirements: pkg.saturday, version: pkg.version };
}
async function readLiveStorageFormats(config) {
	try {
		if (!config?.database || !config?.files) throw new Error('Missing storage paths');
		const dbStat = lstatSync(config.database);
		if (!dbStat.isFile() || dbStat.isSymbolicLink()) throw new Error('Unsafe database');
		const manifestPath = join(config.files, 'manifest.json');
		const manifestStat = lstatSync(manifestPath);
		if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('Unsafe manifest');
		const { DatabaseSync } = await import('node:sqlite');
		const db = new DatabaseSync(config.database, { readOnly: true });
		let dbVersion, dbFormat;
		try {
			dbVersion = db
				.prepare('SELECT MAX(version) AS version FROM schema_migrations')
				.get()?.version;
			dbFormat = db.prepare('SELECT format FROM app_metadata WHERE id=1').get()?.format;
		} finally {
			db.close();
		}
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
		if (
			typeof dbFormat !== 'string' ||
			!dbFormat ||
			!Number.isSafeInteger(dbVersion) ||
			dbVersion < 1 ||
			typeof manifest?.format !== 'string' ||
			!manifest.format ||
			!Number.isSafeInteger(manifest?.format_version) ||
			manifest.format_version < 1
		)
			throw new Error('Malformed storage metadata');
		return {
			database: { format: dbFormat, version: dbVersion },
			manifest: { format: manifest.format, version: manifest.format_version }
		};
	} catch {
		throw branchError(
			'STORAGE_UNAVAILABLE',
			'Current storage formats could not be read. Repair storage before moving branches.'
		);
	}
}
function computeCompatibility(live, candidateStorage) {
	const db = candidateStorage.database;
	const manifest = candidateStorage.manifest;
	if (
		live.database.format !== db.format ||
		live.manifest.format !== manifest.format ||
		live.database.version > db.currentVersion ||
		live.manifest.version > manifest.version
	)
		return 'data_newer';
	if (
		db.currentVersion > live.database.version ||
		live.database.version < db.minimumVersion ||
		manifest.version > live.manifest.version ||
		live.manifest.version < manifest.minimumVersion
	)
		return 'candidate_newer';
	return 'compatible';
}
async function command(command, args, options = {}) {
	return new Promise((res, rej) =>
		execFile(
			command,
			args,
			{ encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options },
			(e, out) => (e ? rej(new Error(`Command failed: ${command}. ${e.message}`)) : res(out.trim()))
		)
	);
}
export async function codeFingerprint(root) {
	const hash = createHash('sha256'),
		excluded = new Set([
			'.git',
			'node_modules',
			'build',
			'.svelte-kit',
			'data',
			'extensions',
			'.env',
			'plans'
		]);
	async function walk(path) {
		for (const name of (await fs.readdir(path)).sort()) {
			const p = join(path, name),
				key = relative(root, p).split(sep).join('/');
			if (
				excluded.has(key.split('/')[0]) ||
				key.startsWith('.env.') ||
				key.endsWith('extensions.generated.js')
			)
				continue;
			const stat = await fs.lstat(p);
			if (stat.isSymbolicLink())
				throw new Error(
					'Application source contains a symbolic link. Preserve it and review before updating.'
				);
			if (stat.isDirectory()) await walk(p);
			else if (stat.isFile()) {
				hash.update(key + '\0');
				hash.update(await fs.readFile(p));
			}
		}
	}
	await walk(root);
	return hash.digest('hex');
}
export async function localCodeState(config) {
	if (config.mode === 'source') {
		const dirty = await command('git', ['status', '--porcelain', '--untracked-files=normal'], {
			cwd: config.code_root
		});
		const head = await command('git', ['rev-parse', 'HEAD'], { cwd: config.code_root });
		return { dirty: Boolean(dirty), head, fingerprint: await codeFingerprint(config.code_root) };
	}
	const fingerprint = await codeFingerprint(config.code_root);
	return {
		dirty: Boolean(config.code_fingerprint && config.code_fingerprint !== fingerprint),
		unknown: !config.code_fingerprint,
		fingerprint
	};
}
function validateSwitchCheck(check, config, expected = {}) {
	if (
		!check ||
		check.format !== 'saturday.update-check' ||
		check.version !== 1 ||
		check.purpose !== 'branch-switch' ||
		check.error ||
		!UUID_RE.test(check.id || '') ||
		check.installation_id !== config.installation_id ||
		!Number.isFinite(Date.parse(check.checked_at)) ||
		Date.now() - Date.parse(check.checked_at) > CHECK_TTL_MS ||
		check.target?.kind !== 'development' ||
		!BRANCH_REFS.includes(check.target.ref) ||
		!SHA_RE.test(check.target.commit || '') ||
		!check.target?.requirements?.storage ||
		!VERDICTS.has(check.compatibility?.verdict) ||
		typeof check.local?.fingerprint !== 'string' ||
		!check.local.fingerprint
	)
		throw branchError(
			'SWITCH_CHECK',
			'The branch review is stale or changed. Choose the branch again.'
		);
	if (expected.check_id !== undefined && check.id !== expected.check_id)
		throw branchError(
			'SWITCH_CHECK',
			'The branch review is stale or changed. Choose the branch again.'
		);
	if (expected.ref !== undefined && check.target.ref !== expected.ref)
		throw branchError(
			'SWITCH_CHECK',
			'The branch review is stale or changed. Choose the branch again.'
		);
	if (expected.commit !== undefined && check.target.commit !== expected.commit)
		throw branchError(
			'SWITCH_CHECK',
			'The branch review is stale or changed. Choose the branch again.'
		);
	return check;
}
function validateExportRecord(raw, config) {
	if (
		!raw ||
		typeof raw !== 'object' ||
		Array.isArray(raw) ||
		raw.format !== 'saturday.branch-export' ||
		raw.version !== 1 ||
		!UUID_RE.test(raw.id || '') ||
		raw.installation_id !== config.installation_id ||
		!UUID_RE.test(raw.check_id || '') ||
		!BRANCH_REFS.includes(raw.ref) ||
		!SHA_RE.test(raw.commit || '') ||
		typeof raw.backup_id !== 'string' ||
		!BACKUP_ID_RE.test(raw.backup_id) ||
		raw.backup_id.includes('..') ||
		raw.contents !== 'all' ||
		!['pending', 'complete'].includes(raw.status) ||
		!Number.isFinite(Date.parse(raw.created_at)) ||
		!Number.isFinite(Date.parse(raw.expires_at))
	)
		throw branchError('EXPORT_STATE', 'Branch export state is invalid. Download a new backup.');
	if (raw.status === 'pending') {
		if (
			raw.completed_at !== null ||
			raw.filename !== null ||
			raw.bytes !== null ||
			raw.sha256 !== null
		)
			throw branchError('EXPORT_STATE', 'Branch export state is invalid. Download a new backup.');
	} else {
		if (
			!Number.isFinite(Date.parse(raw.completed_at)) ||
			!isSafeZipBasename(raw.filename) ||
			!Number.isSafeInteger(raw.bytes) ||
			raw.bytes < 1 ||
			!SHA256_RE.test(raw.sha256 || '')
		)
			throw branchError('EXPORT_STATE', 'Branch export state is invalid. Download a new backup.');
	}
	return raw;
}
function readExportFile(paths, config) {
	if (!existsSync(paths.switch_export)) return null;
	let raw;
	try {
		const stat = lstatSync(paths.switch_export);
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe switch export file');
		raw = JSON.parse(readFileSync(paths.switch_export, 'utf8'));
	} catch {
		throw branchError('EXPORT_STATE', 'Branch export state is invalid. Download a new backup.');
	}
	return validateExportRecord(raw, config);
}
async function hashFile(path) {
	const { createReadStream } = await import('node:fs');
	const h = createHash('sha256');
	for await (const chunk of createReadStream(path)) h.update(chunk);
	return h.digest('hex');
}

export {
	repository,
	api,
	SHA_RE,
	UUID_RE,
	SHA256_RE,
	BACKUP_ID_RE,
	branchError,
	assertManagedMode,
	validateBranchRef,
	isSafeZipBasename,
	currentTrackedRef,
	activeStates,
	alive,
	installedPackage,
	shortCommit,
	buildSnapshot,
	targetSnapshot,
	directoryLockOwnerPids,
	isDirectoryLockLive,
	activeLiveSetupPid,
	markCheckConsumed,
	readJson,
	github,
	candidateMetadata,
	readLiveStorageFormats,
	computeCompatibility,
	command,
	validateSwitchCheck,
	readExportFile,
	hashFile
};
