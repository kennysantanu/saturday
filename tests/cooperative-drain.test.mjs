import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import {
	assistantConfiguration,
	atomicJson,
	configureAssistantJson,
	getInstallation,
	installManagedMcpEntry,
	managedMcpEntryPath,
	removeManagedMcpEntry,
	acquireDirectoryLock
} from '../src/lib/server/installation.js';
import {
	claimInstallationMaintenance,
	readMaintenanceRecord,
	serverPaths,
	withResponseServerActivity,
	withServerActivity
} from '../src/lib/server/server-lifecycle.js';
import { inspectProcessLeases } from '../src/lib/server/process-leases.js';
import {
	codeFingerprint,
	executeOperation,
	inspectUpdatePreflightLeases,
	operationPaths,
	operationStatus,
	queueBranchSwitch,
	queueCheckedUpdate,
	queueOperation,
	branchCompatibility,
	beginSwitchExport,
	completeSwitchExport
} from '../src/lib/server/installation-operations.js';
import { copySource } from '../scripts/install.mjs';
import { connectMcp } from './helpers/mcp-client.mjs';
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

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const builtInfo = readBuildInfo(resolve('.'));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeManagedFixture({ build = null } = {}) {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-drain-')));
	const app = join(root, 'app');
	const data = join(root, 'data');
	const descriptor = join(root, 'installation.json');
	await copySource('.', app);
	await fs.mkdir(join(app, 'build/mcp'), { recursive: true });
	await fs.writeFile(join(app, 'marker.txt'), 'v1');
	if (existsSync('build/mcp/index.js')) {
		await fs.copyFile('build/mcp/index.js', join(app, 'build/mcp/index.js'));
	}
	if (existsSync('build/mcp/extensions.js')) {
		await fs.copyFile('build/mcp/extensions.js', join(app, 'build/mcp/extensions.js'));
	}
	// Provide a node_modules symlink inside the disposable app copy so copied bundles can import externals.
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
		build: build ?? {
			id: builtInfo.id,
			commit: builtInfo.commit ?? null,
			dirty: builtInfo.dirty ?? null
		},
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
		config.initialized = { database: true, files: true, extensions: true, access: true };
		await atomicJson(descriptor, config);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
	}
	return { root, app, data, descriptor, config: { ...config, descriptor_path: descriptor }, env };
}

function makeStubBuildRun(f) {
	return async (cmd, args, options, defaultRun, hooks) => {
		if (args[1] === 'ci' || (args[1] === 'run' && args[2] === 'build')) {
			await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
			await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\n');
			if (!existsSync(join(options.cwd, 'node_modules'))) {
				await fs.symlink(resolve('node_modules'), join(options.cwd, 'node_modules'));
			}
			if (existsSync('build/mcp/index.js')) {
				await fs.copyFile('build/mcp/index.js', join(options.cwd, 'build/mcp/index.js'));
			}
			return;
		}
		if (String(args[0] || '').endsWith('scripts/setup.mjs')) {
			if (hooks?.onSpawn) await hooks.onSpawn(process.pid);
			const descPath = options.env?.SATURDAY_INSTALLATION_PATH;
			if (descPath && existsSync(descPath)) {
				const live = JSON.parse(await fs.readFile(descPath, 'utf8'));
				if (live.mode === 'managed' && options.env?.SATURDAY_SETUP_STAGING !== '1') {
					await installManagedMcpEntry({ ...live, descriptor_path: descPath });
				}
			}
			return;
		}
		return defaultRun(cmd, args, options, hooks);
	};
}

async function makeCandidateSource(root, marker = 'v2') {
	const src = join(root, `candidate-${randomUUID()}`);
	await copySource('.', src);
	await fs.writeFile(join(src, 'marker.txt'), marker);
	return src;
}

async function writeCheckedUpdate(f, targetCommit = 'c'.repeat(40)) {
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
		requirements: { ...pkg.saturday, strict_port_api: 1 }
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
	return { checkId, target, fingerprint };
}

function spawnLeaseHolder(config, role = 'mcp', opts = {}) {
	const leaseModuleUrl = new URL('../src/lib/server/process-leases.js', import.meta.url).href;
	const script = `
		import { registerProcessLease } from ${JSON.stringify(leaseModuleUrl)};
		process.on('SIGTERM', () => process.exit(143));
		const info = await registerProcessLease(JSON.parse(process.argv[1]), process.argv[2], JSON.parse(process.argv[3]));
		process.stdout.write(JSON.stringify(info) + '\\n');
		setInterval(() => {}, 60000);
	`;
	const child = spawn(
		process.execPath,
		['--input-type=module', '-e', script, JSON.stringify(config), role, JSON.stringify(opts)],
		{ stdio: ['ignore', 'pipe', 'pipe'] }
	);
	return new Promise((res, rej) => {
		let out = '';
		let err = '';
		child.stderr.on('data', (c) => (err += c));
		child.stdout.on('data', (c) => {
			out += c;
			const nl = out.indexOf('\n');
			if (nl !== -1) res({ child, info: JSON.parse(out.slice(0, nl)) });
		});
		child.once('exit', (code) => {
			if (!out.includes('\n')) rej(new Error(`lease holder exited (${code}): ${err}`));
		});
	});
}

async function stopChild(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill('SIGKILL');
	await new Promise((r) => child.once('exit', r));
}

