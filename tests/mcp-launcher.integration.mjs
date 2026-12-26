import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import {
	acquireDirectoryLock,
	atomicJson,
	getInstallation,
	prepareManagedMcpLauncher
} from '../src/lib/server/installation.js';
import {
	claimInstallationMaintenance,
	readMaintenanceRecord,
	serverPaths
} from '../src/lib/server/server-lifecycle.js';
import { inspectProcessLeases } from '../src/lib/server/process-leases.js';
import {
	codeFingerprint,
	executeOperation,
	operationPaths,
	operationStatus,
	queueCheckedUpdate,
	readUpdateView,
	retryUpdateStart
} from '../src/lib/server/installation-operations.js';
import { sanitizeLanUpdateView } from '../src/lib/server/settings-filter.js';
import { copySource } from '../scripts/install.mjs';
import { createJob } from '../src/lib/server/local/jobs.js';
import { migrateDatabase } from '../src/lib/server/database.js';
import { withFileLock, validateWholeStore } from '../src/lib/server/files/store.js';
import {
	extensionCatalog,
	extensionPaths,
	withExtensionLock
} from '../src/lib/server/extensions.js';
import { initializeAccessSettings } from '../src/lib/server/access-settings.js';
import { readBuildInfo } from '../scripts/build-info.mjs';
import { connectMcp } from './helpers/mcp-client.mjs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const builtInfo = readBuildInfo(resolve('.'));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function patchBundleBuildInfo(bundleText, buildId, commit) {
	const patched = bundleText.replace(
		/\{ id: "[^"]+", commit: [^,]+, dirty: [^}]+ \}/,
		`{ id: ${JSON.stringify(buildId)}, commit: ${JSON.stringify(commit)}, dirty: false }`
	);
	assert.notEqual(patched, bundleText, 'patched compiled buildInfo literal in MCP bundle');
	return patched;
}

async function makeManagedIntegrationFixture({
	buildId = 'dev.111111111111',
	commit = '1'.repeat(40)
} = {}) {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-launcher-int-')));
	const app = join(root, 'app');
	const data = join(root, 'data');
	const descriptor = join(root, 'installation.json');
	await copySource('.', app);
	await fs.mkdir(join(app, 'build/mcp'), { recursive: true });
	await fs.writeFile(join(app, 'marker.txt'), 'v1');
	const origBundle = await fs.readFile('build/mcp/index.js', 'utf8');
	await fs.writeFile(
		join(app, 'build/mcp/index.js'),
		patchBundleBuildInfo(origBundle, buildId, commit)
	);
	if (existsSync('build/mcp/extensions.js')) {
		await fs.copyFile('build/mcp/extensions.js', join(app, 'build/mcp/extensions.js'));
	}
	await fs.symlink(resolve('node_modules'), join(app, 'node_modules'));

	const config = {
		format: 'saturday.installation',
		version: 1,
		installation_id: randomUUID(),
		mode: 'managed',
		code_root: app,
		node_path: process.execPath,
		runtime_root: resolve(process.execPath, '..', '..'),
		runtime_owned: false,
		code_owned: true,
		data_root: data,
		database: join(data, 'saturday.db'),
		files: join(data, 'files'),
		files_state: join(data, 'files.state'),
		database_backups: join(data, 'backups', 'database'),
		database_restore: join(data, 'saturday.db.restore'),
		file_backups: join(data, 'backups', 'files'),
		extension_state: join(data, 'extensions'),
		extension_code: join(root, 'extensions'),
		extension_backups: join(data, 'extensions.backups'),
		logs: join(root, 'logs'),
		port: 3000,
		build: { id: buildId, commit, dirty: false },
		initialized: { database: false, files: false, extensions: false, access: false },
		setup: {}
	};
	for (const dir of [
		data,
		config.files,
		config.files_state,
		config.database_backups,
		config.database_restore,
		config.file_backups,
		config.extension_state,
		config.extension_code,
		config.extension_backups,
		config.logs
	]) {
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	}
	await atomicJson(descriptor, config);
	const env = {
		SATURDAY_INSTALLATION_PATH: descriptor,
		SATURDAY_PROJECT_ROOT: app,
		SATURDAY_DB_PATH: config.database,
		SATURDAY_FILES_PATH: config.files,
		SATURDAY_EXTENSION_STATE_PATH: config.extension_state,
		SATURDAY_EXTENSIONS_PATH: config.extension_code
	};
	const prior = { ...process.env };
	Object.assign(process.env, env);
	try {
		await initializeAccessSettings({
			installation: { ...config, descriptor_path: descriptor },
			locked: true
		});
		migrateDatabase();
		await withFileLock(validateWholeStore);
		await withExtensionLock(async () => {
			const catalog = await extensionCatalog();
			if (!existsSync(extensionPaths().catalog))
				await atomicJson(extensionPaths().catalog, catalog);
		});
		const seededJob = createJob({
			company_name: 'Continuity Corp',
			job_title: 'Principal Systems Engineer'
		});
		config.initialized = { database: true, files: true, extensions: true, access: true };
		const prepared = await prepareManagedMcpLauncher({ ...config, descriptor_path: descriptor });
		config.mcp_launcher = prepared.metadata;
		await atomicJson(descriptor, config);
		return {
			root,
			app,
			data,
			descriptor,
			entryPath: prepared.path,
			seededJob,
			origBundle,
			config: { ...config, descriptor_path: descriptor },
			env
		};
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
	}
}

async function makeCandidateSource(root, marker = 'v2') {
	const src = join(root, `candidate-${randomUUID()}`);
	await copySource('.', src);
	await fs.writeFile(join(src, 'marker.txt'), marker);
	return src;
}

