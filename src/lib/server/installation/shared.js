import { compareVersions, validateDistribution } from '../../distribution.js';
import { readAccessSettings } from '../access-settings.js';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { join, dirname, relative, sep, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { BRANCH_REFS, getInstallation } from '../installation.js';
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
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code !== 'ESRCH';
	}
};
export function operationStatus(config = getInstallation()) {
	const state = readJson(operationPaths(config).status);
	if (!state) return null;
	if (
		state.format !== 'saturday.operation' ||
		state.version !== 1 ||
		state.installation_id !== config.installation_id
	)
		throw new Error('Unsupported installation operation state.');
	return {
		id: state.id,
		operation: state.operation,
		status:
			activeStates.includes(state.status) && !state.error && state.pid && !alive(state.pid)
				? 'interrupted'
				: state.status,
		step: state.step,
		error: state.error,
		error_code: state.error_code,
		target: state.target,
		started_at: state.started_at,
		completed_at: state.completed_at,
		logs: state.log,
		recovery: state.recovery,
		reconnect_required: state.reconnect_required,
		configuration_changed: state.configuration_changed,
		warning: state.warning,
		poll_url: state.poll_url,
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
async function candidateMetadata(commit, request, target, { reset_data = false } = {}) {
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
