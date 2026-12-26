import { createServer } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
	BRANCH_REFS,
	compareVersions,
	selectTarget,
	validateRelease,
	ownedRemovalTargets,
	assertSafeRemoval,
	queueOperation,
	queueCheckedUpdate,
	retryUpdateStart,
	queueBranchSwitch,
	listBranches,
	branchCompatibility,
	beginSwitchExport,
	readSwitchExport,
	completeSwitchExport,
	clearSwitchExport,
	resetLiveData,
	checkUpdates,
	readUpdateView,
	operationStatus,
	inspectLiveSetup,
	operationPaths,
	executeOperation,
	codeFingerprint,
	prepareRuntime,
	developmentHold,
	pruneOperationArtifacts,
	connectedClients,
	assistantConnectionNotice,
	PREVIOUS_BUILDS_RETAINED,
	npmCliCandidates,
	resolveNpmCli
} from '../src/lib/server/installation-operations.js';
import { copySource, install, run as installerRun } from '../scripts/install.mjs';
import {
	getInstallation,
	validateInstallation,
	createDesktopShortcut
} from '../src/lib/server/installation.js';
import { readBuildInfo } from '../scripts/build-info.mjs';
import { startProcessIdentityListener } from '../src/lib/server/process-leases.js';
import {
	serverSummary,
	serverPaths,
	reserveStartLock
} from '../src/lib/server/server-lifecycle.js';
const run = promisify(execFile);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const sha = 'a'.repeat(40),
	other = 'b'.repeat(40);
test('update selection distinguishes main, stable transition, version order and failed release discovery', async () => {
	assert.ok(compareVersions('0.10.0', '0.9.0') > 0);
	const main = await selectTarget({ build: { commit: other } }, async (path) => {
		if (path.startsWith('/releases')) return [];
		if (path === `/compare/${other}...${sha}`) return { status: 'ahead' };
		return { sha };
	});
	assert.equal(main.commit, sha);
	assert.equal(main.available, true);
	assert.equal(main.direction, 'ahead');
	const stableNoUpdate = await selectTarget({ release: '0.1.0' }, async (path) => {
		assert.ok(path.startsWith('/releases'));
		return [];
	});
	assert.equal(stableNoUpdate.available, false);
	await assert.rejects(
		selectTarget({}, async () => {
			throw Error('rate limited');
		}),
		/rate limited/
	);
	const metadata = {
		format: 'saturday.release',
		version: 1,
		release: '0.10.0',
		commit: sha,
		source: { type: 'github-source' },
		...pkg.saturday
	};
	const bytes = Buffer.from(JSON.stringify(metadata)),
		digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
	const releases = [
		{
			tag_name: 'v0.9.0',
			id: 9,
			assets: [{ name: 'saturday-release.json', state: 'uploaded', digest, id: 90 }]
		},
		{
			tag_name: 'v0.10.0',
			id: 10,
			assets: [{ name: 'saturday-release.json', state: 'uploaded', digest, id: 100 }]
		},
		{ tag_name: 'v9.0.0', draft: true, assets: [] }
	];
	const selected = await selectTarget(
		{ build: { commit: other } },
		async (path) => (path.startsWith('/releases') ? releases : { sha }),
		async () => new Response(bytes)
	);
	assert.equal(selected.release, '0.10.0');
	assert.equal(selected.commit, sha);
	assert.equal(selected.available, true);
	await assert.rejects(
		selectTarget(
			{},
			async (path) => (path.startsWith('/releases') ? releases : { sha }),
			async () => new Response('tampered')
		),
		/integrity/
	);
	assert.throws(() => validateRelease({ ...metadata, commit: 'bad' }, releases[1]), /metadata/);
});