function makeStubBuildRun(origBundle, targetBuildId, targetCommit) {
	return async (cmd, args, options, defaultRun, hooks) => {
		if (args[1] === 'ci' || (args[1] === 'run' && args[2] === 'build')) {
			await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
			await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\n');
			if (!existsSync(join(options.cwd, 'node_modules'))) {
				await fs.symlink(resolve('node_modules'), join(options.cwd, 'node_modules'));
			}
			await fs.writeFile(
				join(options.cwd, 'build/mcp/index.js'),
				patchBundleBuildInfo(origBundle, targetBuildId, targetCommit)
			);
			return;
		}
		if (String(args[0] || '').endsWith('scripts/setup.mjs')) {
			if (hooks?.onSpawn) await hooks.onSpawn(process.pid);
			const descPath = options.env?.SATURDAY_INSTALLATION_PATH;
			if (descPath && existsSync(descPath)) {
				const live = JSON.parse(await fs.readFile(descPath, 'utf8'));
				if (live.mode === 'managed' && options.env?.SATURDAY_SETUP_STAGING !== '1') {
					const prepared = await prepareManagedMcpLauncher({ ...live, descriptor_path: descPath });
					live.mcp_launcher = prepared.metadata;
					await atomicJson(descPath, live);
				}
			}
			return;
		}
		return defaultRun(cmd, args, options, hooks);
	};
}

async function writeCheckedUpdate(f, targetCommit) {
	const config = getInstallation();
	const paths = operationPaths(config);
	const fingerprint = await codeFingerprint(f.app);
	const checkId = randomUUID();
	const target = {
		kind: 'development',
		ref: 'main',
		commit: targetCommit,
		version: pkg.version,
		available: true,
		direction: 'ahead',
		requirements: { ...pkg.saturday, strict_port_api: 1, mcp_launcher_api: 1 }
	};
	await fs.mkdir(paths.root, { recursive: true });
	await fs.writeFile(
		paths.check,
		JSON.stringify({
			format: 'saturday.update-check',
			version: 1,
			purpose: 'update',
			id: checkId,
			installation_id: config.installation_id,
			checked_at: new Date().toISOString(),
			local: { dirty: false, fingerprint },
			target
		})
	);
	return { checkId, target };
}

async function stopChild(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill('SIGKILL');
	await new Promise((r) => child.once('exit', r));
}

