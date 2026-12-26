import { validateDistribution } from '../../distribution.js';
import { readAccessSettings, accessCookieName } from '../access-settings.js';
import { createServer } from 'node:http';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
	BRANCH_REFS,
	getInstallation,
	installationEnvironment,
	atomicJson,
	acquireDirectoryLock,
	inspectDirectoryLock,
	validateInstallation,
	loginStartupStatus,
	refreshLoginStartup,
	createDesktopShortcut,
	setLoginStartup,
	removeDesktopShortcut,
	managedMcpEntryPath,
	verifyManagedMcpEntryOwnership,
	removeManagedMcpEntry,
	resolveNpmCli
} from '../installation.js';
import {
	serverSummary,
	readServerRecord,
	probeDetails,
	controlServer,
	stopForUpdate,
	startServer,
	reserveStartLock,
	claimInstallationMaintenance,
	validServerSession,
	serverPaths
} from '../server-lifecycle.js';
import { inspectProcessLeases, formatLeaseDiagnostic } from '../process-leases.js';
import {
	repository,
	SHA_RE,
	SHA256_RE,
	branchError,
	validateBranchRef,
	PREVIOUS_BUILDS_RETAINED,
	alive,
	operationPaths,
	readJson,
	operationStatus,
	buildSnapshot,
	inspectLiveSetup,
	markCheckConsumed,
	github,
	command,
	codeFingerprint,
	localCodeState,
	hashFile
} from './shared.js';
import { inspectUpdatePreflightLeases, formatPreflightBlockError } from './queue.js';
import { prepareRuntime, selectTarget, readUpdateView } from './update.js';
import { resolveBranchCommit } from './branch.js';
import {
	ownedRemovalTargets,
	assertSafeRemoval,
	validateResetOwnership,
	resetLiveData
} from './removal.js';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const dirtyEnvValue = (dirty) => (dirty === true ? '1' : dirty === false ? '0' : '');
// Removes disposable controller/staging folders and previous builds beyond retention.
// `keep` protects a running operation's controller/staging folders, never its previous build,
// so the newest previous build always counts toward retention.
// Does nothing while a publication journal exists: Repair needs those folders.
export async function pruneOperationArtifacts(paths = operationPaths(), keep = new Set()) {
	if (existsSync(paths.journal)) return [];
	let names;
	try {
		names = await fs.readdir(paths.root);
	} catch (e) {
		if (e.code === 'ENOENT') return [];
		throw e;
	}
	const stale = [],
		previous = [];
	for (const name of names) {
		const match = /^(controller|work|previous)-([a-f0-9-]{36})$/.exec(name);
		if (!match || (match[1] !== 'previous' && keep.has(match[2]))) continue;
		const path = join(paths.root, name),
			stat = await fs.lstat(path);
		if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
		if (match[1] === 'previous') previous.push({ path, time: stat.mtimeMs });
		else stale.push(path);
	}
	previous.sort((a, b) => b.time - a.time);
	stale.push(...previous.slice(PREVIOUS_BUILDS_RETAINED).map((entry) => entry.path));
	const removed = [];
	for (const path of stale) {
		try {
			await fs.rm(path, { recursive: true, force: true });
			removed.push(path);
		} catch {
			// A controller that is still exiting (Windows file locks) is retried next time.
		}
	}
	return removed;
}
async function stopOwnedServer() {
	let status = serverSummary();
	if (!status.managed) return false;
	await controlServer('stop');
	const deadline = Date.now() + 15000;
	while (serverSummary().managed && Date.now() < deadline) await pause(100);
	if (serverSummary().managed)
		throw new Error('The UI has not stopped. Inspect server logs before retrying.');
	return true;
}
async function copyDatabase(source, target) {
	await fs.mkdir(dirname(target), { recursive: true });
	const { DatabaseSync } = await import('node:sqlite');
	const db = new DatabaseSync(source, { readOnly: true });
	try {
		db.prepare('VACUUM INTO ?').run(target);
	} finally {
		db.close();
	}
}
async function stageExtensions(config, workspace) {
	await fs.mkdir(join(workspace, 'data'), { recursive: true });
	if (existsSync(config.extension_state))
		await fs.cp(config.extension_state, join(workspace, 'data', 'extensions'), {
			recursive: true,
			filter: (p) =>
				!['lock', 'processes', 'staging'].includes(
					relative(config.extension_state, p).split(sep)[0]
				)
		});
	if (existsSync(config.extension_code))
		await fs.cp(config.extension_code, join(workspace, 'extensions'), { recursive: true });
}
function stageEnvironment(config, app, workspace, target) {
	return {
		...installationEnvironment(config),
		SATURDAY_INSTALLATION_PATH: '',
		SATURDAY_SETUP_STAGING: '1',
		SATURDAY_PROJECT_ROOT: app,
		SATURDAY_DB_PATH: '',
		SATURDAY_FILES_PATH: '',
		SATURDAY_EXTENSION_STATE_PATH: join(workspace, 'data', 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(workspace, 'extensions'),
		SATURDAY_BUILD_COMMIT: target?.commit || '',
		SATURDAY_BUILD_ID: target?.local_id || '',
		SATURDAY_BUILD_DIRTY: target?.local_source
			? dirtyEnvValue(target.dirty)
			: target?.commit
				? '0'
				: '',
		PATH: `${dirname(config.node_path)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`
	};
}
async function captureGitIdentity(root) {
	try {
		const top = await command('git', ['rev-parse', '--show-toplevel'], { cwd: root });
		if (!top || (await fs.realpath(top)) !== (await fs.realpath(root)))
			return { commit: null, dirty: null };
		const commit = await command('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root });
		if (!SHA_RE.test(commit)) return { commit: null, dirty: null };
		const status = await command('git', ['status', '--porcelain', '--untracked-files=normal'], {
			cwd: root
		});
		return { commit, dirty: status !== '' };
	} catch {
		return { commit: null, dirty: null };
	}
}
async function dataRecovery(config, libraryRoot = config.code_root) {
	const pairs = await import(pathToFileURL(join(libraryRoot, 'src/lib/server/files/pairs.js')));
	const backups = await import(pathToFileURL(join(libraryRoot, 'src/lib/server/backups.js')));
	const files = await import(pathToFileURL(join(libraryRoot, 'src/lib/server/files/backups.js')));
	const extensions = await import(pathToFileURL(join(libraryRoot, 'src/lib/server/extensions.js')));
	let pair;
	try {
		pair = await pairs.createBackupPair({ kind: 'safety' });
	} catch (e) {
		if (e.code !== 'DATASET_MISMATCH') throw e;
		const db = backups.createBackup(),
			file = await files.createFileBackup('safety');
		pair = {
			database_backup_id: db.backup_id,
			file_backup_id: file.backup_id,
			files_sha256: file.sha256
		};
	}
	const database = backups.getBackupFile(pair.database_backup_id),
		archive = await files.getFileBackup(pair.file_backup_id);
	if ((await hashFile(archive.path)) !== pair.files_sha256)
		throw new Error('Recovery file archive failed verification.');
	const ext = [];
	for (const entry of (await extensions.extensionCatalog()).installed)
		if (entry.manifest.database && existsSync(extensions.dataPath(entry.id))) {
			const b = await extensions.createExtensionBackup(entry.id);
			const checked = await extensions.getExtensionBackup(b.backup_id);
			ext.push({ id: entry.id, path: checked.path, sha256: b.sha256 });
		}
	// Retained extension data can outlive its installed package. Preserve those databases too.
	for (const name of await fs.readdir(config.extension_state)) {
		const path = join(config.extension_state, name, 'database.sqlite');
		if (existsSync(path) && !ext.some((e) => e.id === name)) {
			const target = join(operationPaths().root, `retained-extension-${randomUUID()}.sqlite`);
			await copyDatabase(path, target);
			ext.push({ id: name, path: target, sha256: await hashFile(target) });
		}
	}
	return { database: database.path, files: archive.path, extensions: ext };
}
function safeTokensEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
async function readVerifiedQuietAck(
	drainDir,
	entry,
	{ installationId, operationId, fenceToken, fencePid }
) {
	if (!drainDir || !entry?.instance_id || !Number.isSafeInteger(entry?.pid)) return false;
	try {
		const dirStat = await fs.lstat(drainDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
	} catch {
		return false;
	}
	const ackPath = join(drainDir, `${entry.instance_id}.json`);
	try {
		const stat = await fs.lstat(ackPath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 8192) return false;
		const ack = JSON.parse(await fs.readFile(ackPath, 'utf8'));
		return Boolean(
			ack &&
			typeof ack === 'object' &&
			!Array.isArray(ack) &&
			ack.format === 'saturday.drain-ack' &&
			ack.version === 1 &&
			ack.installation_id === installationId &&
			ack.operation_id === operationId &&
			safeTokensEqual(ack.fence_token, fenceToken) &&
			ack.fence_pid === fencePid &&
			ack.pid === entry.pid &&
			ack.instance_id === entry.instance_id &&
			ack.state === 'quiet'
		);
	} catch {
		return false;
	}
}
async function assertClientsStopped(config, options = {}) {
	const inspectionOptions =
		options && typeof options === 'object'
			? { ...options, includeSelf: false }
			: { includeSelf: false };
	const { entries } = await inspectProcessLeases(config, inspectionOptions);
	const blocking = entries.filter(
		(entry) => entry.status === 'genuine' || entry.status === 'legacy' || entry.status === 'unknown'
	);
	if (!blocking.length) return;
	const webEntries = blocking.filter(
		(entry) => (entry.status === 'genuine' || entry.status === 'legacy') && entry.role === 'web'
	);
	const mcpEntries = blocking.filter(
		(entry) => (entry.status === 'genuine' || entry.status === 'legacy') && entry.role === 'mcp'
	);
	const untypedLegacy = blocking.filter((entry) => entry.status === 'legacy' && !entry.role);
	const extra = blocking
		.filter((entry) => entry.status === 'legacy' || entry.status === 'unknown')
		.map(formatLeaseDiagnostic)
		.join(' ');
	let lead;
	if (webEntries.length > 0 && mcpEntries.length === 0 && untypedLegacy.length === 0) {
		const webPids = webEntries.map((entry) => entry.pid).join(', ');
		lead = `A Saturday web runtime (role: web, PID ${webPids}) is still running. Stop that Saturday server, then retry.`;
	} else if (webEntries.length > 0 && (mcpEntries.length > 0 || untypedLegacy.length > 0)) {
		const mcpPids = [...mcpEntries, ...untypedLegacy].map((entry) => entry.pid).join(', ');
		const webPids = webEntries.map((entry) => entry.pid).join(', ');
		lead = `Stopped waiting for assistant disconnect (role: mcp, PID ${mcpPids}) and web runtime stop (role: web, PID ${webPids}). Quit the assistant app and stop the Saturday server, then retry.`;
	} else if (mcpEntries.length > 0 || untypedLegacy.length > 0) {
		const mcpPids = [...mcpEntries, ...untypedLegacy].map((entry) => entry.pid).join(', ');
		lead = `Stopped waiting for assistant disconnect (role: mcp, PID ${mcpPids}). Quit the assistant app or disconnect Saturday, then retry.`;
	} else {
		lead =
			'Could not verify whether Saturday processes stopped (unverified process lease). Resolve the lease below, then retry.';
	}
	throw Object.assign(new Error(`${lead}${extra ? ` ${extra}` : ''}`), { code: 'MCP_CONNECTED' });
}
function isTransientProbeReason(reason) {
	return (
		reason === 'probe_timeout' ||
		reason === 'truncated_response' ||
		reason === 'web_health_unavailable' ||
		(typeof reason === 'string' && reason.startsWith('probe_error:'))
	);
}
function partitionTransientPreflight(preflight, verifiedMcp, verifiedWeb) {
	const hardUnknown = [];
	const transientMcp = [];
	let transientWebPending = false;
	for (const entry of preflight.unknown) {
		const key = entry.pid && entry.instance_id ? `${entry.pid}:${entry.instance_id}` : null;
		if (key && verifiedMcp.has(key) && isTransientProbeReason(entry.reason)) {
			transientMcp.push(verifiedMcp.get(key));
		} else if (
			verifiedWeb &&
			entry.pid === verifiedWeb.pid &&
			entry.instance_id === verifiedWeb.instance_id &&
			isTransientProbeReason(entry.reason)
		) {
			transientWebPending = true;
		} else {
			hardUnknown.push(entry);
		}
	}
	const hardBlocking = [
		...preflight.legacy,
		...preflight.oldMcp,
		...hardUnknown,
		...preflight.unmanagedWeb
	];
	const blockedKind =
		preflight.unmanagedWeb.length > 0
			? 'unmanaged_web'
			: preflight.oldMcp.length > 0 || preflight.legacy.length > 0
				? 'old_runtime'
				: hardUnknown.length > 0
					? 'unverified'
					: null;
	return {
		hardOk: hardBlocking.length === 0,
		hardPreflight: {
			...preflight,
			unknown: hardUnknown,
			blocking: hardBlocking,
			blockedKind
		},
		transientMcp,
		transientWebPending
	};
}
async function isSameInstallationHealthStopped(config, port) {
	if (!port) return true;
	try {
		const response = await fetch(`http://127.0.0.1:${port}/health`, {
			signal: AbortSignal.timeout(400)
		});
		if (response.ok) {
			const h = await response.json().catch(() => null);
			if (h?.app === 'saturday' && h?.installation_id === config.installation_id) {
				return false;
			}
		}
	} catch {
		// Listener closed as expected.
	}
	return true;
}
async function waitForWebStopped(config, { supervisorPid, childPid, port, timeoutMs = 15000 }) {
	const deadline = Date.now() + timeoutMs;
	const paths = serverPaths();
	const controllerLock = join(paths.root, 'controller.lock');
	while (Date.now() < deadline) {
		const supAlive = Boolean(supervisorPid && alive(supervisorPid));
		const webAlive = Boolean(childPid && alive(childPid));
		const summary = serverSummary();
		const lockClear = inspectDirectoryLock(controllerLock).clear;
		const healthStopped =
			!supAlive && !webAlive && !summary.managed && lockClear
				? await isSameInstallationHealthStopped(config, port)
				: false;
		if (!supAlive && !webAlive && !summary.managed && lockClear && healthStopped) {
			try {
				await assertClientsStopped(config);
				return;
			} catch {
				// Wait for web lease file cleanup to finish within the stop deadline.
			}
		}
		await pause(100);
	}
	await assertClientsStopped(config);
	const finalHealthStopped = await isSameInstallationHealthStopped(config, port);
	if (
		(supervisorPid && alive(supervisorPid)) ||
		(childPid && alive(childPid)) ||
		serverSummary().managed ||
		!inspectDirectoryLock(controllerLock).clear ||
		!finalHealthStopped
	) {
		throw new Error('The UI has not stopped cleanly. Inspect server logs before retrying.');
	}
}
async function assertSourcePublicationSafe(config, candidate) {
	const protectedKeys = [
		config.data_root,
		config.files,
		config.extension_state,
		config.extension_code,
		config.descriptor_path
	];
	const tracked = (await command('git', ['ls-files', '-z'], { cwd: config.code_root }))
		.split('\0')
		.filter(Boolean);
	for (const path of protectedKeys) {
		const key = relative(config.code_root, path).split(sep).join('/');
		if (
			!key.startsWith('../') &&
			!key.startsWith('/') &&
			(tracked.some((p) => p === key || p.startsWith(key + '/')) ||
				existsSync(join(candidate, key)))
		)
			throw new Error('Incoming/source tracked files overlap stored data. Publication stopped.');
	}
}
async function proveInstallUnchanged(config, journal) {
	try {
		if (!journal || journal.phase !== 'prepared') return false;
		if (
			typeof journal.original_fingerprint !== 'string' ||
			!SHA256_RE.test(journal.original_fingerprint) ||
			!journal.original_descriptor ||
			typeof journal.original_descriptor !== 'object'
		)
			return false;
		if (!existsSync(config.code_root)) return false;
		const codeStat = await fs.lstat(config.code_root);
		if (!codeStat.isDirectory() || codeStat.isSymbolicLink()) return false;
		if (journal.previous && existsSync(journal.previous)) return false;
		if (!journal.candidate || !existsSync(journal.candidate)) return false;
		const candidateStat = await fs.lstat(journal.candidate);
		if (!candidateStat.isDirectory() || candidateStat.isSymbolicLink()) return false;
		const liveDescriptor = readJson(config.descriptor_path);
		if (!liveDescriptor || !isDeepStrictEqual(liveDescriptor, journal.original_descriptor))
			return false;
		if (config.mode === 'source') {
			const head = await command('git', ['rev-parse', 'HEAD'], { cwd: config.code_root });
			if (head !== journal.previous_head) return false;
		}
		const liveFingerprint = await codeFingerprint(config.code_root);
		return liveFingerprint === journal.original_fingerprint;
	} catch {
		return false;
	}
}
async function publish(
	config,
	app,
	previous,
	target,
	journal,
	writeJournal,
	{ renameFn = fs.rename, onBeforeFirstRename } = {}
) {
	const buildDirty = target.local_source ? (target.dirty ?? null) : target.commit ? false : null;
	const clearsData = Boolean(config.data_deleted || journal.reset_data);
	const next = {
		...config,
		...(journal.runtime
			? {
					node_path: journal.runtime.node_path,
					runtime_root: journal.runtime.runtime_root,
					runtime_owned: journal.runtime.runtime_owned,
					runtime_history: journal.runtime.runtime_history
				}
			: {}),
		build: {
			id: target.local_id || (target.commit ? `dev.${target.commit.slice(0, 12)}` : 'development'),
			commit: target.commit || null,
			dirty: buildDirty
		},
		release: journal.reset_data ? null : target.kind === 'release' ? target.release : null,
		distribution: journal.reset_data ? 'development' : target.kind,
		uninstalled: false,
		...(journal.reset_data ? { tracking_ref: validateBranchRef(target.ref) } : {}),
		...(clearsData
			? { initialized: { database: false, files: false, extensions: false, access: false } }
			: {})
	};
	journal.original_descriptor = readJson(config.descriptor_path);
	journal.original_fingerprint = existsSync(config.code_root)
		? await codeFingerprint(config.code_root)
		: null;
	if (config.mode === 'managed') {
		if (
			config.code_root !== join(dirname(config.descriptor_path), 'app') ||
			config.code_owned !== true
		)
			throw new Error('Application ownership is uncertain; publication stopped.');
		journal.previous = previous;
		journal.candidate = app;
		journal.next = next;
		journal.phase = 'prepared';
		await writeJournal();
		if (onBeforeFirstRename) await onBeforeFirstRename(journal);
		if (existsSync(config.code_root)) {
			await renameFn(config.code_root, previous);
			// Retention orders previous builds by when they were replaced.
			const now = new Date();
			await fs.utimes(previous, now, now);
		}
		journal.phase = 'old_saved';
		await writeJournal();
		await renameFn(app, config.code_root);
	} else {
		await assertSourcePublicationSafe(config, app);
		journal.previous = previous;
		journal.candidate = app;
		journal.next = next;
		journal.previous_head = await command('git', ['rev-parse', 'HEAD'], { cwd: config.code_root });
		journal.phase = 'prepared';
		await writeJournal();
		if (onBeforeFirstRename) await onBeforeFirstRename(journal);
		if (!journal.source_repair) {
			await command(
				'git',
				['fetch', '--no-tags', `https://github.com/${repository}.git`, target.commit],
				{ cwd: config.code_root }
			);
			await command('git', ['checkout', '--detach', target.commit], { cwd: config.code_root });
		}
		await fs.mkdir(previous, { recursive: true });
		for (const name of ['build', 'node_modules']) {
			if (existsSync(join(config.code_root, name)))
				await renameFn(join(config.code_root, name), join(previous, name));
			await renameFn(join(app, name), join(config.code_root, name));
		}
	}
	journal.phase = 'published';
	await writeJournal();
	await atomicJson(config.descriptor_path, next);
	return next;
}
async function restoreMaintenanceRecord(config, maintenance) {
	if (!maintenance || typeof maintenance !== 'object' || !maintenance.token)
		throw branchError(
			'RESET_FAILED',
			'Branch data reset failed. Keep your downloaded backup and run Repair to finish.'
		);
	try {
		await atomicJson(join(config.data_root, 'server.state', 'maintenance.json'), maintenance);
	} catch {
		throw branchError(
			'RESET_FAILED',
			'Branch data reset failed. Keep your downloaded backup and run Repair to finish.'
		);
	}
}
async function completePublicationReset(journal, writeJournal, hooks = {}) {
	if (!journal?.reset_data) return;
	const config = journal.next;
	validateResetOwnership(config);
	if (
		!Array.isArray(journal.reset_roots) ||
		journal.reset_roots.length !== 2 ||
		journal.reset_roots[0] !== config.data_root ||
		journal.reset_roots[1] !== config.extension_code
	)
		throw branchError(
			'RESET_OWNERSHIP',
			'Reset recovery paths do not match this installation. Preserve recovery for manual review.'
		);
	if (!['pending', 'deleting', 'complete'].includes(journal.reset_phase))
		throw new Error('Update recovery reset state is invalid. Preserve recovery for manual review.');
	if (journal.reset_phase === 'complete') {
		await restoreMaintenanceRecord(config, journal.maintenance);
		return;
	}
	await atomicJson(config.descriptor_path, config);
	journal.reset_phase = 'deleting';
	await writeJournal();
	await resetLiveData(config, {
		onRemoveRoot: hooks.onRemoveRoot,
		onAfterDataRootRemoved: () => restoreMaintenanceRecord(config, journal.maintenance)
	});
	journal.reset_phase = 'complete';
	await writeJournal();
}
async function finishPublication(
	journal,
	run,
	writeJournal,
	retryPdf = false,
	liveSetupHooks = {}
) {
	if (journal.reset_data && journal.reset_phase !== 'complete')
		throw new Error('Update recovery reset state is invalid. Preserve recovery for manual review.');
	const config = journal.next;
	Object.assign(process.env, installationEnvironment(config), {
		SATURDAY_BUILD_COMMIT: config.build.commit || '',
		SATURDAY_BUILD_DIRTY: dirtyEnvValue(config.build.dirty),
		SATURDAY_BUILD_ID: config.build.id?.startsWith('local.') ? config.build.id : ''
	});
	journal.phase = 'migrating';
	await writeJournal();
	const liveSetupPath = config?.descriptor_path ? operationPaths(config).live_setup : null;
	try {
		await run(
			config.node_path,
			[
				join(config.code_root, 'scripts/setup.mjs'),
				'--skip-dependencies',
				'--skip-build',
				...(retryPdf ? [] : ['--skip-pdf'])
			],
			{
				cwd: config.code_root,
				env: {
					...process.env,
					SATURDAY_ALLOW_LAUNCHER_CONFLICT: '1',
					...(liveSetupPath
						? {
								SATURDAY_LIVE_SETUP_IDENTITY_PATH: liveSetupPath,
								SATURDAY_LIVE_SETUP_OPERATION_ID: journal.operation_id || ''
							}
						: {})
				}
			},
			{
				onSpawn: async (pid) => {
					journal.live_setup = {
						pid,
						started_at: new Date().toISOString(),
						operation_id: journal.operation_id
					};
					await writeJournal();
					if (liveSetupHooks.onSpawn) await liveSetupHooks.onSpawn(journal.live_setup);
				}
			}
		);
	} finally {
		if (liveSetupPath) await fs.rm(liveSetupPath, { force: true }).catch(() => {});
		if (journal.live_setup) {
			journal.live_setup = null;
			await writeJournal();
			if (liveSetupHooks.onExit) await liveSetupHooks.onExit();
		}
	}
	const result = JSON.parse(await fs.readFile(config.descriptor_path, 'utf8'));
	result.release = config.release;
	result.distribution = config.distribution;
	result.build = config.build;
	if (config.tracking_ref !== undefined) result.tracking_ref = config.tracking_ref;
	result.uninstalled = false;
	result.data_deleted = false;
	result.code_fingerprint = await codeFingerprint(result.code_root);
	await atomicJson(config.descriptor_path, result);
	if (journal.config.node_path !== result.node_path) {
		await refreshLoginStartup(journal.config, result, journal.login?.enabled === true);
		if (journal.config.desktop_shortcut && existsSync(journal.config.desktop_shortcut))
			await createDesktopShortcut();
	}
	journal.phase = 'complete';
	await writeJournal();
	return result;
}
export async function executeOperation(
	id,
	{
		downloadSource,
		copySource,
		run,
		resolveTarget = selectTarget,
		request = github,
		onRun,
		onBeforePublish,
		onAfterPublish,
		onAfterFenceClaim,
		onAfterCommitExit,
		onBeforeBackup,
		onBeforePromotePersistent,
		onRemoveRoot,
		onJournalWrite,
		getLoginStartupStatus = loginStartupStatus,
		startServerFn = startServer,
		stopForUpdateFn = stopForUpdate,
		reserveStartLockFn = reserveStartLock,
		renameFn = fs.rename,
		rmFn = fs.rm,
		uninstallRetryDelaysMs = [100, 200, 400, 600, 800],
		drainTimeoutMs = 120000,
		retireTimeoutMs = 15000,
		stopTimeoutMs = 15000,
		preflightOptions = {}
	} = {}
) {
	const paths = operationPaths();
	const release = await acquireDirectoryLock(paths.lock);
	let state = readJson(paths.status);
	if (!state || state.id !== id || state.installation_id !== getInstallation().installation_id) {
		await release();
		throw new Error('The queued operation no longer matches this installation.');
	}
	let config = state.config,
		admission = null,
		updateClaim = null,
		startLock = null,
		wasRunning = false,
		published = false,
		target = state.selected?.target ?? null,
		journal = readJson(paths.journal),
		buffer = '';
	const releaseMaintenanceClaim = async () => {
		if (updateClaim) {
			const c = updateClaim;
			updateClaim = null;
			await c.release();
		}
		if (admission) {
			const a = admission;
			admission = null;
			await a();
		}
		delete process.env.SATURDAY_MAINTENANCE_TOKEN;
	};
	const saveState = async () => {
		state.revision = (Number.isSafeInteger(state.revision) ? state.revision : 1) + 1;
		await atomicJson(paths.status, state);
	};
	const update = async (status, step, extra = {}) => {
		Object.assign(state, { status, step, ...extra });
		await saveState();
	};
	// Writes run one at a time, in order, so the log is never truncated by an older snapshot.
	let logWrite = Promise.resolve();
	const record = (chunk) => {
		buffer = (buffer + String(chunk)).slice(-1024 * 1024);
		const snapshot = buffer;
		logWrite = logWrite
			.then(() => fs.writeFile(state.log, snapshot, { mode: 0o600 }))
			.catch(() => {});
	};
	// Child setup logs are bounded and retained outside replaceable code.
	const spawnAndLog = async (cmd, args, options = {}, hooks = {}) => {
		const child = spawn(cmd, args, {
			...options,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		for (const stream of [child.stdout, child.stderr]) stream.on('data', record);
		const closed = new Promise((res, rej) => {
			child.once('error', rej);
			child.once('close', (code, signal) =>
				code === 0 ? res() : rej(new Error(`Command failed (${code ?? signal}). See ${state.log}.`))
			);
		});
		closed.catch(() => {});
		await new Promise((res, rej) => {
			child.once('spawn', () => res());
			child.once('error', rej);
		});
		if (hooks?.onSpawn && child.pid) {
			try {
				await hooks.onSpawn(child.pid);
			} catch (err) {
				if (child.exitCode === null && child.signalCode === null) {
					try {
						child.kill('SIGTERM');
					} catch {
						// Child may have already exited.
					}
					const killer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							try {
								child.kill('SIGKILL');
							} catch {
								// Best-effort forced termination.
							}
						}
					}, 5000);
					killer.unref?.();
					await closed.catch(() => {});
					clearTimeout(killer);
				}
				throw err;
			}
		}
		await closed;
	};
	const loggingRun = async (cmd, args, options = {}, hooks = {}) => {
		if (onRun)
			return onRun(cmd, args, options, (c, a, o, h = hooks) => spawnAndLog(c, a, o, h), hooks);
		return spawnAndLog(cmd, args, options, hooks);
	};
	const liveSetupHooks = {
		onSpawn: async (liveSetup) => {
			state.live_setup = liveSetup;
			await saveState();
		},
		onExit: async () => {
			state.live_setup = null;
			await saveState();
		}
	};
	const writeJournal = async () => {
		await atomicJson(paths.journal, journal);
		if (onJournalWrite) await onJournalWrite(journal);
	};
	let gateway;
	const browserOrigin = readJson(serverPaths().record)?.url;
	process.env.SATURDAY_SERVER_TOKEN ||= readJson(serverPaths().record)?.token || '';
	if (browserOrigin && process.env.SATURDAY_SERVER_TOKEN && !readAccessSettings().password) {
		gateway = createServer((request, response) => {
			const name = accessCookieName('control');
			const cookie = (request.headers.cookie || '')
				.split(';')
				.map((part) => part.trim())
				.find((part) => part.startsWith(name + '='))
				?.slice(name.length + 1);
			if (
				request.method !== 'GET' ||
				request.url !== `/status?id=${id}` ||
				request.headers.origin !== browserOrigin ||
				!validServerSession(cookie)
			) {
				response.writeHead(403);
				response.end();
				return;
			}
			response.writeHead(200, {
				'content-type': 'application/json',
				'cache-control': 'no-store',
				'access-control-allow-origin': browserOrigin,
				'access-control-allow-credentials': 'true',
				vary: 'Origin'
			});
			const op = operationStatus();
			let view = null;
			try {
				view = readUpdateView(getInstallation());
			} catch {
				// Return operation status even if view cannot be derived during transition.
			}
			response.end(JSON.stringify(op ? { ...op, update_view: view } : null));
		});
		await new Promise((res, rej) => {
			gateway.once('error', rej);
			gateway.listen(0, '127.0.0.1', res);
		});
		state.poll_url = `http://127.0.0.1:${gateway.address().port}/status?id=${id}`;
		await saveState();
	}
	try {
		validateInstallation(config);
		Object.assign(process.env, installationEnvironment(config));
		if (state.operation === 'repair' && journal) {
			const liveSetup = await inspectLiveSetup(config, state, journal);
			if (liveSetup.active)
				throw branchError(
					'LIVE_SETUP_ACTIVE',
					liveSetup.pid
						? `Live storage setup (PID ${liveSetup.pid}) is still running. Wait for it to finish before running Repair.`
						: 'Live storage setup is still running. Wait for it to finish before running Repair.'
				);
			await update('staging', 'Repairing interrupted publication');
			wasRunning = journal.was_running;
			if (journal.original_endpoint && !state.original_endpoint)
				state.original_endpoint = journal.original_endpoint;
			startLock = await reserveStartLockFn();
			await stopOwnedServer();
			await assertClientsStopped(config);
			admission = await claimInstallationMaintenance({ persistent: true, recover: true });
			const repairMaintenance = readJson(serverPaths().maintenance);
			process.env.SATURDAY_MAINTENANCE_TOKEN = repairMaintenance.token;
			if (journal.reset_data && journal.reset_phase === 'pending')
				await assertClientsStopped(config);
			if (
				journal.installation_id !== config.installation_id ||
				journal.format !== 'saturday.update-publication' ||
				journal.version !== 1
			)
				throw new Error('Unrecognized update journal. Retain it for reviewed recovery.');
			if (
				!/^[a-f0-9-]{36}$/.test(journal.operation_id || '') ||
				journal.previous !== join(paths.root, `previous-${journal.operation_id}`) ||
				journal.candidate !== join(paths.root, `work-${journal.operation_id}`, 'app') ||
				!['prepared', 'old_saved', 'published', 'migrating', 'complete'].includes(journal.phase)
			)
				throw new Error(
					'Update recovery paths/state are invalid. Preserve recovery for manual review.'
				);
			for (const key of [
				'code_root',
				'data_root',
				'database',
				'files',
				'files_state',
				'database_backups',
				'database_restore',
				'file_backups',
				'extension_state',
				'extension_code',
				'extension_backups',
				'logs'
			])
				if (journal.config[key] !== config[key] || journal.next[key] !== config[key])
					throw new Error('Update recovery cannot relocate storage or change runtime ownership.');
			validateInstallation(journal.next);
			if (journal.reset_data) {
				validateResetOwnership(journal.next);
				if (
					!Array.isArray(journal.reset_roots) ||
					journal.reset_roots.length !== 2 ||
					journal.reset_roots[0] !== config.data_root ||
					journal.reset_roots[1] !== config.extension_code ||
					!['pending', 'deleting', 'complete'].includes(journal.reset_phase)
				)
					throw new Error(
						'Update recovery reset state is invalid. Preserve recovery for manual review.'
					);
				if (['migrating', 'complete'].includes(journal.phase) && journal.reset_phase !== 'complete')
					throw new Error(
						'Update recovery reset state is invalid. Preserve recovery for manual review.'
					);
				journal.maintenance = repairMaintenance;
				await writeJournal();
			}
			if (journal.next.node_path !== journal.config.node_path) {
				const runtime = journal.runtime;
				if (
					!runtime?.runtime_owned ||
					!runtime.runtime_root.startsWith(
						join(dirname(config.descriptor_path), 'runtime') + sep
					) ||
					runtime.node_path !== journal.next.node_path ||
					readJson(join(runtime.runtime_root, 'saturday-runtime.json'))?.installation_id !==
						config.installation_id
				)
					throw new Error('Recovery runtime ownership is invalid.');
			}
			for (const path of [journal.candidate, journal.previous, config.code_root])
				if (existsSync(path) && (await fs.lstat(path)).isSymbolicLink())
					throw new Error('Recovery cannot follow a linked code directory.');
			// Finish publication idempotently; never restore old code after migration began.
			if (config.mode === 'managed' && ['prepared', 'old_saved'].includes(journal.phase)) {
				if (!existsSync(config.code_root) && existsSync(journal.candidate))
					await fs.rename(journal.candidate, config.code_root);
				else if (
					journal.phase === 'prepared' &&
					existsSync(journal.candidate) &&
					existsSync(config.code_root)
				) {
					await fs.rename(config.code_root, journal.previous);
					await fs.rename(journal.candidate, config.code_root);
				}
				journal.phase = 'published';
				await writeJournal();
				await atomicJson(config.descriptor_path, journal.next);
			} else if (
				config.mode === 'source' &&
				journal.phase !== 'published' &&
				journal.phase !== 'migrating' &&
				journal.phase !== 'complete'
			)
				throw new Error(
					'Interrupted source publication needs reviewed Git/artifact recovery using the retained previous HEAD and build. Data is retained.'
				);
			await completePublicationReset(journal, writeJournal, { onRemoveRoot });
			config = await finishPublication(
				journal,
				loggingRun,
				writeJournal,
				state.retry_pdf,
				liveSetupHooks
			);
			published = true;
		} else if (state.operation === 'uninstall') {
			const targets = ownedRemovalTargets(config, state.delete_data);
			await assertSafeRemoval(targets);
			wasRunning = await stopOwnedServer();
			await assertClientsStopped(config);
			admission = await claimInstallationMaintenance({ persistent: true });
			process.env.SATURDAY_MAINTENANCE_TOKEN = readJson(serverPaths().maintenance).token;
			await update('removing', 'Removing owned application and integrations');
			const issues = [];
			let launcherCheck = { exists: false, owned: false, path: null };
			try {
				await setLoginStartup(false);
			} catch (e) {
				issues.push(e.message);
			}
			try {
				await removeDesktopShortcut();
			} catch (e) {
				issues.push(e.message);
			}
			try {
				launcherCheck = verifyManagedMcpEntryOwnership(config);
			} catch (e) {
				if (e?.code === 'MCP_LAUNCHER_CONFLICT') {
					const entryPath = managedMcpEntryPath(config);
					issues.push(
						`${e.message} Review, move, or remove ${entryPath || 'mcp-entry.mjs'} manually, then retry Uninstall.`
					);
				} else {
					issues.push(e.message);
				}
			}
			// A failed startup or launcher ownership check must not leave a registration pointing at deleted code.
			if (issues.length) {
				const joined = issues.join(' ').replace(/\.+$/, '');
				throw new Error(
					`Integration cleanup incomplete: ${joined}. Owned code/data retained; retry repair/removal.`
				);
			}
			if (state.delete_data) {
				for (const name of await fs.readdir(paths.root)) {
					if (
						/^(work|previous)-[a-f0-9-]{36}$/.test(name) ||
						/^retained-extension-[a-f0-9-]{36}\.sqlite$/.test(name)
					)
						targets.push(join(paths.root, name));
				}
			}
			const allTargets = [
				...(launcherCheck.exists && launcherCheck.path ? [launcherCheck.path] : []),
				...targets
			];
			// Publish the uninstall tombstone before unlinking the launcher or owned targets so any racing launcher exits.
			config.uninstalled = true;
			config.uninstall = {
				status: 'removing',
				delete_data: state.delete_data,
				targets: allTargets,
				removed: []
			};
			await atomicJson(config.descriptor_path, config);

			const isSharingViolation = (err) =>
				Boolean(err && ['EBUSY', 'EPERM', 'EACCES'].includes(err.code));
			const removeWithSharingRetry = async (targetPath, removeAction) => {
				let lastError = null;
				for (let attempt = 0; attempt <= uninstallRetryDelaysMs.length; attempt++) {
					try {
						await removeAction();
						return;
					} catch (err) {
						lastError = err;
						if (!isSharingViolation(err) || attempt === uninstallRetryDelaysMs.length) {
							break;
						}
						await pause(uninstallRetryDelaysMs[attempt]);
					}
				}
				if (isSharingViolation(lastError)) {
					const message = `Owned Saturday file is in use (${targetPath}, ${lastError.code}). Disconnect Saturday in your assistant client and finish Uninstall.`;
					config.uninstall.status = 'partial';
					config.uninstall.failed_target = targetPath;
					config.uninstall.error_code = 'FILE_IN_USE';
					config.uninstall.error = message;
					await atomicJson(config.descriptor_path, config);
					throw branchError('FILE_IN_USE', message);
				}
				throw lastError;
			};

			if (launcherCheck.exists && launcherCheck.path) {
				await removeWithSharingRetry(launcherCheck.path, async () => {
					await removeManagedMcpEntry(config);
				});
				config.uninstall.removed.push(launcherCheck.path);
				await atomicJson(config.descriptor_path, config);
			}
			for (const path of targets) {
				await assertSafeRemoval([path]);
				await removeWithSharingRetry(path, async () => {
					await rmFn(path, { recursive: true, force: true });
				});
				config.uninstall.removed.push(path);
				await atomicJson(config.descriptor_path, config);
			}
			config.uninstalled = true;
			config.data_deleted = state.delete_data;
			if (state.delete_data)
				config.initialized = { database: false, files: false, extensions: false, access: false };
			config.uninstall.status = 'complete';
			await atomicJson(config.descriptor_path, config);
			await update(
				'complete',
				state.delete_data
					? 'Saturday and owned data removed'
					: 'Saturday removed; data and backups retained',
				{
					completed_at: new Date().toISOString(),
					retained_paths: state.delete_data ? [] : [config.data_root, config.extension_code],
					reconnect_required: true
				}
			);
			return;
		} else {
			if (state.operation === 'repair' && config.mode === 'source')
				state.source ||= config.code_root;
			const isBranchSwitch = state.operation === 'update' && state.reset_data === true;
			const clearsData = Boolean(isBranchSwitch || config.data_deleted);
			const selected = state.selected;
			target = selected?.target;
			let preStagePreflight = null;
			if (isBranchSwitch) {
				validateResetOwnership(config);
				try {
					await assertSafeRemoval([config.data_root, config.extension_code]);
				} catch (e) {
					throw branchError('RESET_UNSAFE', e.message);
				}
				const bs = state.branch_switch;
				if (
					!bs ||
					!BRANCH_REFS.includes(bs.ref) ||
					!SHA_RE.test(bs.commit || '') ||
					selected?.purpose !== 'branch-switch' ||
					selected.id !== bs.check_id ||
					selected.target?.ref !== bs.ref ||
					selected.target?.commit !== bs.commit ||
					!selected.target?.requirements?.storage
				)
					throw branchError(
						'SWITCH_CHECK',
						'The branch review is stale or changed. Choose the branch again.'
					);
				const current = await localCodeState(config);
				if (current.dirty || current.fingerprint !== selected.local.fingerprint)
					throw new Error('Installed source changed after the check. Preserve it and check again.');
				const liveCommit = await resolveBranchCommit(bs.ref, request);
				if (liveCommit !== bs.commit)
					throw branchError(
						'BRANCH_CHANGED',
						'The branch changed on GitHub. Review it and download a new backup; no substitute was installed.'
					);
				target = { ...selected.target, ref: bs.ref, commit: bs.commit };
			} else if (state.operation === 'update') {
				const current = await localCodeState(config);
				if (current.dirty || current.fingerprint !== selected.local.fingerprint)
					throw new Error('Installed source changed after the check. Preserve it and check again.');
				const preflightBeforeStage = await inspectUpdatePreflightLeases(config, preflightOptions);
				if (!preflightBeforeStage.ok) {
					throw formatPreflightBlockError(preflightBeforeStage);
				}
				preStagePreflight = preflightBeforeStage;
				const fresh = await resolveTarget(config);
				if (
					fresh.commit !== target.commit ||
					fresh.release !== target.release ||
					fresh.metadata_digest !== target.metadata_digest
				)
					throw new Error(
						'The update check changed upstream. Check again; no substitute was installed.'
					);
			} else if (state.source) {
				const sourceFingerprintBefore = await codeFingerprint(state.source);
				const gitIdentity = await captureGitIdentity(state.source);
				target = {
					kind: 'development',
					commit: gitIdentity.commit,
					dirty: gitIdentity.dirty,
					local_source: true,
					source_fingerprint: sourceFingerprintBefore
				};
			} else if (config.build?.commit)
				target = {
					kind: config.release ? 'release' : 'development',
					release: config.release,
					commit: config.build.commit
				};
			else
				throw new Error(
					'Repair needs --source for a build with unknown source identity. No data was reset.'
				);
			await update('staging', 'Downloading and building the checked candidate', { target });
			const work = join(paths.root, `work-${id}`);
			await fs.mkdir(work, { recursive: true });
			const app = join(work, 'app'),
				workspace = join(work, 'workspace');
			const source = state.source
				? { source: state.source }
				: await downloadSource(work, target.commit);
			await copySource(source.source, app);
			if (target.local_source) {
				const copiedFingerprint = await codeFingerprint(app);
				if (
					target.source_fingerprint &&
					(await codeFingerprint(state.source)) !== target.source_fingerprint
				)
					throw new Error('Source changed while staging; publication stopped.');
				target.local_id = `local.${copiedFingerprint.slice(0, 12)}`;
			}
			if (isBranchSwitch) {
				await fs.mkdir(join(workspace, 'data'), { recursive: true });
				await fs.mkdir(join(workspace, 'extensions'), { recursive: true });
			} else {
				await stageExtensions(config, workspace);
			}
			const pkg = JSON.parse(await fs.readFile(join(app, 'package.json'), 'utf8'));
			validateDistribution(pkg.saturday);
			if (!isBranchSwitch) {
				if (readAccessSettings().allow_lan && pkg.saturday.lan_api !== 1)
					throw new Error(
						'This candidate does not support saved LAN preferences. Disable LAN and restart before changing to this build.'
					);
				if (readAccessSettings().password && pkg.saturday.access_api !== 1)
					throw new Error(
						'This candidate does not support password login. Keep the current build or explicitly disable password login before changing to an older build.'
					);
				if (state.operation === 'update' && pkg.saturday.strict_port_api !== 1)
					throw branchError(
						'CANDIDATE_METADATA',
						'This candidate does not support strict-port update restarts. Keep the current build or choose a newer build.'
					);
				if (
					state.operation === 'update' &&
					config.mode === 'managed' &&
					config.mcp_launcher &&
					pkg.saturday.mcp_launcher_api !== config.mcp_launcher.contract_version
				)
					throw branchError(
						'CANDIDATE_METADATA',
						'This candidate does not support the installed managed MCP launcher contract. Keep the current build or choose a compatible build.'
					);
			}
			if (
				pkg.name !== 'saturday' ||
				pkg.engines?.node !== `>=${pkg.saturday.node_minimum}` ||
				(target.kind === 'release' && pkg.version !== target.release) ||
				(isBranchSwitch &&
					!isDeepStrictEqual(pkg.saturday.storage, selected.target.requirements.storage))
			)
				throw branchError(
					'CANDIDATE_METADATA',
					'Candidate package/version/runtime metadata differs from the checked build.'
				);
			if (pkg.saturday?.installation_api !== 1)
				throw new Error(
					'This candidate does not support the installed maintenance/update contract. Keep the current app and choose a compatible build.'
				);
			const runtime = await prepareRuntime(config, pkg.saturday);
			let npmBin;
			try {
				npmBin = resolveNpmCli(runtime);
			} catch (e) {
				if (!onRun) throw e;
				npmBin = 'npm';
			}
			const env = stageEnvironment(runtime, app, workspace, target);
			await loggingRun(runtime.node_path, [npmBin, 'ci'], {
				cwd: app,
				env: { ...env, PUPPETEER_SKIP_DOWNLOAD: 'true' }
			});
			await loggingRun(runtime.node_path, [npmBin, 'run', 'build'], { cwd: app, env });
			if (
				state.operation === 'update' &&
				(await localCodeState(config)).fingerprint !== selected.local.fingerprint
			)
				throw new Error('Source changed while staging; publication stopped.');
			startLock = await reserveStartLockFn();
			const isOrdinaryUpdate = state.operation === 'update' && !isBranchSwitch;
			let controllerMaintenance = null;
			if (isOrdinaryUpdate) {
				const liveServer = serverSummary();
				if (liveServer.managed) {
					const savedAllowLan = Boolean(readAccessSettings().allow_lan);
					if (savedAllowLan !== Boolean(liveServer.allow_lan))
						throw branchError(
							'LAN_RESTART_REQUIRED',
							'Saved LAN access differs from the running server. Restart Saturday in Server settings before updating so network access does not change unexpectedly.'
						);
					state.original_endpoint = {
						port: liveServer.port,
						allowLan: Boolean(liveServer.allow_lan),
						generation: liveServer.generation
					};
					await saveState();
				}
				const expectedGen = state.original_endpoint?.generation ?? null;
				const drainDeadline = Date.now() + drainTimeoutMs;
				updateClaim = await claimInstallationMaintenance({
					persistent: false,
					operationId: id,
					drainDeadline
				});
				process.env.SATURDAY_MAINTENANCE_TOKEN = updateClaim.token;
				if (onAfterFenceClaim) await onAfterFenceClaim({ claim: updateClaim, state });

				const assertExpectedGeneration = () => {
					if (!expectedGen) return;
					const latestServer = serverSummary();
					if (latestServer.managed && latestServer.generation !== expectedGen) {
						throw branchError(
							'SERVER_GENERATION_MISMATCH',
							'Saturday restarted while staging the update. Check status and retry.'
						);
					}
				};
				const assertSavedAccessAtCutover = () => {
					const savedAccess = readAccessSettings();
					const latestServer = serverSummary();
					if (
						latestServer.managed &&
						Boolean(savedAccess.allow_lan) !== Boolean(latestServer.allow_lan)
					) {
						throw branchError(
							'LAN_RESTART_REQUIRED',
							'Saved LAN access differs from the running server. Restart Saturday in Server settings before updating so network access does not change unexpectedly.'
						);
					}
					if (state.initiated_by === 'lan') {
						if (!savedAccess.allow_lan || !savedAccess.password) {
							throw branchError(
								'LAN_ACCESS_REVOKED',
								'Saved LAN or password access changed before updating. Review access settings on the server computer and check again.'
							);
						}
						if (latestServer.managed && !latestServer.allow_lan) {
							throw branchError(
								'LAN_RESTART_REQUIRED',
								'Saved LAN access differs from the running server. Restart Saturday in Server settings before updating so network access does not change unexpectedly.'
							);
						}
					}
				};
				assertExpectedGeneration();
				assertSavedAccessAtCutover();
				const verifiedMcp = new Map();
				for (const entry of preStagePreflight?.capableMcp ?? []) {
					verifiedMcp.set(`${entry.pid}:${entry.instance_id}`, entry);
				}
				let verifiedWeb = preStagePreflight?.expectedWeb
					? {
							pid: preStagePreflight.expectedWeb.pid,
							instance_id: preStagePreflight.expectedWeb.instance_id,
							server_generation: preStagePreflight.expectedWeb.server_generation
						}
					: null;
				const fencedPreflight = await inspectUpdatePreflightLeases(config, preflightOptions);
				for (const entry of fencedPreflight.capableMcp) {
					verifiedMcp.set(`${entry.pid}:${entry.instance_id}`, entry);
				}
				if (fencedPreflight.expectedWeb) {
					verifiedWeb = {
						pid: fencedPreflight.expectedWeb.pid,
						instance_id: fencedPreflight.expectedWeb.instance_id,
						server_generation: fencedPreflight.expectedWeb.server_generation
					};
				}
				const {
					hardOk: fencedHardOk,
					hardPreflight: fencedHardPreflight,
					transientMcp: fencedTransientMcp
				} = partitionTransientPreflight(fencedPreflight, verifiedMcp, verifiedWeb);
				if (!fencedHardOk) {
					throw formatPreflightBlockError(fencedHardPreflight);
				}

				const initialMcpTotal = fencedPreflight.capableMcp.length + fencedTransientMcp.length;
				const initialStep = initialMcpTotal
					? `Waiting for active work and connected assistants to finish (0/${initialMcpTotal} quiet)`
					: 'Waiting for active web and backup work to finish';
				await update('waiting_for_disconnect', initialStep, {
					drain: {
						phase: 'draining',
						quiet: 0,
						total: initialMcpTotal,
						web_busy: false,
						backup_busy: false
					}
				});

				let lastProgressStep = initialStep;
				const quietResult = await updateClaim.waitForQuiet({
					checkQuiet: async ({ drainDir, token: fenceToken }) => {
						assertExpectedGeneration();
						const fresh = await inspectUpdatePreflightLeases(config, preflightOptions);
						for (const entry of fresh.capableMcp) {
							verifiedMcp.set(`${entry.pid}:${entry.instance_id}`, entry);
						}
						if (fresh.expectedWeb) {
							verifiedWeb = {
								pid: fresh.expectedWeb.pid,
								instance_id: fresh.expectedWeb.instance_id,
								server_generation: fresh.expectedWeb.server_generation
							};
						}
						const { hardOk, hardPreflight, transientMcp, transientWebPending } =
							partitionTransientPreflight(fresh, verifiedMcp, verifiedWeb);
						if (!hardOk) {
							throw formatPreflightBlockError(hardPreflight);
						}
						const busyMcpPids = [];
						let quietCount = 0;
						for (const entry of fresh.capableMcp) {
							const acked = await readVerifiedQuietAck(drainDir, entry, {
								installationId: config.installation_id,
								operationId: id,
								fenceToken,
								fencePid: process.pid
							});
							if (acked) quietCount += 1;
							else busyMcpPids.push(entry.pid);
						}
						for (const entry of transientMcp) {
							if (!busyMcpPids.includes(entry.pid)) busyMcpPids.push(entry.pid);
						}
						const busyParts = [];
						if (busyMcpPids.length > 0) {
							busyParts.push(
								`connected assistant runtime${busyMcpPids.length > 1 ? 's' : ''} (PID ${busyMcpPids.join(', ')})`
							);
						}
						if (transientWebPending) {
							busyParts.push('Saturday web server health verification');
						}
						return {
							quiet: busyMcpPids.length === 0 && !transientWebPending,
							capableMcp: fresh.capableMcp,
							expectedWeb: fresh.expectedWeb,
							quietCount,
							totalMcp: fresh.capableMcp.length + transientMcp.length,
							busyMcpPids,
							busySummary: busyParts.length > 0 ? busyParts.join(' and ') : null
						};
					},
					onProgress: async ({ liveActivityPids, backupBusy, checkResult }) => {
						const parts = [];
						if (checkResult?.totalMcp > 0) {
							parts.push(`assistants ${checkResult.quietCount}/${checkResult.totalMcp} quiet`);
						}
						if (liveActivityPids.length > 0) parts.push('in-flight web work');
						if (backupBusy) parts.push('active backup');
						const nextStep = parts.length
							? `Waiting for active work to finish (${parts.join(', ')})`
							: 'Waiting for active work to finish';
						if (nextStep !== lastProgressStep) {
							lastProgressStep = nextStep;
							await update('waiting_for_disconnect', nextStep, {
								drain: {
									phase: 'draining',
									quiet: checkResult?.quietCount ?? 0,
									total: checkResult?.totalMcp ?? 0,
									web_busy: liveActivityPids.length > 0,
									backup_busy: Boolean(backupBusy)
								}
							});
						}
					}
				});

				// Recheck generation and saved access under the fence right before retiring any runtime.
				assertExpectedGeneration();
				assertSavedAccessAtCutover();

				// Mark the owner-local operation receipt as participating in the versioned launcher
				// handoff before issuing any retirement instruction.
				state.launcher_handoff = {
					version: 1,
					state: 'pending',
					marked_at: new Date().toISOString(),
					controller_pid: process.pid,
					fence_token: updateClaim.token,
					previous_build: state.previous_build ?? buildSnapshot(config),
					target_build: state.target_build ?? null
				};
				await saveState();

				// Retire all verified MCP runtimes under the non-persistent fence.
				const retireTargets = (quietResult.capableMcp || []).map(({ pid, instance_id }) => ({
					pid,
					instance_id
				}));
				if (retireTargets.length > 0) {
					state.reconnect_required = true;
					await update(
						'waiting_for_disconnect',
						`Disconnecting ${retireTargets.length} connected assistant${retireTargets.length === 1 ? '' : 's'} before backup`,
						{
							drain: {
								phase: 'retiring',
								total: retireTargets.length,
								remaining: retireTargets.length
							}
						}
					);
				}
				await updateClaim.commitExit(retireTargets);
				if (onAfterCommitExit) {
					await onAfterCommitExit({ claim: updateClaim, retireTargets, state });
				}
				if (retireTargets.length > 0) {
					const retireDeadline = Date.now() + retireTimeoutMs;
					for (;;) {
						const check = await inspectUpdatePreflightLeases(config, preflightOptions);
						const { hardOk, hardPreflight, transientMcp, transientWebPending } =
							partitionTransientPreflight(check, verifiedMcp, verifiedWeb);
						if (!hardOk) {
							state.reconnect_required = true;
							const blockErr = formatPreflightBlockError(hardPreflight);
							throw branchError(
								'RETIRE_FAILED',
								`${blockErr.message} Update stopped before changing Saturday; some assistant connectors may need Reconnect Saturday.`
							);
						}
						const remainingMcp = [...check.capableMcp, ...transientMcp];
						if (remainingMcp.length === 0 && !transientWebPending) break;
						if (Date.now() >= retireDeadline) {
							state.reconnect_required = true;
							if (remainingMcp.length > 0) {
								const pids = remainingMcp.map((entry) => entry.pid).join(', ');
								throw branchError(
									'RETIRE_FAILED',
									`Connected assistant runtimes did not finish exiting in time (PID ${pids}). Update stopped before changing Saturday; some assistant connectors may need Reconnect Saturday.`
								);
							}
							throw branchError(
								'RETIRE_FAILED',
								'Could not verify Saturday web server health after assistant disconnect. Update stopped before changing Saturday; some assistant connectors may need Reconnect Saturday.'
							);
						}
						await pause(100);
					}
				}

				// Stop the owned web server under the controller's live claim token.
				assertExpectedGeneration();
				const serverBeforeStop = serverSummary();
				if (serverBeforeStop.managed) {
					wasRunning = true;
					await update('waiting_for_disconnect', 'Stopping Saturday web server before backup', {
						drain: { phase: 'stopping_web' }
					});
					const stopResult = await stopForUpdateFn({
						operationId: id,
						expectedGeneration: expectedGen,
						token: updateClaim.token
					});
					if (stopResult?.managed === false) {
						wasRunning = false;
						await assertClientsStopped(config);
					} else {
						await waitForWebStopped(config, {
							supervisorPid: stopResult?.pid ?? serverBeforeStop.pid,
							childPid: stopResult?.child_pid ?? serverBeforeStop.child_pid,
							port: state.original_endpoint?.port ?? serverBeforeStop.port,
							timeoutMs: stopTimeoutMs
						});
					}
				} else {
					wasRunning = false;
					await assertClientsStopped(config);
				}
				controllerMaintenance = readJson(serverPaths().maintenance);
			} else {
				// Strict gate for branch switch and standalone repair (no cooperative drain).
				await update('waiting_for_disconnect', 'Stopping UI; verifying all runtimes are stopped');
				const liveServer = serverSummary();
				if (liveServer.managed) {
					state.original_endpoint = {
						port: liveServer.port,
						allowLan: Boolean(liveServer.allow_lan),
						generation: liveServer.generation
					};
					await saveState();
				}
				wasRunning = await stopOwnedServer();
				await assertClientsStopped(config);
				admission = await claimInstallationMaintenance({ persistent: true });
				controllerMaintenance = readJson(serverPaths().maintenance);
				process.env.SATURDAY_MAINTENANCE_TOKEN = controllerMaintenance.token;
				await assertClientsStopped(config);
			}
			if (onBeforeBackup) await onBeforeBackup({ claim: updateClaim, state });
			await update('backing_up', 'Capturing verified database, files and extension recovery', {
				drain: null
			});
			state.recovery = clearsData
				? null
				: await dataRecovery(config, existsSync(config.code_root) ? config.code_root : app);
			await saveState();
			// Validate migrations/manifest upgrades on post-quiescence copies before touching live storage.
			if (!clearsData) {
				await copyDatabase(config.database, join(workspace, 'data', 'saturday.db'));
				await fs.cp(config.files, join(workspace, 'data', 'files'), { recursive: true });
			}
			const validationEnv = {
				...env,
				SATURDAY_MAINTENANCE_TOKEN: process.env.SATURDAY_MAINTENANCE_TOKEN,
				SATURDAY_EXTENSION_STATE_PATH: '',
				SATURDAY_EXTENSIONS_PATH: ''
			};
			await loggingRun(
				runtime.node_path,
				[
					join(app, 'scripts/setup.mjs'),
					'--managed',
					'--root',
					workspace,
					'--skip-dependencies',
					'--skip-build',
					'--skip-pdf'
				],
				{ cwd: app, env: validationEnv }
			);
			await assertClientsStopped(config);
			await update('publishing', 'Publishing verified code with retained previous build');
			const login = await getLoginStartupStatus();
			if (runtime.node_path !== config.node_path && !login.available)
				throw new Error('Review the unavailable login registration before switching runtime.');
			await assertClientsStopped(config);
			journal = {
				format: 'saturday.update-publication',
				version: 1,
				installation_id: config.installation_id,
				operation_id: id,
				was_running: wasRunning,
				original_endpoint: state.original_endpoint ?? null,
				runtime,
				login,
				source_repair: state.operation === 'repair' && config.mode === 'source',
				config,
				recovery: state.recovery,
				...(isBranchSwitch
					? {
							reset_data: true,
							reset_phase: 'pending',
							reset_roots: [config.data_root, config.extension_code],
							branch_switch: state.branch_switch,
							maintenance: controllerMaintenance
						}
					: {})
			};
			if (onBeforePublish) await onBeforePublish(journal, config);
			const previous = join(paths.root, `previous-${id}`);
			config = await publish(config, app, previous, target, journal, writeJournal, {
				renameFn,
				onBeforeFirstRename: updateClaim
					? async (preparedJournal) => {
							if (onBeforePromotePersistent) {
								await onBeforePromotePersistent({
									claim: updateClaim,
									journal: preparedJournal,
									state
								});
							}
							await updateClaim.promotePersistent();
						}
					: undefined
			});
			published = true;
			if (onAfterPublish) await onAfterPublish(journal, config);
			await completePublicationReset(journal, writeJournal, { onRemoveRoot });
			await update('migrating', 'Preparing compatible live storage');
			config = await finishPublication(
				journal,
				loggingRun,
				writeJournal,
				state.retry_pdf,
				liveSetupHooks
			);
		}
		// Persist the committed target before cleaning up the publication journal.
		const committedTarget = buildSnapshot(config, {
			kind: target?.kind ?? config.distribution,
			ref: target?.ref ?? config.tracking_ref ?? null
		});
		state.publication = {
			outcome: 'committed',
			committed_at: new Date().toISOString(),
			target: committedTarget
		};
		if (state.launcher_handoff) {
			state.launcher_handoff = {
				...state.launcher_handoff,
				state: 'committed',
				committed_at: state.publication.committed_at,
				target_build: committedTarget
			};
		}
		state.committed_target = committedTarget;
		state.target_build = { ...(state.target_build || {}), ...committedTarget };
		state.consumed_check_id = state.check_id ?? null;
		state.configuration_changed = config.mcp_launcher
			? !journal?.config?.mcp_launcher ||
				journal.config.mcp_launcher.node_path !== config.mcp_launcher.node_path
			: journal?.config?.node_path !== config.node_path;
		if (config.setup?.mcp_launcher?.status === 'conflict') {
			const conflictMsg =
				config.setup.mcp_launcher.message ||
				'The managed MCP launcher path is occupied by an unowned or edited file and was preserved.';
			state.warning = state.warning ? `${state.warning} ${conflictMsg}` : conflictMsg;
		}
		await saveState();
		await markCheckConsumed(paths, state.check_id, state.id);
		await releaseMaintenanceClaim();
		await fs.rm(paths.journal, { force: true });
		const work = join(paths.root, `work-${state.id}`);
		try {
			await fs.rm(work, { recursive: true, force: true });
			// Apply build retention now, protecting only this running controller.
			await pruneOperationArtifacts(paths, new Set([state.id]));
		} catch (e) {
			const cleanupWarning = `Completed; staging cleanup needs attention: ${e.message}`;
			state.warning = state.warning ? `${state.warning} ${cleanupWarning}` : cleanupWarning;
		}
		if (wasRunning) {
			await update('restarting', 'Restarting and verifying the installed build');
			try {
				const isResetData = Boolean(state.reset_data || journal?.reset_data);
				const useStrictEndpoint = Boolean(
					state.original_endpoint && !isResetData && state.operation === 'update'
				);
				const restartOptions = useStrictEndpoint
					? {
							requiredEndpoint: state.original_endpoint,
							expectedBuild: committedTarget,
							strictPort: true,
							heldStartLock: startLock,
							retryOnce: true
						}
					: {
							...(startLock ? { heldStartLock: startLock } : {}),
							...(state.original_endpoint &&
							!isResetData &&
							Boolean(readAccessSettings().allow_lan) ===
								Boolean(state.original_endpoint.allowLan ?? state.original_endpoint.allow_lan)
								? {
										requiredEndpoint: state.original_endpoint,
										expectedBuild: committedTarget,
										strictPort: true,
										retryOnce: true
									}
								: {})
						};
				const result = await startServerFn(restartOptions);
				state.url = result.url;
				state.readiness = {
					verified: true,
					url: result.url,
					port: result.port ?? state.original_endpoint?.port ?? null,
					allowLan: Boolean(result.allow_lan ?? state.original_endpoint?.allowLan ?? false),
					generation: result.generation ?? null,
					build_id: result.build?.id ?? committedTarget.id ?? null,
					commit: result.build?.commit ?? committedTarget.commit ?? null,
					checked_at: new Date().toISOString(),
					attempts: result.attempts ?? 1
				};
				await saveState();
			} catch (restartError) {
				record(`Restart failed after commit: ${restartError.message}\n`);
				const errorCode =
					typeof restartError.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(restartError.code)
						? restartError.code
						: 'RESTART_FAILED';
				state.url = null;
				state.readiness = {
					verified: false,
					error: restartError.message,
					error_code: errorCode,
					checked_at: new Date().toISOString(),
					attempts: restartError.attempts ?? 1
				};
				await update('restart_failed', restartError.message, {
					error: restartError.message,
					error_code: errorCode,
					completed_at: new Date().toISOString()
				});
				return;
			}
		} else {
			state.readiness = {
				verified: true,
				not_running: true,
				checked_at: new Date().toISOString()
			};
			await saveState();
		}
		await update(
			'complete',
			'Installation ready; use Reconnect Saturday if your assistant did not reconnect automatically',
			{ completed_at: new Date().toISOString(), reconnect_required: true }
		);
	} catch (e) {
		record(`${e.message}\n`);
		const alreadyCommitted = state.publication?.outcome === 'committed';
		if (!alreadyCommitted && existsSync(paths.journal) && journal?.phase === 'prepared') {
			const unchanged = await proveInstallUnchanged(config, journal);
			if (unchanged) {
				await fs.rm(paths.journal, { force: true });
				state.publication = { outcome: 'unchanged', verified_unchanged: true };
			}
		}
		const recoveryRequired = existsSync(paths.journal);
		if (alreadyCommitted) {
			if (!recoveryRequired) {
				const errorCode =
					typeof e.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(e.code)
						? e.code
						: 'RESTART_FAILED';
				state.url = null;
				state.readiness = state.readiness ?? {
					verified: false,
					error: e.message,
					error_code: errorCode,
					checked_at: new Date().toISOString()
				};
				await update('restart_failed', e.message, {
					error: e.message,
					error_code: errorCode,
					completed_at: new Date().toISOString()
				});
				return;
			}
		} else if (recoveryRequired) {
			state.publication = { outcome: 'interrupted', phase: journal?.phase ?? 'unknown' };
			if (state.launcher_handoff) {
				state.launcher_handoff = {
					...state.launcher_handoff,
					state: 'blocked',
					resolved_at: new Date().toISOString()
				};
				await saveState();
			}
		} else if (state.operation === 'update') {
			state.publication = { outcome: 'unchanged', verified_unchanged: true };
			if (state.launcher_handoff) {
				state.launcher_handoff = {
					...state.launcher_handoff,
					state: 'unchanged',
					resolved_at: new Date().toISOString()
				};
			}
			// Persist proof of unchanged publication BEFORE releasing the fence.
			await saveState();
		}
		let restartWarning;
		// Before publication, the existing compatible app can resume. Afterwards, keep maintenance persistent for explicit repair.
		if (recoveryRequired && journal?.reset_data && journal.maintenance) {
			try {
				if (!existsSync(serverPaths().maintenance)) {
					await atomicJson(serverPaths().maintenance, journal.maintenance);
				}
			} catch {
				/* Best-effort maintenance retention for interrupted reset recovery. */
			}
		}
		if (!recoveryRequired) {
			// Nothing was published, so the staged candidate is disposable.
			try {
				await fs.rm(join(paths.root, `work-${state.id}`), { recursive: true, force: true });
			} catch {
				/* Pruned by the next operation. */
			}
			await releaseMaintenanceClaim();
			// Restart and verify the unchanged build on the original endpoint using the held reservation.
			if (wasRunning)
				try {
					const previousBuild = state.previous_build ?? buildSnapshot(config);
					const currentServer = serverSummary();
					if (currentServer.managed && currentServer.status === 'stopping') {
						await waitForWebStopped(config, {
							supervisorPid: currentServer.pid,
							childPid: currentServer.child_pid,
							port: state.original_endpoint?.port ?? currentServer.port,
							timeoutMs: stopTimeoutMs
						}).catch(() => {});
					}
					let stillHealthyOriginal = false;
					const rollbackEndpoint = state.original_endpoint
						? {
								port: state.original_endpoint.port,
								allowLan: Boolean(
									state.original_endpoint.allowLan ?? state.original_endpoint.allow_lan
								)
							}
						: null;
					const afterWait = serverSummary();
					if (
						afterWait.managed &&
						afterWait.status === 'running' &&
						state.original_endpoint &&
						afterWait.generation === state.original_endpoint.generation
					) {
						const probeDeadline = Date.now() + Math.min(stopTimeoutMs, 5000);
						while (Date.now() < probeDeadline) {
							const latestServer = serverSummary();
							if (latestServer.managed && latestServer.status === 'stopping') {
								await waitForWebStopped(config, {
									supervisorPid: latestServer.pid,
									childPid: latestServer.child_pid,
									port: state.original_endpoint.port ?? latestServer.port,
									timeoutMs: stopTimeoutMs
								}).catch(() => {});
								break;
							}
							if (
								!latestServer.managed ||
								latestServer.status !== 'running' ||
								latestServer.generation !== state.original_endpoint.generation
							) {
								break;
							}
							try {
								const existingRecord = readServerRecord();
								const detail = await probeDetails(existingRecord, {
									requiredEndpoint: rollbackEndpoint,
									expectedBuild: previousBuild
								});
								if (detail.ok) {
									stillHealthyOriginal = true;
									state.url = latestServer.url;
									state.readiness = {
										verified: true,
										restored_previous: true,
										url: latestServer.url,
										port: latestServer.port ?? state.original_endpoint.port ?? null,
										allowLan: Boolean(
											latestServer.allow_lan ?? state.original_endpoint.allowLan ?? false
										),
										generation: latestServer.generation ?? null,
										build_id: detail.health?.build?.id ?? previousBuild?.id ?? null,
										commit: detail.health?.build?.commit ?? previousBuild?.commit ?? null,
										checked_at: new Date().toISOString(),
										attempts: 0
									};
									break;
								}
								if (detail.fatal) break;
							} catch {
								// Record may be mid-write; retry until probeDeadline.
							}
							if (Date.now() >= probeDeadline) break;
							await pause(150);
						}
					}
					if (!stillHealthyOriginal) {
						const restartOpts = rollbackEndpoint
							? {
									requiredEndpoint: rollbackEndpoint,
									expectedBuild: previousBuild,
									strictPort: true,
									heldStartLock: startLock,
									retryOnce: true
								}
							: startLock
								? { heldStartLock: startLock }
								: {};
						const restarted = await startServerFn(restartOpts);
						state.url = restarted.url;
						state.readiness = {
							verified: true,
							restored_previous: true,
							url: restarted.url,
							port: restarted.port ?? state.original_endpoint?.port ?? null,
							allowLan: Boolean(restarted.allow_lan ?? state.original_endpoint?.allowLan ?? false),
							generation: restarted.generation ?? null,
							build_id: restarted.build?.id ?? previousBuild?.id ?? null,
							commit: restarted.build?.commit ?? previousBuild?.commit ?? null,
							checked_at: new Date().toISOString(),
							attempts: restarted.attempts ?? 1
						};
					}
				} catch (restart) {
					state.url = null;
					state.readiness = {
						verified: false,
						restored_previous: false,
						error: restart.message,
						error_code: restart.code || 'RESTART_FAILED',
						checked_at: new Date().toISOString(),
						attempts: restart.attempts ?? 1
					};
					restartWarning = `Saturday could not verify restarting the previous build on its original address: ${restart.message}. Use the Saturday shortcut to reopen it.`;
				}
		}
		// Terminal states only: an error must never look like active work.
		await update(recoveryRequired ? 'recovery_required' : 'failed', e.message, {
			error: e.message,
			error_code:
				typeof e.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(e.code) ? e.code : undefined,
			completed_at: new Date().toISOString(),
			recovery: state.recovery,
			...(restartWarning ? { warning: restartWarning } : {})
		});
	} finally {
		await logWrite;
		if ((admission || updateClaim) && state.status === 'complete') {
			try {
				await releaseMaintenanceClaim();
			} catch {
				// Best-effort cleanup when uninstall removed data_root.
			}
		}
		if (startLock) {
			try {
				await startLock.release();
			} catch {
				// Best-effort release in finally.
			}
		}
		await release();
		if (gateway) {
			const timer = setTimeout(() => gateway.close(), 15000);
			timer.unref();
		}
		// Controller files are disposable; operation state/recovery/logs remain outside app/runtime.
	}
}