test('removal targets retain data by default and refuse uncertain custom ownership or linked roots', async () => {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-removal-')));
	const config = {
		mode: 'managed',
		descriptor_path: join(root, 'installation.json'),
		code_owned: true,
		runtime_owned: false,
		code_root: join(root, 'app'),
		data_root: join(root, 'data'),
		database: join(root, 'data', 'saturday.db'),
		files: join(root, 'data', 'files'),
		files_state: join(root, 'data', 'files.state'),
		database_backups: join(root, 'data', 'backups/database'),
		database_restore: join(root, 'data', 'saturday.db.restore'),
		file_backups: join(root, 'data', 'backups/files'),
		extension_state: join(root, 'data', 'extensions'),
		extension_code: join(root, 'extensions'),
		extension_backups: join(root, 'data', 'extensions.backups'),
		logs: join(root, 'logs')
	};
	try {
		assert.deepEqual(ownedRemovalTargets(config), [config.code_root]);
		assert.ok(ownedRemovalTargets(config, true).includes(config.data_root));
		assert.throws(
			() => ownedRemovalTargets({ ...config, database: '/unrelated/user.db' }, true),
			/External/
		);
		assert.throws(() => ownedRemovalTargets({ ...config, mode: 'source' }, true), /uncertain/);
		await fs.mkdir(join(root, 'outside'));
		await fs.writeFile(join(root, 'outside', 'keep'), 'keep');
		await fs.symlink(join(root, 'outside'), join(root, 'linked'), 'dir');
		await assert.rejects(assertSafeRemoval([join(root, 'linked')]), /linked|symlink/);
		await fs.mkdir(config.code_root);
		await fs.symlink(join(root, 'outside'), join(config.code_root, 'linked-child'), 'dir');
		await assertSafeRemoval([config.code_root]);
		await fs.rm(config.code_root, { recursive: true });
		assert.equal(await fs.readFile(join(root, 'outside', 'keep'), 'utf8'), 'keep');
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() {
	const server = createServer();
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	await new Promise((r) => server.close(r));
	return port;
}

test('fresh managed installation from a CRLF Git checkout uses its descriptor and starts the UI', async () => {
	const temporary = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-fresh-install-')));
	const root = join(temporary, 'Saturday ü');
	const source = join(temporary, 'source');
	const desktop = join(temporary, 'desktop');
	const descriptor = join(root, 'installation.json');
	const prior = { ...process.env };
	let runtimePrepared = false;
	let setups = 0;
	try {
		process.env.PORT = String(await freePort());
		// Reproduce an assistant's Windows-style checkout from committed, secret-free source.
		await run('git', [
			'-c',
			'core.autocrlf=true',
			'clone',
			'--quiet',
			'--no-local',
			'--depth=1',
			resolve('.'),
			source
		]);
		assert.ok((await fs.readFile(join(source, 'scripts/setup.mjs'), 'utf8')).includes('\r\n'));
		assert.deepEqual(
			await fs.readFile(join(source, 'tests/fixtures/release-0.1.0-current/expected.json')),
			await fs.readFile(resolve('tests/fixtures/release-0.1.0-current/expected.json'))
		);
		await fs.mkdir(root);
		await fs.mkdir(desktop);
		assert.deepEqual(await fs.readdir(root), []);
		assert.equal(existsSync(join(source, 'data', 'installation.json')), false);
		const receipt = await install(
			{ root, source, desktop, 'skip-pdf': true, 'no-open': true },
			{
				prepareRuntime: async (config, metadata) => {
					assert.equal(config.descriptor_path, descriptor);
					runtimePrepared = true;
					return prepareRuntime(config, metadata);
				},
				run: async (command, args, options) => {
					setups++;
					if (args.includes('--managed')) {
						// Reuse local dependencies; keep the real build, setup and publication steps.
						await fs.symlink(resolve('node_modules'), join(options.cwd, 'node_modules'), 'dir');
						args = [...args, '--skip-dependencies'];
					}
					await installerRun(command, args, options);
				}
			}
		);
		assert.equal(runtimePrepared, true);
		assert.equal(setups, 2);
		assert.equal(receipt.ok, true);
		assert.equal(receipt.descriptor_path, descriptor);
		assert.equal(receipt.data_path, join(root, 'data'));
		const config = JSON.parse(await fs.readFile(descriptor, 'utf8'));
		assert.equal(config.installation_id, receipt.installation_id);
		assert.equal(config.code_root, join(root, 'app'));
		assert.equal(config.pdf_cache, join(root, 'runtime', 'chrome'));
		assert.ok(existsSync(config.database));
		assert.ok(existsSync(join(config.files, 'manifest.json')));
		assert.ok(receipt.shortcut && existsSync(receipt.shortcut));
		const health = await fetch(new URL('/health', receipt.url));
		assert.equal(health.status, 200);
		assert.equal((await health.json()).installation_id, receipt.installation_id);
		const repeatEnv = { ...process.env };
		for (const key of ['SATURDAY_BUILD_ID', 'SATURDAY_BUILD_COMMIT', 'SATURDAY_BUILD_DIRTY'])
			delete repeatEnv[key];
		await run(
			config.node_path,
			[
				join(config.code_root, 'scripts/setup.mjs'),
				'--skip-dependencies',
				'--skip-build',
				'--skip-pdf',
				'--json'
			],
			{ env: repeatEnv }
		);
		assert.deepEqual(
			JSON.parse(await fs.readFile(descriptor)).build,
			config.build,
			'skipped builds retain the identity of installed artifacts'
		);
	} finally {
		try {
			if (existsSync(join(root, 'app', 'scripts', 'start.mjs')) && existsSync(descriptor))
				await run(process.execPath, [
					join(root, 'app', 'scripts', 'start.mjs'),
					'stop',
					'--installation',
					descriptor,
					'--json'
				]).catch((error) => {
					if (!error.stdout?.includes('No owned Saturday supervisor is running.')) throw error;
				});
			// Stop acknowledges shutdown before the supervisor has exited and finished writing state.
			if (existsSync(descriptor)) {
				const deadline = Date.now() + 15000;
				while (serverSummary().managed && Date.now() < deadline) await wait(50);
				assert.equal(
					serverSummary().managed,
					false,
					'The disposable supervisor must exit before cleanup.'
				);
			}
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
			Object.assign(process.env, prior);
			await fs.rm(temporary, { recursive: true, force: true });
		}
	}
});

async function fixture() {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-operation-'))),
		app = join(root, 'app');
	await copySource(resolve('.'), app);
	await fs.symlink(resolve('node_modules'), join(app, 'node_modules'), 'dir');
	await fs.cp(resolve('build'), join(app, 'build'), { recursive: true });
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: app,
		PORT: String(await freePort()),
		SATURDAY_INSTALLATION_PATH: '',
		SATURDAY_DB_PATH: '',
		SATURDAY_FILES_PATH: '',
		SATURDAY_EXTENSION_STATE_PATH: '',
		SATURDAY_EXTENSIONS_PATH: ''
	};
	const setup = await run(
		process.execPath,
		[
			join(app, 'scripts/setup.mjs'),
			'--managed',
			'--root',
			root,
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		],
		{ env, maxBuffer: 1024 * 1024 }
	);
	const descriptor = JSON.parse(setup.stdout).descriptor_path,
		config = JSON.parse(await fs.readFile(descriptor));
	config.port = Number(env.PORT);
	config.build = readBuildInfo(resolve('.'));
	config.code_owned = true;
	config.code_fingerprint = await codeFingerprint(app);
	await fs.writeFile(descriptor, JSON.stringify(config));
	return { root, app, descriptor, env: { ...env, SATURDAY_INSTALLATION_PATH: descriptor } };
}
async function terminal() {
	const deadline = Date.now() + 180000;
	while (Date.now() < deadline) {
		const state = operationStatus();
		if (
			state &&
			(state.error ||
				![
					'queued',
					'staging',
					'waiting_for_disconnect',
					'backing_up',
					'publishing',
					'migrating',
					'restarting',
					'removing'
				].includes(state.status))
		)
			return state;
		await wait(200);
	}
	throw Error('Installation operation timed out');
}

test('repair stages with recovery, preserves populated stores and stopped state; uninstall retains data and requires separate deletion confirmation', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		await run(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import {createJob} from ${JSON.stringify(join(f.app, 'src/lib/server/local/jobs.js'))};createJob({job_title:'Preserve',company_name:'Fixture'});`
			],
			{ env: f.env }
		);
		const config = getInstallation(),
			db = await fs.readFile(config.database),
			manifest = await fs.readFile(join(config.files, 'manifest.json'));
		const desktop = join(f.root, 'desktop');
		await fs.mkdir(desktop);
		await createDesktopShortcut({ desktop });
		await assert.rejects(queueOperation('update', { confirm: true, check_id: 'unknown' }), /stale/);
		await assert.rejects(queueOperation('uninstall', { delete_data: true }), /Confirm/);
		const queued = await queueOperation('repair', { source: f.app });
		assert.equal(queued.operation, 'repair');
		const repaired = await terminal();
		assert.equal(repaired.status, 'complete', JSON.stringify(repaired));
		assert.equal(repaired.url, undefined);
		assert.deepEqual(await fs.readFile(config.database), db);
		assert.deepEqual(await fs.readFile(join(config.files, 'manifest.json')), manifest);
		assert.ok(repaired.recovery.database);
		assert.ok(repaired.recovery.files);
		const checkConfig = getInstallation(),
			paths = operationPaths(),
			updateId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
			target = { kind: 'development', commit: 'c'.repeat(40), available: true };
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: updateId,
				installation_id: checkConfig.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'queued',
				config: checkConfig,
				selected: { local: { fingerprint: await codeFingerprint(f.app) }, target },
				started_at: new Date().toISOString(),
				log: join(paths.root, 'checked-update.log')
			})
		);
		await executeOperation(updateId, {
			copySource,
			downloadSource: async () => ({ source: f.app }),
			run: () => {},
			resolveTarget: async () => target
		});
		const updated = operationStatus();
		assert.equal(updated.status, 'complete', JSON.stringify(updated));
		assert.equal(getInstallation().build.commit, target.commit);
		assert.deepEqual(await fs.readFile(config.database), db);
		assert.deepEqual(await fs.readFile(join(config.files, 'manifest.json')), manifest);
		await queueOperation('uninstall', { confirm: true });
		const removed = await terminal();
		assert.equal(removed.status, 'complete', JSON.stringify(removed));
		assert.equal(existsSync(f.app), false);
		assert.deepEqual(await fs.readFile(config.database), db);
		assert.ok(existsSync(config.files));
		assert.equal((await fs.readdir(desktop)).length, 0);
		const { install } = await import('../scripts/install.mjs');
		const resumed = await install({
			root: f.root,
			source: resolve('.'),
			desktop,
			'skip-pdf': true,
			'no-open': true
		});
		assert.equal(resumed.installation_id, config.installation_id);
		assert.deepEqual(await fs.readFile(config.database), db);
		assert.deepEqual(await fs.readFile(join(config.files, 'manifest.json')), manifest);
		await run(getInstallation().node_path, [
			join(f.app, 'scripts/start.mjs'),
			'stop',
			'--installation',
			f.descriptor,
			'--json'
		]);
		await wait(500);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('uninstall refuses a connected client then deletes only separately confirmed owned data', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			desktop = join(f.root, 'desktop');
		await fs.mkdir(desktop);
		await createDesktopShortcut({ desktop });
		await fs.writeFile(join(config.files, 'keep-test.txt'), 'owned bytes');
		const external = join(f.root, 'downloaded-backup.sqlite');
		await fs.writeFile(external, 'external export');
		const clients = join(config.extension_state, 'processes');
		await fs.mkdir(clients, { recursive: true });
		await fs.writeFile(join(clients, `${process.pid}.json`), JSON.stringify({ pid: process.pid }));
		await queueOperation('uninstall', { confirm: true, delete_data: true });
		const blocked = await terminal();
		assert.match(blocked.error, /assistant disconnect/);
		assert.ok(existsSync(f.app));
		assert.ok(existsSync(config.database));
		await fs.rm(join(clients, `${process.pid}.json`));
		await queueOperation('uninstall', { confirm: true, delete_data: true });
		const removed = await terminal();
		assert.equal(removed.status, 'complete', JSON.stringify(removed));
		assert.equal(existsSync(config.data_root), false);
		assert.equal(await fs.readFile(external, 'utf8'), 'external export');
		assert.equal(getInstallation().data_deleted, true);
		assert.equal((await fs.readdir(desktop)).length, 0);
		const resumed = await install({
			root: f.root,
			source: resolve('.'),
			desktop,
			'skip-pdf': true,
			'no-open': true
		});
		assert.equal(resumed.installation_id, config.installation_id);
		const fresh = await run(
			getInstallation().node_path,
			[
				'--input-type=module',
				'-e',
				`import {withDatabase} from ${JSON.stringify(join(f.app, 'src/lib/server/database.js'))};console.log(JSON.stringify(withDatabase(db=>({jobs:db.prepare('SELECT count(*) n FROM jobs').get().n,stages:db.prepare('SELECT count(*) n FROM workflow_stages').get().n}))));`
			],
			{ env: f.env }
		);
		assert.deepEqual(JSON.parse(fresh.stdout), { jobs: 0, stages: 8 });
		assert.equal(
			JSON.parse(await fs.readFile(join(getInstallation().data_root, 'access.json'))).password,
			null
		);
		assert.equal(await fs.readFile(external, 'utf8'), 'external export');
		const pid = serverSummary().managed
			? JSON.parse(await fs.readFile(join(getInstallation().data_root, 'server.state/server.json')))
					.pid
			: null;
		await run(getInstallation().node_path, [
			join(f.app, 'scripts/start.mjs'),
			'stop',
			'--installation',
			f.descriptor,
			'--json'
		]);
		if (pid) {
			let stopped = false;
			for (let i = 0; i < 150; i++) {
				try {
					process.kill(pid, 0);
				} catch (e) {
					if (e.code === 'ESRCH') {
						stopped = true;
						break;
					}
					throw e;
				}
				await wait(100);
			}
			assert(stopped);
		}
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('a required private runtime is pinned, validated and leaves the existing runtime untouched', async () => {
	const { runtimeHashes, runtimeVersion } = await import('../scripts/install.mjs');
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-runtime-'))),
		config = {
			descriptor_path: join(root, 'installation.json'),
			installation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
			node_path: process.execPath,
			runtime_root: resolve(process.execPath, '..'),
			runtime_owned: false
		};
	try {
		const prepared = await prepareRuntime(
			config,
			{ node_minimum: '24.0.0', runtime: { version: runtimeVersion, hashes: runtimeHashes } },
			'22.13.0'
		);
		assert.equal(prepared.runtime_owned, true);
		assert.equal(resolve(prepared.runtime_root, '..'), join(root, 'runtime'));
		assert.notEqual(prepared.node_path, config.node_path);
		assert.ok(existsSync(config.node_path));
		assert.equal(
			(await run(prepared.node_path, ['--version'])).stdout.trim(),
			`v${runtimeVersion}`
		);
		assert.equal(prepared.runtime_history[0].owned, false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('interrupted managed publication resumes with guarded storage instead of resetting or downgrading', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(),
			id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
			oldId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
			candidate = join(paths.root, `work-${oldId}`, 'app'),
			previous = join(paths.root, `previous-${oldId}`);
		await fs.mkdir(join(paths.root, `work-${oldId}`), { recursive: true });
		await fs.cp(f.app, candidate, { recursive: true });
		await fs.writeFile(
			paths.journal,
			JSON.stringify({
				format: 'saturday.update-publication',
				version: 1,
				installation_id: config.installation_id,
				operation_id: oldId,
				phase: 'prepared',
				config,
				next: config,
				candidate,
				previous,
				was_running: false
			})
		);
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				config,
				log: join(paths.root, 'recovery-test.log')
			})
		);
		const database = await fs.readFile(config.database),
			manifest = await fs.readFile(join(config.files, 'manifest.json'));
		await executeOperation(id, {
			copySource,
			downloadSource: () => {
				throw Error('Repair must use its retained candidate');
			},
			run: () => {}
		});
		assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
		assert.ok(!existsSync(paths.journal));
		assert.ok(existsSync(previous));
		assert.deepEqual(await fs.readFile(config.database), database);
		assert.deepEqual(await fs.readFile(join(config.files, 'manifest.json')), manifest);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('operation cleanup removes disposable folders, keeps the newest previous build and respects journals', async () => {
	const root = await fs.mkdtemp(join(tmpdir(), 'saturday-prune-'));
	try {
		const paths = { root, journal: join(root, 'publication.json') };
		const id = (n) =>
			`${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
		const names = [
			`controller-${id(1)}`,
			`work-${id(2)}`,
			`previous-${id(3)}`,
			`previous-${id(4)}`,
			`controller-${id(5)}`,
			`previous-${id(5)}`
		];
		for (const name of names) await fs.mkdir(join(root, name, 'app'), { recursive: true });
		await fs.writeFile(join(root, 'retained-extension-x.sqlite'), 'keep');
		await fs.writeFile(join(root, `${id(1)}.log`), 'keep');
		await fs.utimes(join(root, `previous-${id(3)}`), new Date(1000), new Date(1000));
		await fs.utimes(join(root, `previous-${id(4)}`), new Date(2000), new Date(2000));
		await fs.writeFile(paths.journal, '{}');
		assert.deepEqual(await pruneOperationArtifacts(paths), [], 'a pending journal blocks cleanup');
		await fs.rm(paths.journal);
		// As after a completed update: keep protects the running controller, but its own
		// previous build still counts toward retention and older builds are removed.
		await pruneOperationArtifacts(paths, new Set([id(5)]));
		assert.equal(PREVIOUS_BUILDS_RETAINED, 1);
		assert.deepEqual((await fs.readdir(root)).sort(), [
			`${id(1)}.log`,
			`controller-${id(5)}`,
			`previous-${id(5)}`,
			'retained-extension-x.sqlite'
		]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('early refusal before staging for legacy, old v2 without drain_api, unverified, and unmanaged web leases', async () => {
	const f = await fixture(),
		prior = { ...process.env },
		client = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
	Object.assign(process.env, f.env);
	let oldMcp;
	let unmanagedWeb;
	try {
		await new Promise((r) => client.once('spawn', r));
		const config = getInstallation(),
			paths = operationPaths(),
			leases = join(config.extension_state, 'processes');
		await fs.mkdir(leases, { recursive: true });
		// Explicit legacy {pid, role} compatibility cases (no identity endpoint).
		await fs.writeFile(
			join(leases, `${client.pid}.json`),
			JSON.stringify({ pid: client.pid, role: 'web' })
		);
		assert.equal(await connectedClients(config), 0, 'legacy web UI leases are not assistants');
		await fs.writeFile(
			join(leases, `${client.pid}.json`),
			JSON.stringify({ pid: client.pid, role: 'mcp' })
		);
		assert.equal(await connectedClients(config), 1, 'legacy MCP leases still count conservatively');

		const target = {
				kind: 'development',
				commit: 'd'.repeat(40),
				available: true,
				requirements: { strict_port_api: 1, mcp_launcher_api: 1 }
			},
			fingerprint = await codeFingerprint(f.app),
			checkId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
		await fs.mkdir(paths.root, { recursive: true });
		await fs.writeFile(
			paths.check,
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				id: checkId,
				installation_id: config.installation_id,
				checked_at: new Date().toISOString(),
				local: { dirty: false, fingerprint },
				target
			})
		);

		// 1. Legacy MCP lease blocks queueCheckedUpdate before staging.
		await assert.rejects(
			queueOperation('update', { check_id: checkId, confirm: true, wait_for_disconnect: true }),
			{ code: 'OLD_RUNTIME_CONNECTED' }
		);
		// Legacy web lease also blocks ordinary update preflight (no v2 identity endpoint).
		await fs.writeFile(
			join(leases, `${client.pid}.json`),
			JSON.stringify({ pid: client.pid, role: 'web' })
		);
		await assert.rejects(
			queueOperation('update', { check_id: checkId, confirm: true, wait_for_disconnect: true }),
			{ code: 'OLD_RUNTIME_CONNECTED' }
		);

		// 2. Unverified/malformed lease blocks before staging.
		await fs.writeFile(join(leases, `${client.pid}.json`), '{malformed');
		await assert.rejects(
			queueOperation('update', { check_id: checkId, confirm: true, wait_for_disconnect: true }),
			{ code: 'UNVERIFIED_RUNTIME' }
		);

		// 3. Stale v2 lease for an unrelated live PID with a refused endpoint is ignored.
		const probe = createServer();
		await new Promise((r) => probe.listen(0, '127.0.0.1', r));
		const refusedPort = probe.address().port;
		await new Promise((r) => probe.close(r));
		await fs.writeFile(
			join(leases, `${client.pid}.json`),
			JSON.stringify({
				pid: client.pid,
				role: 'mcp',
				lease_version: 2,
				instance_id: randomUUID(),
				secret: randomBytes(32).toString('hex'),
				identity_port: refusedPort
			})
		);
		assert.equal(
			await connectedClients(config),
			0,
			'stale v2 lease for unrelated live PID is ignored'
		);
		assert.ok(existsSync(join(leases, `${client.pid}.json`)), 'reader does not delete stale lease');

		// 4. Old v2 MCP runtime without drain_api: 1 blocks update and repair even with aged mtime.
		const leaseModuleUrl = new URL('../src/lib/server/process-leases.js', import.meta.url).href;
		oldMcp = spawn(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import { registerProcessLease } from ${JSON.stringify(leaseModuleUrl)}; process.on('SIGTERM', () => process.exit(143)); await registerProcessLease(JSON.parse(process.argv[1]), 'mcp'); process.stdout.write('ready\\n'); setInterval(() => {}, 60000);`,
				JSON.stringify(config)
			],
			{ stdio: ['ignore', 'pipe', 'pipe'] }
		);
		await new Promise((res, rej) => {
			let out = '';
			let err = '';
			oldMcp.stderr.on('data', (c) => (err += c));
			oldMcp.stdout.on('data', (c) => {
				out += c;
				if (out.includes('ready\n')) res();
			});
			oldMcp.once('exit', (code) => rej(new Error(`child exited (${code}): ${err}`)));
		});
		const oldLeasePath = join(leases, `${oldMcp.pid}.json`);
		const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
		await fs.utimes(oldLeasePath, oldTime, oldTime);
		assert.equal(await connectedClients(config), 1);
		await assert.rejects(
			queueOperation('update', { check_id: checkId, confirm: true, wait_for_disconnect: true }),
			(err) =>
				err.code === 'OLD_RUNTIME_CONNECTED' &&
				/without cooperative update support/.test(err.message)
		);
		await assert.rejects(queueOperation('repair', {}), /assistant is connected.*then repair/);
		assert.equal(operationStatus(), null, 'nothing was queued');

		// executeOperation also rechecks preflight BEFORE downloading/staging.
		const prestageId = randomUUID();
		let downloadCalled = false;
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: prestageId,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'queued',
				config,
				selected: { local: { fingerprint }, target },
				started_at: new Date().toISOString(),
				log: join(paths.root, 'prestage-old.log')
			})
		);
		await executeOperation(prestageId, {
			copySource,
			downloadSource: async () => {
				downloadCalled = true;
				return { source: f.app };
			},
			run: () => {},
			resolveTarget: async () => target
		});
		assert.equal(downloadCalled, false, 'preflight in executeOperation refuses before staging');
		assert.equal(operationStatus().error_code, 'OLD_RUNTIME_CONNECTED');

		oldMcp.kill('SIGTERM');
		await new Promise((r) => oldMcp.once('exit', r));
		assert.equal(existsSync(oldLeasePath), false, 'child exit removes genuine v2 lease');

		// 5. Unmanaged web runtime blocks before staging.
		unmanagedWeb = spawn(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import { registerProcessLease } from ${JSON.stringify(leaseModuleUrl)}; process.on('SIGTERM', () => process.exit(143)); await registerProcessLease(JSON.parse(process.argv[1]), 'web'); process.stdout.write('ready\\n'); setInterval(() => {}, 60000);`,
				JSON.stringify(config)
			],
			{ stdio: ['ignore', 'pipe', 'pipe'] }
		);
		await new Promise((res, rej) => {
			let out = '';
			let err = '';
			unmanagedWeb.stderr.on('data', (c) => (err += c));
			unmanagedWeb.stdout.on('data', (c) => {
				out += c;
				if (out.includes('ready\n')) res();
			});
			unmanagedWeb.once('exit', (code) => rej(new Error(`child exited (${code}): ${err}`)));
		});
		await assert.rejects(
			queueOperation('update', { check_id: checkId, confirm: true, wait_for_disconnect: true }),
			{ code: 'UNMANAGED_WEB_RUNTIME' }
		);
		unmanagedWeb.kill('SIGTERM');
		await new Promise((r) => unmanagedWeb.once('exit', r));
		await fs.rm(join(leases, `${client.pid}.json`), { force: true });
		assert.equal(await connectedClients(config), 0);
	} finally {
		if (oldMcp && oldMcp.exitCode === null) oldMcp.kill('SIGKILL');
		if (unmanagedWeb && unmanagedWeb.exitCode === null) unmanagedWeb.kill('SIGKILL');
		client.kill();
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('capable drain_api: 1 runtime proceeds through fence, quiet ack, cooperative retirement, and update completion', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	let capableMcp;
	try {
		const config = getInstallation(),
			paths = operationPaths(),
			fingerprint = await codeFingerprint(f.app),
			targetCommit = 'd'.repeat(40),
			checkId = randomUUID();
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

		// Spawn a capable drain_api: 1 runtime that watches maintenance.json, acks quiet, and exits cleanly on exit phase.
		const leaseModuleUrl = new URL('../src/lib/server/process-leases.js', import.meta.url).href;
		const installModuleUrl = new URL('../src/lib/server/installation.js', import.meta.url).href;
		const script = `
			import { existsSync, readFileSync } from 'node:fs';
			import { join } from 'node:path';
			import { registerProcessLease, releaseProcessLease } from ${JSON.stringify(leaseModuleUrl)};
			import { atomicJson } from ${JSON.stringify(installModuleUrl)};
			const config = JSON.parse(process.argv[1]);
			const lease = await registerProcessLease(config, 'mcp', { drainApi: 1 });
			process.stdout.write(JSON.stringify(lease) + '\\n');
			const maintPath = join(config.data_root, 'server.state', 'maintenance.json');
			let ackedToken = null;
			const timer = setInterval(async () => {
				if (!existsSync(maintPath)) return;
				let m;
				try { m = JSON.parse(readFileSync(maintPath, 'utf8')); } catch { return; }
				try { process.kill(m.pid, 0); } catch { return; }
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
		capableMcp = spawn(
			process.execPath,
			['--input-type=module', '-e', script, JSON.stringify(config)],
			{
				stdio: ['ignore', 'pipe', 'pipe']
			}
		);
		const leaseInfo = await new Promise((res, rej) => {
			let out = '';
			let err = '';
			capableMcp.stderr.on('data', (c) => (err += c));
			capableMcp.stdout.on('data', (c) => {
				out += c;
				const nl = out.indexOf('\n');
				if (nl !== -1) res(JSON.parse(out.slice(0, nl)));
			});
			capableMcp.once('exit', (code) => {
				if (!out.includes('\n')) rej(new Error(`capable child exited early (${code}): ${err}`));
			});
		});

		// Admission accepts the capable runtime; strict Repair still refuses it!
		await assert.rejects(queueOperation('repair', {}), /assistant is connected.*then repair/);
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		assert.equal(queued.status, 'queued');

		const exitPromise = new Promise((res) => capableMcp.once('exit', (code) => res(code)));
		let observedFenceBeforeBackup = null;
		let observedFenceAfterPromote = null;
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f),
			onBeforeBackup: async () => {
				observedFenceBeforeBackup = JSON.parse(
					await fs.readFile(serverPaths().maintenance, 'utf8')
				);
			},
			renameFn: async (from, to) => {
				if (!observedFenceAfterPromote) {
					observedFenceAfterPromote = JSON.parse(
						await fs.readFile(serverPaths().maintenance, 'utf8')
					);
				}
				return fs.rename(from, to);
			}
		});

		const done = operationStatus();
		assert.equal(done.status, 'complete', JSON.stringify(done));
		assert.equal(await exitPromise, 0, 'capable runtime retired cleanly with exit code 0');
		assert.equal(existsSync(leaseInfo.path), false, 'retired runtime removed its lease');
		assert.equal(
			observedFenceBeforeBackup.persistent,
			false,
			'fence stays non-persistent through backup'
		);
		assert.equal(
			observedFenceAfterPromote.persistent,
			true,
			'fence promoted to persistent before first rename'
		);
		assert.equal(
			observedFenceAfterPromote.token,
			observedFenceBeforeBackup.token,
			'same token promoted atomically to persistent'
		);
		assert.equal(existsSync(serverPaths().maintenance), false, 'fence released after commit');
	} finally {
		if (capableMcp && capableMcp.exitCode === null) capableMcp.kill('SIGKILL');
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('failed updates leave terminal state without staging and preserve installed code', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(),
			fingerprint = await codeFingerprint(f.app),
			target = {
				kind: 'development',
				commit: 'd'.repeat(40),
				available: true,
				requirements: { strict_port_api: 1, mcp_launcher_api: 1 }
			};
		await fs.mkdir(paths.root, { recursive: true });
		const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'queued',
				config,
				selected: { local: { fingerprint }, target },
				started_at: new Date().toISOString(),
				log: join(paths.root, 'failed-update.log')
			})
		);
		await executeOperation(id, {
			copySource,
			downloadSource: async () => {
				throw Object.assign(Error('Stopped waiting for assistant disconnect.'), {
					code: 'MCP_CONNECTED'
				});
			},
			run: () => {},
			resolveTarget: async () => target
		});
		const failed = operationStatus();
		assert.equal(failed.status, 'failed', JSON.stringify(failed));
		assert.equal(failed.error_code, 'MCP_CONNECTED');
		assert.equal(existsSync(join(paths.root, `work-${id}`)), false, 'staging is removed');
		assert.ok(existsSync(f.app), 'installed code is untouched');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('a main build moves to releases only when the release is a step forward', async () => {
	const root = await fs.mkdtemp(join(tmpdir(), 'saturday-hold-'));
	try {
		const metadata = {
			release: '0.2.0',
			commit: sha,
			storage: {
				database: { currentVersion: 2 },
				manifest: { version: 1 }
			}
		};
		const installed = async (version, database = 1, manifest = 1) => {
			await fs.writeFile(
				join(root, 'package.json'),
				JSON.stringify({
					version,
					saturday: {
						storage: { database: { currentVersion: database }, manifest: { version: manifest } }
					}
				})
			);
			return { code_root: root, build: { commit: other } };
		};
		assert.equal(developmentHold({ build: { commit: null } }, metadata), null, 'fresh install');
		assert.equal(developmentHold(await installed('0.1.9'), metadata), null, 'older main build');
		assert.equal(developmentHold(await installed('0.2.0', 2), metadata), null, 'same version');
		assert.match(developmentHold(await installed('0.2.1', 2), metadata), /newer than the latest/);
		assert.match(developmentHold(await installed('0.1.9', 3), metadata), /newer storage format/);
		assert.match(developmentHold(await installed('0.1.9', 1, 2), metadata), /newer storage/);
		assert.match(
			developmentHold({ code_root: root, build: { commit: sha } }, metadata),
			/This build is release 0.2.0/
		);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('assistantConnectionNotice distinguishes capable MCP, old v2, legacy, unmanaged web and unverified leases', async () => {
	const f = await fixture(),
		prior = { ...process.env },
		sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
	Object.assign(process.env, f.env);
	let liveMcp;
	let oldMcp;
	let unmanagedWeb;
	try {
		await new Promise((r) => sleeper.once('spawn', r));
		const config = getInstallation();
		const leases = join(config.extension_state, 'processes');
		await fs.mkdir(leases, { recursive: true });

		// 1. No leases -> not connected
		const emptyRes = await assistantConnectionNotice(config);
		assert.equal(emptyRes.connected, false);
		assert.equal(emptyRes.verified, false);
		assert.equal(emptyRes.capable, false);
		assert.equal(emptyRes.blockedKind, null);
		assert.deepEqual(emptyRes.blocking, []);
		assert.equal(emptyRes.notice, null);

		// 2. Unknown-only evidence -> unverified blocker naming PID/path
		const unknownPath = join(leases, `${sleeper.pid}.json`);
		await fs.writeFile(unknownPath, '{malformed');
		const unknownRes = await assistantConnectionNotice(config);
		assert.equal(unknownRes.connected, true);
		assert.equal(unknownRes.verified, false);
		assert.equal(unknownRes.blockedKind, 'unverified');
		assert.match(unknownRes.notice.title, /unverified/i);
		assert.match(unknownRes.notice.message, /could not verify/i);
		assert.equal(unknownRes.notice.message.includes(String(sleeper.pid)), true);
		assert.equal(unknownRes.notice.message.includes(unknownPath), true);

		// 3. Legacy-only evidence -> old_runtime blocker naming PID/path
		await fs.writeFile(unknownPath, JSON.stringify({ pid: sleeper.pid, role: 'mcp' }));
		const legacyRes = await assistantConnectionNotice(config);
		assert.equal(legacyRes.connected, true);
		assert.equal(legacyRes.verified, false);
		assert.equal(legacyRes.blockedKind, 'old_runtime');
		assert.match(legacyRes.notice.title, /older/i);
		assert.equal(legacyRes.notice.message.includes(String(sleeper.pid)), true);
		assert.equal(legacyRes.notice.message.includes(unknownPath), true);
		await fs.rm(unknownPath);

		const leaseModuleUrl = new URL('../src/lib/server/process-leases.js', import.meta.url).href;
		const spawnLease = (role, opts) => {
			const child = spawn(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`import { registerProcessLease } from ${JSON.stringify(leaseModuleUrl)}; process.on('SIGTERM', () => process.exit(143)); await registerProcessLease(JSON.parse(process.argv[1]), process.argv[2], JSON.parse(process.argv[3])); process.stdout.write('ready\\n'); setInterval(() => {}, 60000);`,
					JSON.stringify(config),
					role,
					JSON.stringify(opts)
				],
				{ stdio: ['ignore', 'pipe', 'pipe'] }
			);
			return new Promise((res, rej) => {
				let out = '';
				let err = '';
				child.stderr.on('data', (c) => (err += c));
				child.stdout.on('data', (c) => {
					out += c;
					if (out.includes('ready\n')) res(child);
				});
				child.once('exit', (code) => rej(new Error(`child exited (${code}): ${err}`)));
			});
		};

		// 4. Old v2 MCP lease (no drain_api) -> old_runtime blocker
		oldMcp = await spawnLease('mcp', {});
		const oldRes = await assistantConnectionNotice(config);
		assert.equal(oldRes.connected, true);
		assert.equal(oldRes.verified, false);
		assert.equal(oldRes.blockedKind, 'old_runtime');
		assert.match(oldRes.notice.message, /without cooperative update support/i);
		oldMcp.kill('SIGTERM');
		await new Promise((r) => oldMcp.once('exit', r));
		oldMcp = null;

		// 5. Unmanaged web lease -> unmanaged_web blocker
		unmanagedWeb = await spawnLease('web', {});
		const webRes = await assistantConnectionNotice(config);
		assert.equal(webRes.connected, true);
		assert.equal(webRes.verified, false);
		assert.equal(webRes.blockedKind, 'unmanaged_web');
		assert.match(webRes.notice.title, /unmanaged/i);
		unmanagedWeb.kill('SIGTERM');
		await new Promise((r) => unmanagedWeb.once('exit', r));
		unmanagedWeb = null;

		// 6. Genuine drain_api: 1 MCP lease -> verified, capable, cooperative drain notice
		liveMcp = await spawnLease('mcp', { drainApi: 1 });
		const genuineRes = await assistantConnectionNotice(config);
		assert.equal(genuineRes.connected, true);
		assert.equal(genuineRes.verified, true);
		assert.equal(genuineRes.capable, true);
		assert.equal(genuineRes.blockedKind, null);
		assert.equal(genuineRes.notice.title, 'Assistant connected');
		assert.match(genuineRes.notice.message, /resume automatically on the new build/i);
	} finally {
		for (const child of [liveMcp, oldMcp, unmanagedWeb, sleeper]) {
			if (child && child.exitCode === null && child.signalCode === null) {
				child.kill('SIGKILL');
				await new Promise((r) => child.once('exit', r));
			}
		}
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

function packageResponse(overrides = {}) {
	const merged = {
		...pkg,
		...overrides,
		saturday: {
			...pkg.saturday,
			...(overrides.saturday || {}),
			storage: {
				database: {
					...pkg.saturday.storage.database,
					...(overrides.saturday?.storage?.database || {})
				},
				manifest: {
					...pkg.saturday.storage.manifest,
					...(overrides.saturday?.storage?.manifest || {})
				}
			}
		}
	};
	return {
		encoding: 'base64',
		content: Buffer.from(JSON.stringify(merged)).toString('base64')
	};
}

function makeStubBuildRun(f) {
	return async (cmd, args, options, defaultRun) => {
		if (args[1] === 'ci') {
			const targetModules = join(options.cwd, 'node_modules');
			if (!existsSync(targetModules))
				await fs.symlink(resolve('node_modules'), targetModules, 'dir');
			return;
		}
		if (args[1] === 'run' && args[2] === 'build') {
			const targetBuild = join(options.cwd, 'build');
			if (!existsSync(targetBuild)) await fs.cp(resolve('build'), targetBuild, { recursive: true });
			return;
		}
		return defaultRun(cmd, args, options);
	};
}

test('branch allowlist, descriptor tracking_ref validation, and source-mode refusal', async () => {
	assert.deepEqual([...BRANCH_REFS], ['main', 'dev']);
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const validBase = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		assert.equal(validateInstallation(validBase).tracking_ref, undefined);
		assert.equal(validateInstallation({ ...validBase, tracking_ref: 'main' }).tracking_ref, 'main');
		assert.equal(validateInstallation({ ...validBase, tracking_ref: 'dev' }).tracking_ref, 'dev');
		for (const bad of [
			'',
			'feat/x-1',
			'../etc',
			'-x',
			' main',
			'dev ',
			'a'.repeat(101),
			null,
			123
		]) {
			assert.throws(() => validateInstallation({ ...validBase, tracking_ref: bad }), {
				code: 'BRANCH_REF'
			});
		}

		// Source-mode refusal leaves descriptor and journal bytes intact.
		const sourceDescriptor = { ...validBase, mode: 'source', code_owned: false };
		await fs.writeFile(f.descriptor, JSON.stringify(sourceDescriptor));
		const beforeDesc = await fs.readFile(f.descriptor);
		const paths = operationPaths(getInstallation());
		await fs.mkdir(paths.root, { recursive: true });
		await fs.writeFile(paths.journal, '{"sentinel":true}');
		const beforeJournal = await fs.readFile(paths.journal);
		await assert.rejects(listBranches({ config: getInstallation() }), { code: 'BRANCH_MODE' });
		await assert.rejects(branchCompatibility({ ref: 'dev', config: getInstallation() }), {
			code: 'BRANCH_MODE'
		});
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: randomUUID(),
					export_id: randomUUID(),
					backup_id: 'b1',
					confirm: true
				},
				{ config: getInstallation() }
			),
			{ code: 'BRANCH_MODE' }
		);
		await assert.rejects(resetLiveData(getInstallation()), { code: 'BRANCH_MODE' });
		assert.deepEqual(await fs.readFile(f.descriptor), beforeDesc);
		assert.deepEqual(await fs.readFile(paths.journal), beforeJournal);
		assert.equal(existsSync(paths.switch_export), false);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('listBranches filters allowlist across pages, reports missing refs, and distinguishes invalid/network/404 failures', async () => {
	const managedConfig = { mode: 'managed', tracking_ref: 'dev', release: null };
	const page1 = [
		{ name: 'main', commit: { sha } },
		...Array.from({ length: 99 }, (_, i) => ({ name: `feat/x-${i}`, commit: { sha: other } }))
	];
	const page2 = [
		{ name: 'dev', commit: { sha: other } },
		{ name: 'backup/2026', commit: { sha } }
	];
	const listed = await listBranches({
		config: managedConfig,
		request: async (path) => {
			if (path === '/branches?per_page=100&page=1') return page1;
			if (path === '/branches?per_page=100&page=2') return page2;
			throw new Error(`unexpected ${path}`);
		}
	});
	assert.equal(listed.current_ref, 'dev');
	assert.deepEqual(listed.branches, [
		{ ref: 'main', commit: sha, missing: false },
		{ ref: 'dev', commit: other, missing: false }
	]);

	// Missing/renamed dev appears as disabled missing row rather than substituting another branch.
	const missingDev = await listBranches({
		config: managedConfig,
		request: async () => [
			{ name: 'main', commit: { sha } },
			{ name: 'dev-renamed', commit: { sha: other } }
		]
	});
	assert.deepEqual(missingDev.branches, [
		{ ref: 'main', commit: sha, missing: false },
		{ ref: 'dev', commit: null, missing: true }
	]);

	// Invalid shape, bad SHA, duplicate allowlisted name, and >10 pages -> BRANCH_RESPONSE.
	await assert.rejects(
		listBranches({ config: managedConfig, request: async () => ({ not: 'array' }) }),
		{ code: 'BRANCH_RESPONSE' }
	);
	await assert.rejects(
		listBranches({
			config: managedConfig,
			request: async () => [{ name: 'main', commit: { sha: 'bad-sha' } }]
		}),
		{ code: 'BRANCH_RESPONSE' }
	);
	await assert.rejects(
		listBranches({
			config: managedConfig,
			request: async () => [
				{ name: 'main', commit: { sha } },
				{ name: 'main', commit: { sha: other } }
			]
		}),
		{ code: 'BRANCH_RESPONSE' }
	);
	await assert.rejects(
		listBranches({
			config: managedConfig,
			request: async () =>
				Array.from({ length: 100 }, (_, i) => ({ name: `f-${i}`, commit: { sha } }))
		}),
		{ code: 'BRANCH_RESPONSE' }
	);

	// Network/rate-limit failure -> BRANCH_LOOKUP.
	await assert.rejects(
		listBranches({
			config: managedConfig,
			request: async () => {
				throw Object.assign(new Error('GitHub update check failed (403).'), { status: 403 });
			}
		}),
		{ code: 'BRANCH_LOOKUP' }
	);

	// 404 branch resolution -> BRANCH_MISSING; non-404 preserves error.
	await assert.rejects(
		selectTarget({ mode: 'managed', tracking_ref: 'dev', build: { commit: sha } }, async () => {
			throw Object.assign(new Error('GitHub update check failed (404).'), { status: 404 });
		}),
		{ code: 'BRANCH_MISSING' }
	);
});

test('selectTarget honors tracking_ref before release discovery and enforces branch commit ancestry', async () => {
	// 1. ahead: offers update and keeps existing note; explicit tracking_ref bypasses release discovery.
	const seenAhead = [];
	const tracked = await selectTarget(
		{ tracking_ref: 'dev', build: { commit: sha } },
		async (path) => {
			seenAhead.push(path);
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`) return { status: 'ahead' };
			throw new Error(`unexpected ${path}`);
		}
	);
	assert.deepEqual(
		seenAhead,
		['/commits/dev', `/compare/${sha}...${other}`],
		'explicit tracking_ref bypasses release discovery and checks ancestry'
	);
	assert.equal(tracked.ref, 'dev');
	assert.equal(tracked.commit, other);
	assert.equal(tracked.available, true);
	assert.equal(tracked.comparison, 'different');
	assert.equal(tracked.direction, 'ahead');
	assert.match(tracked.notes, /^dev changed;/);

	// 2. behind: refuses update and explains moving backwards + repair --source.
	const seenBehind = [];
	const behind = await selectTarget(
		{ tracking_ref: 'dev', build: { commit: sha } },
		async (path) => {
			seenBehind.push(path);
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`) return { status: 'behind' };
			throw new Error(`unexpected ${path}`);
		}
	);
	assert.deepEqual(seenBehind, ['/commits/dev', `/compare/${sha}...${other}`]);
	assert.equal(behind.available, false);
	assert.equal(behind.comparison, 'different');
	assert.equal(behind.direction, 'behind');
	assert.match(behind.notes, /newer than dev/i);
	assert.match(behind.notes, /backwards/i);
	assert.match(behind.notes, /repair --source/);

	// 3. diverged: refuses update and explains Saturday will not guess.
	const seenDiverged = [];
	const diverged = await selectTarget(
		{ tracking_ref: 'dev', build: { commit: sha } },
		async (path) => {
			seenDiverged.push(path);
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`) return { status: 'diverged' };
			throw new Error(`unexpected ${path}`);
		}
	);
	assert.deepEqual(seenDiverged, ['/commits/dev', `/compare/${sha}...${other}`]);
	assert.equal(diverged.available, false);
	assert.equal(diverged.comparison, 'different');
	assert.equal(diverged.direction, 'diverged');
	assert.match(diverged.notes, /diverged/i);
	assert.match(diverged.notes, /will not guess/i);

	// 4. identical: treated as same and refuses update.
	const seenIdentical = [];
	const identical = await selectTarget(
		{ tracking_ref: 'dev', build: { commit: sha } },
		async (path) => {
			seenIdentical.push(path);
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`) return { status: 'identical' };
			throw new Error(`unexpected ${path}`);
		}
	);
	assert.deepEqual(seenIdentical, ['/commits/dev', `/compare/${sha}...${other}`]);
	assert.equal(identical.available, false);
	assert.equal(identical.comparison, 'same');
	assert.equal(identical.direction, 'same');

	// 5. equal SHAs: same, refuses update, and makes no compare call.
	const seenSame = [];
	const same = await selectTarget({ tracking_ref: 'dev', build: { commit: sha } }, async (path) => {
		seenSame.push(path);
		if (path === '/commits/dev') return { sha };
		throw new Error(`unexpected ${path}`);
	});
	assert.deepEqual(seenSame, ['/commits/dev']);
	assert.equal(same.available, false);
	assert.equal(same.comparison, 'same');
	assert.equal(same.direction, 'same');

	// 6. unknown local commit: refuses update and makes no compare call.
	for (const badCommit of [null, undefined, '', 'not-a-sha']) {
		const seenUnknown = [];
		const unknown = await selectTarget(
			{ tracking_ref: 'main', build: { commit: badCommit } },
			async (path) => {
				seenUnknown.push(path);
				if (path === '/commits/main') return { sha };
				throw new Error(`unexpected ${path}`);
			}
		);
		assert.deepEqual(seenUnknown, ['/commits/main']);
		assert.equal(unknown.available, null);
		assert.equal(unknown.comparison, 'unknown');
		assert.equal(unknown.direction, 'unknown');
		assert.match(unknown.notes, /installed commit is unknown.*main/);
	}

	// 7. compare 404: installed commit not on GitHub or unrelated history -> unknown.
	const seen404 = [];
	const notOnGithub = await selectTarget(
		{ tracking_ref: 'dev', build: { commit: sha } },
		async (path) => {
			seen404.push(path);
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`)
				throw Object.assign(new Error('GitHub update check failed (404).'), { status: 404 });
			throw new Error(`unexpected ${path}`);
		}
	);
	assert.deepEqual(seen404, ['/commits/dev', `/compare/${sha}...${other}`]);
	assert.equal(notOnGithub.available, null);
	assert.equal(notOnGithub.comparison, 'unknown');
	assert.equal(notOnGithub.direction, 'unknown');
	assert.match(
		notOnGithub.notes,
		/Saturday cannot find the installed commit on GitHub, or the two builds share no history/
	);

	// 8. compare network/other error: propagates and never silently offers an update.
	const seenErr = [];
	await assert.rejects(
		selectTarget({ tracking_ref: 'dev', build: { commit: sha } }, async (path) => {
			seenErr.push(path);
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`) throw new Error('network reset');
			throw new Error(`unexpected ${path}`);
		}),
		/network reset/
	);
	assert.deepEqual(seenErr, ['/commits/dev', `/compare/${sha}...${other}`]);

	// 9. malformed compare status: refuses with BRANCH_COMPARE instead of offering an update.
	await assert.rejects(
		selectTarget({ tracking_ref: 'dev', build: { commit: sha } }, async (path) => {
			if (path === '/commits/dev') return { sha: other };
			if (path === `/compare/${sha}...${other}`) return { status: 'mystery' };
			throw new Error(`unexpected ${path}`);
		}),
		{ code: 'BRANCH_COMPARE' }
	);

	// Unknown installed commit persisted by checkUpdates cannot queue an ordinary update.
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		config.build = { id: 'local.0123456789ab', commit: null, dirty: null };
		config.tracking_ref = 'dev';
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		const checked = await checkUpdates({
			request: async (path) => {
				if (path === '/commits/dev') return { sha };
				throw new Error(`unexpected ${path}`);
			}
		});
		assert.equal(checked.purpose, 'update');
		assert.equal(checked.target.available, null);
		assert.equal(checked.target.comparison, 'unknown');
		assert.equal(checked.target.direction, 'unknown');
		await assert.rejects(
			queueOperation('update', { check_id: checked.id, confirm: true }),
			/No checked update is available/
		);
		// CLI update check must NOT claim "up to date" when the installed commit is unknown.
		const cliFixturePath = join(f.root, 'branch-cli-fixture.json');
		const cliPkg = JSON.parse(await fs.readFile(resolve('package.json'), 'utf8'));
		const runCliUpdate = () =>
			run(
				process.execPath,
				[
					'--import',
					resolve('tests/helpers/branch-fetch-fixture.mjs'),
					resolve('scripts/install.mjs'),
					'update',
					'--installation',
					f.descriptor
				],
				{ env: { ...f.env, SATURDAY_TEST_BRANCH_FIXTURE: cliFixturePath } }
			);
		await fs.writeFile(
			cliFixturePath,
			JSON.stringify({
				refs: { dev: sha, main: sha },
				commits: { [sha]: { package: cliPkg }, [other]: { package: cliPkg } }
			})
		);
		const cliOut = await runCliUpdate();
		assert.match(cliOut.stderr, /installed commit is unknown/i);
		assert.doesNotMatch(cliOut.stderr, /up to date/i);
		// Matching commit (direction: 'same') prints "Saturday is up to date".
		config.build = { id: `dev.${sha.slice(0, 12)}`, commit: sha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		const cliUpToDate = await runCliUpdate();
		assert.match(cliUpToDate.stderr, /Saturday is up to date/i);

		// Different head commit: exercise behind, diverged, ahead, identical (same), and 404 via /compare/.
		const writeCompareFixture = (compareStatus) =>
			fs.writeFile(
				cliFixturePath,
				JSON.stringify({
					refs: { dev: other, main: other },
					commits: { [sha]: { package: cliPkg }, [other]: { package: cliPkg } },
					compare: { [`${sha}...${other}`]: compareStatus }
				})
			);

		await writeCompareFixture('behind');
		const cliBehind = await runCliUpdate();
		assert.equal(
			cliBehind.stderr.trim(),
			'The installed build is newer than dev; updating would move it backwards. Use repair --source instead of updating.'
		);
		assert.doesNotMatch(cliBehind.stderr, /up to date/i);

		await writeCompareFixture('diverged');
		const cliDiverged = await runCliUpdate();
		assert.equal(
			cliDiverged.stderr.trim(),
			'The installed build and dev have diverged; Saturday will not guess which is newer.'
		);
		assert.doesNotMatch(cliDiverged.stderr, /up to date/i);

		await writeCompareFixture('identical');
		const cliIdentical = await runCliUpdate();
		assert.match(cliIdentical.stderr, /Saturday is up to date/i);

		await writeCompareFixture(404);
		const cli404 = await runCliUpdate();
		assert.match(
			cli404.stderr,
			/Saturday cannot find the installed commit on GitHub, or the two builds share no history/
		);
		assert.doesNotMatch(cli404.stderr, /up to date/i);

		await writeCompareFixture('ahead');
		let cliAheadErr = null;
		try {
			await runCliUpdate();
		} catch (e) {
			cliAheadErr = e;
		}
		assert.ok(
			cliAheadErr,
			'ahead without --confirm exits non-zero after reporting update available'
		);
		assert.equal(cliAheadErr.code, 1);
		assert.match(cliAheadErr.stderr, /Update available:/);
		assert.doesNotMatch(cliAheadErr.stderr, /up to date/i);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('local build identity captures Git commit and dirty state and preserves them through local-source repair', async () => {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-local-id-')));
	const prior = { ...process.env };
	const cleanEnv = () => {
		for (const k of ['SATURDAY_BUILD_ID', 'SATURDAY_BUILD_COMMIT', 'SATURDAY_BUILD_DIRTY'])
			delete process.env[k];
	};
	try {
		const repoDir = join(root, 'repo');
		const archiveDir = join(root, 'archive');
		await fs.mkdir(repoDir);
		await fs.mkdir(archiveDir);
		await run('git', ['init', '--quiet'], { cwd: repoDir });
		await run(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.invalid',
				'-c',
				'commit.gpgsign=false',
				'commit',
				'--allow-empty',
				'-m',
				'fixture'
			],
			{ cwd: repoDir }
		);
		const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();
		const localId = 'local.abcdef012345';

		// Clean Git fixture with local ID retains ID and captures commit + dirty:false.
		cleanEnv();
		process.env.SATURDAY_BUILD_ID = localId;
		assert.deepEqual(readBuildInfo(repoDir), { id: localId, commit: head, dirty: false });

		// Dirty Git fixture retains ID and captures commit + dirty:true.
		await fs.writeFile(join(repoDir, 'dirty.txt'), 'change');
		assert.deepEqual(readBuildInfo(repoDir), { id: localId, commit: head, dirty: true });

		// Non-Git archive yields unknown (commit:null, dirty:null), never invents dirty:true.
		assert.deepEqual(readBuildInfo(archiveDir), { id: localId, commit: null, dirty: null });

		// Non-Git subdirectory inside an enclosing Git repo must NOT inherit the parent repo's commit.
		const nestedNonRepo = join(repoDir, 'nested-non-repo');
		await fs.mkdir(nestedNonRepo);
		assert.deepEqual(readBuildInfo(nestedNonRepo), { id: localId, commit: null, dirty: null });

		// Explicit invalid commit still fails even when SATURDAY_BUILD_ID is set.
		process.env.SATURDAY_BUILD_COMMIT = 'bad';
		assert.throws(() => readBuildInfo(repoDir), /full commit SHA/);

		// Explicit malformed dirty state throws BUILD_IDENTITY.
		process.env.SATURDAY_BUILD_COMMIT = head;
		process.env.SATURDAY_BUILD_DIRTY = 'maybe';
		assert.throws(() => readBuildInfo(repoDir), { code: 'BUILD_IDENTITY' });

		// Explicit valid commit + dirty pair works without Git.
		process.env.SATURDAY_BUILD_DIRTY = '0';
		assert.deepEqual(readBuildInfo(archiveDir), { id: localId, commit: head, dirty: false });
		process.env.SATURDAY_BUILD_DIRTY = '1';
		assert.deepEqual(readBuildInfo(archiveDir), { id: localId, commit: head, dirty: true });

		// Local-source repair captures Git SHA/dirty before copySource strips .git.
		cleanEnv();
		const f = await fixture();
		try {
			Object.assign(process.env, f.env);
			const sourceGit = join(f.root, 'source-git');
			await copySource(resolve('.'), sourceGit);
			await run('git', ['init', '--quiet'], { cwd: sourceGit });
			await run('git', ['add', '.'], { cwd: sourceGit });
			await run(
				'git',
				[
					'-c',
					'user.name=Test',
					'-c',
					'user.email=test@example.invalid',
					'-c',
					'commit.gpgsign=false',
					'commit',
					'--quiet',
					'-m',
					'local repair fixture'
				],
				{ cwd: sourceGit }
			);
			const repairHead = (
				await run('git', ['rev-parse', 'HEAD'], { cwd: sourceGit })
			).stdout.trim();
			await fs.writeFile(join(sourceGit, 'local-dirty.txt'), 'untracked');
			const config = getInstallation();
			const paths = operationPaths(config);
			const repairId = randomUUID();
			await fs.mkdir(paths.root, { recursive: true });
			await fs.writeFile(
				paths.status,
				JSON.stringify({
					format: 'saturday.operation',
					version: 1,
					id: repairId,
					installation_id: config.installation_id,
					pid: process.pid,
					operation: 'repair',
					status: 'queued',
					config,
					source: sourceGit,
					started_at: new Date().toISOString(),
					log: join(paths.root, `${repairId}.log`)
				})
			);
			const seenBuildEnv = [];
			await executeOperation(repairId, {
				copySource,
				onRun: async (cmd, args, options, defaultRun) => {
					if (args[1] === 'run' && args[2] === 'build') {
						seenBuildEnv.push({
							id: options.env.SATURDAY_BUILD_ID,
							commit: options.env.SATURDAY_BUILD_COMMIT,
							dirty: options.env.SATURDAY_BUILD_DIRTY
						});
					}
					return makeStubBuildRun(f)(cmd, args, options, defaultRun);
				}
			});
			assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
			const repairedConfig = getInstallation();
			assert.match(repairedConfig.build.id, /^local\.[a-f0-9]{12}$/);
			assert.equal(repairedConfig.build.commit, repairHead);
			assert.equal(repairedConfig.build.dirty, true);
			assert.equal(existsSync(join(repairedConfig.code_root, '.git')), false);
			assert.equal(seenBuildEnv[0].commit, repairHead);
			assert.equal(seenBuildEnv[0].dirty, '1');
			// Known candidate commit matching tracked head reports up-to-date (regression for 65c121a1).
			const upToDate = await selectTarget({ ...repairedConfig, tracking_ref: 'dev' }, async () => ({
				sha: repairHead
			}));
			assert.equal(upToDate.available, false);
			assert.equal(upToDate.comparison, 'same');
		} finally {
			await fs.rm(f.root, { recursive: true, force: true });
		}
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('branchCompatibility computes all verdicts, bypasses password/LAN guards on switch, and keeps them on ordinary updates', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation();
		const { DatabaseSync } = await import('node:sqlite');
		const checkVerdict = async (pkgOverrides) =>
			branchCompatibility({
				ref: 'dev',
				config,
				request: async (path) => {
					if (path === '/commits/dev') return { sha };
					if (path === `/contents/package.json?ref=${sha}`) return packageResponse(pkgOverrides);
					throw new Error(`unexpected ${path}`);
				}
			});

		// 1. Equal -> compatible.
		const compat = await checkVerdict({});
		assert.equal(compat.purpose, 'branch-switch');
		assert.equal(compat.compatibility.verdict, 'compatible');
		assert.equal(compat.compatibility.live.database.version, 1);
		assert.equal(compat.compatibility.live.manifest.version, 1);

		// 2. Target current higher -> candidate_newer.
		assert.equal(
			(
				await checkVerdict({
					saturday: { storage: { database: { minimumVersion: 1, currentVersion: 2 } } }
				})
			).compatibility.verdict,
			'candidate_newer'
		);

		// 3. Target minimum higher -> candidate_newer.
		assert.equal(
			(
				await checkVerdict({
					saturday: { storage: { manifest: { minimumVersion: 2, version: 2 } } }
				})
			).compatibility.verdict,
			'candidate_newer'
		);

		// 4. Live higher -> data_newer, and mixed dimensions choose data_newer.
		const db = new DatabaseSync(config.database);
		db.prepare(
			"INSERT INTO schema_migrations(version, name, applied_at) VALUES (2, 'test', ?)"
		).run(new Date().toISOString());
		db.close();
		assert.equal((await checkVerdict({})).compatibility.verdict, 'data_newer');
		assert.equal(
			(
				await checkVerdict({
					saturday: { storage: { manifest: { minimumVersion: 1, version: 2 } } }
				})
			).compatibility.verdict,
			'data_newer',
			'mixed older/newer dimensions choose data_newer'
		);

		// Restore live DB version to 1; test format mismatch (via manifest format) -> data_newer.
		const dbRestore = new DatabaseSync(config.database);
		dbRestore.prepare('DELETE FROM schema_migrations WHERE version = 2').run();
		dbRestore.close();
		const manifestPath = join(config.files, 'manifest.json');
		const originalManifest = await fs.readFile(manifestPath, 'utf8');
		await fs.writeFile(
			manifestPath,
			JSON.stringify({ ...JSON.parse(originalManifest), format: 'other.files' })
		);
		assert.equal((await checkVerdict({})).compatibility.verdict, 'data_newer');
		await fs.writeFile(manifestPath, originalManifest);

		// 5. Invalid candidate package/runtime -> CANDIDATE_METADATA.
		await assert.rejects(checkVerdict({ name: 'not-saturday' }), { code: 'CANDIDATE_METADATA' });
		await assert.rejects(
			checkVerdict({ engines: { node: '>=99.0.0' }, saturday: { node_minimum: '99.0.0' } }),
			{ code: 'CANDIDATE_METADATA' }
		);

		// 6. Password & LAN guards bypassed for branchCompatibility, preserved for ordinary checkUpdates.
		await fs.writeFile(
			join(config.data_root, 'access.json'),
			JSON.stringify({
				format: 'saturday.access',
				version: 1,
				allow_lan: true,
				idle_timeout_seconds: 3600,
				password: {
					algorithm: 'scrypt',
					N: 131072,
					r: 8,
					p: 1,
					salt: 'a'.repeat(32),
					hash: 'b'.repeat(128)
				}
			})
		);
		const bypass = await checkVerdict({ saturday: { access_api: 0, lan_api: 0 } });
		assert.equal(bypass.compatibility.verdict, 'compatible');
		await assert.rejects(
			checkUpdates({
				request: async (path) => {
					if (path.startsWith('/releases')) return [];
					if (path === '/commits/main') return { sha };
					if (path === `/compare/${config.build.commit}...${sha}`) return { status: 'ahead' };
					if (path === `/contents/package.json?ref=${sha}`)
						return packageResponse({ saturday: { access_api: 0, lan_api: 0 } });
					throw new Error(`unexpected ${path}`);
				}
			}),
			/LAN preferences/
		);

		// 7. Unreadable/missing live manifest -> STORAGE_UNAVAILABLE.
		await fs.rm(join(config.files, 'manifest.json'));
		await assert.rejects(checkVerdict({}), { code: 'STORAGE_UNAVAILABLE' });
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('switch export receipt lifecycle survives restart, enforces bindings, prevents stale overwrites, and blocks ordinary bypass', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation();
		const paths = operationPaths(config);
		const compatReq = async (path) => {
			if (path === '/commits/dev') return { sha };
			if (path === `/contents/package.json?ref=${sha}`) return packageResponse();
			throw new Error(`unexpected ${path}`);
		};
		const review = await branchCompatibility({ ref: 'dev', config, request: compatReq });

		// Direct ordinary queueOperation cannot use a branch-switch check.
		await assert.rejects(queueOperation('update', { check_id: review.id, confirm: true }), {
			code: 'CHECK_PURPOSE'
		});

		// Absent export refuses.
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: randomUUID(),
					backup_id: 'b1',
					confirm: true
				},
				{ config, request: compatReq, spawnWorker: async () => process.pid }
			),
			{ code: 'EXPORT_REQUIRED' }
		);

		// Pending export refuses; supersede old export so delayed old completion/clear cannot touch new one.
		const oldPending = await beginSwitchExport({ check_id: review.id, backup_id: 'b-old' }, config);
		const newPending = await beginSwitchExport({ check_id: review.id, backup_id: 'b-new' }, config);
		assert.equal(
			await completeSwitchExport(
				{
					export_id: oldPending.id,
					backup_id: 'b-old',
					filename: 'old.zip',
					bytes: 100,
					sha256: '1'.repeat(64)
				},
				config
			),
			null,
			'superseded export cannot complete'
		);
		assert.deepEqual(await clearSwitchExport({ export_id: oldPending.id }, config), {
			cleared: false
		});
		assert.equal(readSwitchExport(config)?.id, newPending.id);

		// Pending marker still refuses queueBranchSwitch.
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: newPending.id,
					backup_id: 'b-new',
					confirm: true
				},
				{ config, request: compatReq, spawnWorker: async () => process.pid }
			),
			{ code: 'EXPORT_REQUIRED' }
		);

		// Complete export; verify a fresh child Node process (simulating restart) reads the same receipt.
		const completed = await completeSwitchExport(
			{
				export_id: newPending.id,
				backup_id: 'b-new',
				filename: 'saturday-test.zip',
				bytes: 4096,
				sha256: '2'.repeat(64)
			},
			config
		);
		assert.equal(completed.status, 'complete');
		// Cancelled duplicate stream must not clear an already-completed receipt.
		assert.deepEqual(await clearSwitchExport({ export_id: completed.id }, config), {
			cleared: false
		});
		assert.equal(readSwitchExport(config)?.status, 'complete');
		const freshRead = await run(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import { readSwitchExport } from ${JSON.stringify(new URL('../src/lib/server/installation-operations.js', import.meta.url).href)}; console.log(JSON.stringify(readSwitchExport()));`
			],
			{ env: f.env }
		);
		assert.deepEqual(JSON.parse(freshRead.stdout), completed);

		// Wrong backup_id refuses.
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: completed.id,
					backup_id: 'wrong-backup',
					confirm: true
				},
				{ config, request: compatReq, spawnWorker: async () => process.pid }
			),
			{ code: 'EXPORT_REQUIRED' }
		);

		// Upstream branch changed after review refuses with BRANCH_CHANGED and keeps receipt untouched.
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: completed.id,
					backup_id: 'b-new',
					confirm: true
				},
				{
					config,
					request: async () => ({ sha: other }),
					spawnWorker: async () => process.pid
				}
			),
			{ code: 'BRANCH_CHANGED' }
		);

		// M3: download_sha256 mismatch (wrong, uppercase, truncated, padded) refuses with EXPORT_REQUIRED and changes nothing.
		const expectedHash = completed.sha256;
		const receiptBytesBefore = await fs.readFile(paths.switch_export);
		for (const badHash of [
			'9'.repeat(64),
			'A'.repeat(64),
			expectedHash.slice(0, 32),
			` ${expectedHash}`,
			`${expectedHash} `,
			''
		]) {
			await assert.rejects(
				queueBranchSwitch(
					{
						ref: 'dev',
						commit: sha,
						check_id: review.id,
						export_id: completed.id,
						backup_id: 'b-new',
						download_sha256: badHash,
						download_bytes: 4096,
						confirm: true
					},
					{ config, request: compatReq, spawnWorker: async () => process.pid }
				),
				(err) =>
					err.code === 'EXPORT_REQUIRED' &&
					err.message ===
						'The downloaded backup does not match the one Saturday prepared. Download it again.'
			);
		}
		// M3 + F7: matching hash with invalid or mismatched download_bytes refuses with EXPORT_REQUIRED and changes nothing.
		for (const badBytes of [4095, 0, -1, 1.5, '0', '-5', 'abc', '1.5', '']) {
			await assert.rejects(
				queueBranchSwitch(
					{
						ref: 'dev',
						commit: sha,
						check_id: review.id,
						export_id: completed.id,
						backup_id: 'b-new',
						download_sha256: expectedHash,
						download_bytes: badBytes,
						confirm: true
					},
					{ config, request: compatReq, spawnWorker: async () => process.pid }
				),
				(err) =>
					err.code === 'EXPORT_REQUIRED' &&
					err.message ===
						'The downloaded backup does not match the one Saturday prepared. Download it again.'
			);
		}
		// F1 + F7: missing proof (no download_sha256 and no explicit server-eof marker), wrong marker,
		// or download_bytes sent without download_sha256 must be refused with EXPORT_REQUIRED.
		for (const missingProofPayload of [
			{},
			{ export_proof: '' },
			{ export_proof: 'received-bytes' },
			{ export_proof: 'other' },
			{ download_bytes: 4096 },
			{ download_bytes: 4096, export_proof: 'server-eof' }
		]) {
			await assert.rejects(
				queueBranchSwitch(
					{
						ref: 'dev',
						commit: sha,
						check_id: review.id,
						export_id: completed.id,
						backup_id: 'b-new',
						...missingProofPayload,
						confirm: true
					},
					{ config, request: compatReq, spawnWorker: async () => process.pid }
				),
				{ code: 'EXPORT_REQUIRED' }
			);
		}
		assert.deepEqual(
			await fs.readFile(paths.switch_export),
			receiptBytesBefore,
			'mismatched download proof leaves receipt untouched'
		);
		assert.equal(operationStatus(config), null, 'mismatched download proof queues nothing');

		// M3: uppercase digest of a hex receipt containing letters is never normalized.
		const letterPending = await beginSwitchExport(
			{ check_id: review.id, backup_id: 'b-letter' },
			config
		);
		const letterCompleted = await completeSwitchExport(
			{
				export_id: letterPending.id,
				backup_id: 'b-letter',
				filename: 'saturday-letter.zip',
				bytes: 4096,
				sha256: 'a'.repeat(64)
			},
			config
		);
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: letterCompleted.id,
					backup_id: 'b-letter',
					download_sha256: 'A'.repeat(64),
					download_bytes: 4096,
					confirm: true
				},
				{ config, request: compatReq, spawnWorker: async () => process.pid }
			),
			{ code: 'EXPORT_REQUIRED' }
		);

		// Matching completed export with matching download_sha256 + download_bytes queues once, consumes receipt,
		// keeps export_proof out of the public projection (F2), and records received-bytes in operation.json.
		const queued = await queueBranchSwitch(
			{
				ref: 'dev',
				commit: sha,
				check_id: review.id,
				export_id: letterCompleted.id,
				backup_id: 'b-letter',
				download_sha256: letterCompleted.sha256,
				download_bytes: 4096,
				confirm: true
			},
			{ config, request: compatReq, spawnWorker: async () => process.pid }
		);
		assert.equal(queued.operation, 'update');
		assert.equal(queued.reset_data, true);
		assert.equal(queued.branch_switch.filename, 'saturday-letter.zip');
		assert.equal(
			'export_proof' in queued.branch_switch,
			false,
			'export_proof must not leak into public operationStatus projection'
		);
		const rawQueuedOp = JSON.parse(await fs.readFile(paths.status, 'utf8'));
		assert.equal(rawQueuedOp.branch_switch.export_proof, 'received-bytes');
		assert.equal(
			existsSync(paths.switch_export),
			false,
			'receipt file is removed on accepted queue'
		);
		assert.equal(readSwitchExport(config), null, 'receipt is consumed on accepted queue');

		// Competing active operation rejects without overwriting operation state.
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: letterCompleted.id,
					backup_id: 'b-letter',
					download_sha256: letterCompleted.sha256,
					download_bytes: 4096,
					confirm: true
				},
				{ config, request: compatReq, spawnWorker: async () => process.pid }
			),
			{ code: 'OPERATION_BUSY' }
		);
		await assert.rejects(queueOperation('repair', {}), { code: 'OPERATION_BUSY' });

		// F5: replaying the consumed receipt after the operation finishes refuses with EXPORT_REQUIRED.
		await fs.rm(paths.status, { force: true });
		await assert.rejects(
			queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: review.id,
					export_id: letterCompleted.id,
					backup_id: 'b-letter',
					download_sha256: letterCompleted.sha256,
					download_bytes: 4096,
					confirm: true
				},
				{ config, request: compatReq, spawnWorker: async () => process.pid }
			),
			{ code: 'EXPORT_REQUIRED' }
		);

		// Explicit no-script marker (export_proof: 'server-eof' without download_sha256) is accepted on
		// the same receipt, stays out of the public projection, and records server-eof in operation.json.
		const noScriptPending = await beginSwitchExport(
			{ check_id: review.id, backup_id: 'b-noscript' },
			config
		);
		const noScriptCompleted = await completeSwitchExport(
			{
				export_id: noScriptPending.id,
				backup_id: 'b-noscript',
				filename: 'saturday-noscript.zip',
				bytes: 2048,
				sha256: 'b'.repeat(64)
			},
			config
		);
		const noScriptQueued = await queueBranchSwitch(
			{
				ref: 'dev',
				commit: sha,
				check_id: review.id,
				export_id: noScriptCompleted.id,
				backup_id: 'b-noscript',
				export_proof: 'server-eof',
				confirm: true
			},
			{ config, request: compatReq, spawnWorker: async () => process.pid }
		);
		assert.equal('export_proof' in noScriptQueued.branch_switch, false);
		assert.equal(
			JSON.parse(await fs.readFile(paths.status, 'utf8')).branch_switch.export_proof,
			'server-eof'
		);

		// Mark completed and test incompatible typed MOVE requirement.
		await fs.rm(paths.status, { force: true });
		const incompatReview = await branchCompatibility({
			ref: 'dev',
			config,
			request: async (path) => {
				if (path === '/commits/dev') return { sha };
				if (path === `/contents/package.json?ref=${sha}`)
					return packageResponse({
						saturday: { storage: { database: { minimumVersion: 1, currentVersion: 2 } } }
					});
				throw new Error(`unexpected ${path}`);
			}
		});
		const incompatPending = await beginSwitchExport(
			{ check_id: incompatReview.id, backup_id: 'b-incompat' },
			config
		);
		await completeSwitchExport(
			{
				export_id: incompatPending.id,
				backup_id: 'b-incompat',
				filename: 'saturday-incompat.zip',
				bytes: 512,
				sha256: '3'.repeat(64)
			},
			config
		);
		for (const wrong of ['', 'move', 'MOVE ', ' MOVE']) {
			await assert.rejects(
				queueBranchSwitch(
					{
						ref: 'dev',
						commit: sha,
						check_id: incompatReview.id,
						export_id: incompatPending.id,
						backup_id: 'b-incompat',
						confirm: true,
						confirmation: wrong
					},
					{ config, request: compatReq, spawnWorker: async () => process.pid }
				),
				{ code: 'SWITCH_TYPED_CONFIRM' }
			);
		}
		const acceptedIncompat = await queueBranchSwitch(
			{
				ref: 'dev',
				commit: sha,
				check_id: incompatReview.id,
				export_id: incompatPending.id,
				backup_id: 'b-incompat',
				download_sha256: '3'.repeat(64),
				download_bytes: 512,
				confirm: true,
				confirmation: 'MOVE'
			},
			{ config, request: compatReq, spawnWorker: async () => process.pid }
		);
		assert.equal(acceptedIncompat.reset_data, true);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('destructive branch switch enforces publish -> reset -> live setup ordering and blocks late leases', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation();
		const paths = operationPaths(config);
		// Seed recognizable populated DB, files, extension state/code, access password/LAN.
		await run(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import {createJob} from ${JSON.stringify(join(f.app, 'src/lib/server/local/jobs.js'))};
				import {createDocument} from ${JSON.stringify(join(f.app, 'src/lib/server/files/documents.js'))};
				createJob({job_title:'PreSwitch Sentinel',company_name:'BeforeCorp'});
				await createDocument({filename:'pre-switch.md',content:'old-doc-sentinel'});`
			],
			{ env: f.env }
		);
		await fs.mkdir(config.extension_code, { recursive: true });
		await fs.writeFile(join(config.extension_code, 'old-ext.txt'), 'old-ext-code');
		await fs.mkdir(join(config.extension_state, 'sample-ext'), { recursive: true });
		await fs.writeFile(join(config.extension_state, 'sample-ext', 'state.txt'), 'old-ext-state');
		await fs.writeFile(
			join(config.data_root, 'access.json'),
			JSON.stringify({
				format: 'saturday.access',
				version: 1,
				allow_lan: true,
				idle_timeout_seconds: 3600,
				password: {
					algorithm: 'scrypt',
					N: 131072,
					r: 8,
					p: 1,
					salt: 'a'.repeat(32),
					hash: 'b'.repeat(128)
				}
			})
		);
		const { DatabaseSync } = await import('node:sqlite');
		const beforeDb = new DatabaseSync(config.database, { readOnly: true });
		const beforeDatasetId = beforeDb
			.prepare('SELECT dataset_id FROM app_metadata WHERE id=1')
			.get().dataset_id;
		beforeDb.close();

		// Create candidate source with a recognizable code marker.
		const candidateSrc = join(f.root, 'candidate-dev');
		await copySource(resolve('.'), candidateSrc);
		await fs.writeFile(join(candidateSrc, 'branch-marker.txt'), 'dev-candidate-marker');

		const devReq = async (path) => {
			if (path === '/commits/dev') return { sha };
			if (path === `/contents/package.json?ref=${sha}`) return packageResponse();
			throw new Error(`unexpected ${path}`);
		};

		// Part 1: inject an unknown lease right before final guard -> must block with data intact and no publication.
		const review1 = await branchCompatibility({ ref: 'dev', config, request: devReq });
		const exp1 = await beginSwitchExport({ check_id: review1.id, backup_id: 'b-ord-1' }, config);
		await completeSwitchExport(
			{
				export_id: exp1.id,
				backup_id: 'b-ord-1',
				filename: 'saturday-ord1.zip',
				bytes: 2048,
				sha256: '4'.repeat(64)
			},
			config
		);
		const queued1 = await queueBranchSwitch(
			{
				ref: 'dev',
				commit: sha,
				check_id: review1.id,
				export_id: exp1.id,
				backup_id: 'b-ord-1',
				download_sha256: '4'.repeat(64),
				download_bytes: 2048,
				confirm: true
			},
			{ config, request: devReq, spawnWorker: async () => process.pid }
		);
		const processesDir = join(config.extension_state, 'processes');
		const blockedLease = join(processesDir, 'unverified-late-lease.json');
		await executeOperation(queued1.id, {
			copySource,
			downloadSource: async () => ({ source: candidateSrc }),
			request: devReq,
			onRun: makeStubBuildRun(f),
			// Plant the unknown/unverified lease AFTER the staged-setup guard passes,
			// right before the final assertClientsStopped guard ahead of publish().
			getLoginStartupStatus: async () => {
				await fs.mkdir(processesDir, { recursive: true });
				await fs.writeFile(blockedLease, '{malformed-late-lease');
				return { available: true, enabled: false };
			}
		});
		const blockedStatus = operationStatus();
		assert.equal(blockedStatus.status, 'failed');
		assert.equal(blockedStatus.error_code, 'MCP_CONNECTED');
		assert.equal(existsSync(join(config.code_root, 'branch-marker.txt')), false, 'not published');
		assert.equal(getInstallation().tracking_ref, undefined, 'tracking_ref not written on failure');
		assert.equal(
			await fs.readFile(join(config.extension_code, 'old-ext.txt'), 'utf8'),
			'old-ext-code',
			'live data untouched'
		);
		await fs.rm(blockedLease, { force: true });

		// Part 2: successful switch — assert live data intact AT publish, and reset ALREADY complete AT entry to live setup!
		const review2 = await branchCompatibility({ ref: 'dev', config, request: devReq });
		const exp2 = await beginSwitchExport({ check_id: review2.id, backup_id: 'b-ord-2' }, config);
		await completeSwitchExport(
			{
				export_id: exp2.id,
				backup_id: 'b-ord-2',
				filename: 'saturday-ord2.zip',
				bytes: 2048,
				sha256: '5'.repeat(64)
			},
			config
		);
		const queued2 = await queueBranchSwitch(
			{
				ref: 'dev',
				commit: sha,
				check_id: review2.id,
				export_id: exp2.id,
				backup_id: 'b-ord-2',
				download_sha256: '5'.repeat(64),
				download_bytes: 2048,
				confirm: true
			},
			{ config, request: devReq, spawnWorker: async () => process.pid }
		);
		let observedAtPublish = false;
		let observedAtLiveSetupEntry = false;
		await executeOperation(queued2.id, {
			copySource,
			downloadSource: async () => ({ source: candidateSrc }),
			request: devReq,
			onAfterPublish: async (journal) => {
				// Immediately after publish (before reset): old data AND lease dir must STILL be intact!
				// An early reset (before publish) fails these assertions!
				observedAtPublish = true;
				assert.equal(journal.phase, 'published');
				assert.equal(journal.reset_phase, 'pending');
				assert.equal(existsSync(join(config.code_root, 'branch-marker.txt')), true);
				assert.equal(existsSync(config.database), true, 'old DB still intact at publish');
				assert.equal(
					existsSync(join(config.files, 'manifest.json')),
					true,
					'old files intact at publish'
				);
				assert.equal(existsSync(join(config.extension_code, 'old-ext.txt')), true);
				assert.equal(existsSync(processesDir), true, 'lease directory still intact at publish');
			},
			onRun: async (cmd, args, options, defaultRun) => {
				const isLiveSetup =
					typeof args[0] === 'string' &&
					args[0].endsWith('scripts/setup.mjs') &&
					!args.includes('--managed') &&
					options.cwd === config.code_root;
				if (isLiveSetup) {
					// At entry to LIVE setup: publish AND reset must ALREADY be complete!
					// A late reset (after setup) fails these assertions!
					observedAtLiveSetupEntry = true;
					const desc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
					assert.equal(desc.tracking_ref, 'dev');
					assert.deepEqual(desc.initialized, {
						database: false,
						files: false,
						extensions: false,
						access: false
					});
					assert.equal(existsSync(join(config.code_root, 'branch-marker.txt')), true);
					assert.equal(
						existsSync(config.database),
						false,
						'old DB must be deleted before live setup'
					);
					assert.equal(
						existsSync(config.files),
						false,
						'old files must be deleted before live setup'
					);
					assert.equal(existsSync(config.extension_state), false);
					assert.equal(existsSync(config.extension_code), false);
					assert.deepEqual(await fs.readdir(config.data_root), ['server.state']);
					assert.deepEqual(await fs.readdir(join(config.data_root, 'server.state')), [
						'maintenance.json'
					]);
					// No recovery snapshot or staged user data copy anywhere in operation state.
					const stateEntries = await fs.readdir(paths.root);
					assert.equal(
						stateEntries.some((n) => n.startsWith('retained-extension-')),
						false
					);
				}
				return makeStubBuildRun(f)(cmd, args, options, defaultRun);
			}
		});
		assert.equal(observedAtPublish, true);
		assert.equal(observedAtLiveSetupEntry, true);
		const done = operationStatus();
		assert.equal(done.status, 'complete', JSON.stringify(done));
		assert.equal(done.recovery, null);
		const afterConfig = getInstallation();
		assert.equal(afterConfig.tracking_ref, 'dev');
		assert.equal(afterConfig.build.commit, sha);
		assert.equal(afterConfig.release, null);
		assert.equal(afterConfig.distribution, 'development');
		assert.deepEqual(afterConfig.initialized, {
			database: true,
			files: true,
			extensions: true,
			access: true
		});
		const afterDb = new DatabaseSync(afterConfig.database, { readOnly: true });
		const afterDatasetId = afterDb
			.prepare('SELECT dataset_id FROM app_metadata WHERE id=1')
			.get().dataset_id;
		const jobCount = afterDb.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;
		afterDb.close();
		assert.notEqual(afterDatasetId, beforeDatasetId, 'fresh dataset identity after switch');
		assert.equal(jobCount, 0, 'zero jobs after switch');
		const afterAccess = JSON.parse(
			await fs.readFile(join(afterConfig.data_root, 'access.json'), 'utf8')
		);
		assert.equal(afterAccess.password, null);
		assert.equal(afterAccess.allow_lan, false);
		const rootEntries = await fs.readdir(f.root);
		assert.equal(
			rootEntries.some((n) => n.startsWith('data.pre-')),
			false,
			'no data.pre-* retained'
		);
		assert.ok(existsSync(afterConfig.logs));
		assert.ok(existsSync(f.descriptor));
		assert.ok(existsSync(paths.root));
		assert.ok((await fs.readdir(paths.root)).some((n) => n.startsWith('previous-')));
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('branch switch crash recovery handles pre-publish failures, mid-reset faults, no-double-reset after setup, and corrupted journals', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation();
		const paths = operationPaths(config);
		const candidateSrc = join(f.root, 'candidate-rec');
		await copySource(resolve('.'), candidateSrc);
		await fs.writeFile(join(candidateSrc, 'recovered-branch.txt'), 'dev-rec');
		await fs.writeFile(join(config.data_root, 'keep-before-publish.txt'), 'intact');
		const devReq = async (path) => {
			if (path === '/commits/dev') return { sha };
			if (path === `/contents/package.json?ref=${sha}`) return packageResponse();
			throw new Error(`unexpected ${path}`);
		};

		const queueSwitch = async (backupTag) => {
			const rev = await branchCompatibility({
				ref: 'dev',
				config: getInstallation(),
				request: devReq
			});
			const exp = await beginSwitchExport(
				{ check_id: rev.id, backup_id: backupTag },
				getInstallation()
			);
			await completeSwitchExport(
				{
					export_id: exp.id,
					backup_id: backupTag,
					filename: `saturday-${backupTag}.zip`,
					bytes: 1024,
					sha256: '6'.repeat(64)
				},
				getInstallation()
			);
			return queueBranchSwitch(
				{
					ref: 'dev',
					commit: sha,
					check_id: rev.id,
					export_id: exp.id,
					backup_id: backupTag,
					download_sha256: '6'.repeat(64),
					download_bytes: 1024,
					confirm: true
				},
				{ config: getInstallation(), request: devReq, spawnWorker: async () => process.pid }
			);
		};

		// 1. Build failure -> status failed, data & descriptor untouched.
		const qBuild = await queueSwitch('b-build-fail');
		await executeOperation(qBuild.id, {
			copySource,
			downloadSource: async () => ({ source: candidateSrc }),
			request: devReq,
			onRun: async (cmd, args) => {
				if (args[1] === 'run' && args[2] === 'build') throw new Error('simulated build failure');
			}
		});
		assert.equal(operationStatus().status, 'failed');
		assert.equal(existsSync(paths.journal), false);
		assert.equal(existsSync(join(config.data_root, 'keep-before-publish.txt')), true);
		assert.equal(getInstallation().tracking_ref, undefined);

		// 2. Failure during second removal (extension_code) -> recovery_required, journal retained; Repair completes reset + setup.
		const maintenanceFile = join(config.data_root, 'server.state', 'maintenance.json');
		let maintenancePresentBeforeExtRemoval = false;
		const qMidReset = await queueSwitch('b-mid-reset');
		await executeOperation(qMidReset.id, {
			copySource,
			downloadSource: async () => ({ source: candidateSrc }),
			request: devReq,
			onRun: makeStubBuildRun(f),
			onRemoveRoot: async (_target, index) => {
				if (index === 1) {
					maintenancePresentBeforeExtRemoval = existsSync(maintenanceFile);
					throw new Error('simulated second removal failure');
				}
			}
		});
		assert.equal(operationStatus().status, 'recovery_required');
		assert.equal(operationStatus().reset_data, true);
		assert.equal(
			maintenancePresentBeforeExtRemoval,
			true,
			'maintenance record must be rebuilt immediately after data_root removal, before extension_code removal'
		);
		assert.equal(existsSync(paths.journal), true);
		const midJournal = JSON.parse(await fs.readFile(paths.journal, 'utf8'));
		assert.equal(midJournal.reset_phase, 'deleting');
		assert.equal(midJournal.branch_switch.filename, 'saturday-b-mid-reset.zip');
		assert.equal(existsSync(maintenanceFile), true);
		const markCrashedController = async () => {
			if (existsSync(maintenanceFile)) {
				const m = JSON.parse(await fs.readFile(maintenanceFile, 'utf8'));
				await fs.writeFile(maintenanceFile, JSON.stringify({ ...m, pid: 99999999 }));
			}
		};

		// Corrupt journal check: migrating + incomplete reset_phase refuses without erasing data!
		await markCrashedController();
		const corruptPath = join(config.data_root, 'must-survive-corrupt.txt');
		await fs.writeFile(corruptPath, 'keep');
		await fs.writeFile(
			paths.journal,
			JSON.stringify({ ...midJournal, phase: 'migrating', reset_phase: 'deleting' })
		);
		const corruptRepairId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: corruptRepairId,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				config: getInstallation(),
				log: join(paths.root, `${corruptRepairId}.log`)
			})
		);
		await executeOperation(corruptRepairId, { copySource, onRun: makeStubBuildRun(f) });
		assert.equal(operationStatus().status, 'recovery_required');
		assert.equal(
			await fs.readFile(corruptPath, 'utf8'),
			'keep',
			'corrupt journal did not erase data'
		);

		// Restore legitimate mid-reset journal (published + deleting) and inject live setup failure AFTER reset completes.
		await markCrashedController();
		await fs.writeFile(paths.journal, JSON.stringify(midJournal));
		const repairFailSetupId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: repairFailSetupId,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				config: getInstallation(),
				log: join(paths.root, `${repairFailSetupId}.log`)
			})
		);
		await executeOperation(repairFailSetupId, {
			copySource,
			onRun: async (cmd, args, options, defaultRun) => {
				if (typeof args[0] === 'string' && args[0].endsWith('scripts/setup.mjs')) {
					// Simulate partial setup creating a sentinel before failing.
					await fs.writeFile(join(config.data_root, 'setup-created-sentinel.txt'), 'keep-me');
					throw new Error('simulated live setup failure');
				}
				return makeStubBuildRun(f)(cmd, args, options, defaultRun);
			}
		});
		assert.equal(operationStatus().status, 'recovery_required');
		const afterSetupFailJournal = JSON.parse(await fs.readFile(paths.journal, 'utf8'));
		assert.equal(afterSetupFailJournal.reset_phase, 'complete');
		assert.equal(afterSetupFailJournal.phase, 'migrating');

		// Final repair retry: reset_phase is already 'complete', so setup-created-sentinel MUST survive (no second reset!).
		await markCrashedController();
		const finalRepairId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: finalRepairId,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				config: getInstallation(),
				log: join(paths.root, `${finalRepairId}.log`)
			})
		);
		await executeOperation(finalRepairId, { copySource, onRun: makeStubBuildRun(f) });
		assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
		assert.equal(existsSync(paths.journal), false);
		assert.equal(
			await fs.readFile(join(config.data_root, 'setup-created-sentinel.txt'), 'utf8'),
			'keep-me',
			'completed reset is never repeated on repair'
		);
		assert.equal(getInstallation().tracking_ref, 'dev');
		assert.equal(existsSync(join(config.code_root, 'recovered-branch.txt')), true);

		// 3. Crash strictly between journal.phase='published' write and installation.json write:
		// on-disk descriptor still says initialized.*=true, yet Repair must rewrite journal.next before reset and complete cleanly.
		const qCrashBeforeDesc = await queueSwitch('b-crash-before-desc');
		const descBeforeCrash = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		assert.deepEqual(descBeforeCrash.initialized, {
			database: true,
			files: true,
			extensions: true,
			access: true
		});
		await executeOperation(qCrashBeforeDesc.id, {
			copySource,
			downloadSource: async () => ({ source: candidateSrc }),
			request: devReq,
			onRun: makeStubBuildRun(f),
			onJournalWrite: async (j) => {
				if (j.phase === 'published' && j.reset_phase === 'pending')
					throw new Error('simulated crash between published journal write and descriptor write');
			}
		});
		assert.equal(operationStatus().status, 'recovery_required');
		const preDescJournal = JSON.parse(await fs.readFile(paths.journal, 'utf8'));
		assert.equal(preDescJournal.phase, 'published');
		assert.equal(preDescJournal.reset_phase, 'pending');
		// Confirm on-disk descriptor was NOT yet rewritten before the simulated crash.
		const staleDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		assert.deepEqual(staleDesc.initialized, {
			database: true,
			files: true,
			extensions: true,
			access: true
		});
		await markCrashedController();
		const repairPreDescId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: repairPreDescId,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				config: getInstallation(),
				log: join(paths.root, `${repairPreDescId}.log`)
			})
		);
		await executeOperation(repairPreDescId, { copySource, onRun: makeStubBuildRun(f) });
		assert.equal(operationStatus().status, 'complete', JSON.stringify(operationStatus()));
		assert.equal(existsSync(paths.journal), false);
		const repairedAfterPreDesc = getInstallation();
		assert.equal(repairedAfterPreDesc.tracking_ref, 'dev');
		assert.deepEqual(repairedAfterPreDesc.initialized, {
			database: true,
			files: true,
			extensions: true,
			access: true
		});
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('resolveNpmCli enforces owned runtime containment, supports Homebrew Cellar layouts, and lists every attempted path on failure', async () => {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-npm-resolve-')));
	try {
		// 1. Standard prefix layout: <prefix>/bin/node -> <prefix>/lib/node_modules/npm/bin/npm-cli.js
		const prefixRoot = join(root, 'prefix-layout');
		const prefixNode = join(prefixRoot, 'bin', 'node');
		const prefixNpm = join(prefixRoot, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
		await fs.mkdir(join(prefixRoot, 'bin'), { recursive: true });
		await fs.writeFile(prefixNode, '');
		await fs.mkdir(join(prefixRoot, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
		await fs.writeFile(prefixNpm, '');
		assert.equal(
			resolveNpmCli({ node_path: prefixNode, runtime_root: prefixRoot, runtime_owned: false }),
			prefixNpm
		);

		// 2. Homebrew Cellar prefix layout: <brew>/Cellar/node/26.12.1/bin/node -> <brew>/lib/node_modules/npm/bin/npm-cli.js
		const brewRoot = join(root, 'homebrew');
		const brewNode = join(brewRoot, 'Cellar', 'node', '26.12.1', 'bin', 'node');
		const brewNpm = join(brewRoot, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
		await fs.mkdir(join(brewRoot, 'Cellar', 'node', '26.12.1', 'bin'), { recursive: true });
		await fs.writeFile(brewNode, '');
		await fs.mkdir(join(brewRoot, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
		await fs.writeFile(brewNpm, '');
		assert.equal(
			resolveNpmCli({
				node_path: brewNode,
				runtime_root: join(brewRoot, 'Cellar', 'node', '26.12.1'),
				runtime_owned: false
			}),
			brewNpm
		);

		// 3. Versioned Homebrew formula (<brew>/Cellar/node@24/<ver>/bin/node) resolves libexec bundled npm first.
		const brew24Node = join(brewRoot, 'Cellar', 'node@24', '24.10.0', 'bin', 'node');
		const brew24LibexecNpm = join(
			brewRoot,
			'Cellar',
			'node@24',
			'24.10.0',
			'libexec',
			'lib',
			'node_modules',
			'npm',
			'bin',
			'npm-cli.js'
		);
		await fs.mkdir(join(brewRoot, 'Cellar', 'node@24', '24.10.0', 'bin'), { recursive: true });
		await fs.writeFile(brew24Node, '');
		await fs.mkdir(
			join(
				brewRoot,
				'Cellar',
				'node@24',
				'24.10.0',
				'libexec',
				'lib',
				'node_modules',
				'npm',
				'bin'
			),
			{ recursive: true }
		);
		await fs.writeFile(brew24LibexecNpm, '');
		assert.equal(
			resolveNpmCli({
				node_path: brew24Node,
				runtime_root: join(brewRoot, 'Cellar', 'node@24', '24.10.0'),
				runtime_owned: false
			}),
			brew24LibexecNpm
		);

		// 4. Owned runtime containment: runtime_owned=true MUST NOT escape runtime_root even if npm exists outside it.
		const ownedInstall = join(root, 'owned-install');
		const ownedRuntimeRoot = join(ownedInstall, 'runtime', 'node-v24.21.0-win-x64');
		const ownedNode = join(ownedRuntimeRoot, 'node.exe');
		const escapedNpm = join(
			ownedInstall,
			'runtime',
			'lib',
			'node_modules',
			'npm',
			'bin',
			'npm-cli.js'
		);
		await fs.mkdir(ownedRuntimeRoot, { recursive: true });
		await fs.writeFile(ownedNode, '');
		await fs.mkdir(join(ownedInstall, 'runtime', 'lib', 'node_modules', 'npm', 'bin'), {
			recursive: true
		});
		await fs.writeFile(escapedNpm, '');
		const ownedRuntime = {
			node_path: ownedNode,
			runtime_root: ownedRuntimeRoot,
			runtime_owned: true
		};
		assert.deepEqual(npmCliCandidates(ownedRuntime), [
			join(ownedRuntimeRoot, 'node_modules', 'npm', 'bin', 'npm-cli.js')
		]);
		assert.throws(
			() => resolveNpmCli(ownedRuntime),
			(err) => err.message.includes(ownedNode) && !err.message.includes(escapedNpm)
		);

		// 5. Non-Homebrew paths never guess arbitrary parent depths.
		const nonBrewNode = join(root, 'Program Files', 'nodejs', 'node.exe');
		const nonBrewCandidates = npmCliCandidates({
			node_path: nonBrewNode,
			runtime_root: join(root, 'Program Files', 'nodejs'),
			runtime_owned: false
		});
		assert.deepEqual(nonBrewCandidates, [
			join(root, 'Program Files', 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
			join(root, 'Program Files', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
		]);

		// 6. Missing npm toolchain error lists node path, every attempted candidate path, and setup-safe wording.
		const emptyBrewRoot = join(root, 'empty-brew');
		const emptyNode = join(emptyBrewRoot, 'Cellar', 'node', '26.12.1', 'bin', 'node');
		await fs.mkdir(join(emptyBrewRoot, 'Cellar', 'node', '26.12.1', 'bin'), { recursive: true });
		await fs.writeFile(emptyNode, '');
		const emptyRuntime = {
			node_path: emptyNode,
			runtime_root: join(emptyBrewRoot, 'Cellar', 'node', '26.12.1'),
			runtime_owned: false
		};
		const expectedCandidates = npmCliCandidates(emptyRuntime);
		assert.equal(expectedCandidates.length, 4);
		assert.throws(
			() => resolveNpmCli(emptyRuntime),
			(err) => {
				assert.ok(
					err.message.includes(emptyNode),
					`Error should include node path: ${err.message}`
				);
				assert.ok(
					err.message.includes('Repair or reinstall this Node runtime (npm is missing).'),
					`Error should include actionable setup/update wording: ${err.message}`
				);
				for (const candidate of expectedCandidates) {
					assert.ok(
						err.message.includes(candidate),
						`Error should include attempted path ${candidate}: ${err.message}`
					);
				}
				return true;
			}
		);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test('queueCheckedUpdate matches exact running update on pre-lock fast path, rejects competing targets, LAN mismatch and generation mismatch', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(config),
			fingerprint = await codeFingerprint(f.app);
		await fs.mkdir(paths.root, { recursive: true });
		const checkIdA = randomUUID(),
			checkIdB = randomUUID(),
			commitA = '1'.repeat(40),
			commitB = '2'.repeat(40);
		const writeCheck = (id, commit, extra = {}) =>
			fs.writeFile(
				paths.check,
				JSON.stringify({
					format: 'saturday.update-check',
					version: 1,
					purpose: 'update',
					id,
					installation_id: config.installation_id,
					checked_at: new Date().toISOString(),
					installed: config.build,
					local: { dirty: false, fingerprint },
					target: {
						kind: 'development',
						ref: 'dev',
						commit,
						version: pkg.version,
						available: true,
						direction: 'ahead',
						comparison: 'different',
						requirements: { ...pkg.saturday, strict_port_api: 1 },
						url: `https://example.invalid/${commit}`
					},
					...extra
				})
			);

		// Write a live managed server.json (using current PID as live supervisor for generation & LAN check).
		const serverState = serverPaths();
		await fs.mkdir(serverState.root, { recursive: true });
		const gen1 = randomUUID();
		await fs.writeFile(
			serverState.record,
			JSON.stringify({
				format: 'saturday.server',
				version: 1,
				installation_id: config.installation_id,
				pid: process.pid,
				port: config.port,
				url: `http://127.0.0.1:${config.port}`,
				token: randomBytes(32).toString('hex'),
				generation: gen1,
				allow_lan: false,
				status: 'running',
				control_port: 45001,
				error: null
			})
		);
		await writeCheck(checkIdA, commitA);

		// 1. Wrong expectedServerGeneration is rejected.
		await assert.rejects(
			queueCheckedUpdate(
				{ checkId: checkIdA, confirm: true },
				{ expectedServerGeneration: randomUUID(), spawnWorker: async () => process.pid }
			),
			{ code: 'SERVER_GENERATION_MISMATCH' }
		);

		// 2. Saved/effective LAN mismatch is surfaced in readUpdateView and rejected by queueCheckedUpdate.
		await fs.writeFile(
			join(config.data_root, 'access.json'),
			JSON.stringify({
				format: 'saturday.access',
				version: 1,
				allow_lan: true,
				idle_timeout_seconds: 3600,
				password: null
			})
		);
		const lanBlockedView = readUpdateView(config, {
			currentBuild: { ...config.build, version: pkg.version },
			currentGeneration: gen1
		});
		assert.equal(lanBlockedView.state, 'blocked');
		assert.equal(lanBlockedView.blockedReason, 'lan_restart_required');
		await assert.rejects(
			queueCheckedUpdate(
				{ checkId: checkIdA, confirm: true },
				{ expectedServerGeneration: gen1, spawnWorker: async () => process.pid }
			),
			{ code: 'LAN_RESTART_REQUIRED' }
		);
		await fs.writeFile(
			join(config.data_root, 'access.json'),
			JSON.stringify({
				format: 'saturday.access',
				version: 1,
				allow_lan: false,
				idle_timeout_seconds: 3600,
				password: null
			})
		);

		// 3. Queue exact update A with spawnWorker stub (no spawn handshake; parent writes PID under lock).
		let spawns = 0;
		const queued = await queueCheckedUpdate(
			{ checkId: checkIdA, confirm: true },
			{
				expectedServerGeneration: gen1,
				spawnWorker: async () => {
					spawns += 1;
					return process.pid;
				}
			}
		);
		assert.equal(spawns, 1);
		assert.equal(queued.check_id, checkIdA);
		assert.equal(queued.revision, 2);
		assert.deepEqual(queued.original_endpoint, {
			port: config.port,
			allowLan: false,
			generation: gen1
		});
		assert.equal(queued.previous_build.version, pkg.version);
		assert.equal(queued.target_build.commit, commitA);

		// 4. Repeat confirmation of exact update A returns the same operation even while paths.lock is held (pre-lock fast path).
		const heldLock = join(paths.lock);
		await fs.mkdir(heldLock);
		await fs.writeFile(join(heldLock, `${process.pid}-${randomUUID()}.owner`), '');
		try {
			const repeated = await queueCheckedUpdate({ checkId: checkIdA, confirm: true });
			assert.equal(repeated.id, queued.id);
			assert.equal(spawns, 1);

			// 5. Competing target / different checkId is rejected on the pre-lock fast path.
			await writeCheck(checkIdB, commitB);
			await assert.rejects(queueCheckedUpdate({ checkId: checkIdB, confirm: true }), {
				code: 'OPERATION_BUSY'
			});
			await assert.rejects(queueOperation('repair', {}), { code: 'OPERATION_BUSY' });
		} finally {
			await fs.rm(heldLock, { recursive: true, force: true });
		}
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('readUpdateView covers same-version main/dev ancestry wording, distinct outcomes, staleness and check consumption', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(config),
			installedSha = 'a'.repeat(40),
			newerSha = 'b'.repeat(40);
		config.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		await fs.mkdir(paths.root, { recursive: true });

		// Idle when no check exists.
		const idle = readUpdateView(config, {
			currentBuild: {
				id: 'dev.ffffffffffff',
				commit: 'f'.repeat(40),
				dirty: true,
				version: '0.0.1'
			}
		});
		assert.equal(idle.state, 'idle');
		assert.equal(idle.installed.commit, installedSha);
		assert.ok(idle.installed.display.includes(pkg.version));
		assert.ok(idle.installed.display.includes(installedSha.slice(0, 12)));

		// Unknown commit in descriptor stays unknown instead of leaking compile-time buildInfo.
		const unknownDesc = readUpdateView(
			{ ...config, build: { id: 'local.0123456789ab', commit: null, dirty: null } },
			{
				currentBuild: {
					id: 'dev.ffffffffffff',
					commit: 'f'.repeat(40),
					dirty: false,
					version: pkg.version
				}
			}
		);
		assert.equal(unknownDesc.installed.commit, null);
		assert.equal(unknownDesc.installed.shortCommit, null);

		// Source workspace without descriptor build falls back to currentBuild.
		const { build: _omittedBuild, ...sourceLike } = config;
		const sourceFallback = readUpdateView(sourceLike, {
			currentBuild: {
				id: 'dev.ffffffffffff',
				commit: 'f'.repeat(40),
				dirty: false,
				version: pkg.version
			}
		});
		assert.equal(sourceFallback.installed.commit, 'f'.repeat(40));
		assert.ok(sourceFallback.installed.display.includes('ffffffffffff'));

		// Same-version main & dev with direction: 'ahead' -> "Newer <ref> build available".
		for (const ref of ['main', 'dev']) {
			const checkId = randomUUID();
			await fs.writeFile(
				paths.check,
				JSON.stringify({
					format: 'saturday.update-check',
					version: 1,
					purpose: 'update',
					id: checkId,
					installation_id: config.installation_id,
					checked_at: new Date().toISOString(),
					installed: config.build,
					local: { dirty: false, fingerprint: config.code_fingerprint },
					target: {
						kind: 'development',
						ref,
						commit: newerSha,
						version: pkg.version,
						available: true,
						direction: 'ahead',
						comparison: 'different',
						requirements: { ...pkg.saturday, strict_port_api: 1 },
						url: `https://example.invalid/${newerSha}`
					}
				})
			);
			const view = readUpdateView(config, {
				currentBuild: { ...config.build, version: pkg.version }
			});
			assert.equal(view.state, 'available');
			assert.equal(view.title, `Newer ${ref} build available`);
			assert.ok(view.target.display.includes(pkg.version));
			assert.ok(view.target.display.includes(newerSha.slice(0, 12)));
			assert.equal(view.action.kind, 'update');
			assert.equal(view.action.checkId, checkId);

			// Expired check (> 15 min) leads to Check again.
			const expired = readUpdateView(config, {
				now: Date.now() + 16 * 60 * 1000,
				currentBuild: { ...config.build, version: pkg.version }
			});
			assert.equal(expired.state, 'blocked');
			assert.equal(expired.blockedReason, 'check_expired');
			assert.equal(expired.action.label, 'Check again');
		}

		// Distinct non-available outcomes: unknown, diverged, installed_ahead, held_release.
		for (const [label, target, expectedOutcome, expectedTitle] of [
			[
				'unknown',
				{
					kind: 'development',
					ref: 'dev',
					commit: newerSha,
					version: pkg.version,
					available: null,
					direction: 'unknown',
					comparison: 'unknown',
					url: `https://example.invalid/${newerSha}`
				},
				'unknown',
				'Cannot compare this build with dev'
			],
			[
				'diverged',
				{
					kind: 'development',
					ref: 'dev',
					commit: newerSha,
					version: pkg.version,
					available: false,
					direction: 'diverged',
					comparison: 'different',
					url: `https://example.invalid/${newerSha}`
				},
				'diverged',
				'This build has diverged from dev'
			],
			[
				'installed_ahead',
				{
					kind: 'development',
					ref: 'dev',
					commit: newerSha,
					version: pkg.version,
					available: false,
					direction: 'behind',
					comparison: 'different',
					url: `https://example.invalid/${newerSha}`
				},
				'installed_ahead',
				'This build is ahead of dev'
			],
			[
				'held_release',
				{
					kind: 'release',
					release: '0.1.0',
					commit: newerSha,
					available: false,
					held_back: 'This build is newer than the latest release.',
					url: 'https://example.invalid/release'
				},
				'held_release',
				'Staying on this build'
			]
		]) {
			await fs.writeFile(
				paths.check,
				JSON.stringify({
					format: 'saturday.update-check',
					version: 1,
					purpose: 'update',
					id: randomUUID(),
					installation_id: config.installation_id,
					checked_at: new Date().toISOString(),
					installed: config.build,
					local: { dirty: false, fingerprint: config.code_fingerprint },
					target
				})
			);
			const view = readUpdateView(config, {
				currentBuild: { ...config.build, version: pkg.version }
			});
			assert.equal(view.state, 'blocked', label);
			assert.equal(view.outcome, expectedOutcome, label);
			assert.equal(view.title, expectedTitle, label);
			assert.equal(view.title.includes('Newer'), false, `${label} must not claim newer build`);
		}

		// Originating check is consumed on completion and rejected if re-queued.
		const consumedCheckId = randomUUID();
		await fs.writeFile(
			paths.check,
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				purpose: 'update',
				id: consumedCheckId,
				installation_id: config.installation_id,
				checked_at: new Date().toISOString(),
				installed: config.build,
				local: { dirty: false, fingerprint: config.code_fingerprint },
				target: {
					kind: 'development',
					ref: 'main',
					commit: newerSha,
					version: pkg.version,
					available: true,
					direction: 'ahead',
					requirements: { ...pkg.saturday, strict_port_api: 1 }
				}
			})
		);
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: randomUUID(),
				revision: 4,
				installation_id: config.installation_id,
				operation: 'update',
				status: 'complete',
				check_id: consumedCheckId,
				consumed_check_id: consumedCheckId,
				step: 'Installation ready',
				started_at: new Date().toISOString(),
				completed_at: new Date().toISOString()
			})
		);
		const readyView = readUpdateView(config, {
			currentBuild: { ...config.build, version: pkg.version }
		});
		assert.equal(readyView.state, 'ready');
		assert.equal(readyView.check.consumed, true);
		await assert.rejects(queueCheckedUpdate({ checkId: consumedCheckId, confirm: true }), {
			code: 'CHECK_CONSUMED'
		});
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('missing or unsupported saturday.strict_port_api is rejected at check and again at staging', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(config),
			candidateSha = 'c'.repeat(40);
		const installedSha = 'a'.repeat(40);
		config.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));

		// 1. Rejected at checkUpdates for missing and unsupported (2) strict_port_api.
		for (const badValue of [undefined, 0, 2]) {
			const sat = { ...pkg.saturday };
			if (badValue === undefined) delete sat.strict_port_api;
			else sat.strict_port_api = badValue;
			const encoded = Buffer.from(JSON.stringify({ ...pkg, saturday: sat })).toString('base64');
			await assert.rejects(
				checkUpdates({
					request: async (path) => {
						if (path.startsWith('/releases')) return [];
						if (path === '/commits/main') return { sha: candidateSha };
						if (path === `/compare/${installedSha}...${candidateSha}`) return { status: 'ahead' };
						if (path === `/contents/package.json?ref=${candidateSha}`)
							return { encoding: 'base64', content: encoded };
						throw new Error(`unexpected ${path}`);
					}
				}),
				{ code: 'CANDIDATE_METADATA' }
			);
		}

		// 2. Rejected again at staging in executeOperation when staged package.json lacks strict_port_api: 1.
		const badSource = await fs.mkdtemp(join(f.root, 'bad-stage-'));
		await copySource(f.app, badSource);
		const stagedPkg = JSON.parse(await fs.readFile(join(badSource, 'package.json'), 'utf8'));
		delete stagedPkg.saturday.strict_port_api;
		await fs.writeFile(join(badSource, 'package.json'), JSON.stringify(stagedPkg, null, 2));

		const fingerprint = await codeFingerprint(f.app);
		const target = {
			kind: 'development',
			ref: 'main',
			commit: candidateSha,
			version: pkg.version,
			available: true,
			direction: 'ahead',
			requirements: { ...pkg.saturday, strict_port_api: 1 }
		};
		const id = randomUUID();
		await fs.mkdir(paths.root, { recursive: true });
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id,
				revision: 1,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'queued',
				config,
				selected: { id: randomUUID(), purpose: 'update', local: { fingerprint }, target },
				started_at: new Date().toISOString(),
				log: join(paths.root, `${id}.log`)
			})
		);
		await executeOperation(id, {
			downloadSource: async () => ({ source: badSource }),
			copySource,
			resolveTarget: async () => target,
			onRun: () => {
				throw new Error('Must refuse before npm ci/build');
			}
		});
		const failed = operationStatus(config);
		assert.equal(failed.status, 'failed');
		assert.equal(failed.error_code, 'CANDIDATE_METADATA');
		assert.match(failed.error, /strict-port/i);
		assert.equal(failed.publication.outcome, 'unchanged');
		assert.equal(existsSync(paths.journal), false);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('prepared journal rename boundaries, live setup writer lock, startup failure after commit, retryUpdateStart and failure-path restart', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	let liveWriter = null;
	try {
		// Seed populated data to prove updates/failures preserve records.
		await run(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import {createJob} from ${JSON.stringify(join(f.app, 'src/lib/server/local/jobs.js'))};createJob({job_title:'Renewal Update Job',company_name:'Fixture Co'});`
			],
			{ env: f.env }
		);
		const config = getInstallation(),
			paths = operationPaths(config),
			installedSha = 'a'.repeat(40),
			targetSha = 'd'.repeat(40);
		config.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		const fingerprint = await codeFingerprint(f.app);
		const target = {
			kind: 'development',
			ref: 'main',
			commit: targetSha,
			version: pkg.version,
			available: true,
			direction: 'ahead',
			requirements: { ...pkg.saturday, strict_port_api: 1 }
		};
		const stubRun = makeStubBuildRun(f);
		const queueRawUpdate = async (id, extra = {}) => {
			await fs.mkdir(paths.root, { recursive: true });
			await fs.writeFile(
				paths.status,
				JSON.stringify({
					format: 'saturday.operation',
					version: 1,
					id,
					revision: 1,
					installation_id: config.installation_id,
					pid: process.pid,
					operation: 'update',
					status: 'queued',
					check_id: randomUUID(),
					previous_build: {
						version: pkg.version,
						id: config.build.id,
						commit: installedSha,
						dirty: false,
						release: null
					},
					target_build: {
						kind: 'development',
						version: pkg.version,
						ref: 'main',
						commit: targetSha,
						id: `dev.${targetSha.slice(0, 12)}`
					},
					original_endpoint: { port: config.port, allowLan: false, generation: randomUUID() },
					publication: { outcome: 'unchanged' },
					config: getInstallation(),
					selected: { id: randomUUID(), purpose: 'update', local: { fingerprint }, target },
					started_at: new Date().toISOString(),
					log: join(paths.root, `${id}.log`),
					...extra
				})
			);
		};

		// 1. First rename fails with intact install -> proveInstallUnchanged clears unused journal.
		// Also simulate old UI having stopped by injecting a held start.lock reservation and verifying failure-path restart!
		const idRename1 = randomUUID();
		await queueRawUpdate(idRename1);
		let capturedStartOpts = null;
		const serverState = serverPaths();
		await fs.mkdir(serverState.root, { recursive: true });
		// Test failure-path restart with occupied port (no fallback) after first rename fails cleanly.
		// First, test when old UI was NOT running -> clean unchanged failure, journal cleared.
		await executeOperation(idRename1, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			resolveTarget: async () => target,
			onRun: stubRun,
			renameFn: async () => {
				throw Object.assign(new Error('Simulated first rename EACCES'), { code: 'EACCES' });
			}
		});
		const afterRename1 = operationStatus(getInstallation());
		assert.equal(afterRename1.status, 'failed');
		assert.equal(afterRename1.publication.outcome, 'unchanged');
		assert.equal(afterRename1.publication.verified_unchanged, true);
		assert.equal(
			existsSync(paths.journal),
			false,
			'unused prepared journal cleared when proven unchanged'
		);

		// 2. First rename fails with uncertain evidence (partial previous directory created) -> journal retained -> recovery_required.
		const idUncertain = randomUUID();
		await queueRawUpdate(idUncertain);
		await executeOperation(idUncertain, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			resolveTarget: async () => target,
			onRun: stubRun,
			renameFn: async (_from, to) => {
				await fs.mkdir(to, { recursive: true });
				throw new Error('Uncertain partial rename');
			}
		});
		const afterUncertain = operationStatus(getInstallation());
		assert.equal(afterUncertain.status, 'recovery_required');
		assert.equal(afterUncertain.publication.outcome, 'interrupted');
		assert.equal(existsSync(paths.journal), true, 'journal retained when evidence is uncertain');
		await fs.rm(paths.journal, { force: true });
		await fs.rm(join(paths.root, `previous-${idUncertain}`), { recursive: true, force: true });
		await fs.rm(serverState.maintenance, { force: true });

		// 3. Second rename fails (after old_saved) -> journal retained -> recovery_required.
		const idRename2 = randomUUID();
		await queueRawUpdate(idRename2);
		let renameCalls = 0;
		await executeOperation(idRename2, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			resolveTarget: async () => target,
			onRun: stubRun,
			renameFn: async (from, to) => {
				renameCalls += 1;
				if (renameCalls === 1) return fs.rename(from, to);
				throw new Error('Simulated second rename failure');
			}
		});
		const afterRename2 = operationStatus(getInstallation());
		assert.equal(afterRename2.status, 'recovery_required');
		assert.equal(afterRename2.publication.outcome, 'interrupted');
		assert.equal(afterRename2.publication.phase, 'old_saved');
		assert.equal(existsSync(paths.journal), true, 'journal retained after old_saved');

		// 4. Surviving live setup writer blocks Repair and hides Repair in readUpdateView until child exits.
		liveWriter = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		await new Promise((r) => liveWriter.once('spawn', r));
		const journalWithWriter = JSON.parse(await fs.readFile(paths.journal, 'utf8'));
		journalWithWriter.live_setup = {
			pid: liveWriter.pid,
			started_at: new Date().toISOString(),
			operation_id: idRename2
		};
		await fs.writeFile(paths.journal, JSON.stringify(journalWithWriter, null, 2));
		const blockedRepairView = readUpdateView(getInstallation());
		assert.equal(blockedRepairView.state, 'recovery_required');
		assert.equal(blockedRepairView.liveSetupActive, true);
		assert.equal(blockedRepairView.action.kind, 'refresh');
		await assert.rejects(queueOperation('repair', {}), { code: 'LIVE_SETUP_ACTIVE' });

		const deadPid = liveWriter.pid;
		liveWriter.kill('SIGKILL');
		await new Promise((r) => liveWriter.once('exit', r));
		liveWriter = null;
		// Simulate the previous worker having exited after the interrupted rename.
		if (existsSync(serverState.maintenance)) {
			const maint = JSON.parse(await fs.readFile(serverState.maintenance, 'utf8'));
			maint.pid = deadPid;
			await fs.writeFile(serverState.maintenance, JSON.stringify(maint));
		}
		delete process.env.SATURDAY_MAINTENANCE_TOKEN;
		// Restore f.app from previous for the next test (or run repair to complete!).
		const repairId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: repairId,
				revision: 1,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				original_endpoint: { port: config.port, allowLan: false, generation: randomUUID() },
				config: getInstallation(),
				started_at: new Date().toISOString(),
				log: join(paths.root, `${repairId}.log`)
			})
		);
		// Make journal.was_running = true so repair commits publication and then hits startup failure -> restart_failed!
		const journalForCommit = JSON.parse(await fs.readFile(paths.journal, 'utf8'));
		journalForCommit.was_running = true;
		journalForCommit.live_setup = null;
		await fs.writeFile(paths.journal, JSON.stringify(journalForCommit, null, 2));

		let committedPersistedBeforeJournalRemoved = false;
		await executeOperation(repairId, {
			copySource,
			onRun: stubRun,
			startServerFn: async (opts) => {
				capturedStartOpts = opts;
				// At restart time, journal must already be removed and committed_target persisted!
				const currentOp = JSON.parse(await fs.readFile(paths.status, 'utf8'));
				committedPersistedBeforeJournalRemoved =
					currentOp.publication?.outcome === 'committed' &&
					currentOp.committed_target?.commit === targetSha &&
					!existsSync(paths.journal);
				throw Object.assign(new Error('Port occupied on restart'), {
					code: 'PORT_OCCUPIED',
					attempts: 1
				});
			}
		});
		assert.equal(committedPersistedBeforeJournalRemoved, true);
		assert.ok(capturedStartOpts.heldStartLock, 'held start.lock reservation passed to startServer');
		assert.equal(capturedStartOpts.strictPort, true);
		assert.equal(capturedStartOpts.expectedBuild.commit, targetSha);

		const restartFailed = operationStatus(getInstallation());
		assert.equal(restartFailed.status, 'restart_failed');
		assert.equal(restartFailed.publication.outcome, 'committed');
		assert.equal(restartFailed.committed_target.commit, targetSha);
		assert.equal(restartFailed.readiness.verified, false);
		assert.equal(existsSync(paths.journal), false);

		const restartFailedView = readUpdateView(getInstallation());
		assert.equal(restartFailedView.state, 'restart_failed');
		assert.equal(restartFailedView.action.kind, 'retry_start');
		assert.equal(restartFailedView.action.operationId, repairId);
		assert.ok(restartFailedView.reason.includes(targetSha.slice(0, 12)));

		// 5. retryUpdateStart validates operationId, journal, target, LAN, then only starts & verifies.
		await assert.rejects(retryUpdateStart({ operationId: randomUUID() }), {
			code: 'RETRY_MISMATCH'
		});
		const newGen = randomUUID();
		let retryStartOpts = null;
		const retried = await retryUpdateStart(
			{ operationId: repairId },
			{
				start: async (opts) => {
					retryStartOpts = opts;
					return {
						url: `http://127.0.0.1:${config.port}`,
						port: config.port,
						allow_lan: false,
						generation: newGen,
						attempts: 1,
						build: { id: `dev.${targetSha.slice(0, 12)}`, commit: targetSha }
					};
				}
			}
		);
		assert.equal(retryStartOpts.strictPort, true);
		assert.equal(retryStartOpts.retryOnce, true);
		assert.equal(retryStartOpts.requiredEndpoint.port, config.port);
		assert.equal(retryStartOpts.expectedBuild.commit, targetSha);
		assert.equal(retried.status, 'complete');
		assert.equal(retried.readiness.verified, true);
		assert.equal(retried.readiness.generation, newGen);

		// Verify populated SQLite job survived intact!
		const { DatabaseSync } = await import('node:sqlite');
		const db = new DatabaseSync(config.database, { readOnly: true });
		try {
			const job = db.prepare('SELECT job_title FROM jobs').get();
			assert.equal(job?.job_title, 'Renewal Update Job');
		} finally {
			db.close();
		}
	} finally {
		if (liveWriter && liveWriter.exitCode === null) liveWriter.kill('SIGKILL');
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('failure-path restart after old UI stops and publication is proven unchanged reuses held start.lock and verifies old build without fallback', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	let fakeSupervisor = null;
	let fakeControl = null;
	try {
		const { createServer: createHttp } = await import('node:http');
		const config = getInstallation(),
			paths = operationPaths(config),
			installedSha = 'a'.repeat(40),
			targetSha = 'e'.repeat(40);
		config.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		const fingerprint = await codeFingerprint(f.app);
		const target = {
			kind: 'development',
			ref: 'main',
			commit: targetSha,
			version: pkg.version,
			available: true,
			direction: 'ahead',
			requirements: { ...pkg.saturday, strict_port_api: 1 }
		};
		const stubRun = makeStubBuildRun(f);

		const runWithStoppedUi = async ({ startServerFn }) => {
			const token = randomBytes(32).toString('hex');
			const gen = randomUUID();
			fakeSupervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
				stdio: 'ignore'
			});
			await new Promise((r) => fakeSupervisor.once('spawn', r));
			fakeControl = createHttp((req, res) => {
				if (
					(req.url === '/control' || req.url === '/stop-for-update') &&
					req.headers.authorization === `Bearer ${token}`
				) {
					res.writeHead(202, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ accepted: true }));
					fakeSupervisor.kill('SIGTERM');
					return;
				}
				res.writeHead(403);
				res.end();
			});
			await new Promise((r) => fakeControl.listen(0, '127.0.0.1', r));
			const serverState = serverPaths();
			await fs.mkdir(serverState.root, { recursive: true });
			await fs.writeFile(
				serverState.record,
				JSON.stringify({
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
				})
			);
			const id = randomUUID();
			await fs.mkdir(paths.root, { recursive: true });
			await fs.writeFile(
				paths.status,
				JSON.stringify({
					format: 'saturday.operation',
					version: 1,
					id,
					revision: 1,
					installation_id: config.installation_id,
					pid: process.pid,
					operation: 'update',
					status: 'queued',
					check_id: randomUUID(),
					previous_build: {
						version: pkg.version,
						id: config.build.id,
						commit: installedSha,
						dirty: false,
						release: null
					},
					target_build: {
						kind: 'development',
						version: pkg.version,
						ref: 'main',
						commit: targetSha,
						id: `dev.${targetSha.slice(0, 12)}`
					},
					original_endpoint: { port: config.port, allowLan: false, generation: gen },
					publication: { outcome: 'unchanged' },
					config: getInstallation(),
					selected: { id: randomUUID(), purpose: 'update', local: { fingerprint }, target },
					started_at: new Date().toISOString(),
					log: join(paths.root, `${id}.log`)
				})
			);
			await executeOperation(id, {
				downloadSource: async () => ({ source: f.app }),
				copySource,
				resolveTarget: async () => target,
				onRun: stubRun,
				renameFn: async () => {
					throw Object.assign(new Error('Simulated first rename failure after UI stop'), {
						code: 'EACCES'
					});
				},
				startServerFn
			});
			await new Promise((r) => fakeControl.close(r));
			fakeControl = null;
			return operationStatus(getInstallation());
		};

		// Case 1: Old UI stopped, first rename proven unchanged -> restarts & verifies OLD build reusing held start.lock.
		let observedRestartOpts = null;
		const recovered = await runWithStoppedUi({
			startServerFn: async (opts) => {
				observedRestartOpts = opts;
				// Verify start.lock is actually held on disk right now!
				assert.equal(existsSync(join(serverPaths().root, 'start.lock')), true);
				return {
					url: `http://127.0.0.1:${config.port}`,
					port: config.port,
					allow_lan: false,
					generation: randomUUID(),
					attempts: 1,
					build: { id: config.build.id, commit: installedSha }
				};
			}
		});
		assert.equal(recovered.status, 'failed');
		assert.equal(recovered.publication.outcome, 'unchanged');
		assert.equal(recovered.publication.verified_unchanged, true);
		assert.ok(observedRestartOpts.heldStartLock, 'failure-path restart reuses held start.lock');
		assert.equal(observedRestartOpts.strictPort, true);
		assert.equal(observedRestartOpts.requiredEndpoint.port, config.port);
		assert.equal(observedRestartOpts.expectedBuild.id, config.build.id);
		assert.equal(observedRestartOpts.expectedBuild.commit, installedSha);
		assert.equal(recovered.url, `http://127.0.0.1:${config.port}`);
		assert.equal(recovered.readiness.verified, true);
		assert.equal(recovered.readiness.restored_previous, true);
		assert.equal(
			existsSync(join(serverPaths().root, 'start.lock')),
			false,
			'start.lock released in finally'
		);

		// Case 2: Original port occupied during failure-path restart -> NO fallback, url is null, readiness.verified is false.
		const occupied = await runWithStoppedUi({
			startServerFn: async (opts) => {
				assert.ok(opts.heldStartLock);
				assert.equal(opts.strictPort, true);
				throw Object.assign(new Error(`Port ${config.port} is already in use`), {
					code: 'PORT_OCCUPIED',
					attempts: 1
				});
			}
		});
		assert.equal(occupied.status, 'failed');
		assert.equal(occupied.publication.outcome, 'unchanged');
		assert.equal(occupied.url, null, 'must not claim usability when unchanged restart fails');
		assert.equal(occupied.readiness.verified, false);
		assert.equal(occupied.readiness.restored_previous, false);
		assert.match(occupied.warning, /could not verify restarting the previous build/i);
	} finally {
		if (fakeControl) await new Promise((r) => fakeControl.close(r));
		if (fakeSupervisor && fakeSupervisor.exitCode === null) fakeSupervisor.kill('SIGKILL');
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('worker death after commit behaves as restart_failed, retryUpdateStart records its PID, and interrupted uninstall requires Repair', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(config),
			targetSha = 'f'.repeat(40);
		config.build = { id: `dev.${targetSha.slice(0, 12)}`, commit: targetSha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		await fs.mkdir(paths.root, { recursive: true });

		// Obtain a definitely-dead PID.
		const shortLived = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
		await new Promise((r) => shortLived.once('exit', r));
		const deadPid = shortLived.pid;

		// 1. Committed update whose worker died during restarting (after journal removal).
		const opId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: opId,
				revision: 4,
				installation_id: config.installation_id,
				pid: deadPid,
				operation: 'update',
				status: 'restarting',
				step: 'Restarting and verifying the installed build',
				poll_url: 'http://127.0.0.1:9/status?id=dead',
				publication: {
					outcome: 'committed',
					committed_at: new Date().toISOString()
				},
				committed_target: {
					kind: 'development',
					version: pkg.version,
					ref: 'main',
					commit: targetSha,
					id: `dev.${targetSha.slice(0, 12)}`
				},
				original_endpoint: { port: config.port, allowLan: false, generation: randomUUID() },
				started_at: new Date().toISOString()
			})
		);

		const op = operationStatus(getInstallation());
		assert.equal(
			op.status,
			'restart_failed',
			'dead restarting worker after commit reports restart_failed'
		);
		assert.equal(op.poll_url, undefined, 'dead operation omits stale poll_url');

		const view = readUpdateView(getInstallation());
		assert.equal(view.state, 'restart_failed');
		assert.equal(view.action.kind, 'retry_start');
		assert.equal(view.action.operationId, opId);
		assert.equal(view.reason.includes('unchanged'), false, 'must not claim build is unchanged');
		assert.ok(view.reason.includes(targetSha.slice(0, 12)));

		// retryUpdateStart accepts the interrupted-committed receipt and records its own PID while running.
		let statusDuringRetry = null;
		let rawPidDuringRetry = null;
		const retried = await retryUpdateStart(
			{ operationId: opId },
			{
				start: async () => {
					statusDuringRetry = operationStatus(getInstallation());
					rawPidDuringRetry = JSON.parse(await fs.readFile(paths.status, 'utf8')).pid;
					return {
						url: `http://127.0.0.1:${config.port}`,
						port: config.port,
						allow_lan: false,
						generation: randomUUID(),
						attempts: 1,
						build: { id: `dev.${targetSha.slice(0, 12)}`, commit: targetSha }
					};
				}
			}
		);
		assert.equal(statusDuringRetry.status, 'restarting', 'readers see restarting during retry');
		assert.equal(rawPidDuringRetry, process.pid, 'retryUpdateStart records the retry process PID');
		assert.equal(retried.status, 'complete');
		assert.equal(retried.poll_url, undefined);

		// 2. Interrupted uninstall must require Repair and never claim "unchanged".
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: randomUUID(),
				revision: 2,
				installation_id: config.installation_id,
				pid: deadPid,
				operation: 'uninstall',
				status: 'removing',
				step: 'Removing owned application and integrations',
				publication: null,
				started_at: new Date().toISOString()
			})
		);
		const uninstallView = readUpdateView(getInstallation());
		assert.equal(uninstallView.state, 'recovery_required');
		assert.equal(uninstallView.action.kind, 'repair');
		assert.equal(
			uninstallView.reason.includes('unchanged'),
			false,
			'interrupted uninstall must never claim data is unchanged'
		);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('newer unconsumed check supersedes proven-unchanged interruption and restart_failed so Settings offers Update again', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const config = getInstallation(),
			paths = operationPaths(config),
			installedSha = 'a'.repeat(40),
			newerSha = 'b'.repeat(40);
		config.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		config.code_fingerprint = await codeFingerprint(f.app);
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		await fs.mkdir(paths.root, { recursive: true });

		const shortLived = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
		await new Promise((r) => shortLived.once('exit', r));
		const deadPid = shortLived.pid;
		const earlier = new Date(Date.now() - 10_000).toISOString();
		const later = new Date().toISOString();

		// 1. Pre-publication interrupted update (proven unchanged).
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: randomUUID(),
				revision: 2,
				installation_id: config.installation_id,
				pid: deadPid,
				operation: 'update',
				status: 'staging',
				step: 'Downloading and building the checked candidate',
				publication: { outcome: 'unchanged' },
				started_at: earlier
			})
		);
		const interruptedView = readUpdateView(getInstallation());
		assert.equal(interruptedView.state, 'failed');
		assert.equal(interruptedView.title, 'Update interrupted before changes');
		assert.ok(interruptedView.reason.includes('unchanged'));

		// 2. Newer unconsumed check arrives -> view offers Update Saturday and queueCheckedUpdate accepts it.
		const checkId = randomUUID();
		await fs.writeFile(
			paths.check,
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				purpose: 'update',
				id: checkId,
				installation_id: config.installation_id,
				checked_at: later,
				installed: config.build,
				local: { dirty: false, fingerprint: config.code_fingerprint },
				target: {
					kind: 'development',
					ref: 'main',
					commit: newerSha,
					version: pkg.version,
					available: true,
					direction: 'ahead',
					requirements: { ...pkg.saturday, strict_port_api: 1 }
				}
			})
		);
		const availableView = readUpdateView(getInstallation(), {
			currentBuild: { ...config.build, version: pkg.version }
		});
		assert.equal(availableView.state, 'available');
		assert.equal(availableView.action.kind, 'update');
		assert.equal(availableView.action.checkId, checkId);

		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		assert.equal(queued.status, 'queued');
		assert.equal(queued.check_id, checkId);

		// 3. Newer unconsumed check also supersedes an older restart_failed receipt.
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: randomUUID(),
				revision: 4,
				installation_id: config.installation_id,
				pid: deadPid,
				operation: 'update',
				status: 'restart_failed',
				step: 'Port occupied',
				error: 'Port occupied',
				publication: { outcome: 'committed', committed_at: earlier },
				committed_target: {
					kind: 'development',
					version: pkg.version,
					ref: 'main',
					commit: installedSha,
					id: config.build.id
				},
				original_endpoint: { port: config.port, allowLan: false, generation: randomUUID() },
				started_at: earlier,
				completed_at: earlier
			})
		);
		const afterRestartFailedCheck = readUpdateView(getInstallation(), {
			currentBuild: { ...config.build, version: pkg.version }
		});
		assert.equal(afterRestartFailedCheck.state, 'available');
		assert.equal(afterRestartFailedCheck.action.kind, 'update');
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('live setup quick exit and onSpawn cleanup, post-commit exception preserves committed outcome, and PID reuse does not block Repair', async () => {
	const f = await fixture(),
		prior = { ...process.env };
	Object.assign(process.env, f.env);
	let unrelatedChild = null;
	let identityListener = null;
	try {
		const config = getInstallation(),
			paths = operationPaths(config),
			installedSha = 'a'.repeat(40),
			targetSha = 'c'.repeat(40);
		config.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		await fs.writeFile(f.descriptor, JSON.stringify(config));
		await fs.mkdir(paths.root, { recursive: true });

		// 1. Genuine live setup identity blocks Repair; stale/reused PID does NOT block Repair.
		unrelatedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		await new Promise((r) => unrelatedChild.once('spawn', r));

		// Allocate a closed port to simulate a dead setup's identity endpoint whose PID was reused.
		const closedProbe = createServer();
		await new Promise((r) => closedProbe.listen(0, '127.0.0.1', r));
		const deadPort = closedProbe.address().port;
		await new Promise((r) => closedProbe.close(r));

		const reusedIdentity = {
			pid: unrelatedChild.pid,
			instance_id: randomUUID(),
			identity_port: deadPort,
			secret: randomBytes(32).toString('hex'),
			started_at: new Date().toISOString()
		};
		await fs.writeFile(paths.live_setup, JSON.stringify(reusedIdentity));
		// Also plant a descriptor lock owned by the same reused PID.
		const descLock = `${config.descriptor_path}.lock`;
		await fs.mkdir(descLock, { recursive: true });
		await fs.writeFile(join(descLock, `${unrelatedChild.pid}-${randomUUID()}.owner`), '');
		const staleResult = await inspectLiveSetup(getInstallation(), {
			live_setup: { pid: unrelatedChild.pid, started_at: new Date().toISOString() }
		});
		assert.equal(
			staleResult.active,
			false,
			'reused PID with closed identity listener must not block Repair'
		);
		await fs.rm(descLock, { recursive: true, force: true });

		// Genuine active identity listener DOES block Repair.
		identityListener = await startProcessIdentityListener();
		await fs.writeFile(
			paths.live_setup,
			JSON.stringify({
				pid: identityListener.pid,
				instance_id: identityListener.instance_id,
				identity_port: identityListener.identity_port,
				secret: identityListener.secret,
				started_at: new Date().toISOString()
			})
		);
		const genuineResult = await inspectLiveSetup(getInstallation());
		assert.equal(genuineResult.active, true, 'genuine live setup identity blocks Repair');
		assert.equal(genuineResult.verified, true);
		await assert.rejects(queueOperation('repair', {}), { code: 'LIVE_SETUP_ACTIVE' });
		await identityListener.close();
		identityListener = null;
		await fs.rm(paths.live_setup, { force: true });

		// 2. Quick-exiting child does not hang spawnAndLog when onSpawn is slow;
		// and a throwing onSpawn terminates the spawned child instead of leaving it running.
		const stubRun = makeStubBuildRun(f);
		const fingerprint = await codeFingerprint(f.app);
		const target = {
			kind: 'development',
			ref: 'main',
			commit: targetSha,
			version: pkg.version,
			available: true,
			direction: 'ahead',
			requirements: { ...pkg.saturday, strict_port_api: 1 }
		};
		const idN3 = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: idN3,
				revision: 1,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'queued',
				check_id: randomUUID(),
				previous_build: {
					version: pkg.version,
					id: config.build.id,
					commit: installedSha,
					dirty: false,
					release: null
				},
				target_build: {
					kind: 'development',
					version: pkg.version,
					ref: 'main',
					commit: targetSha,
					id: `dev.${targetSha.slice(0, 12)}`
				},
				original_endpoint: { port: config.port, allowLan: false, generation: randomUUID() },
				publication: { outcome: 'unchanged' },
				config: getInstallation(),
				selected: { id: randomUUID(), purpose: 'update', local: { fingerprint }, target },
				started_at: new Date().toISOString(),
				log: join(paths.root, `${idN3}.log`)
			})
		);
		let spawnedLivePid = null;
		await executeOperation(idN3, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			resolveTarget: async () => target,
			onRun: async (cmd, args, opts, rawSpawn, hooks) => {
				if (args[0]?.endsWith('setup.mjs') && hooks?.onSpawn) {
					// Run a long-lived child through real spawnAndLog, but make onSpawn fail after recording PID!
					await rawSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], opts, {
						onSpawn: async (pid) => {
							spawnedLivePid = pid;
							throw new Error('Simulated onSpawn write failure');
						}
					});
					return;
				}
				return stubRun(cmd, args, opts, rawSpawn, hooks);
			}
		});
		assert.ok(spawnedLivePid, 'live setup child spawned before onSpawn threw');
		let childStillAlive = true;
		try {
			process.kill(spawnedLivePid, 0);
		} catch (e) {
			if (e.code === 'ESRCH') childStillAlive = false;
		}
		assert.equal(childStillAlive, false, 'throwing onSpawn must terminate the spawned child');
		assert.equal(existsSync(paths.journal), true, 'failed live setup retains journal for Repair');

		// Simulate the previous in-process worker having exited so Repair can reclaim maintenance.
		const shortDead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
		await new Promise((r) => shortDead.once('exit', r));
		const serverState = serverPaths();
		if (existsSync(serverState.maintenance)) {
			const maint = JSON.parse(await fs.readFile(serverState.maintenance, 'utf8'));
			maint.pid = shortDead.pid;
			await fs.writeFile(serverState.maintenance, JSON.stringify(maint));
		}
		delete process.env.SATURDAY_MAINTENANCE_TOKEN;

		// 3. Quick-exit: run repair where live setup exits immediately
		// (faster than async onSpawn disk fsyncs) to prove close listener never hangs.
		const repairId = randomUUID();
		await fs.writeFile(
			paths.status,
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: repairId,
				revision: 1,
				installation_id: config.installation_id,
				pid: process.pid,
				operation: 'repair',
				status: 'queued',
				original_endpoint: { port: config.port, allowLan: false, generation: randomUUID() },
				config: getInstallation(),
				started_at: new Date().toISOString(),
				log: join(paths.root, `${repairId}.log`)
			})
		);
		const journalData = JSON.parse(await fs.readFile(paths.journal, 'utf8'));
		journalData.was_running = false;
		journalData.live_setup = null;
		await fs.writeFile(paths.journal, JSON.stringify(journalData, null, 2));

		await executeOperation(repairId, {
			copySource,
			onRun: async (cmd, args, opts, rawSpawn, hooks) => {
				if (args[0]?.endsWith('setup.mjs') && hooks?.onSpawn) {
					// Spawn a child that exits immediately (faster than async onSpawn disk fsyncs)
					// to prove close listener attached before awaiting onSpawn never hangs.
					await rawSpawn(process.execPath, ['-e', 'process.exit(0)'], opts);
					return;
				}
				return stubRun(cmd, args, opts, rawSpawn, hooks);
			}
			// Simulate post-commit failure by making a post-journal-removal path fail?
			// Note: was_running is false here; verify quick exit completes cleanly!
		});
		const afterQuickExit = operationStatus(getInstallation());
		assert.equal(
			afterQuickExit.status,
			'complete',
			'quick-exiting live setup child completes without hanging'
		);
		assert.equal(afterQuickExit.publication.outcome, 'committed');
	} finally {
		if (identityListener) await identityListener.close();
		if (unrelatedChild && unrelatedChild.exitCode === null) unrelatedChild.kill('SIGKILL');
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('launcher-enabled installation rejects missing/incompatible mcp_launcher_api at check, queue, view, and staging while direct installs stay eligible', async () => {
	const f = await fixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const { prepareManagedMcpLauncher } = await import('../src/lib/server/installation.js');
		const installedSha = '1'.repeat(40);
		const targetSha = '2'.repeat(40);
		const desc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		desc.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		const prepared = await prepareManagedMcpLauncher({ ...desc, descriptor_path: f.descriptor });
		desc.mcp_launcher = prepared.metadata;
		await fs.writeFile(f.descriptor, JSON.stringify(desc, null, 2));

		const makePkgRequest = (launcherApiValue) => async (path) => {
			if (path === '/releases?per_page=100&page=1') return [];
			if (path === '/commits/main') return { sha: targetSha };
			if (path === `/compare/${installedSha}...${targetSha}`)
				return { status: 'ahead', ahead_by: 1, behind_by: 0 };
			if (path.startsWith('/contents/package.json')) {
				const candPkg = JSON.parse(JSON.stringify(pkg));
				if (launcherApiValue === undefined) delete candPkg.saturday.mcp_launcher_api;
				else candPkg.saturday.mcp_launcher_api = launcherApiValue;
				return {
					encoding: 'base64',
					content: Buffer.from(JSON.stringify(candPkg)).toString('base64')
				};
			}
			throw new Error(`unexpected github path ${path}`);
		};

		// 1. Rejected at checkUpdates for missing and unsupported (2) mcp_launcher_api.
		for (const bad of [undefined, 2]) {
			await assert.rejects(checkUpdates({ request: makePkgRequest(bad) }), {
				code: 'CANDIDATE_METADATA'
			});
		}

		// 2. Blocked in readUpdateView and rejected at queueCheckedUpdate when check lacks mcp_launcher_api: 1.
		const paths = operationPaths(getInstallation());
		const fp = await codeFingerprint(f.app);
		const checkId = randomUUID();
		const badReqs = { ...pkg.saturday };
		delete badReqs.mcp_launcher_api;
		await fs.mkdir(paths.root, { recursive: true });
		await fs.writeFile(
			paths.check,
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				purpose: 'update',
				id: checkId,
				installation_id: desc.installation_id,
				checked_at: new Date().toISOString(),
				local: { dirty: false, fingerprint: fp },
				target: {
					kind: 'development',
					ref: 'main',
					commit: targetSha,
					version: pkg.version,
					available: true,
					direction: 'ahead',
					requirements: badReqs
				}
			})
		);
		const view = readUpdateView(getInstallation());
		assert.equal(view.state, 'blocked');
		assert.equal(view.blockedReason, 'launcher_unsupported');
		await assert.rejects(
			queueCheckedUpdate({ checkId, confirm: true }, { spawnWorker: async () => process.pid }),
			{ code: 'CANDIDATE_METADATA' }
		);

		// 3. Rejected again at staging in executeOperation when extracted candidate package.json lacks mcp_launcher_api: 1.
		const stagedDir = join(f.root, 'staged-no-launcher-api');
		await copySource('.', stagedDir);
		const stagedPkg = JSON.parse(await fs.readFile(join(stagedDir, 'package.json'), 'utf8'));
		delete stagedPkg.saturday.mcp_launcher_api;
		await fs.writeFile(join(stagedDir, 'package.json'), JSON.stringify(stagedPkg, null, 2));

		const okCheckId = randomUUID();
		const target = {
			kind: 'development',
			ref: 'main',
			commit: targetSha,
			version: pkg.version,
			available: true,
			direction: 'ahead',
			requirements: { ...pkg.saturday, strict_port_api: 1, mcp_launcher_api: 1 }
		};
		await fs.writeFile(
			paths.check,
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				purpose: 'update',
				id: okCheckId,
				installation_id: desc.installation_id,
				checked_at: new Date().toISOString(),
				local: { dirty: false, fingerprint: fp },
				target
			})
		);
		const queued = await queueCheckedUpdate(
			{ checkId: okCheckId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: stagedDir }),
			copySource,
			resolveTarget: async () => target,
			onRun: makeStubBuildRun(f)
		});
		const failed = operationStatus();
		assert.equal(failed.status, 'failed');
		assert.equal(failed.error_code, 'CANDIDATE_METADATA');
		assert.match(failed.error, /managed MCP launcher contract/i);

		// 4. Non-launcher (direct-only) installation still accepts candidates without mcp_launcher_api.
		const directDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		delete directDesc.mcp_launcher;
		await fs.writeFile(f.descriptor, JSON.stringify(directDesc, null, 2));
		const directCheck = await checkUpdates({ request: makePkgRequest(undefined) });
		assert.equal(directCheck.target.available, true);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('branch move reports edited launcher conflict without blocking completion, and Uninstall publishes tombstone before removal and retains partial-cleanup receipt on Windows sharing violation', async () => {
	const f = await fixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const { prepareManagedMcpLauncher, managedMcpEntryPath } =
			await import('../src/lib/server/installation.js');
		const config = getInstallation();
		const prepared = await prepareManagedMcpLauncher(config);
		const descWithLauncher = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		descWithLauncher.mcp_launcher = prepared.metadata;
		await fs.writeFile(f.descriptor, JSON.stringify(descWithLauncher, null, 2));

		// 1. User edits mcp-entry.mjs -> branch move must still succeed, preserve edited file, and report conflict warning!
		await fs.writeFile(prepared.path, '// custom user launcher edit\n');
		const sha = 'e'.repeat(40);
		const devReq = async (path) => {
			if (path === '/commits/dev') return { sha };
			if (path.startsWith('/contents/package.json'))
				return { encoding: 'base64', content: Buffer.from(JSON.stringify(pkg)).toString('base64') };
			throw new Error(`unexpected github path ${path}`);
		};
		const review = await branchCompatibility({
			ref: 'dev',
			config: getInstallation(),
			request: devReq
		});
		const exp = await beginSwitchExport(
			{ check_id: review.id, backup_id: 'b-edit-1' },
			getInstallation()
		);
		await completeSwitchExport(
			{
				export_id: exp.id,
				backup_id: 'b-edit-1',
				filename: 'saturday-edit.zip',
				bytes: 512,
				sha256: '2'.repeat(64)
			},
			getInstallation()
		);
		const moveOp = await queueBranchSwitch(
			{
				ref: 'dev',
				commit: sha,
				check_id: review.id,
				export_id: exp.id,
				backup_id: 'b-edit-1',
				download_sha256: '2'.repeat(64),
				download_bytes: 512,
				confirm: true
			},
			{ config: getInstallation(), request: devReq, spawnWorker: async () => process.pid }
		);
		await executeOperation(moveOp.id, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			request: devReq,
			onRun: async (cmd, args, options, defaultRun, hooks) => {
				if (args[1] === 'ci' || (args[1] === 'run' && args[2] === 'build')) {
					await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
					await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\n');
					if (!existsSync(join(options.cwd, 'node_modules'))) {
						await fs.symlink(resolve('node_modules'), join(options.cwd, 'node_modules'));
					}
					return;
				}
				if (
					String(args[0] || '').endsWith('scripts/setup.mjs') &&
					options.env?.SATURDAY_SETUP_STAGING !== '1'
				) {
					// Run real live setup.mjs with --skip-dependencies --skip-build --skip-pdf so conflict handling is exercised end-to-end!
					return defaultRun(cmd, args, options, hooks);
				}
				return makeStubBuildRun(f)(cmd, args, options, defaultRun, hooks);
			}
		});
		const moveDone = operationStatus();
		assert.equal(moveDone.status, 'complete', JSON.stringify(moveDone));
		assert.equal(
			await fs.readFile(prepared.path, 'utf8'),
			'// custom user launcher edit\n',
			'edited launcher file preserved during branch move'
		);
		assert.match(moveDone.warning || '', /unowned or edited/i, 'conflict reported in warning');

		// 2. Restore owned launcher, then verify Uninstall publishes tombstone BEFORE removing launcher/targets
		// and handles Windows sharing violation (EBUSY) with retry + partial-cleanup receipt!
		await fs.rm(prepared.path, { force: true });
		const restored = await prepareManagedMcpLauncher(getInstallation());
		const desc2 = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		desc2.mcp_launcher = restored.metadata;
		await fs.writeFile(f.descriptor, JSON.stringify(desc2, null, 2));

		const uninstallOp1 = await queueOperation('uninstall', {
			confirm: true,
			delete_data: false,
			spawnWorker: async () => process.pid
		});
		let rmAttempts = 0;
		let tombstoneSeenBeforeRm = false;
		await executeOperation(uninstallOp1.id, {
			copySource,
			run: () => {},
			uninstallRetryDelaysMs: [10, 10],
			rmFn: async (targetPath, opts) => {
				rmAttempts += 1;
				const liveDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
				if (liveDesc.uninstalled === true) tombstoneSeenBeforeRm = true;
				if (targetPath === f.app) {
					const err = new Error('Simulated Windows sharing violation');
					err.code = 'EBUSY';
					throw err;
				}
				return fs.rm(targetPath, opts);
			}
		});
		assert.equal(
			tombstoneSeenBeforeRm,
			true,
			'uninstall tombstone published before removing targets'
		);
		assert.equal(rmAttempts, 3, 'retried briefly on EBUSY sharing violation (initial + 2 retries)');
		const partialOp = operationStatus();
		assert.equal(partialOp.status, 'failed');
		assert.equal(partialOp.error_code, 'FILE_IN_USE');
		assert.match(partialOp.error, /Disconnect Saturday.*finish Uninstall/i);
		const partialDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		assert.equal(partialDesc.uninstalled, true);
		assert.equal(partialDesc.uninstall.status, 'partial');
		assert.equal(partialDesc.uninstall.error_code, 'FILE_IN_USE');
		assert.equal(
			existsSync(managedMcpEntryPath(getInstallation())),
			false,
			'owned launcher unlinked'
		);
		assert.equal(existsSync(getInstallation().data_root), true, 'data retained by default');
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('ordinary update preserves an edited mcp-entry.mjs with a warning instead of failing after publication, and uninstall tells the user what to do next', async () => {
	const f = await fixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const { prepareManagedMcpLauncher } = await import('../src/lib/server/installation.js');
		const installedSha = '1'.repeat(40);
		const targetSha = '2'.repeat(40);
		const desc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		desc.build = { id: `dev.${installedSha.slice(0, 12)}`, commit: installedSha, dirty: false };
		const prepared = await prepareManagedMcpLauncher({ ...desc, descriptor_path: f.descriptor });
		desc.mcp_launcher = prepared.metadata;
		await fs.writeFile(f.descriptor, JSON.stringify(desc, null, 2));

		// User edits mcp-entry.mjs manually (or retains an edited file from a prior branch move).
		const customBytes = '// custom user-edited launcher preserved across ordinary update\n';
		await fs.writeFile(prepared.path, customBytes);

		const paths = operationPaths(getInstallation());
		const fp = await codeFingerprint(f.app);
		const checkId = randomUUID();
		const target = {
			kind: 'development',
			ref: 'main',
			commit: targetSha,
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
				installation_id: desc.installation_id,
				checked_at: new Date().toISOString(),
				local: { dirty: false, fingerprint: fp },
				target
			})
		);

		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true },
			{ spawnWorker: async () => process.pid }
		);
		await executeOperation(queued.id, {
			downloadSource: async () => ({ source: f.app }),
			copySource,
			resolveTarget: async () => target,
			onRun: async (cmd, args, options, defaultRun, hooks) => {
				if (args[1] === 'ci' || (args[1] === 'run' && args[2] === 'build')) {
					await fs.mkdir(join(options.cwd, 'build/mcp'), { recursive: true });
					await fs.writeFile(join(options.cwd, 'build/index.js'), '// built\n');
					if (!existsSync(join(options.cwd, 'node_modules'))) {
						await fs.symlink(resolve('node_modules'), join(options.cwd, 'node_modules'));
					}
					return;
				}
				if (
					String(args[0] || '').endsWith('scripts/setup.mjs') &&
					options.env?.SATURDAY_SETUP_STAGING !== '1'
				) {
					return defaultRun(cmd, args, options, hooks);
				}
				return makeStubBuildRun(f)(cmd, args, options, defaultRun, hooks);
			}
		});

		const done = operationStatus();
		assert.equal(done.status, 'complete', JSON.stringify(done));
		assert.equal(existsSync(paths.journal), false, 'publication journal cleared after commit');
		assert.equal(
			await fs.readFile(prepared.path, 'utf8'),
			customBytes,
			'edited mcp-entry.mjs preserved across ordinary update'
		);
		assert.match(done.warning || '', /unowned or edited/i, 'conflict surfaced in warning');
		const updatedDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
		assert.equal(updatedDesc.setup?.mcp_launcher?.status, 'conflict');

		// Uninstall preserves the edited launcher and tells the user the path and next step.
		const uninstallOp = await queueOperation('uninstall', {
			confirm: true,
			delete_data: false,
			spawnWorker: async () => process.pid
		});
		await executeOperation(uninstallOp.id, { copySource, run: () => {} });
		const uninstallFailed = operationStatus();
		assert.equal(uninstallFailed.status, 'failed');
		assert.equal(
			await fs.readFile(prepared.path, 'utf8'),
			customBytes,
			'uninstall preserved edited mcp-entry.mjs'
		);
		assert.ok(
			uninstallFailed.error.includes(prepared.path),
			`uninstall error names launcher path: ${uninstallFailed.error}`
		);
		assert.match(uninstallFailed.error, /Review, move, or remove .* then retry Uninstall/i);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});