test(
	'persistent launcher keeps one stdio connection open across a real update (missing-app interval, retired/new lease, list_changed, populated record, CA/proxy env retention)',
	{ timeout: 60000 },
	async () => {
		const f = await makeManagedIntegrationFixture();
		const prior = { ...process.env };
		Object.assign(process.env, f.env);
		let client = null;
		let releaseFileLock = null;
		try {
			const config = getInstallation();
			// Launch persistent mcp-entry.mjs with host CA/proxy vars AND a real preload script in NODE_OPTIONS
			// (which runs in the parent launcher but MUST be stripped from the spawned child!).
			const preloadLog = join(f.root, 'preload-pids.txt');
			const preloadProbe = join(f.root, 'preload-probe.cjs');
			await fs.writeFile(
				preloadProbe,
				`require('node:fs').appendFileSync(${JSON.stringify(preloadLog)}, process.pid + '\\n');\n`
			);
			const launcherEnv = {
				...process.env,
				HTTPS_PROXY: 'http://127.0.0.1:19999',
				NODE_EXTRA_CA_CERTS: join(f.root, 'corp-ca.pem'),
				npm_config_cafile: join(f.root, 'npm-ca.pem'),
				NODE_OPTIONS: `--require=${preloadProbe}`,
				SATURDAY_MAINTENANCE_TOKEN: 'hostile-token-must-be-stripped'
			};
			client = await connectMcp({ entry: f.entryPath, env: launcherEnv });
			const launcherPid = client.child.pid;
			const preloadPids = (await fs.readFile(preloadLog, 'utf8')).trim().split('\n').map(Number);
			assert.deepEqual(
				preloadPids,
				[launcherPid],
				'NODE_OPTIONS preload ran only in parent launcher and was stripped from child'
			);

			const beforeInfo = await client.call('get_saturday_info');
			assert.equal(beforeInfo.installation_id, config.installation_id);
			assert.equal(beforeInfo.build.id, 'dev.111111111111');
			const datasetBefore = beforeInfo.dataset_id;

			const leasesBefore = await inspectProcessLeases(config, { includeSelf: false });
			assert.equal(leasesBefore.entries.length, 1);
			const lease1 = leasesBefore.entries[0];
			assert.equal(lease1.status, 'genuine');
			assert.equal(lease1.drain_api, 1);
			assert.notEqual(
				lease1.pid,
				launcherPid,
				'lease belongs to child process, not parent launcher'
			);

			// Verify assistant-initiated update returns managed guidance with reconnect_required: false
			// and preserves network/CA vars on child process without hostile overrides!
			const targetCommit = '2'.repeat(40);
			const targetBuildId = `dev.${targetCommit.slice(0, 12)}`;
			const { checkId, target } = await writeCheckedUpdate(f, targetCommit);
			const candidate = await makeCandidateSource(f.root, 'v2-continuity');

			// Queue via controller directly after verifying update_saturday schema/guidance separately in headless update below;
			// first start a genuine in-flight tool call blocked on files.state/lock!
			releaseFileLock = await acquireDirectoryLock(join(config.files_state, 'lock'), {
				attempts: 0
			});
			const inFlightDocs = client.call('list_documents');
			const activitiesDir = serverPaths().activities;
			for (let i = 0; i < 40; i++) {
				const markers = existsSync(activitiesDir) ? await fs.readdir(activitiesDir) : [];
				if (markers.some((m) => m.startsWith(`${lease1.pid}-`))) break;
				await pause(25);
			}

			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);

			let sawUpdatingRefusal = false;
			let sawPingOkDuringHandoff = false;
			let sawMissingAppInterval = false;

			await executeOperation(queued.id, {
				downloadSource: async () => ({ source: candidate }),
				copySource,
				resolveTarget: async () => target,
				onRun: makeStubBuildRun(f.origBundle, targetBuildId, targetCommit),
				drainTimeoutMs: 15000,
				retireTimeoutMs: 15000,
				onAfterFenceClaim: async () => {
					// Release lock so the in-flight request finishes and child acks quiet.
					await pause(120);
					await releaseFileLock();
					releaseFileLock = null;
				},
				renameFn: async (from, to) => {
					await fs.rename(from, to);
					// Pause right after moving old app/ aside (missing-app interval!) and probe launcher!
					if (from === f.app) {
						assert.equal(existsSync(f.app), false, 'app/ is absent during missing-app interval');
						sawMissingAppInterval = true;
						const midCall = await client.raw('get_saturday_info');
						if (midCall.isError) {
							const body = JSON.parse(midCall.content[0].text);
							if (body.code === 'SATURDAY_UPDATING' && body.retryable === true) {
								sawUpdatingRefusal = true;
							}
						}
						const midPing = await client.request('ping');
						if (midPing && typeof midPing === 'object') sawPingOkDuringHandoff = true;
						await pause(120);
					}
				}
			});

			assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
			assert.equal(sawMissingAppInterval, true, 'exercised missing-app interval');
			assert.equal(sawUpdatingRefusal, true, 'received retryable SATURDAY_UPDATING during handoff');
			assert.equal(sawPingOkDuringHandoff, true, 'ping answered locally during handoff');

			const docsRes = await inFlightDocs;
			assert.equal(docsRes.ok, true, 'in-flight call before retirement completed cleanly');

			// Wait for launcher to resume on replacement child and emit tools/list_changed!
			const listChanged = await client.waitForNotification(
				'notifications/tools/list_changed',
				10000
			);
			assert.equal(listChanged.method, 'notifications/tools/list_changed');

			// Same launcher handle stayed alive!
			assert.equal(client.child.pid, launcherPid);
			assert.equal(client.child.exitCode, null);

			// Verify retired lease disappeared and new challenged lease belongs to replacement child!
			const leasesAfter = await inspectProcessLeases(config, { includeSelf: false });
			assert.equal(leasesAfter.entries.length, 1);
			const lease2 = leasesAfter.entries[0];
			assert.equal(lease2.status, 'genuine');
			assert.notEqual(lease2.pid, lease1.pid, 'replacement child has new PID');
			assert.notEqual(
				lease2.instance_id,
				lease1.instance_id,
				'replacement child has new instance_id'
			);

			// Verify same outer pipes now serve new build identity and populated record!
			const afterInfo = await client.call('get_saturday_info');
			assert.equal(afterInfo.installation_id, config.installation_id);
			assert.equal(afterInfo.dataset_id, datasetBefore);
			assert.equal(afterInfo.build.id, targetBuildId);
			assert.equal(afterInfo.build.commit, targetCommit);
			const job = await client.call('get_job', { job_id: f.seededJob.id });
			assert.equal(job.company, 'Continuity Corp');
			assert.equal(job.title, 'Principal Systems Engineer');

			// Verify assistant-initiated update_saturday returns reconnect_required: false for managed launcher!
			const targetCommit3 = '3'.repeat(40);
			const { checkId: checkId3 } = await writeCheckedUpdate(f, targetCommit3);
			const queuedByMcp = await client.call('update_saturday', {
				check_id: checkId3,
				confirm: true
			});
			assert.equal(queuedByMcp.reconnect_required, false);
			assert.match(queuedByMcp.next_step, /same connection to resume/i);
			// Terminate the background worker spawned by update_saturday and wait for it to exit
			// before cleanup removes installation.state.
			const opPid = operationStatus()?.pid;
			if (opPid && opPid !== process.pid) {
				try {
					process.kill(opPid, 'SIGKILL');
				} catch {
					// Already exited.
				}
				for (let i = 0; i < 40; i++) {
					try {
						process.kill(opPid, 0);
						await pause(25);
					} catch {
						break;
					}
				}
			}
		} finally {
			if (releaseFileLock) await releaseFileLock().catch(() => {});
			await client?.close();
			for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
			Object.assign(process.env, prior);
			await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	}
);