test('strict gates for branch switch, standalone Repair and Uninstall refuse capable drain_api: 1 runtimes and identify web role', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	const children = [];
	try {
		const config = getInstallation();
		const capable = await spawnLeaseHolder(config, 'mcp', { drainApi: 1 });
		children.push(capable.child);

		// 1. Standalone Repair refuses capable drain_api: 1 runtime.
		await assert.rejects(queueOperation('repair', {}), { code: 'MCP_CONNECTED' });

		// 2. Branch switch refuses capable drain_api: 1 runtime at admission.
		const sha = 'b'.repeat(40);
		const devReq = async (path) => {
			if (path === '/commits/dev') return { sha };
			if (path.startsWith('/contents/package.json'))
				return { encoding: 'base64', content: Buffer.from(JSON.stringify(pkg)).toString('base64') };
			throw new Error(`unexpected github path ${path}`);
		};
		const review = await branchCompatibility({ ref: 'dev', config, request: devReq });
		const exp = await beginSwitchExport({ check_id: review.id, backup_id: 'b-strict-1' }, config);
		await completeSwitchExport(
			{
				export_id: exp.id,
				backup_id: 'b-strict-1',
				filename: 'saturday-strict.zip',
				bytes: 1024,
				sha256: '1'.repeat(64)
			},
			config
		);
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: exp.id,
					backup_id: 'b-strict-1',
					download_sha256: '1'.repeat(64),
					download_bytes: 1024,
					confirm: true
				},
				{ config, request: devReq, spawnWorker: async () => process.pid }
			),
			{ code: 'MCP_CONNECTED' }
		);

		// 3. Uninstall refuses capable drain_api: 1 runtime in executeOperation.
		const uninstallOp = await queueOperation('uninstall', {
			confirm: true,
			spawnWorker: async () => process.pid
		});
		await executeOperation(uninstallOp.id, { copySource, run: () => {} });
		const uninstallBlocked = operationStatus();
		assert.equal(uninstallBlocked.status, 'failed');
		assert.equal(uninstallBlocked.error_code, 'MCP_CONNECTED');
		assert.match(uninstallBlocked.error, /role: mcp/);

		// 4. assertClientsStopped identifies web role when a web lease is still active.
		await stopChild(capable.child);
		const webHolder = await spawnLeaseHolder(config, 'web', {});
		children.push(webHolder.child);
		const uninstallWeb = await queueOperation('uninstall', {
			confirm: true,
			spawnWorker: async () => process.pid
		});
		await executeOperation(uninstallWeb.id, { copySource, run: () => {} });
		const webBlocked = operationStatus();
		assert.equal(webBlocked.status, 'failed');
		assert.equal(webBlocked.error_code, 'MCP_CONNECTED');
		assert.match(webBlocked.error, /role: web/);
		assert.match(webBlocked.error, new RegExp(String(webHolder.child.pid)));
	} finally {
		for (const c of children) await stopChild(c);
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('stale, mismatched, and symlinked quiet acknowledgments do not satisfy the live fence', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	const children = [];
	try {
		const config = getInstallation();
		const holder = await spawnLeaseHolder(config, 'mcp', { drainApi: 1 });
		children.push(holder.child);

		const { checkId, target } = await writeCheckedUpdate(f);
		const candidate = await makeCandidateSource(f.root);
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);

		let badAckCasesChecked = false;
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 450,
			onAfterFenceClaim: async ({ claim }) => {
				const drainDir = join(serverPaths().drain, queued.id);
				await fs.mkdir(drainDir, { recursive: true, mode: 0o700 });
				const ackPath = join(drainDir, `${holder.info.instance_id}.json`);
				// Plant a stale ack with wrong fence_token!
				await atomicJson(ackPath, {
					format: 'saturday.drain-ack',
					version: 1,
					installation_id: config.installation_id,
					operation_id: queued.id,
					fence_token: '0'.repeat(64),
					fence_pid: process.pid,
					pid: holder.info.pid,
					instance_id: holder.info.instance_id,
					state: 'quiet'
				});
				badAckCasesChecked = true;
			}
		});
		assert.equal(badAckCasesChecked, true);
		const timedOut1 = operationStatus();
		assert.equal(timedOut1.status, 'failed');
		assert.equal(timedOut1.error_code, 'DRAIN_TIMEOUT');
		assert.equal(readMaintenanceRecord(), null, 'fence released on timeout');

		// Also verify symlinked ack file, wrong pid, and wrong instance_id are rejected.
		const { checkId: checkId2, target: target2 } = await writeCheckedUpdate(f, 'd'.repeat(40));
		const queued2 = await queueCheckedUpdate(
			{ checkId: checkId2, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		await executeOperation(queued2.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target2,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 400,
			onAfterFenceClaim: async ({ claim }) => {
				const drainDir = join(serverPaths().drain, queued2.id);
				await fs.mkdir(drainDir, { recursive: true, mode: 0o700 });
				const targetFile = join(f.root, 'outside-ack.json');
				await fs.writeFile(
					targetFile,
					JSON.stringify({
						format: 'saturday.drain-ack',
						version: 1,
						installation_id: config.installation_id,
						operation_id: queued2.id,
						fence_token: claim.token,
						fence_pid: process.pid,
						pid: holder.info.pid,
						instance_id: holder.info.instance_id,
						state: 'quiet'
					})
				);
				await fs.symlink(targetFile, join(drainDir, `${holder.info.instance_id}.json`));
			}
		});
		assert.equal(operationStatus().error_code, 'DRAIN_TIMEOUT');
		assert.equal(readMaintenanceRecord(), null);

		// Wrong pid and wrong instance_id in regular ack files are also rejected.
		for (const [label, override] of [
			['wrong pid', { pid: holder.info.pid + 1 }],
			['wrong instance_id', { instance_id: randomUUID() }]
		]) {
			const { checkId: checkIdN, target: targetN } = await writeCheckedUpdate(
				f,
				label === 'wrong pid' ? 'e'.repeat(40) : 'f'.repeat(40)
			);
			const queuedN = await queueCheckedUpdate(
				{ checkId: checkIdN, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(queuedN.id, {
				downloadSource: async () => ({ source: candidate }),
				copySource,
				resolveTarget: async () => targetN,
				onRun: makeStubBuildRun(f),
				drainTimeoutMs: 350,
				onAfterFenceClaim: async ({ claim }) => {
					const drainDir = join(serverPaths().drain, queuedN.id);
					await fs.mkdir(drainDir, { recursive: true, mode: 0o700 });
					await atomicJson(join(drainDir, `${holder.info.instance_id}.json`), {
						format: 'saturday.drain-ack',
						version: 1,
						installation_id: config.installation_id,
						operation_id: queuedN.id,
						fence_token: claim.token,
						fence_pid: process.pid,
						pid: holder.info.pid,
						instance_id: holder.info.instance_id,
						state: 'quiet',
						...override
					});
				}
			});
			assert.equal(operationStatus().error_code, 'DRAIN_TIMEOUT', `rejected ${label}`);
			assert.equal(readMaintenanceRecord(), null);
		}
	} finally {
		for (const c of children) await stopChild(c);
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('in-flight web POST and slow backup hold drain, new writes are fenced, and timeout lets work continue', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation();

		// Part 1: In-flight web POST (streamed response) holds drain, new writes are fenced, then POST finishes and update succeeds!
		let finishPost;
		const streamedPost = await withResponseServerActivity(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('working'));
							finishPost = () => controller.close();
						}
					})
				)
		);
		const reader = streamedPost.body.getReader();
		await reader.read();

		const { checkId, target } = await writeCheckedUpdate(f);
		const candidate = await makeCandidateSource(f.root, 'post-drain-ok');
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		let newWriteWasFenced = false;
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 5000,
			onAfterFenceClaim: async () => {
				// New writes from non-controller callers (without SATURDAY_MAINTENANCE_TOKEN) must be fenced immediately!
				const savedToken = process.env.SATURDAY_MAINTENANCE_TOKEN;
				delete process.env.SATURDAY_MAINTENANCE_TOKEN;
				try {
					withServerActivity(() => 'must-fail');
				} catch (err) {
					if (err.code === 'BUSY') newWriteWasFenced = true;
				} finally {
					process.env.SATURDAY_MAINTENANCE_TOKEN = savedToken;
				}
				// Release the in-flight streamed POST after 200ms.
				setTimeout(() => {
					finishPost();
					void reader.read();
				}, 200);
			}
		});
		assert.equal(newWriteWasFenced, true, 'new writes were fenced during drain');
		assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));

		// Part 2: Slow backup (operations.lock) outlasting drain deadline times out cleanly and backup keeps running.
		const backupLockDir = join(config.database_backups, 'operations.lock');
		const releaseBackupLock = await acquireDirectoryLock(backupLockDir, { attempts: 0 });
		assert.ok(releaseBackupLock, 'acquired backup operations.lock');
		try {
			const { checkId: checkId2, target: target2 } = await writeCheckedUpdate(f, 'e'.repeat(40));
			const queued2 = await queueCheckedUpdate(
				{ checkId: checkId2, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(queued2.id, {
				downloadSource: async () => ({ source: candidate }),
				copySource,
				resolveTarget: async () => target2,
				onRun: makeStubBuildRun(f),
				drainTimeoutMs: 350
			});
			const timedOut = operationStatus();
			assert.equal(timedOut.status, 'failed');
			assert.equal(timedOut.error_code, 'DRAIN_TIMEOUT');
			assert.match(timedOut.error, /backup/i);
			assert.equal(readMaintenanceRecord(), null, 'fence lifted after backup timeout');
			assert.equal(
				existsSync(backupLockDir),
				true,
				'active backup lock untouched so backup continues'
			);
		} finally {
			await releaseBackupLock();
		}
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('idle and busy real MCP runtimes both survive a drain timeout and resume work afterward', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let idleClient = null;
	let busyClient = null;
	let releaseFileLock = null;
	try {
		const config = getInstallation();
		idleClient = await connectMcp({ entry: join(f.app, 'build/mcp/index.js'), env: process.env });
		busyClient = await connectMcp({ entry: join(f.app, 'build/mcp/index.js'), env: process.env });
		const leases = (await inspectProcessLeases(config, { includeSelf: false })).entries;
		const idleLease = leases.find((e) => e.pid === idleClient.child.pid);
		const busyLease = leases.find((e) => e.pid === busyClient.child.pid);
		assert.ok(idleLease && busyLease, 'both real MCP runtimes registered leases');

		// Make busyClient genuinely busy with an in-flight list_documents tool call waiting on files.state/lock.
		releaseFileLock = await acquireDirectoryLock(join(config.files_state, 'lock'), {
			attempts: 0
		});
		const busyRequest = busyClient.call('list_documents');
		// Wait until busyClient enters the tool handler and creates its server activity marker.
		const activitiesDir = serverPaths().activities;
		for (let i = 0; i < 40; i++) {
			const markers = existsSync(activitiesDir) ? await fs.readdir(activitiesDir) : [];
			if (markers.some((m) => m.startsWith(`${busyClient.child.pid}-`))) break;
			await pause(25);
		}

		let newToolCallRefusedWhileFenced = false;
		let idleAckSeenBeforeTimeout = false;
		let busyAckSeenBeforeTimeout = false;
		const { checkId, target } = await writeCheckedUpdate(f);
		const candidate = await makeCandidateSource(f.root);
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 1400,
			onAfterFenceClaim: async () => {
				const drainDir = join(serverPaths().drain, queued.id);
				const poll = setInterval(() => {
					if (existsSync(join(drainDir, `${idleLease.instance_id}.json`))) {
						idleAckSeenBeforeTimeout = true;
					}
					if (existsSync(join(drainDir, `${busyLease.instance_id}.json`))) {
						busyAckSeenBeforeTimeout = true;
					}
				}, 40);
				poll.unref?.();
				setTimeout(async () => {
					clearInterval(poll);
				}, 1350);
				// Issue a new tool call on idleClient while fenced -> refused with retryable guidance.
				setTimeout(async () => {
					try {
						const res = await idleClient.raw('get_saturday_info');
						if (res.isError && /preparing an update/i.test(res.content[0].text)) {
							newToolCallRefusedWhileFenced = true;
						}
					} catch {
						// Ignore if race.
					}
				}, 250);
			}
		});
		const failed = operationStatus();
		assert.equal(failed.status, 'failed');
		assert.equal(failed.error_code, 'DRAIN_TIMEOUT');
		assert.match(failed.error, new RegExp(String(busyClient.child.pid)));
		assert.equal(readMaintenanceRecord(), null, 'fence released before any exit instruction');
		assert.equal(idleAckSeenBeforeTimeout, true, 'idle runtime wrote its quiet ack');
		assert.equal(
			busyAckSeenBeforeTimeout,
			false,
			'busy runtime withheld quiet ack while in flight'
		);
		assert.equal(
			newToolCallRefusedWhileFenced,
			true,
			'new tool work refused with retryable guidance while fenced'
		);

		// Release the file lock so the in-flight tool request finishes cleanly after timeout!
		await releaseFileLock();
		releaseFileLock = null;
		const busyResult = await busyRequest;
		assert.equal(busyResult.ok, true);
		assert.ok(Array.isArray(busyResult.documents));

		// Both idle AND busy runtimes MUST still be connected and working!
		const infoA = await idleClient.call('get_saturday_info');
		const infoB = await busyClient.call('get_saturday_info');
		assert.equal(infoA.installation_id, config.installation_id);
		assert.equal(infoB.installation_id, config.installation_id);
	} finally {
		if (releaseFileLock) await releaseFileLock().catch(() => {});
		await idleClient?.close();
		await busyClient?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('MCP callback-aware stdout adapter holds quiet under backpressure, malformed frames settle immediately, and canceled requests settle when handler finishes', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let instance = null;
	try {
		const { startMcpServer } = await import('../src/lib/server/mcp-server.js');
		const stdin = new PassThrough();
		let holdWrites = false;
		const heldCallbacks = [];
		let outputText = '';
		const stdout = new Writable({
			write(chunk, encoding, callback) {
				outputText += chunk.toString('utf8');
				if (holdWrites) {
					heldCallbacks.push(callback);
					return;
				}
				callback();
			}
		});

		instance = await startMcpServer({
			stdin,
			stdout,
			exitProcess: false,
			tickIntervalMs: 50,
			drainPollMs: 40
		});

		const waitForQuiet = async (timeoutMs = 1500) => {
			const deadline = Date.now() + timeoutMs;
			while (!instance.isQuiet() && Date.now() < deadline) await pause(20);
			return instance.isQuiet();
		};

		// 1. Initialize handshake.
		stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 't', version: '1' }
				}
			}) + '\n'
		);
		await pause(80);
		stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
		assert.equal(await waitForQuiet(), true, 'idle after initialize');

		// 2. Malformed JSON and schema-invalid JSON-RPC frames settle immediately without waiting for a reply.
		stdin.write('{not valid json\n');
		stdin.write(JSON.stringify({ foo: 'bar', id: 999 }) + '\n');
		assert.equal(
			await waitForQuiet(),
			true,
			'malformed and schema-invalid frames settle immediately'
		);

		// 3. Backpressured stdout holds quiet until callback fires.
		const { checkId } = await writeCheckedUpdate(f);
		holdWrites = true;
		stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'get_saturday_info', arguments: {} }
			}) + '\n'
		);
		// Wait until stdout write is buffered/held.
		for (let i = 0; i < 40 && heldCallbacks.length === 0; i++) await pause(25);
		assert.ok(heldCallbacks.length > 0, 'reply write entered backpressured stdout');
		assert.equal(instance.isQuiet(), false, 'not quiet while stdout write callback has not fired');

		// Claim drain fence: must NOT write quiet ack while stdout write is unflushed!
		const opId = randomUUID();
		const claim = await claimInstallationMaintenance({
			persistent: false,
			operationId: opId,
			drainDeadline: Date.now() + 5000
		});
		const ackPath = join(serverPaths().drain, opId, `${instance.lease.instance_id}.json`);
		await pause(150);
		assert.equal(existsSync(ackPath), false, 'no quiet ack while stdout reply callback is pending');

		// Flush stdout callback -> quiet ack is written immediately!
		holdWrites = false;
		while (heldCallbacks.length) heldCallbacks.shift()();
		for (let i = 0; i < 40 && !existsSync(ackPath); i++) await pause(25);
		assert.equal(existsSync(ackPath), true, 'quiet ack written once stdout callback completes');
		assert.match(outputText, new RegExp(f.config.installation_id));
		await claim.release();

		// 4. Queued update_saturday receipt under backpressure holds quiet until stdout callback fires.
		await pause(100);
		const outputBeforeReceipt = outputText.length;
		holdWrites = true;
		stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'update_saturday', arguments: { check_id: checkId, confirm: true } }
			}) + '\n'
		);
		for (let i = 0; i < 80 && heldCallbacks.length === 0; i++) await pause(25);
		assert.ok(heldCallbacks.length > 0, 'queued update_saturday receipt entered stdout');
		assert.equal(instance.isQuiet(), false, 'update_saturday receipt held under backpressure');
		const receiptLine = outputText.slice(outputBeforeReceipt);
		assert.match(receiptLine, /reconnect_required/);
		assert.match(receiptLine, /"id":3/);
		holdWrites = false;
		while (heldCallbacks.length) heldCallbacks.shift()();
		assert.equal(await waitForQuiet(), true, 'quiet after queued update_saturday receipt flushes');
		// Stop the detached controller spawned by update_saturday so fixture cleanup stays clean.
		const stopDetachedController = async () => {
			const queuedOp = operationStatus();
			if (queuedOp?.pid && queuedOp.pid !== process.pid) {
				try {
					process.kill(queuedOp.pid, 'SIGKILL');
				} catch {
					// Already exited.
				}
				for (let i = 0; i < 60; i++) {
					try {
						process.kill(queuedOp.pid, 0);
						await pause(50);
					} catch {
						break;
					}
				}
			}
		};
		await stopDetachedController();

		// 5. Canceled in-flight request: SDK suppresses its reply on cancel, so settling to quiet requires notifications/cancelled tracking AND handler completion.
		const outputBeforeCancel = outputText.length;
		const releaseFileLock = await acquireDirectoryLock(join(f.config.files_state, 'lock'), {
			attempts: 0
		});
		try {
			stdin.write(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 4,
					method: 'tools/call',
					params: { name: 'list_documents', arguments: {} }
				}) + '\n'
			);
			for (let i = 0; i < 40 && instance.isQuiet(); i++) await pause(25);
			assert.equal(instance.isQuiet(), false, 'in-flight request holds quiet before cancel');
			stdin.write(
				JSON.stringify({
					jsonrpc: '2.0',
					method: 'notifications/cancelled',
					params: { requestId: 4, reason: 'client cancelled' }
				}) + '\n'
			);
			await pause(80);
			assert.equal(
				instance.isQuiet(),
				false,
				'still not quiet while canceled handler has not finished'
			);
		} finally {
			await releaseFileLock();
		}
		for (let i = 0; i < 60 && !instance.isQuiet(); i++) await pause(25);
		assert.equal(
			outputText.slice(outputBeforeCancel).includes('"id":4'),
			false,
			'SDK suppressed reply for canceled request, proving cancel tracking cleared pendingRequests'
		);
		assert.equal(instance.isQuiet(), true, 'canceled request settles after handler finishes');
	} finally {
		try {
			const queuedOp = operationStatus();
			if (queuedOp?.pid && queuedOp.pid !== process.pid) {
				try {
					process.kill(queuedOp.pid, 'SIGKILL');
				} catch {
					// Already exited.
				}
			}
		} catch {
			// Ignore if state already removed.
		}
		await instance?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

test('managed setup installs mcp-entry.mjs (including 0.1.7 bootstrap), assistantConfiguration emits it, and Uninstall removes only owned entry', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation();
		const entryPath = managedMcpEntryPath(config);
		assert.equal(entryPath, join(f.root, 'mcp-entry.mjs'));
		assert.equal(existsSync(entryPath), false, 'not installed yet (simulating 0.1.7 state)');

		// 0.1.7 bootstrap path: setup.mjs runs --skip-dependencies --skip-build --skip-pdf on existing managed install.
		const bootstrap = spawn(
			process.execPath,
			[resolve('scripts/setup.mjs'), '--skip-dependencies', '--skip-build', '--skip-pdf'],
			{ cwd: resolve('.'), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
		);
		let bootErr = '';
		bootstrap.stderr.on('data', (c) => (bootErr += c));
		const bootCode = await new Promise((res) => bootstrap.once('close', res));
		assert.equal(bootCode, 0, `bootstrap setup failed: ${bootErr}`);
		assert.equal(
			existsSync(entryPath),
			true,
			'0.1.7 bootstrap installs mcp-entry.mjs beside installation.json'
		);
		if (process.platform !== 'win32') {
			assert.equal(statSync(entryPath).mode & 0o777, 0o700);
		}

		// assistantConfiguration emits mcp-entry.mjs without mutable env paths for managed installations, direct entry with env for source.
		const refreshedConfig = getInstallation();
		assert.equal(refreshedConfig.mcp_launcher?.contract_version, 1);
		assert.equal(refreshedConfig.mcp_launcher?.node_path, config.node_path);
		assert.match(refreshedConfig.mcp_launcher?.entry_sha256, /^[a-f0-9]{64}$/);
		const managedCfg = assistantConfiguration(refreshedConfig);
		assert.deepEqual(managedCfg.entry.args, [entryPath]);
		assert.equal(managedCfg.entry.env, undefined);
		const sourceCfg = assistantConfiguration({ ...refreshedConfig, mode: 'source' });
		assert.deepEqual(sourceCfg.entry.args, [join(config.code_root, 'build', 'mcp', 'index.js')]);
		assert.equal(sourceCfg.entry.env.SATURDAY_DB_PATH, config.database);

		const historicalEnv = {
			SATURDAY_INSTALLATION_PATH: config.descriptor_path,
			SATURDAY_PROJECT_ROOT: config.code_root,
			SATURDAY_DB_PATH: config.database,
			SATURDAY_FILES_PATH: config.files,
			SATURDAY_EXTENSION_STATE_PATH: config.extension_state,
			SATURDAY_EXTENSIONS_PATH: config.extension_code
		};

		// Removing this installation's own older direct entry succeeds without a false ownership error.
		const directRemovePath = join(f.root, 'assistant_client_direct_remove.json');
		await fs.writeFile(
			directRemovePath,
			JSON.stringify({
				mcpServers: {
					saturday: {
						command: config.node_path,
						args: [join(config.code_root, 'build', 'mcp', 'index.js')],
						env: historicalEnv
					}
				}
			})
		);
		const removedDirect = await configureAssistantJson(directRemovePath, {
			remove: true,
			confirm: true,
			value: refreshedConfig
		});
		assert.equal(removedDirect.status, 'removed');
		assert.equal(
			JSON.parse(await fs.readFile(directRemovePath, 'utf8')).mcpServers.saturday,
			undefined
		);

		// Removing this installation's historical one-shot managed entry with explicit env also succeeds.
		const legacyManagedRemovePath = join(f.root, 'assistant_client_legacy_managed_remove.json');
		await fs.writeFile(
			legacyManagedRemovePath,
			JSON.stringify({
				mcpServers: {
					saturday: {
						command: config.node_path,
						args: [entryPath],
						env: historicalEnv
					}
				}
			})
		);
		const removedLegacyManaged = await configureAssistantJson(legacyManagedRemovePath, {
			remove: true,
			confirm: true,
			value: refreshedConfig
		});
		assert.equal(removedLegacyManaged.status, 'removed');

		// Removing an entry belonging to another installation is still refused.
		const foreignRemovePath = join(f.root, 'assistant_client_foreign.json');
		await fs.writeFile(
			foreignRemovePath,
			JSON.stringify({
				mcpServers: {
					saturday: {
						command: config.node_path,
						args: ['/other/saturday/build/mcp/index.js'],
						env: historicalEnv
					}
				}
			})
		);
		await assert.rejects(
			configureAssistantJson(foreignRemovePath, {
				remove: true,
				confirm: true,
				value: refreshedConfig
			}),
			/belongs to another installation/
		);

		// Refreshing an existing direct-entry JSON config requires --replace --confirm.
		const clientConfigPath = join(f.root, 'assistant_client_config.json');
		await fs.writeFile(
			clientConfigPath,
			JSON.stringify({
				mcpServers: {
					saturday: {
						command: config.node_path,
						args: [join(config.code_root, 'build', 'mcp', 'index.js')],
						env: historicalEnv
					}
				}
			})
		);
		await assert.rejects(
			configureAssistantJson(clientConfigPath, { confirm: true, value: refreshedConfig }),
			/--replace/
		);
		const refreshed = await configureAssistantJson(clientConfigPath, {
			confirm: true,
			replace: true,
			value: refreshedConfig
		});
		assert.equal(refreshed.status, 'prepared');
		const savedManagedEntry = JSON.parse(await fs.readFile(clientConfigPath, 'utf8')).mcpServers
			.saturday;
		assert.deepEqual(savedManagedEntry.args, [entryPath]);
		assert.equal(savedManagedEntry.env, undefined);

		// Unowned file at mcp-entry.mjs is preserved by removeManagedMcpEntry and Uninstall.
		await fs.writeFile(entryPath, '// unowned custom file\n');
		await assert.rejects(removeManagedMcpEntry(refreshedConfig), /unowned/);
		assert.equal(existsSync(entryPath), true, 'unowned file preserved');

		// Restore owned entry and verify Uninstall removes it.
		await fs.rm(entryPath);
		await installManagedMcpEntry(refreshedConfig);
		assert.equal(existsSync(entryPath), true);
		const uninstallOp = await queueOperation('uninstall', {
			confirm: true,
			spawnWorker: async () => process.pid
		});
		await executeOperation(uninstallOp.id, { copySource, run: () => {} });
		assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
		assert.equal(existsSync(entryPath), false, 'Uninstall removed owned mcp-entry.mjs');
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('one-shot managed MCP entry handles redial while fenced, rename interval, registration race, timeout, interrupted maintenance, stale build, and known record', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let client = null;
	try {
		const config = getInstallation();
		const entryPath = await installManagedMcpEntry(config);
		const createdJob = createJob({
			company_name: 'Acme Reconnect',
			job_title: 'Staff Engineer'
		});

		// 1. Redial while fenced: waits without registering lease, then loads fresh bundle and reads known record.
		const fence1 = await claimInstallationMaintenance({
			persistent: false,
			operationId: randomUUID(),
			drainDeadline: Date.now() + 5000
		});
		const connectWhileFenced = connectMcp({ entry: entryPath, env: process.env });
		await pause(250);
		// Must NOT have registered a process lease while fenced!
		const leasesDuringFence = await inspectProcessLeases(config, { includeSelf: false });
		assert.equal(leasesDuringFence.entries.length, 0, 'no lease registered while waiting on fence');
		await fence1.release();
		client = await connectWhileFenced;
		const info = await client.call('get_saturday_info');
		assert.equal(info.installation_id, config.installation_id);
		assert.equal(info.build.id, builtInfo.id);
		const job = await client.call('get_job', { job_id: createdJob.id });
		assert.equal(job.company, 'Acme Reconnect');
		assert.equal(job.title, 'Staff Engineer');
		await client.close();
		client = null;

		// 2. Redial during rename interval (app/ temporarily absent between renames).
		const movedApp = join(f.root, 'app-temp-moved');
		await fs.rename(f.app, movedApp);
		const connectDuringRename = connectMcp({ entry: entryPath, env: process.env });
		await pause(250);
		await fs.rename(movedApp, f.app);
		client = await connectDuringRename;
		assert.equal((await client.call('get_saturday_info')).installation_id, config.installation_id);
		await client.close();
		client = null;

		// 3. Registration race: winning fence causes startMcpServer to fail with BUSY -> entry releases startup admission BEFORE waiting again, then retries in a fresh child through exported startMcpServer().
		const raceBundle = join(f.app, 'build/mcp/index.js');
		const originalBundleBytes = await fs.readFile(raceBundle);
		const realBundleCopy = join(f.app, 'build/mcp/real-mcp-bundle.mjs');
		await fs.writeFile(realBundleCopy, originalBundleBytes);
		// Persist call count in raceLog across child process attempts so attempt 1 defers with BUSY and attempt 2 succeeds.
		const raceLog = join(f.root, 'race-log.json');
		await fs.writeFile(
			raceBundle,
			`import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { startMcpServer as realStart } from ${JSON.stringify(`file://${realBundleCopy}`)};
export async function startMcpServer(opts) {
	const prev = existsSync(${JSON.stringify(raceLog)}) ? JSON.parse(readFileSync(${JSON.stringify(raceLog)}, 'utf8')) : { calls: 0 };
	const calls = prev.calls + 1;
	writeFileSync(${JSON.stringify(raceLog)}, JSON.stringify({ calls, hadAdmission: Boolean(opts?.startupAdmission) }));
	if (calls === 1) {
		const err = new Error('Simulated registration race fence');
		err.code = 'BUSY';
		throw err;
	}
	return realStart(opts);
}
`
		);
		client = await connectMcp({ entry: entryPath, env: process.env });
		const raceRecord = JSON.parse(await fs.readFile(raceLog, 'utf8'));
		assert.equal(
			raceRecord.calls,
			2,
			'retried through exported startMcpServer() after registration race'
		);
		assert.equal(raceRecord.hadAdmission, true);
		// Verify no leaked startup admission marker files left in server.state/activities.
		const leftoverMarkers = existsSync(serverPaths().activities)
			? await fs.readdir(serverPaths().activities)
			: [];
		assert.equal(leftoverMarkers.length, 0, 'startup admission marker released cleanly');
		await client.close();
		client = null;
		await fs.writeFile(raceBundle, originalBundleBytes);

		// 4. Timeout with loading and registration counted -> actionable stderr.
		const fenceTimeout = await claimInstallationMaintenance({
			persistent: false,
			operationId: randomUUID(),
			drainDeadline: Date.now() + 5000
		});
		try {
			const child = spawn(process.execPath, [entryPath], {
				env: { ...process.env, SATURDAY_MCP_STARTUP_TIMEOUT_MS: '450' },
				stdio: ['pipe', 'pipe', 'pipe']
			});
			let errText = '';
			child.stderr.on('data', (c) => (errText += c));
			const code = await new Promise((res) => child.once('exit', res));
			assert.equal(code, 1);
			assert.match(errText, /timed out/i);
			assert.match(errText, /Reconnect Saturday/i);
		} finally {
			await fenceTimeout.release();
		}

		// 4b. Timeout inside startMcpServer (STARTUP_TIMEOUT thrown AND hung startup exceeding budget) -> actionable stderr, never empty!
		{
			const startupTimeoutBundle = join(f.app, 'build/mcp/index.js');
			const savedBundle = await fs.readFile(startupTimeoutBundle);
			try {
				// Case A: startMcpServer throws STARTUP_TIMEOUT directly.
				await fs.writeFile(
					startupTimeoutBundle,
					`export async function startMcpServer() {
	const err = new Error('Simulated startup timeout inside startMcpServer');
	err.code = 'STARTUP_TIMEOUT';
	throw err;
}
`
				);
				const childThrow = spawn(process.execPath, [entryPath], {
					env: { ...process.env, SATURDAY_MCP_STARTUP_TIMEOUT_MS: '1000' },
					stdio: ['pipe', 'pipe', 'pipe']
				});
				let throwErr = '';
				childThrow.stderr.on('data', (c) => (throwErr += c));
				const throwCode = await new Promise((res) => childThrow.once('exit', res));
				assert.equal(throwCode, 1);
				assert.match(throwErr, /timed out/i);
				assert.match(throwErr, /Reconnect Saturday/i);

				// Case B: startMcpServer hangs past the startup budget -> bounded by withBudget and writes actionable stderr.
				await fs.writeFile(
					startupTimeoutBundle,
					`export async function startMcpServer() {
	await new Promise((r) => setTimeout(r, 60000));
}
`
				);
				const startHung = Date.now();
				const childHung = spawn(process.execPath, [entryPath], {
					env: { ...process.env, SATURDAY_MCP_STARTUP_TIMEOUT_MS: '450' },
					stdio: ['pipe', 'pipe', 'pipe']
				});
				let hungErr = '';
				childHung.stderr.on('data', (c) => (hungErr += c));
				const hungCode = await new Promise((res) => childHung.once('exit', res));
				assert.equal(hungCode, 1);
				assert.ok(
					Date.now() - startHung < 3000,
					'bounded hung startMcpServer within startup budget'
				);
				assert.match(hungErr, /timed out/i);
				assert.match(hungErr, /Reconnect Saturday/i);
			} finally {
				await fs.writeFile(startupTimeoutBundle, savedBundle);
			}
		}

		// 4c. Symlinked entry paths work for BOTH managed entry and direct entry (not exit 0 doing nothing).
		{
			const symlinkManaged = join(f.root, 'linked-mcp-entry.mjs');
			await fs.symlink(entryPath, symlinkManaged);
			client = await connectMcp({ entry: symlinkManaged, env: process.env });
			assert.equal(
				(await client.call('get_saturday_info')).installation_id,
				config.installation_id
			);
			await client.close();
			client = null;

			const symlinkDir = join(f.root, 'linked-app-dir');
			await fs.symlink(f.app, symlinkDir);
			const symlinkDirect = join(symlinkDir, 'build/mcp/index.js');
			client = await connectMcp({ entry: symlinkDirect, env: process.env });
			assert.equal(
				(await client.call('get_saturday_info')).installation_id,
				config.installation_id
			);
			await client.close();
			client = null;
		}

		// 5. Interrupted persistent maintenance -> immediate actionable stderr (managed AND direct entry!).
		await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			serverPaths().maintenance,
			JSON.stringify({
				pid: 999999999,
				token: randomBytes(32).toString('hex'),
				persistent: true,
				installation_id: config.installation_id
			}),
			{ mode: 0o600 }
		);
		for (const targetEntry of [entryPath, join(f.app, 'build/mcp/index.js')]) {
			const start = Date.now();
			const child = spawn(process.execPath, [targetEntry], {
				env: { ...process.env, SATURDAY_MCP_STARTUP_TIMEOUT_MS: '5000' },
				stdio: ['pipe', 'pipe', 'pipe']
			});
			let errText = '';
			child.stderr.on('data', (c) => (errText += c));
			const code = await new Promise((res) => child.once('exit', res));
			assert.equal(code, 1);
			assert.ok(Date.now() - start < 3000, 'fails immediately instead of waiting for full timeout');
			assert.match(errText, /interrupted.*repair/i);
		}
		await fs.rm(serverPaths().maintenance, { force: true });

		// 6. Direct entry registration wait AND stale-build refusal.
		const fenceDirect = await claimInstallationMaintenance({
			persistent: false,
			operationId: randomUUID(),
			drainDeadline: Date.now() + 5000
		});
		const directConnect = connectMcp({
			entry: join(f.app, 'build/mcp/index.js'),
			env: process.env
		});
		await pause(200);
		await fenceDirect.release();
		client = await directConnect;
		assert.equal((await client.call('get_saturday_info')).installation_id, config.installation_id);
		await client.close();
		client = null;

		// Stale-build refusal on direct entry when descriptor records a newer build ID/commit!
		// Ensure the copied bundle carries a concrete old build ID regardless of whether the outer repo has git metadata.
		const bundlePath = join(f.app, 'build/mcp/index.js');
		const bundleText = await fs.readFile(bundlePath, 'utf8');
		const oldBuildId = 'dev.111111111111';
		const oldCommit = '1'.repeat(40);
		const patchedBundle = bundleText.replace(
			/\{ id: "[^"]+", commit: [^,]+, dirty: [^}]+ \}/,
			`{ id: ${JSON.stringify(oldBuildId)}, commit: ${JSON.stringify(oldCommit)}, dirty: false }`
		);
		assert.notEqual(patchedBundle, bundleText, 'patched compiled buildInfo literal in test bundle');
		await fs.writeFile(bundlePath, patchedBundle);
		const updatedDescriptor = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		updatedDescriptor.build = { id: 'dev.ffffffffffff', commit: 'f'.repeat(40), dirty: false };
		await atomicJson(f.descriptor, updatedDescriptor);
		const staleChild = spawn(process.execPath, [bundlePath], {
			env: process.env,
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let staleErr = '';
		staleChild.stderr.on('data', (c) => (staleErr += c));
		const staleCode = await Promise.race([
			new Promise((res) => staleChild.once('exit', res)),
			pause(5000).then(() => {
				staleChild.kill('SIGKILL');
				return 'TIMEOUT';
			})
		]);
		assert.equal(
			staleCode,
			1,
			`expected stale-build refusal exit 1, got ${staleCode}: ${staleErr}`
		);
		assert.match(staleErr, /older build/i);
		assert.match(staleErr, /Reconnect Saturday/i);
	} finally {
		await client?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('kill-point tests: SIGKILL during drain, after exit instruction, during backup, and between prepared journal and fence promotion', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let mcpClient = null;
	const controllers = [];
	try {
		const config = getInstallation();
		const candidate = await makeCandidateSource(f.root, 'killpoint-target');
		const executeUrl = new URL('../src/lib/server/installation/execute.js', import.meta.url).href;
		const installScriptUrl = new URL('../scripts/install.mjs', import.meta.url).href;
		const instModUrl = new URL('../src/lib/server/installation.js', import.meta.url).href;

		// Helper: spawn a real child controller running executeOperation that signals on a specific hook and waits to be SIGKILLed!
		const spawnKillPointController = async (opId, target, killHook, candidateDir = candidate) => {
			const script = `
				import * as fs from 'node:fs/promises';
				import { existsSync } from 'node:fs';
				import { join } from 'node:path';
				import { executeOperation } from ${JSON.stringify(executeUrl)};
				import { copySource } from ${JSON.stringify(installScriptUrl)};
				import { installManagedMcpEntry } from ${JSON.stringify(instModUrl)};
				const opId = process.argv[1];
				const candidate = process.argv[2];
				const target = JSON.parse(process.argv[3]);
				const killHook = process.argv[4];
				const pauseForever = () => {
					setInterval(() => {}, 60000);
					process.stdout.write('READY_TO_KILL\\n');
					return new Promise(() => {});
				};
				await executeOperation(opId, {
					downloadSource: async () => ({ source: candidate }),
					copySource,
					resolveTarget: async () => target,
					onRun: async (cmd, args, options, defaultRun, hooks) => {
						if (args[1] === 'ci' || (args[1] === 'run' && args[2] === 'build')) {
							await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
							await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\\n');
							if (!existsSync(join(options.cwd, 'node_modules'))) {
								await fs.symlink(${JSON.stringify(resolve('node_modules'))}, join(options.cwd, 'node_modules'));
							}
							return;
						}
						if (String(args[0] || '').endsWith('scripts/setup.mjs')) {
							if (hooks?.onSpawn) await hooks.onSpawn(process.pid);
							const descPath = options.env?.SATURDAY_INSTALLATION_PATH;
							if (descPath && existsSync(descPath)) {
								const live = JSON.parse(await fs.readFile(descPath, 'utf8'));
								if (live.mode === 'managed' && options.env?.SATURDAY_SETUP_STAGING !== '1') {
									await installManagedMcpEntry({ ...live, descriptor_path: descPath });
								}
							}
							return;
						}
						return defaultRun(cmd, args, options, hooks);
					},
					...(killHook === 'drain' ? { onAfterFenceClaim: pauseForever } : {}),
					...(killHook === 'exit' ? { onAfterCommitExit: pauseForever } : {}),
					...(killHook === 'backup' ? { onBeforeBackup: pauseForever } : {}),
					...(killHook === 'before_promote' ? { onBeforePromotePersistent: pauseForever } : {})
				});
			`;
			const child = spawn(
				process.execPath,
				['--input-type=module', '-e', script, opId, candidateDir, JSON.stringify(target), killHook],
				{ env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
			);
			controllers.push(child);
			const opPath = operationPaths().status;
			const opData = JSON.parse(await fs.readFile(opPath, 'utf8'));
			opData.pid = child.pid;
			await atomicJson(opPath, opData);
			let err = '';
			await new Promise((res, rej) => {
				let out = '';
				const timer = setTimeout(() => {
					rej(
						new Error(
							`controller (${killHook}) timed out waiting for READY_TO_KILL; status=${JSON.stringify(operationStatus())}; stderr=${err}`
						)
					);
				}, 12000);
				timer.unref?.();
				child.stderr.on('data', (c) => (err += c));
				child.stdout.on('data', (c) => {
					out += c;
					if (out.includes('READY_TO_KILL\n')) {
						clearTimeout(timer);
						res();
					}
				});
				child.once('exit', (code) => {
					clearTimeout(timer);
					if (!out.includes('READY_TO_KILL\n'))
						rej(new Error(`controller (${killHook}) exited early (${code}): ${err}`));
				});
			});
			return child;
		};

		// Kill-point 1: SIGKILL during drain with a connected runtime -> fence and drain dir clean up, runtime stays connected, and normal activity succeeds!
		{
			mcpClient = await connectMcp({ entry: join(f.app, 'build/mcp/index.js'), env: process.env });
			const { checkId, target } = await writeCheckedUpdate(f, '1'.repeat(40));
			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			const ctrl = await spawnKillPointController(queued.id, target, 'drain');
			const maintBeforeKill = readMaintenanceRecord();
			assert.equal(maintBeforeKill.persistent, false);
			assert.equal(maintBeforeKill.phase, 'drain');
			// Wait briefly so the connected runtime writes a quiet ack inside drain/<opId> before SIGKILL.
			const opDrainDir = join(serverPaths().drain, queued.id);
			for (let i = 0; i < 30 && !existsSync(opDrainDir); i++) await pause(50);
			assert.equal(ctrl.exitCode, null, 'controller stayed alive until SIGKILL');
			await stopChild(ctrl);
			// Dead non-persistent fence and abandoned drain/<opId> clear cleanly on normal activity.
			assert.equal(
				withServerActivity(() => 'ok'),
				'ok'
			);
			assert.equal(readMaintenanceRecord(), null);
			assert.equal(existsSync(opDrainDir), false, 'abandoned drain/<opId> removed on cleanup');
			assert.equal(existsSync(operationPaths().journal), false);
			// Connected runtime stays alive and usable after controller SIGKILL during drain!
			const infoAfterDrainKill = await mcpClient.call('get_saturday_info');
			assert.equal(infoAfterDrainKill.installation_id, config.installation_id);
			await mcpClient.close();
			mcpClient = null;
		}

		// Kill-point 2: SIGKILL right after exit instruction -> runtime observing exit instruction from dead owner IGNORES it and stays connected!
		{
			mcpClient = await connectMcp({ entry: join(f.app, 'build/mcp/index.js'), env: process.env });
			const leasesBefore = (await inspectProcessLeases(config, { includeSelf: false })).entries;
			assert.equal(leasesBefore.length, 1);

			// 2a. Plant a dead-owner phase:'exit' instruction directly targeting the live runtime; wait past its 1s tick -> must ignore it!
			await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
			await fs.writeFile(
				serverPaths().maintenance,
				JSON.stringify({
					pid: 999999999,
					token: randomBytes(32).toString('hex'),
					persistent: false,
					installation_id: config.installation_id,
					operation_id: randomUUID(),
					phase: 'exit',
					retire_instances: leasesBefore.map((e) => ({ pid: e.pid, instance_id: e.instance_id }))
				}),
				{ mode: 0o600 }
			);
			await pause(1200);
			const infoAfterDeadExit = await mcpClient.call('get_saturday_info');
			assert.equal(
				infoAfterDeadExit.installation_id,
				config.installation_id,
				'runtime ignored dead-owner exit instruction'
			);
			assert.equal(
				withServerActivity(() => 'ok'),
				'ok'
			);
			assert.equal(readMaintenanceRecord(), null);

			// 2b. SIGKILL a real controller right after commitExit() with a real connected runtime -> retire_instances populated, dead exit fence + drain dir clean up!
			const { checkId, target } = await writeCheckedUpdate(f, '2'.repeat(40));
			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			const ctrl = await spawnKillPointController(queued.id, target, 'exit');
			const maintBeforeKill = readMaintenanceRecord();
			assert.equal(maintBeforeKill.persistent, false);
			assert.equal(maintBeforeKill.phase, 'exit');
			assert.ok(
				maintBeforeKill.retire_instances.some((t) => t.pid === mcpClient.child.pid),
				'retire_instances targeted the real connected runtime'
			);
			const opDrainDir = join(serverPaths().drain, queued.id);
			assert.equal(ctrl.exitCode, null, 'controller stayed alive until SIGKILL');
			await stopChild(ctrl);
			assert.equal(
				withServerActivity(() => 'ok'),
				'ok'
			);
			assert.equal(readMaintenanceRecord(), null);
			assert.equal(existsSync(opDrainDir), false, 'abandoned drain/<opId> removed on cleanup');
			// If the runtime did not observe the exit instruction before SIGKILL, it ignores the dead owner and stays connected;
			// if it happened to poll in the brief live window, it exits cleanly with code 0 and signal null.
			await pause(250);
			if (mcpClient.child.exitCode === null && mcpClient.child.signalCode === null) {
				const stillWorking = await mcpClient.call('get_saturday_info');
				assert.equal(stillWorking.installation_id, config.installation_id);
			} else {
				const exitResult = await mcpClient.exited;
				assert.equal(exitResult.code, 0);
				assert.equal(exitResult.signal, null);
			}
			await mcpClient.close();
			mcpClient = null;
		}

		// Kill-point 3: SIGKILL during backup -> fence is non-persistent, no journal; normal activity & new update succeed!
		{
			const { checkId, target } = await writeCheckedUpdate(f, '3'.repeat(40));
			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			const ctrl = await spawnKillPointController(queued.id, target, 'backup');
			const maintBeforeKill = readMaintenanceRecord();
			assert.equal(maintBeforeKill.persistent, false);
			assert.equal(ctrl.exitCode, null, 'controller stayed alive until SIGKILL');
			await stopChild(ctrl);
			assert.equal(existsSync(operationPaths().journal), false);
			assert.equal(
				withServerActivity(() => 'ok'),
				'ok'
			);
			assert.equal(readMaintenanceRecord(), null);
			// Confirm a brand-new update can now run and succeed!
			const { checkId: freshCheck, target: freshTarget } = await writeCheckedUpdate(
				f,
				'4'.repeat(40)
			);
			const freshOp = await queueCheckedUpdate(
				{ checkId: freshCheck, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			await executeOperation(freshOp.id, {
				downloadSource: async () => ({ source: candidate }),
				copySource,
				resolveTarget: async () => freshTarget,
				onRun: makeStubBuildRun(f)
			});
			assert.equal(operationStatus().status, 'complete');
		}

		// Kill-point 4: SIGKILL between prepared journal write and fence promotion -> zero renames occurred, host Repair completes publication!
		{
			// First verify publication strictly waits for promotePersistent(): a failure before promote never calls renameFn.
			const candidateNoRename = await makeCandidateSource(f.root, 'must-not-rename');
			const { checkId: checkNoRename, target: targetNoRename } = await writeCheckedUpdate(
				f,
				'6'.repeat(40)
			);
			const queuedNoRename = await queueCheckedUpdate(
				{ checkId: checkNoRename, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			let renameCalled = false;
			await executeOperation(queuedNoRename.id, {
				downloadSource: async () => ({ source: candidateNoRename }),
				copySource,
				resolveTarget: async () => targetNoRename,
				onRun: makeStubBuildRun(f),
				onBeforePromotePersistent: async () => {
					throw new Error('Simulated promotion failure before first rename');
				},
				renameFn: async (from, to) => {
					renameCalled = true;
					return fs.rename(from, to);
				}
			});
			assert.equal(
				renameCalled,
				false,
				'publication must wait for persistent promotion before first rename'
			);
			assert.equal(operationStatus().status, 'failed');
			assert.equal(
				existsSync(operationPaths().journal),
				false,
				'proven-unchanged prepared journal cleaned'
			);
			assert.equal(readMaintenanceRecord(), null, 'fence released on safe abandonment');

			// Now SIGKILL a real controller between prepared journal write and fence promotion!
			const candidate5 = await makeCandidateSource(f.root, 'killpoint-5-repaired');
			const { checkId, target } = await writeCheckedUpdate(f, '5'.repeat(40));
			const queued = await queueCheckedUpdate(
				{ checkId, confirm: true },
				{ spawnWorker: async () => process.pid }
			);
			const ctrl = await spawnKillPointController(queued.id, target, 'before_promote', candidate5);
			const maintAtKill = readMaintenanceRecord();
			const journalAtKill = JSON.parse(await fs.readFile(operationPaths().journal, 'utf8'));
			assert.equal(maintAtKill.persistent, false, 'not yet promoted to persistent');
			assert.equal(journalAtKill.phase, 'prepared', 'prepared journal exists on disk');
			assert.equal(
				await fs.readFile(join(f.app, 'marker.txt'), 'utf8'),
				'killpoint-target',
				'no live rename occurred before promotion'
			);
			assert.equal(ctrl.exitCode, null, 'controller stayed alive until SIGKILL');
			await stopChild(ctrl);

			// Host Repair recovers cleanly from the prepared journal and completes publication!
			const repairOp = await queueOperation('repair', {
				spawnWorker: async () => process.pid
			});
			await executeOperation(repairOp.id, {
				copySource,
				onRun: makeStubBuildRun(f)
			});
			const repaired = operationStatus();
			assert.equal(repaired.status, 'complete', JSON.stringify(repaired));
			assert.equal(
				await fs.readFile(join(f.app, 'marker.txt'), 'utf8'),
				'killpoint-5-repaired',
				'host Repair completed publication cleanly'
			);
			assert.equal(existsSync(operationPaths().journal), false);
			assert.equal(readMaintenanceRecord(), null);
		}
	} finally {
		for (const c of controllers) await stopChild(c);
		await mcpClient?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('real MCP bundle drains an in-flight request, flushes a complete response, removes its lease, and exits 0 without signals', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let client = null;
	let releaseFileLock = null;
	try {
		const config = getInstallation();
		client = await connectMcp({ entry: join(f.app, 'build/mcp/index.js'), env: process.env });
		const leasePath = join(config.extension_state, 'processes', `${client.child.pid}.json`);
		assert.equal(existsSync(leasePath), true, 'real MCP bundle registered its process lease');
		const leaseInfo = JSON.parse(await fs.readFile(leasePath, 'utf8'));
		assert.equal(leaseInfo.drain_api, 1);

		// Start a genuine in-flight tool request blocked on files.state/lock before claiming the fence.
		releaseFileLock = await acquireDirectoryLock(join(config.files_state, 'lock'), { attempts: 0 });
		const inFlightReply = client.call('list_documents');
		const activitiesDir = serverPaths().activities;
		for (let i = 0; i < 40; i++) {
			const markers = existsSync(activitiesDir) ? await fs.readdir(activitiesDir) : [];
			if (markers.some((m) => m.startsWith(`${client.child.pid}-`))) break;
			await pause(25);
		}

		const { checkId, target } = await writeCheckedUpdate(f, '7'.repeat(40));
		const candidate = await makeCandidateSource(f.root, 'real-bundle-retired');
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);

		let ackPresentWhileInFlight = null;
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 10000,
			retireTimeoutMs: 10000,
			onAfterFenceClaim: async () => {
				// Confirm the real runtime withholds its quiet ack while list_documents is in flight.
				await pause(300);
				ackPresentWhileInFlight = existsSync(
					join(serverPaths().drain, queued.id, `${leaseInfo.instance_id}.json`)
				);
				// Release the lock so the in-flight request finishes, flushes stdout, acks quiet, and retires.
				await releaseFileLock();
				releaseFileLock = null;
			}
		});

		assert.equal(ackPresentWhileInFlight, false, 'withheld quiet ack while request was in flight');
		const docs = await inFlightReply;
		assert.equal(docs.ok, true, 'in-flight request returned a complete response');
		assert.ok(Array.isArray(docs.documents));

		const exitResult = await Promise.race([
			client.exited,
			pause(5000).then(() => ({ code: 'TIMEOUT', signal: null }))
		]);
		assert.equal(exitResult.code, 0, 'real MCP bundle exited cleanly with code 0');
		assert.equal(exitResult.signal, null, 'no signal was sent to the MCP runtime');
		assert.equal(existsSync(leasePath), false, 'process lease file was removed on retirement');
		assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
		assert.equal(await fs.readFile(join(f.app, 'marker.txt'), 'utf8'), 'real-bundle-retired');
	} finally {
		if (releaseFileLock) await releaseFileLock().catch(() => {});
		await client?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('lost stop-for-update reply still restarts unchanged build, post-retire failure sets reconnect_required, and waitForWebStopped enforces final health check', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let fakeSupervisor = null;
	let fakeControl = null;
	let lingeringHealth = null;
	let mcpClient = null;
	const controllers = [];
	try {
		const config = getInstallation();
		const token = randomBytes(32).toString('hex');
		const gen = randomUUID();
		fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		await new Promise((r) => fakeSupervisor.once('spawn', r));

		// Fake supervisor control endpoint accepts /stop-for-update, kills the supervisor, and DROPS the HTTP reply.
		fakeControl = createHttpServer((req, res) => {
			if (req.url === '/stop-for-update' && req.headers.authorization === `Bearer ${token}`) {
				fakeSupervisor.kill('SIGTERM');
				// Destroy socket without replying to simulate a lost/timed-out stop reply after committing to stop.
				req.socket.destroy();
				return;
			}
			res.writeHead(403);
			res.end();
		});
		await new Promise((r) => fakeControl.listen(0, '127.0.0.1', r));
		await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
		await atomicJson(serverPaths().record, {
			format: 'saturday.server',
			version: 1,
			installation_id: config.installation_id,
			pid: fakeSupervisor.pid,
			port: config.port,
			url: `http://127.0.0.1:${config.port}`,
			token,
			generation: gen,
			allow_lan: false,
			status: 'running',
			control_port: fakeControl.address().port,
			error: null
		});

		// Connect a real capable MCP runtime so it retires BEFORE the lost stop reply!
		mcpClient = await connectMcp({ entry: join(f.app, 'build/mcp/index.js'), env: process.env });
		const { checkId, target } = await writeCheckedUpdate(f, '8'.repeat(40));
		const candidate = await makeCandidateSource(f.root, 'lost-stop-target');
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);

		let restartCalledWith = null;
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 8000,
			retireTimeoutMs: 8000,
			startServerFn: async (opts) => {
				restartCalledWith = opts;
				return {
					url: `http://127.0.0.1:${config.port}`,
					port: config.port,
					allow_lan: false,
					generation: randomUUID(),
					build: config.build,
					attempts: 1
				};
			}
		});

		const failed = operationStatus();
		assert.equal(failed.status, 'failed');
		assert.equal(
			failed.reconnect_required,
			true,
			'failure after assistants retired still discloses reconnect_required'
		);
		assert.ok(
			restartCalledWith,
			'controller restarted the unchanged build despite lost stop reply'
		);
		assert.equal(restartCalledWith.strictPort, true);
		assert.equal(restartCalledWith.requiredEndpoint?.port, config.port);
		assert.equal(failed.readiness?.verified, true);
		assert.equal(failed.readiness?.restored_previous, true);
		const mcpExit = await mcpClient.exited;
		assert.equal(mcpExit.code, 0);
		await mcpClient.close();
		mcpClient = null;
		await new Promise((r) => fakeControl.close(r));
		fakeControl = null;

		// Part 2: waitForWebStopped final check must NOT pass if a same-installation /health listener still answers.
		lingeringHealth = createHttpServer((req, res) => {
			if (req.url === '/health') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ app: 'saturday', installation_id: config.installation_id }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise((r) => lingeringHealth.listen(0, '127.0.0.1', r));
		const healthPort = lingeringHealth.address().port;
		fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		await new Promise((r) => fakeSupervisor.once('spawn', r));
		await atomicJson(serverPaths().record, {
			format: 'saturday.server',
			version: 1,
			installation_id: config.installation_id,
			pid: fakeSupervisor.pid,
			port: healthPort,
			url: `http://127.0.0.1:${healthPort}`,
			token,
			generation: randomUUID(),
			allow_lan: false,
			status: 'running',
			control_port: healthPort,
			error: null
		});
		const { checkId: checkId2, target: target2 } = await writeCheckedUpdate(f, '9'.repeat(40));
		const queued2 = await queueCheckedUpdate(
			{ checkId: checkId2, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		let backupEntered = false;
		await executeOperation(queued2.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target2,
			onRun: makeStubBuildRun(f),
			stopTimeoutMs: 250,
			stopForUpdateFn: async () => {
				fakeSupervisor.kill('SIGKILL');
				await new Promise((r) => fakeSupervisor.once('exit', r));
				return { accepted: true, managed: true, pid: fakeSupervisor.pid, child_pid: null };
			},
			onBeforeBackup: async () => {
				backupEntered = true;
			},
			startServerFn: async () => ({
				url: `http://127.0.0.1:${healthPort}`,
				port: healthPort,
				allow_lan: false,
				generation: randomUUID(),
				build: config.build,
				attempts: 1
			})
		});
		assert.equal(
			backupEntered,
			false,
			'waitForWebStopped must not proceed to backup while same-installation /health still answers'
		);
		assert.equal(operationStatus().status, 'failed');
		assert.match(operationStatus().error, /UI has not stopped cleanly/i);
	} finally {
		for (const c of controllers) await stopChild(c);
		await mcpClient?.close();
		await stopChild(fakeSupervisor);
		if (fakeControl) await new Promise((r) => fakeControl.close(r));
		if (lingeringHealth) await new Promise((r) => lingeringHealth.close(r));
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('transient probe unknown on blocked event loop or slow web health polls to deadline, new blockers fail fast, and missing managed web lease blocks preflight', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	const children = [];
	let webHealthServer = null;
	try {
		const config = getInstallation();
		const leaseModuleUrl = new URL('../src/lib/server/process-leases.js', import.meta.url).href;
		const installModuleUrl = new URL('../src/lib/server/installation.js', import.meta.url).href;

		// Part 1: Capable runtime blocks its event loop for ~1.4s when drain begins (causing defaultProbeEndpoint 1s probe_timeout -> unknown),
		// then unblocks, writes its quiet ack, and retires cleanly on phase:'exit'.
		const blockedScript = `
			import { existsSync, readFileSync } from 'node:fs';
			import { join } from 'node:path';
			import { registerProcessLease, releaseProcessLease } from ${JSON.stringify(leaseModuleUrl)};
			import { atomicJson } from ${JSON.stringify(installModuleUrl)};
			const config = JSON.parse(process.argv[1]);
			const lease = await registerProcessLease(config, 'mcp', { drainApi: 1 });
			process.stdout.write(JSON.stringify(lease) + '\\n');
			const maintPath = join(config.data_root, 'server.state', 'maintenance.json');
			let blockedOnce = false;
			let ackedToken = null;
			const timer = setInterval(async () => {
				if (!existsSync(maintPath)) return;
				let m;
				try { m = JSON.parse(readFileSync(maintPath, 'utf8')); } catch { return; }
				try { process.kill(m.pid, 0); } catch { return; }
				if (m.phase === 'drain' && !blockedOnce) {
					blockedOnce = true;
					// Synchronously block the event loop for 1400ms (> 1000ms PROBE_TIMEOUT_MS).
					const until = Date.now() + 1400;
					while (Date.now() < until) {}
					return;
				}
				if (m.phase === 'drain' && ackedToken !== m.token) {
					ackedToken = m.token;
					await atomicJson(join(config.data_root, 'server.state', 'drain', m.operation_id, lease.instance_id + '.json'), {
						format: 'saturday.drain-ack',
						version: 1,
						installation_id: config.installation_id,
						operation_id: m.operation_id,
						fence_token: m.token,
						fence_pid: m.pid,
						pid: lease.pid,
						instance_id: lease.instance_id,
						state: 'quiet',
						acknowledged_at: new Date().toISOString()
					});
				} else if (m.phase === 'exit' && Array.isArray(m.retire_instances) && m.retire_instances.some((t) => t.pid === lease.pid && t.instance_id === lease.instance_id)) {
					clearInterval(timer);
					await releaseProcessLease(config);
					process.exit(0);
				}
			}, 40);
		`;
		const blockedChild = spawn(
			process.execPath,
			['--input-type=module', '-e', blockedScript, JSON.stringify(config)],
			{ stdio: ['ignore', 'pipe', 'pipe'] }
		);
		children.push(blockedChild);
		await new Promise((res, rej) => {
			let out = '';
			let err = '';
			blockedChild.stderr.on('data', (c) => (err += c));
			blockedChild.stdout.on('data', (c) => {
				out += c;
				if (out.includes('\n')) res(JSON.parse(out.slice(0, out.indexOf('\n'))));
			});
			blockedChild.once('exit', (code) => {
				if (!out.includes('\n')) rej(new Error(`blocked child exited (${code}): ${err}`));
			});
		});

		// Also spawn a verified managed web lease and simulate one transient slow /health failure during drain.
		const webGen = randomUUID();
		const webHolder = await spawnLeaseHolder(config, 'web', { serverGeneration: webGen });
		children.push(webHolder.child);
		webHealthServer = createHttpServer((req, res) => {
			if (req.url === '/health') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						app: 'saturday',
						status: 'ready',
						installation_id: config.installation_id,
						server_generation: webGen,
						allow_lan: false,
						build: config.build,
						storage: { ok: true }
					})
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise((r) => webHealthServer.listen(0, '127.0.0.1', r));
		const webPort = webHealthServer.address().port;
		const fakeRecord = {
			format: 'saturday.server',
			version: 1,
			installation_id: config.installation_id,
			pid: process.pid,
			child_pid: webHolder.child.pid,
			port: webPort,
			url: `http://127.0.0.1:${webPort}`,
			token: randomBytes(32).toString('hex'),
			generation: webGen,
			allow_lan: false,
			status: 'running',
			control_port: 45123,
			error: null
		};
		await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
		await atomicJson(serverPaths().record, fakeRecord);
		let probeCount = 0;
		const flakyProbeServer = async () => {
			probeCount += 1;
			// Probe 1 (before stage) & Probe 2 (fenced preflight) succeed; Probe 3 (during drain) simulates slow /health!
			if (probeCount === 3) {
				return {
					ok: false,
					fatal: false,
					code: 'HEALTH_UNAVAILABLE',
					reason: 'Slow /health reply'
				};
			}
			return { ok: true, fatal: false, health: { status: 'ready' } };
		};

		const { checkId, target } = await writeCheckedUpdate(f, 'a'.repeat(40));
		const candidate = await makeCandidateSource(f.root, 'transient-ok');
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		// Inject serverRecord/probeServer via preflightOptions; stop webHolder in stopForUpdateFn.
		const blockedExit = new Promise((res) =>
			blockedChild.once('exit', (code, signal) => res({ code, signal }))
		);
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 10000,
			retireTimeoutMs: 8000,
			preflightOptions: {
				serverRecord: fakeRecord,
				probeServer: flakyProbeServer
			},
			stopForUpdateFn: async () => {
				await stopChild(webHolder.child);
				await fs.rm(serverPaths().record, { force: true });
				if (webHealthServer) {
					await new Promise((r) => webHealthServer.close(r));
					webHealthServer = null;
				}
				return { accepted: true, managed: false };
			}
		});
		const completed = operationStatus();
		assert.equal(completed.status, 'complete', JSON.stringify(completed));
		assert.deepEqual(await blockedExit, { code: 0, signal: null });
		assert.ok(probeCount >= 3, 'exercised transient slow /health probe during drain');

		// Part 2: New unverified unknown lease appearing during drain STILL fails fast instead of waiting for deadline.
		const steadyHolder = await spawnLeaseHolder(config, 'mcp', { drainApi: 1 });
		children.push(steadyHolder.child);
		const { checkId: checkId2, target: target2 } = await writeCheckedUpdate(f, 'b'.repeat(40));
		const queued2 = await queueCheckedUpdate(
			{ checkId: checkId2, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		const startFastFail = Date.now();
		await executeOperation(queued2.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target2,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 10000,
			onAfterFenceClaim: async () => {
				// Plant a brand-new corrupted/unverified lease file during drain.
				await fs.writeFile(
					join(config.extension_state, 'processes', `${process.pid + 500000}.json`),
					'{not json'
				);
			},
			preflightOptions: {
				probePid: (pid) => (pid === process.pid + 500000 ? 'alive' : 'alive')
			}
		});
		assert.equal(operationStatus().status, 'failed');
		assert.equal(operationStatus().error_code, 'UNVERIFIED_RUNTIME');
		assert.ok(Date.now() - startFastFail < 4000, 'new unverified blocker failed fast');
		await fs.rm(join(config.extension_state, 'processes', `${process.pid + 500000}.json`), {
			force: true
		});
		await stopChild(steadyHolder.child);

		// Part 3: Preflight blocks when a live managed supervisor has a live child_pid with NO web lease.
		const dummyWebChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		children.push(dummyWebChild);
		await new Promise((r) => dummyWebChild.once('spawn', r));
		const missingLeasePreflight = await inspectUpdatePreflightLeases(config, {
			serverRecord: {
				...fakeRecord,
				child_pid: dummyWebChild.pid
			},
			probeServer: async () => ({ ok: true, fatal: false })
		});
		assert.equal(missingLeasePreflight.ok, false);
		assert.equal(missingLeasePreflight.blockedKind, 'unverified');
		assert.ok(
			missingLeasePreflight.unknown.some(
				(e) => e.pid === dummyWebChild.pid && e.reason === 'missing_web_lease'
			),
			JSON.stringify(missingLeasePreflight)
		);
	} finally {
		if (webHealthServer) await new Promise((r) => webHealthServer.close(r));
		for (const c of children) await stopChild(c);
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('rejected stop-for-update with briefly slow health recovers original server without false GENERATION_MISMATCH warning', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let fakeSupervisor = null;
	let slowHealthServer = null;
	try {
		const config = getInstallation();
		const token = randomBytes(32).toString('hex');
		const gen = randomUUID();
		fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		await new Promise((r) => fakeSupervisor.once('spawn', r));

		let healthCalls = 0;
		slowHealthServer = createHttpServer((req, res) => {
			if (req.url === '/health') {
				healthCalls += 1;
				const respond = () => {
					if (res.writableEnded || res.destroyed) return;
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(
						JSON.stringify({
							app: 'saturday',
							status: 'ready',
							storage: { ok: true },
							installation_id: config.installation_id,
							server_generation: gen,
							allow_lan: false,
							build: config.build
						})
					);
				};
				// Delay the first recovery probe past probeDetails' 1s timeout; succeed on subsequent probes.
				if (healthCalls === 1) {
					setTimeout(respond, 1300);
					return;
				}
				respond();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise((r) => slowHealthServer.listen(0, '127.0.0.1', r));
		const port = slowHealthServer.address().port;

		await fs.mkdir(serverPaths().root, { recursive: true, mode: 0o700 });
		await atomicJson(serverPaths().record, {
			format: 'saturday.server',
			version: 1,
			installation_id: config.installation_id,
			pid: fakeSupervisor.pid,
			port,
			url: `http://127.0.0.1:${port}`,
			token,
			generation: gen,
			allow_lan: false,
			status: 'running',
			control_port: 45123,
			error: null
		});

		const { checkId, target } = await writeCheckedUpdate(f, 'c'.repeat(40));
		const candidate = await makeCandidateSource(f.root, 'slow-health-recovery');
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);

		let startServerCalled = false;
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: candidate }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			drainTimeoutMs: 5000,
			stopTimeoutMs: 5000,
			preflightOptions: {
				probeServer: async () => ({ ok: true, fatal: false })
			},
			stopForUpdateFn: async () => {
				throw Object.assign(new Error('Simulated stop rejection'), {
					code: 'STOP_FOR_UPDATE_FAILED'
				});
			},
			startServerFn: async () => {
				startServerCalled = true;
				throw Object.assign(new Error('Unexpected restart call'), { code: 'GENERATION_MISMATCH' });
			}
		});

		const failed = operationStatus();
		assert.equal(failed.status, 'failed');
		assert.equal(failed.error_code, 'STOP_FOR_UPDATE_FAILED');
		assert.equal(startServerCalled, false, 'original healthy server verified without restart');
		assert.equal(failed.readiness?.verified, true);
		assert.equal(failed.readiness?.restored_previous, true);
		assert.equal(failed.readiness?.attempts, 0);
		assert.equal(failed.url, `http://127.0.0.1:${port}`);
		assert.equal(failed.warning, undefined, 'no false GENERATION_MISMATCH restart warning');
		assert.ok(healthCalls >= 2, `expected recovery to retry slow health probe, got ${healthCalls}`);
	} finally {
		if (slowHealthServer) {
			slowHealthServer.closeAllConnections?.();
			await new Promise((r) => slowHealthServer.close(r));
		}
		if (fakeSupervisor) await stopChild(fakeSupervisor);
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});
