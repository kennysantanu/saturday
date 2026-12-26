import { validateDistribution } from '../../distribution.js';
import { readAccessSettings, accessCookieName } from '../access-settings.js';
import { createServer } from 'node:http';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
	BRANCH_REFS,
	getInstallation,
	installationEnvironment,
	atomicJson,
	acquireDirectoryLock,
	validateInstallation,
	loginStartupStatus,
	refreshLoginStartup,
	createDesktopShortcut,
	setLoginStartup,
	removeDesktopShortcut,
	resolveNpmCli
} from '../installation.js';
import {
	serverSummary,
	controlServer,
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
	const extra = blocking
		.filter((entry) => entry.status === 'legacy' || entry.status === 'unknown')
		.map(formatLeaseDiagnostic)
		.join(' ');
	throw Object.assign(
		new Error(
			'Stopped waiting for assistant disconnect. Quit the assistant app or disconnect Saturday, then retry.' +
				(extra ? ` ${extra}` : '')
		),
		{ code: 'MCP_CONNECTED' }
	);
}
async function waitForClientsStopped(config, wait) {
	const deadline = Date.now() + (wait ? 120000 : 0);
	for (;;) {
		try {
			return await assertClientsStopped(config);
		} catch (error) {
			if (error.code !== 'MCP_CONNECTED' || Date.now() >= deadline) throw error;
			await pause(250);
		}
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
	{ renameFn = fs.rename } = {}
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
		onRemoveRoot,
		onJournalWrite,
		getLoginStartupStatus = loginStartupStatus,
		startServerFn = startServer,
		reserveStartLockFn = reserveStartLock,
		renameFn = fs.rename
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
		admission,
		startLock = null,
		wasRunning = false,
		published = false,
		target = state.selected?.target ?? null,
		journal = readJson(paths.journal),
		buffer = '';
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
			// A failed startup removal must not leave a registration pointing at deleted code.
			if (issues.length)
				throw new Error(
					`Integration cleanup incomplete: ${issues.join(' ')}. Owned code/data retained; retry repair/removal.`
				);
			if (state.delete_data) {
				for (const name of await fs.readdir(paths.root)) {
					if (
						/^(work|previous)-[a-f0-9-]{36}$/.test(name) ||
						/^retained-extension-[a-f0-9-]{36}\.sqlite$/.test(name)
					)
						targets.push(join(paths.root, name));
				}
			}
			config.uninstalled = true;
			config.uninstall = {
				status: 'removing',
				delete_data: state.delete_data,
				targets,
				removed: []
			};
			await atomicJson(config.descriptor_path, config);
			for (const path of targets) {
				await assertSafeRemoval([path]);
				await fs.rm(path, { recursive: true, force: true });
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
			await update('waiting_for_disconnect', 'Stopping UI; waiting for assistant disconnect');
			startLock = await reserveStartLockFn();
			const liveServer = serverSummary();
			if (liveServer.managed) {
				if (state.operation === 'update' && !isBranchSwitch) {
					const savedAllowLan = Boolean(readAccessSettings().allow_lan);
					if (savedAllowLan !== Boolean(liveServer.allow_lan))
						throw branchError(
							'LAN_RESTART_REQUIRED',
							'Saved LAN access differs from the running server. Restart Saturday in Server settings before updating so network access does not change unexpectedly.'
						);
				}
				state.original_endpoint = {
					port: liveServer.port,
					allowLan: Boolean(liveServer.allow_lan),
					generation: liveServer.generation
				};
				await saveState();
			}
			wasRunning = await stopOwnedServer();
			await waitForClientsStopped(config, state.wait_for_disconnect);
			admission = await claimInstallationMaintenance({ persistent: true });
			const controllerMaintenance = readJson(serverPaths().maintenance);
			process.env.SATURDAY_MAINTENANCE_TOKEN = controllerMaintenance.token;
			await assertClientsStopped(config);
			await update('backing_up', 'Capturing verified database, files and extension recovery');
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
			config = await publish(config, app, previous, target, journal, writeJournal, { renameFn });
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
		state.committed_target = committedTarget;
		state.target_build = { ...(state.target_build || {}), ...committedTarget };
		state.consumed_check_id = state.check_id ?? null;
		state.configuration_changed = journal?.config?.node_path !== config.node_path;
		await saveState();
		await markCheckConsumed(paths, state.check_id, state.id);
		if (admission) {
			await admission();
			admission = null;
		}
		delete process.env.SATURDAY_MAINTENANCE_TOKEN;
		await fs.rm(paths.journal, { force: true });
		const work = join(paths.root, `work-${state.id}`);
		try {
			await fs.rm(work, { recursive: true, force: true });
			// Apply build retention now, protecting only this running controller.
			await pruneOperationArtifacts(paths, new Set([state.id]));
		} catch (e) {
			state.warning = `Completed; staging cleanup needs attention: ${e.message}`;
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
			'Installation ready; reconnect your assistant to load the new MCP code',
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
		} else if (state.operation === 'update' && !state.publication?.verified_unchanged) {
			state.publication = { outcome: 'unchanged' };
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
			if (admission) {
				await admission();
				admission = null;
			}
			delete process.env.SATURDAY_MAINTENANCE_TOKEN;
			// Restart and verify the unchanged build on the original endpoint using the held reservation.
			if (wasRunning)
				try {
					const previousBuild = state.previous_build ?? buildSnapshot(config);
					const restartOpts = state.original_endpoint
						? {
								requiredEndpoint: state.original_endpoint,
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
		if (admission && state.status === 'complete') {
			await admission();
			delete process.env.SATURDAY_MAINTENANCE_TOKEN;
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