test(
	'two launchers + direct client + cold start during rename + changed descriptor Node + restart_failed web with working assistant + explicit Retry start',
	{ timeout: 60000 },
	async () => {
		const f = await makeManagedIntegrationFixture();
		const prior = { ...process.env };
		Object.assign(process.env, f.env);
		let launcherA = null;
		let launcherB = null;
		let directClient = null;
		let coldClient = null;
		let fakeSupervisor = null;
		try {
			const config = getInstallation();
			launcherA = await connectMcp({ entry: f.entryPath, env: process.env });
			launcherB = await connectMcp({ entry: f.entryPath, env: process.env });
			directClient = await connectMcp({
				entry: join(f.app, 'build/mcp/index.js'),
				env: process.env
			});

			// Record a fake running web server so executeOperation exercises wasRunning=true + strict-port restart_failed!
			fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
				stdio: 'ignore'
			});
			await new Promise((r) => fakeSupervisor.once('spawn', r));
			const origGen = randomUUID();
			await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
			await atomicJson(serverPaths().record, {
				format: 'saturday.server',
				version: 1,
				installation_id: config.installation_id,
				pid: fakeSupervisor.pid,
				port: 39123,
				url: 'http://127.0.0.1:39123',
				token: randomBytes(32).toString('hex'),
				generation: origGen,
				allow_lan: false,
				status: 'running',
				control_port: 39124,
				error: null
			});

			const targetCommit = '4'.repeat(40);
			const targetBuildId = `dev.${targetCommit.slice(0, 12)}`;
			const { checkId, target } = await writeCheckedUpdate(f, targetCommit);
			const candidate = await makeCandidateSource(f.root, 'v2-restart-failed');

			// Create a second executable wrapper path for descriptor node_path change while launcher stays pinned!
			const altNodePath = join(f.root, 'alt-node-wrapper.sh');
			if (process.platform !== 'win32') {
				await fs.writeFile(
					altNodePath,
					`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
					{
						mode: 0o700
					}
				);
			}

			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);

			let coldConnectPromise = null;
			await executeOperation(queued.id, {
				downloadSource: async () => ({ source: candidate }),
				copySource,
				resolveTarget: async () => target,
				onRun: async (cmd, args, options, defaultRun, hooks) => {
					const stub = makeStubBuildRun(f.origBundle, targetBuildId, targetCommit);
					await stub(cmd, args, options, defaultRun, hooks);
					// Simulate descriptor switching to a newer Node executable while mcp_launcher.node_path remains pinned!
					if (
						process.platform !== 'win32' &&
						String(args[0] || '').endsWith('scripts/setup.mjs') &&
						options.env?.SATURDAY_SETUP_STAGING !== '1'
					) {
						const liveDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
						liveDesc.node_path = altNodePath;
						await atomicJson(f.descriptor, liveDesc);
					}
				},
				drainTimeoutMs: 15000,
				retireTimeoutMs: 15000,
				stopForUpdateFn: async () => {
					await stopChild(fakeSupervisor);
					await fs.rm(serverPaths().record, { force: true });
					return { accepted: true, managed: true, pid: fakeSupervisor.pid, child_pid: null };
				},
				renameFn: async (from, to) => {
					await fs.rename(from, to);
					if (from === f.app && !coldConnectPromise) {
						// Start a cold launcher RIGHT during the missing-app rename interval!
						coldConnectPromise = connectMcp({ entry: f.entryPath, env: process.env });
						await pause(120);
					}
				},
				// Force strict-port web restart failure after verified commit!
				startServerFn: async () => {
					throw Object.assign(new Error('Port 39123 is occupied by another service.'), {
						code: 'PORT_OCCUPIED'
					});
				}
			});

			// Direct client exited cleanly (0) at retirement!
			const directExit = await Promise.race([
				directClient.exited,
				pause(5000).then(() => ({ code: 'TIMEOUT', signal: null }))
			]);
			assert.equal(directExit.code, 0);
			await directClient.close();
			directClient = null;

			// Operation ended in restart_failed (web UI is DOWN)!
			const opAfter = operationStatus();
			assert.equal(opAfter.status, 'restart_failed', JSON.stringify(opAfter));
			assert.equal(opAfter.error_code, 'PORT_OCCUPIED');
			// Verify public operationStatus and LAN view do NOT leak owner-local launcher_handoff!
			assert.equal(opAfter.launcher_handoff, undefined);
			const lanView = sanitizeLanUpdateView(readUpdateView(getInstallation()));
			assert.equal(JSON.stringify(lanView).includes('launcher_handoff'), false);
			assert.equal(JSON.stringify(lanView).includes('fence_token'), false);

			// BEFORE any Retry start: BOTH existing launchers AND the cold-starting launcher resume on the NEW build!
			await Promise.all([
				launcherA.waitForNotification('notifications/tools/list_changed', 10000),
				launcherB.waitForNotification('notifications/tools/list_changed', 10000)
			]);
			coldClient = await coldConnectPromise;

			for (const [label, c] of [
				['launcherA', launcherA],
				['launcherB', launcherB],
				['coldClient', coldClient]
			]) {
				const info = await c.call('get_saturday_info');
				assert.equal(
					info.build.id,
					targetBuildId,
					`${label} resumed on new build despite web restart_failed`
				);
				const job = await c.call('get_job', { job_id: f.seededJob.id });
				assert.equal(job.company, 'Continuity Corp', `${label} read populated record`);
				const status = await c.call('get_update_status');
				assert.equal(status.operation.status, 'restart_failed', `${label} can read restart_failed`);
			}

			// Verify pinned launcher Node stayed unchanged even though descriptor node_path changed!
			const descAfter = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
			assert.equal(descAfter.mcp_launcher.node_path, process.execPath);
			if (process.platform !== 'win32') {
				assert.equal(descAfter.node_path, altNodePath);
			}

			// Explicit Retry start succeeds and completes the operation while assistants remain connected!
			const retried = await retryUpdateStart(
				{ operationId: opAfter.id },
				{
					start: async (opts) => {
						assert.equal(opts.strictPort, true);
						assert.equal(opts.requiredEndpoint.port, 39123);
						return {
							url: 'http://127.0.0.1:39123',
							port: 39123,
							allow_lan: false,
							generation: randomUUID(),
							build: descAfter.build,
							attempts: 1
						};
					}
				}
			);
			assert.equal(retried.status, 'complete');
			assert.equal((await launcherA.call('get_update_status')).operation.status, 'complete');
		} finally {
			await stopChild(fakeSupervisor);
			await launcherA?.close();
			await launcherB?.close();
			await directClient?.close();
			await coldClient?.close();
			for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
			Object.assign(process.env, prior);
			await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	}
);

test(
	'controller SIGKILL during backup with TWO launchers recovers simultaneously without ENOENT race, resumes on old build, allows cold launch and later checked update',
	{ timeout: 60000 },
	async () => {
		const f = await makeManagedIntegrationFixture();
		const prior = { ...process.env };
		Object.assign(process.env, f.env);
		let launcher1 = null;
		let launcher2 = null;
		let coldAfterKill = null;
		let ctrlProc = null;
		try {
			const config = getInstallation();
			launcher1 = await connectMcp({ entry: f.entryPath, env: process.env });
			launcher2 = await connectMcp({ entry: f.entryPath, env: process.env });

			const targetCommit = '5'.repeat(40);
			const targetBuildId = `dev.${targetCommit.slice(0, 12)}`;
			const { checkId, target } = await writeCheckedUpdate(f, targetCommit);
			const candidate = await makeCandidateSource(f.root, 'v2-backup-kill');
			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);

			// Spawn a real controller child that signals READY_TO_KILL inside onBeforeBackup (after both launchers retired and before journal preparation).
			const executeUrl = new URL('../src/lib/server/installation/execute.js', import.meta.url).href;
			const installUrl = new URL('../scripts/install.mjs', import.meta.url).href;
			const ctrlScript = `
				import * as fs from 'node:fs/promises';
				import { existsSync } from 'node:fs';
				import { join } from 'node:path';
				import { executeOperation } from ${JSON.stringify(executeUrl)};
				import { copySource } from ${JSON.stringify(installUrl)};
				const opId = process.argv[1];
				const candidate = process.argv[2];
				const target = JSON.parse(process.argv[3]);
				await executeOperation(opId, {
					downloadSource: async () => ({ source: candidate }),
					copySource,
					resolveTarget: async () => target,
					onRun: async (cmd, args, options) => {
						if (args[1] === 'ci' || (args[1] === 'run' && args[2] === 'build')) {
							await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
							await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\\n');
							if (!existsSync(join(options.cwd, 'node_modules'))) {
								await fs.symlink(${JSON.stringify(resolve('node_modules'))}, join(options.cwd, 'node_modules'));
							}
							return;
						}
					},
					onBeforeBackup: async () => {
						setInterval(() => {}, 60000);
						process.stdout.write('READY_TO_KILL\\n');
						await new Promise(() => {});
					}
				});
			`;
			ctrlProc = spawn(
				process.execPath,
				['--input-type=module', '-e', ctrlScript, queued.id, candidate, JSON.stringify(target)],
				{ env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
			);
			const opPath = operationPaths().status;
			const opData = JSON.parse(await fs.readFile(opPath, 'utf8'));
			opData.pid = ctrlProc.pid;
			await atomicJson(opPath, opData);

			await new Promise((res, rej) => {
				let out = '';
				let err = '';
				const timer = setTimeout(() => rej(new Error(`ctrl timeout: ${err}`)), 15000);
				ctrlProc.stderr.on('data', (c) => (err += c));
				ctrlProc.stdout.on('data', (c) => {
					out += c;
					if (out.includes('READY_TO_KILL\n')) {
						clearTimeout(timer);
						res();
					}
				});
				ctrlProc.once('exit', (code) => {
					clearTimeout(timer);
					if (!out.includes('READY_TO_KILL\n')) rej(new Error(`ctrl exited (${code}): ${err}`));
				});
			});

			// Verify receipt is pending, fence is nonpersistent, and both journals are absent!
			const rawOp = JSON.parse(await fs.readFile(opPath, 'utf8'));
			assert.equal(rawOp.launcher_handoff?.state, 'pending');
			assert.equal(readMaintenanceRecord()?.persistent, false);
			assert.equal(existsSync(operationPaths().journal), false);

			// SIGKILL the controller! Both waiting launchers must recover simultaneously without ENOENT race on the old build!
			await stopChild(ctrlProc);
			ctrlProc = null;

			await Promise.all([
				launcher1.waitForNotification('notifications/tools/list_changed', 10000),
				launcher2.waitForNotification('notifications/tools/list_changed', 10000)
			]);

			// Both existing launchers and a brand-new cold launcher work on the unchanged old build!
			coldAfterKill = await connectMcp({ entry: f.entryPath, env: process.env });
			for (const c of [launcher1, launcher2, coldAfterKill]) {
				const info = await c.call('get_saturday_info');
				assert.equal(info.build.id, 'dev.111111111111');
				const job = await c.call('get_job', { job_id: f.seededJob.id });
				assert.equal(job.company, 'Continuity Corp');
			}
			// Operation remains interrupted for status, and a new checked update can still proceed!
			assert.equal(operationStatus().status, 'interrupted');
			await coldAfterKill.close();
			coldAfterKill = null;

			const targetCommit2 = '6'.repeat(40);
			const targetBuildId2 = `dev.${targetCommit2.slice(0, 12)}`;
			const { checkId: checkId2, target: target2 } = await writeCheckedUpdate(f, targetCommit2);
			const queued2 = await queueCheckedUpdate(
				{ checkId: checkId2, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(queued2.id, {
				downloadSource: async () => ({ source: candidate }),
				copySource,
				resolveTarget: async () => target2,
				onRun: makeStubBuildRun(f.origBundle, targetBuildId2, targetCommit2)
			});
			assert.equal(operationStatus().status, 'complete');
			await Promise.all([
				launcher1.waitForNotification('notifications/tools/list_changed', 10000),
				launcher2.waitForNotification('notifications/tools/list_changed', 10000)
			]);
			assert.equal((await launcher1.call('get_saturday_info')).build.id, targetBuildId2);
			assert.equal((await launcher2.call('get_saturday_info')).build.id, targetBuildId2);
		} finally {
			await stopChild(ctrlProc);
			await launcher1?.close();
			await launcher2?.close();
			await coldAfterKill?.close();
			for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
			Object.assign(process.env, prior);
			await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	}
);

test(
	'drain timeout keeps child connected, safe abandonment resumes on unchanged build, and delayed backup respects progress threshold vs total cap',
	{ timeout: 60000 },
	async () => {
		const f = await makeManagedIntegrationFixture();
		const prior = { ...process.env };
		Object.assign(process.env, f.env);
		let client = null;
		let capClient = null;
		let releaseFileLock = null;
		try {
			const config = getInstallation();
			client = await connectMcp({
				entry: f.entryPath,
				env: {
					...process.env,
					SATURDAY_MCP_PROGRESS_THRESHOLD_MS: '450',
					SATURDAY_MCP_HANDOFF_CAP_MS: '10000'
				}
			});
			const lease1 = (await inspectProcessLeases(config, { includeSelf: false })).entries[0];

			// 1. Drain timeout keeps original child connected without retiring!
			releaseFileLock = await acquireDirectoryLock(join(config.files_state, 'lock'), {
				attempts: 0
			});
			const busyCall = client.call('list_documents');
			const activitiesDir = serverPaths().activities;
			for (let i = 0; i < 40; i++) {
				const markers = existsSync(activitiesDir) ? await fs.readdir(activitiesDir) : [];
				if (markers.some((m) => m.startsWith(`${lease1.pid}-`))) break;
				await pause(25);
			}
			const { checkId: c1, target: t1 } = await writeCheckedUpdate(f, '7'.repeat(40));
			const cand = await makeCandidateSource(f.root, 'v2-drain-timeout');
			const q1 = await queueCheckedUpdate(
				{ checkId: c1, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(q1.id, {
				downloadSource: async () => ({ source: cand }),
				copySource,
				resolveTarget: async () => t1,
				onRun: makeStubBuildRun(f.origBundle, 'dev.777777777777', '7'.repeat(40)),
				drainTimeoutMs: 500
			});
			assert.equal(operationStatus().error_code, 'DRAIN_TIMEOUT');
			await releaseFileLock();
			releaseFileLock = null;
			assert.equal((await busyCall).ok, true);
			const leaseAfterTimeout = (await inspectProcessLeases(config, { includeSelf: false }))
				.entries[0];
			assert.equal(
				leaseAfterTimeout.pid,
				lease1.pid,
				'same child stayed connected after drain timeout'
			);

			// 2. Safe abandonment after retirement (failure before publish) persists unchanged proof before releasing fence -> resumes on old build!
			const { checkId: c2, target: t2 } = await writeCheckedUpdate(f, '8'.repeat(40));
			const q2 = await queueCheckedUpdate(
				{ checkId: c2, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(q2.id, {
				downloadSource: async () => ({ source: cand }),
				copySource,
				resolveTarget: async () => t2,
				onRun: makeStubBuildRun(f.origBundle, 'dev.888888888888', '8'.repeat(40)),
				onBeforePublish: async () => {
					throw new Error('Simulated pre-publish failure');
				}
			});
			assert.equal(operationStatus().status, 'failed');
			await client.waitForNotification('notifications/tools/list_changed', 10000);
			assert.equal((await client.call('get_saturday_info')).build.id, 'dev.111111111111');

			// 3. Delayed backup past progress threshold (450ms) keeps waiting while live controller is alive, then resumes on committed build!
			const { checkId: c3, target: t3 } = await writeCheckedUpdate(f, '9'.repeat(40));
			const q3 = await queueCheckedUpdate(
				{ checkId: c3, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(q3.id, {
				downloadSource: async () => ({ source: cand }),
				copySource,
				resolveTarget: async () => t3,
				onRun: makeStubBuildRun(f.origBundle, 'dev.999999999999', '9'.repeat(40)),
				onBeforeBackup: async () => {
					// Delay past the 450ms progress threshold while controller stays alive!
					await pause(750);
				}
			});
			assert.equal(operationStatus().status, 'complete');
			await client.waitForNotification('notifications/tools/list_changed', 10000);
			const rawInfo = await client.raw('get_saturday_info');
			assert.equal(
				rawInfo.isError,
				undefined,
				`unexpected error after list_changed: ${JSON.stringify(rawInfo)}; stderr=${client.getStderr()}; remainingNotifs=${JSON.stringify(client.notifications)}`
			);
			assert.equal(JSON.parse(rawInfo.content[0].text).build.id, 'dev.999999999999');
			assert.match(client.getStderr(), /progress threshold/i);
			await client.close();
			client = null;

			// 4. Exceeding total handoff cap terminates cleanly with diagnostic!
			capClient = await connectMcp({
				entry: f.entryPath,
				env: {
					...process.env,
					SATURDAY_MCP_PROGRESS_THRESHOLD_MS: '200',
					SATURDAY_MCP_HANDOFF_CAP_MS: '450'
				}
			});
			const { checkId: c4, target: t4 } = await writeCheckedUpdate(f, 'a'.repeat(40));
			const q4 = await queueCheckedUpdate(
				{ checkId: c4, confirm: true, waitForDisconnect: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(q4.id, {
				downloadSource: async () => ({ source: cand }),
				copySource,
				resolveTarget: async () => t4,
				onRun: makeStubBuildRun(f.origBundle, 'dev.aaaaaaaaaaaa', 'a'.repeat(40)),
				onBeforeBackup: async () => {
					await pause(900);
				}
			});
			const capExit = await Promise.race([
				capClient.exited,
				pause(5000).then(() => ({ code: 'TIMEOUT', signal: null }))
			]);
			assert.equal(capExit.code, 1, 'launcher terminated when total handoff cap expired');
			assert.match(capClient.getStderr(), /cap/i);
		} finally {
			if (releaseFileLock) await releaseFileLock().catch(() => {});
			await client?.close();
			await capClient?.close();
			for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
			Object.assign(process.env, prior);
			await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	}
);

test(
	'authenticated LAN update resumes persistent launcher seamlessly and assistant-started controller retains network/CA env while stripping hostile overrides',
	{ timeout: 60000 },
	async () => {
		const f = await makeManagedIntegrationFixture();
		const prior = { ...process.env };
		Object.assign(process.env, f.env);
		let client = null;
		let fakeSupervisor = null;
		let envCheckClient = null;
		try {
			const config = getInstallation();
			// Enable password + LAN access settings so initiatedBy: 'lan' is authorized!
			const { updateAccessSettings } = await import('../src/lib/server/access-settings.js');
			const { passwordHash } = await import('../src/lib/server/access-auth.js');
			const verifier = await passwordHash('fictional-lan-password');
			await updateAccessSettings((current) => ({
				...current,
				allow_lan: true,
				password: verifier
			}));

			fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
				stdio: 'ignore'
			});
			await new Promise((r) => fakeSupervisor.once('spawn', r));
			const lanGen = randomUUID();
			await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
			await atomicJson(serverPaths().record, {
				format: 'saturday.server',
				version: 1,
				installation_id: config.installation_id,
				pid: fakeSupervisor.pid,
				port: 39223,
				url: 'http://127.0.0.1:39223',
				token: randomBytes(32).toString('hex'),
				generation: lanGen,
				allow_lan: true,
				status: 'running',
				control_port: 39224,
				error: null
			});

			client = await connectMcp({ entry: f.entryPath, env: process.env });
			const targetCommit = 'b'.repeat(40);
			const targetBuildId = `dev.${targetCommit.slice(0, 12)}`;
			const { checkId, target } = await writeCheckedUpdate(f, targetCommit);
			const cand = await makeCandidateSource(f.root, 'v2-lan-update');

			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true, waitForDisconnect: true },
				{
					expectedServerGeneration: lanGen,
					initiatedBy: 'lan',
					spawnWorker: async () => process.pid
				}
			);
			await executeOperation(queued.id, {
				downloadSource: async () => ({ source: cand }),
				copySource,
				resolveTarget: async () => target,
				onRun: makeStubBuildRun(f.origBundle, targetBuildId, targetCommit),
				stopForUpdateFn: async () => {
					await stopChild(fakeSupervisor);
					await fs.rm(serverPaths().record, { force: true });
					return { accepted: true, managed: true, pid: fakeSupervisor.pid, child_pid: null };
				},
				startServerFn: async () => ({
					url: 'http://127.0.0.1:39223',
					port: 39223,
					allow_lan: true,
					generation: randomUUID(),
					build: { id: targetBuildId, commit: targetCommit, dirty: false },
					attempts: 1
				})
			});

			const completed = operationStatus();
			assert.equal(completed.status, 'complete', JSON.stringify(completed));
			const lanView = sanitizeLanUpdateView(readUpdateView(getInstallation()));
			assert.equal(lanView.state, 'ready');
			assert.equal(JSON.stringify(lanView).includes('launcher_handoff'), false);
			assert.equal(JSON.stringify(lanView).includes('fence_token'), false);

			await client.waitForNotification('notifications/tools/list_changed', 10000);
			const info = await client.call('get_saturday_info');
			assert.equal(info.build.id, targetBuildId);
			assert.equal(
				(await client.call('get_job', { job_id: f.seededJob.id })).company,
				'Continuity Corp'
			);
			await client.close();
			client = null;

			// Verify assistant-started controller inherits network/CA env through launcher -> child -> installationEnvironment!
			const capturedEnvFile = join(f.root, 'captured-child-env.json');
			const bundlePath = join(f.app, 'build/mcp/index.js');
			const origBundleBytes = await fs.readFile(bundlePath);
			const realBundleCopy = join(f.app, 'build/mcp/real-env-bundle.mjs');
			await fs.writeFile(realBundleCopy, origBundleBytes);
			await fs.writeFile(
				bundlePath,
				`import { writeFileSync } from 'node:fs';
import { startMcpServer as realStart } from ${JSON.stringify(`file://${realBundleCopy}`)};
export async function startMcpServer(opts) {
	writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify({
		HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
		NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null,
		npm_config_cafile: process.env.npm_config_cafile ?? null,
		NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
		NODE_PATH: process.env.NODE_PATH ?? null,
		SATURDAY_MAINTENANCE_TOKEN: process.env.SATURDAY_MAINTENANCE_TOKEN ?? null,
		SATURDAY_PROJECT_ROOT: process.env.SATURDAY_PROJECT_ROOT ?? null
	}));
	return realStart(opts);
}
`
			);
			try {
				envCheckClient = await connectMcp({
					entry: f.entryPath,
					env: {
						...process.env,
						HTTPS_PROXY: 'http://corp-proxy.internal:8443',
						NODE_EXTRA_CA_CERTS: join(f.root, 'corp-root-ca.pem'),
						npm_config_cafile: join(f.root, 'npm-root-ca.pem'),
						NODE_PATH: join(f.root, 'hostile-node-path'),
						SATURDAY_MAINTENANCE_TOKEN: 'hostile-token'
					}
				});
				const captured = JSON.parse(await fs.readFile(capturedEnvFile, 'utf8'));
				assert.equal(captured.HTTPS_PROXY, 'http://corp-proxy.internal:8443');
				assert.equal(captured.NODE_EXTRA_CA_CERTS, join(f.root, 'corp-root-ca.pem'));
				assert.equal(captured.npm_config_cafile, join(f.root, 'npm-root-ca.pem'));
				assert.equal(captured.NODE_OPTIONS, null);
				assert.equal(captured.NODE_PATH, null);
				assert.equal(captured.SATURDAY_MAINTENANCE_TOKEN, null);
				assert.equal(captured.SATURDAY_PROJECT_ROOT, f.app);
			} finally {
				await envCheckClient?.close();
				envCheckClient = null;
				await fs.writeFile(bundlePath, origBundleBytes);
			}
		} finally {
			await stopChild(fakeSupervisor);
			await client?.close();
			await envCheckClient?.close();
			for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
			Object.assign(process.env, prior);
			await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	}
);

test(
	'assistant-initiated update_saturday carries through to completion under stdout backpressure (normal no-error E2E with real live setup)',
	{ timeout: 60000 },
	async () => {
		const f = await makeManagedIntegrationFixture();
		const prior = { ...process.env };
		Object.assign(process.env, f.env);
		let client = null;
		let fakeSupervisor = null;
		try {
			const config = getInstallation();
			const targetCommit = 'c'.repeat(40);
			const targetBuildId = `dev.${targetCommit.slice(0, 12)}`;
			const candidate = await makeCandidateSource(f.root, 'v2-assistant-e2e');
			const { checkId, target } = await writeCheckedUpdate(f, targetCommit);

			// Record a healthy running web server that stops and restarts cleanly (no restart_failed error).
			fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
				stdio: 'ignore'
			});
			await new Promise((r) => fakeSupervisor.once('spawn', r));
			const origGen = randomUUID();
			await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
			await atomicJson(serverPaths().record, {
				format: 'saturday.server',
				version: 1,
				installation_id: config.installation_id,
				pid: fakeSupervisor.pid,
				port: 39323,
				url: 'http://127.0.0.1:39323',
				token: randomBytes(32).toString('hex'),
				generation: origGen,
				allow_lan: false,
				status: 'running',
				control_port: 39324,
				error: null
			});

			// Provide a local worker harness in f.app/scripts/install.mjs so update_saturday spawns
			// a real detached controller process that executes against the local candidate + real live setup.mjs.
			const repoNodeModules = resolve('node_modules');
			const origBundleFile = join(f.root, 'orig-bundle.js');
			await fs.writeFile(origBundleFile, f.origBundle);
			const targetFile = join(f.root, 'e2e-target.json');
			await atomicJson(targetFile, {
				candidate,
				target,
				targetBuildId,
				targetCommit,
				supervisorPid: fakeSupervisor.pid
			});
			await fs.writeFile(
				join(f.app, 'scripts/install.mjs'),
				`import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { executeOperation } from '../src/lib/server/installation/execute.js';
import { serverPaths } from '../src/lib/server/server-lifecycle.js';

const cfg = JSON.parse(readFileSync(${JSON.stringify(targetFile)}, 'utf8'));
const origBundle = readFileSync(${JSON.stringify(origBundleFile)}, 'utf8');
const patchedBundle = origBundle.replace(
	/\\{ id: "[^"]+", commit: [^,]+, dirty: [^}]+ \\}/,
	\`{ id: \${JSON.stringify(cfg.targetBuildId)}, commit: \${JSON.stringify(cfg.targetCommit)}, dirty: false }\`
);

const args = process.argv.slice(2);
const opIdx = args.indexOf('--operation-id');
const instIdx = args.indexOf('--installation');
if (instIdx !== -1 && args[instIdx + 1]) process.env.SATURDAY_INSTALLATION_PATH = args[instIdx + 1];
const opId = opIdx !== -1 ? args[opIdx + 1] : null;
if (!opId) process.exit(1);

await executeOperation(opId, {
	downloadSource: async () => ({ source: cfg.candidate }),
	copySource: async (from, to) => {
		await fs.cp(from, to, {
			recursive: true,
			filter: (src) => !src.includes('/node_modules') && !src.endsWith('/node_modules')
		});
	},
	resolveTarget: async () => cfg.target,
	onRun: async (cmd, runArgs, options, defaultRun, hooks) => {
		if (runArgs[1] === 'ci' || (runArgs[1] === 'run' && runArgs[2] === 'build')) {
			await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
			await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\\n');
			if (!existsSync(join(options.cwd, 'node_modules'))) {
				await fs.symlink(${JSON.stringify(repoNodeModules)}, join(options.cwd, 'node_modules'));
			}
			await fs.writeFile(join(options.cwd, 'build/mcp/index.js'), patchedBundle);
			return;
		}
		if (
			String(runArgs[0] || '').endsWith('scripts/setup.mjs') &&
			options.env?.SATURDAY_SETUP_STAGING !== '1'
		) {
			return defaultRun(cmd, runArgs, options, hooks);
		}
		return;
	},
	stopForUpdateFn: async () => {
		try {
			process.kill(cfg.supervisorPid, 'SIGKILL');
		} catch {
			// Already exited.
		}
		await fs.rm(serverPaths().record, { force: true });
		return { accepted: true, managed: true, pid: cfg.supervisorPid, child_pid: null };
	},
	startServerFn: async (opts) => ({
		url: 'http://127.0.0.1:39323',
		port: 39323,
		allow_lan: false,
		generation: randomUUID(),
		build: opts.expectedBuild,
		attempts: 1
	})
});
`
			);

			// Recompute check fingerprint now that scripts/install.mjs in f.app is prepared.
			const { checkId: liveCheckId } = await writeCheckedUpdate(f, targetCommit);

			client = await connectMcp({ entry: f.entryPath, env: process.env });
			const launcherPid = client.child.pid;
			assert.equal((await client.call('get_saturday_info')).build.id, 'dev.111111111111');

			// Pause reading from launcher stdout so update_saturday's queued receipt sits under backpressure
			// while the detached controller starts staging and draining!
			client.child.stdout.pause();
			const updateCallPromise = client.call('update_saturday', {
				check_id: liveCheckId,
				confirm: true
			});

			// Wait briefly for the detached controller to be queued and active, then resume reading stdout.
			for (let i = 0; i < 80; i++) {
				const st = operationStatus();
				if (st && st.operation === 'update' && st.pid) break;
				await pause(25);
			}
			await pause(120);
			client.child.stdout.resume();

			const queuedByMcp = await updateCallPromise;
			assert.equal(queuedByMcp.reconnect_required, false);
			assert.match(queuedByMcp.next_step, /same connection to resume/i);

			// Wait for the assistant-initiated update to finish completely (no errors) and resume the same connection!
			const listChanged = await client.waitForNotification(
				'notifications/tools/list_changed',
				30000
			);
			assert.equal(listChanged.method, 'notifications/tools/list_changed');
			for (let i = 0; i < 120; i++) {
				if (operationStatus()?.status === 'complete') break;
				await pause(50);
			}
			const finalOp = operationStatus();
			assert.equal(finalOp?.status, 'complete', JSON.stringify(finalOp));
			assert.equal(finalOp?.error ?? null, null);
			assert.equal(client.child.pid, launcherPid);
			assert.equal(client.child.exitCode, null);

			// Verify same connection reads complete status, new build identity, and seeded record!
			const mcpStatus = await client.call('get_update_status');
			assert.equal(mcpStatus.operation.status, 'complete');
			const afterInfo = await client.call('get_saturday_info');
			assert.equal(afterInfo.installation_id, config.installation_id);
			assert.equal(afterInfo.build.id, targetBuildId);
			assert.equal(afterInfo.build.commit, targetCommit);
			const job = await client.call('get_job', { job_id: f.seededJob.id });
			assert.equal(job.company, 'Continuity Corp');
		} finally {
			const opPid = operationStatus()?.pid;
			if (opPid && opPid !== process.pid) {
				try {
					process.kill(opPid, 'SIGKILL');
				} catch {
					// Already exited.
				}
			}
			await stopChild(fakeSupervisor);
			await client?.close();
			for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
			Object.assign(process.env, prior);
			await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	}
);
