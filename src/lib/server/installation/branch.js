import * as fs from 'node:fs/promises';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BRANCH_REFS, getInstallation, atomicJson, acquireDirectoryLock } from '../installation.js';
import {
	repository,
	SHA_RE,
	UUID_RE,
	SHA256_RE,
	BACKUP_ID_RE,
	branchError,
	assertManagedMode,
	validateBranchRef,
	isSafeZipBasename,
	currentTrackedRef,
	CHECK_TTL_MS,
	activeStates,
	operationPaths,
	operationStatus,
	installedCheck,
	github,
	candidateMetadata,
	readLiveStorageFormats,
	computeCompatibility,
	localCodeState,
	validateSwitchCheck,
	readExportFile
} from './shared.js';
function compareCommit(installedCommit, targetCommit) {
	if (typeof installedCommit !== 'string' || !SHA_RE.test(installedCommit)) {
		return { available: null, comparison: 'unknown', direction: 'unknown' };
	}
	if (installedCommit === targetCommit) {
		return { available: false, comparison: 'same', direction: 'same' };
	}
	return { available: false, comparison: 'different', direction: 'unknown' };
}
async function resolveBranchCommit(ref, request = github) {
	validateBranchRef(ref);
	let commit;
	try {
		commit = await request(`/commits/${encodeURIComponent(ref)}`);
	} catch (e) {
		if (e?.status === 404)
			throw branchError(
				'BRANCH_MISSING',
				`Branch ${ref} is missing on GitHub. Choose another available branch.`
			);
		throw e;
	}
	if (!commit || typeof commit !== 'object' || !SHA_RE.test(commit.sha || ''))
		throw branchError('BRANCH_IDENTITY', `GitHub returned an invalid identity for ${ref}.`);
	return commit.sha;
}
async function selectBranchTarget(ref, config, request = github, { checkAncestry = true } = {}) {
	const commit = await resolveBranchCommit(ref, request);
	const installedCommit = config?.build?.commit;
	let { available, comparison, direction } = compareCommit(installedCommit, commit);
	let notes =
		comparison === 'unknown'
			? `The installed commit is unknown; Saturday cannot compare it with ${ref}.`
			: `${ref} changed; a changed head is not proof of newer chronology.`;
	if (comparison === 'different' && checkAncestry) {
		let compared;
		try {
			compared = await request(`/compare/${installedCommit}...${commit}`);
		} catch (e) {
			if (e?.status === 404) {
				return {
					kind: 'development',
					ref,
					commit,
					available: null,
					comparison: 'unknown',
					direction: 'unknown',
					url: `https://github.com/${repository}/commit/${commit}`,
					notes: `Saturday cannot find the installed commit on GitHub, or the two builds share no history; cannot compare it with ${ref}.`
				};
			}
			throw e;
		}
		switch (compared?.status) {
			case 'ahead':
				available = true;
				comparison = 'different';
				direction = 'ahead';
				break;
			case 'behind':
				available = false;
				comparison = 'different';
				direction = 'behind';
				notes = `The installed build is newer than ${ref}; updating would move it backwards. Use repair --source instead of updating.`;
				break;
			case 'diverged':
				available = false;
				comparison = 'different';
				direction = 'diverged';
				notes = `The installed build and ${ref} have diverged; Saturday will not guess which is newer.`;
				break;
			case 'identical':
				available = false;
				comparison = 'same';
				direction = 'same';
				break;
			default:
				throw branchError('BRANCH_COMPARE', `GitHub returned an invalid comparison for ${ref}.`);
		}
	}
	return {
		kind: 'development',
		ref,
		commit,
		available,
		comparison,
		direction,
		url: `https://github.com/${repository}/commit/${commit}`,
		notes
	};
}
export async function listBranches({ config = getInstallation(), request = github } = {}) {
	assertManagedMode(config);
	const current_ref = currentTrackedRef(config);
	const found = new Map();
	for (let page = 1; ; page++) {
		let result;
		try {
			result = await request(`/branches?per_page=100&page=${page}`);
		} catch {
			throw branchError(
				'BRANCH_LOOKUP',
				'Branches could not be loaded. Check your connection or GitHub rate limit and retry.'
			);
		}
		if (!Array.isArray(result))
			throw branchError(
				'BRANCH_RESPONSE',
				'GitHub returned an invalid branch list. Retry loading branches.'
			);
		for (const entry of result) {
			if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string')
				throw branchError(
					'BRANCH_RESPONSE',
					'GitHub returned an invalid branch list. Retry loading branches.'
				);
			if (BRANCH_REFS.includes(entry.name)) {
				if (found.has(entry.name) || !SHA_RE.test(entry.commit?.sha || ''))
					throw branchError(
						'BRANCH_RESPONSE',
						'GitHub returned an invalid branch list. Retry loading branches.'
					);
				found.set(entry.name, entry.commit.sha);
			}
		}
		if (result.length < 100) break;
		if (page >= 10)
			throw branchError(
				'BRANCH_RESPONSE',
				'GitHub returned an invalid branch list. Retry loading branches.'
			);
	}
	return {
		current_ref,
		branches: BRANCH_REFS.map((ref) => ({
			ref,
			commit: found.get(ref) ?? null,
			missing: !found.has(ref)
		}))
	};
}
export async function branchCompatibility({
	ref,
	config = getInstallation(),
	request = github
} = {}) {
	assertManagedMode(config);
	validateBranchRef(ref);
	const paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(join(paths.root, 'check.lock'), { attempts: 0 });
	if (!release) throw new Error('An update check is already running.');
	try {
		const live = await readLiveStorageFormats(config);
		const local = await localCodeState(config);
		// Destructive branch switches cross lines intentionally and do not offer an ordinary update.
		const target = await selectBranchTarget(ref, config, request, { checkAncestry: false });
		const candidate = await candidateMetadata(target.commit, request, target, { reset_data: true });
		target.requirements = candidate.requirements;
		target.version = candidate.version;
		if (
			typeof config.build?.commit === 'string' &&
			SHA_RE.test(config.build.commit) &&
			config.build.commit !== target.commit
		)
			target.compare_url = `https://github.com/${repository}/compare/${config.build.commit}...${target.commit}`;
		const candidateStorage = candidate.requirements.storage;
		const compatibility = {
			verdict: computeCompatibility(live, candidateStorage),
			live,
			candidate: {
				database: candidateStorage.database,
				manifest: candidateStorage.manifest
			}
		};
		const result = {
			format: 'saturday.update-check',
			version: 1,
			purpose: 'branch-switch',
			id: randomUUID(),
			installation_id: config.installation_id,
			checked_at: new Date().toISOString(),
			installed: config.build ?? { id: 'development', commit: null, dirty: null },
			installed_release: config.release || null,
			local,
			target,
			compatibility
		};
		await atomicJson(paths.check, result);
		await clearSwitchExport({}, config);
		return result;
	} finally {
		await release();
	}
}
export function readSwitchExport(config = getInstallation()) {
	const paths = operationPaths(config);
	const record = readExportFile(paths, config);
	if (!record) return null;
	if (Date.now() > Date.parse(record.expires_at)) return null;
	return {
		format: record.format,
		version: record.version,
		id: record.id,
		installation_id: record.installation_id,
		check_id: record.check_id,
		ref: record.ref,
		commit: record.commit,
		backup_id: record.backup_id,
		contents: record.contents,
		status: record.status,
		created_at: record.created_at,
		expires_at: record.expires_at,
		completed_at: record.completed_at,
		filename: record.filename,
		bytes: record.bytes,
		sha256: record.sha256
	};
}
export async function validateSwitchCheckForExport(check_id, config = getInstallation()) {
	assertManagedMode(config);
	const paths = operationPaths(config);
	const running = operationStatus(config);
	if (running && activeStates.includes(running.status) && !running.error)
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	if (existsSync(paths.journal))
		throw new Error('Repair the interrupted publication before another operation.');
	const check = validateSwitchCheck(installedCheck(config), config, { check_id });
	const local = await localCodeState(config);
	if (local.dirty || local.fingerprint !== check.local.fingerprint)
		throw branchError(
			'SWITCH_CHECK',
			'The branch review is stale or changed. Choose the branch again.'
		);
	return check;
}
export async function beginSwitchExport({ check_id, backup_id } = {}, config = getInstallation()) {
	assertManagedMode(config);
	if (typeof backup_id !== 'string' || !BACKUP_ID_RE.test(backup_id) || backup_id.includes('..'))
		throw branchError(
			'EXPORT_REQUIRED',
			'Download a new database and files backup for this branch before moving.'
		);
	const paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(paths.switch_export_lock);
	try {
		const check = await validateSwitchCheckForExport(check_id, config);
		const created_at = new Date().toISOString();
		const expires_at = new Date(Date.parse(check.checked_at) + CHECK_TTL_MS).toISOString();
		const record = {
			format: 'saturday.branch-export',
			version: 1,
			id: randomUUID(),
			installation_id: config.installation_id,
			check_id: check.id,
			ref: check.target.ref,
			commit: check.target.commit,
			backup_id,
			contents: 'all',
			status: 'pending',
			created_at,
			expires_at,
			completed_at: null,
			filename: null,
			bytes: null,
			sha256: null
		};
		await atomicJson(paths.switch_export, record);
		return record;
	} finally {
		await release();
	}
}
export async function completeSwitchExport(
	{ export_id, backup_id, filename, bytes, sha256 } = {},
	config = getInstallation()
) {
	assertManagedMode(config);
	if (
		!UUID_RE.test(export_id || '') ||
		typeof backup_id !== 'string' ||
		!BACKUP_ID_RE.test(backup_id) ||
		!isSafeZipBasename(filename) ||
		!Number.isSafeInteger(bytes) ||
		bytes < 1 ||
		!SHA256_RE.test(sha256 || '')
	)
		throw branchError('EXPORT_STATE', 'Branch export state is invalid. Download a new backup.');
	const paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(paths.switch_export_lock);
	try {
		const existing = readExportFile(paths, config);
		if (!existing || existing.id !== export_id || existing.status !== 'pending') return null;
		if (existing.backup_id !== backup_id)
			throw branchError(
				'EXPORT_REQUIRED',
				'Download a new database and files backup for this branch before moving.'
			);
		if (Date.now() > Date.parse(existing.expires_at)) return null;
		let check;
		try {
			check = validateSwitchCheck(installedCheck(config), config, {
				check_id: existing.check_id,
				ref: existing.ref,
				commit: existing.commit
			});
		} catch {
			return null;
		}
		if (check.installation_id !== config.installation_id) return null;
		const completed = {
			...existing,
			status: 'complete',
			completed_at: new Date().toISOString(),
			filename,
			bytes,
			sha256
		};
		await atomicJson(paths.switch_export, completed);
		return completed;
	} finally {
		await release();
	}
}
export async function clearSwitchExport({ export_id } = {}, config = getInstallation()) {
	const paths = operationPaths(config);
	if (!existsSync(paths.root)) return { cleared: false };
	const release = await acquireDirectoryLock(paths.switch_export_lock);
	try {
		if (!existsSync(paths.switch_export)) return { cleared: false };
		if (export_id !== undefined) {
			try {
				const stat = lstatSync(paths.switch_export);
				if (!stat.isFile() || stat.isSymbolicLink()) return { cleared: false };
				const raw = JSON.parse(readFileSync(paths.switch_export, 'utf8'));
				if (raw?.id !== export_id || raw?.status !== 'pending') return { cleared: false };
			} catch {
				return { cleared: false };
			}
		}
		await fs.rm(paths.switch_export, { force: true });
		return { cleared: true };
	} finally {
		await release();
	}
}

export { resolveBranchCommit, selectBranchTarget };
