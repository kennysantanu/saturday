import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
	buildChildEnvironment,
	evaluateHandoffState,
	isCapabilitySuperset,
	LAUNCHER_CONTRACT_VERSION,
	MAINTENANCE_ERROR_CODE,
	OUTCOME_UNKNOWN_ERROR_CODE,
	startPersistentLauncher
} from '../scripts/mcp-entry.mjs';
import {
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
import { operationPaths } from '../src/lib/server/installation/shared.js';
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

async function makeManagedFixture({ build = null } = {}) {
	const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'saturday-launcher-unit-')));
	const app = join(root, 'app');
	const data = join(root, 'data');
	const descriptor = join(root, 'installation.json');
	await fs.mkdir(join(app, 'build/mcp'), { recursive: true });
	await fs.mkdir(join(app, 'scripts'), { recursive: true });
	await fs.copyFile('package.json', join(app, 'package.json'));
	await fs.copyFile('scripts/mcp-entry.mjs', join(app, 'scripts/mcp-entry.mjs'));
	if (existsSync('build/mcp/index.js')) {
		await fs.copyFile('build/mcp/index.js', join(app, 'build/mcp/index.js'));
	}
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
		const prepared = await prepareManagedMcpLauncher({ ...config, descriptor_path: descriptor });
		config.mcp_launcher = prepared.metadata;
		await atomicJson(descriptor, config);
		return {
			root,
			app,
			data,
			descriptor,
			entryPath: prepared.path,
			config: { ...config, descriptor_path: descriptor },
			env
		};
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
	}
}

async function stopChild(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill('SIGKILL');
	await new Promise((r) => child.once('exit', r));
}

test('buildChildEnvironment strips hostile overrides and preserves host network, CA, and npm settings across platforms', () => {
	const config = {
		code_root: '/inst/app',
		database: '/inst/data/saturday.db',
		files: '/inst/data/files',
		extension_state: '/inst/data/extensions',
		extension_code: '/inst/extensions',
		pdf_cache: '/inst/runtime/chrome'
	};
	const hostile = {
		PATH: '/usr/bin:/bin',
		HOME: '/Users/alice',
		TMPDIR: '/tmp',
		HTTP_PROXY: 'http://proxy.local:8080',
		HTTPS_PROXY: 'http://proxy.local:8443',
		NO_PROXY: '127.0.0.1,localhost',
		NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
		SSL_CERT_FILE: '/etc/ssl/cert.pem',
		npm_config_cafile: '/etc/ssl/npm-ca.pem',
		npm_config_proxy: 'http://proxy.local:8080',
		NODE_OPTIONS: '--require=/tmp/evil.cjs',
		NODE_PATH: '/tmp/evil-modules',
		LD_PRELOAD: '/tmp/evil.so',
		DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
		SATURDAY_MAINTENANCE_TOKEN: 'secret-token',
		SATURDAY_SERVER_TOKEN: 'server-secret',
		SATURDAY_DB_PATH: '/tmp/other.db',
		SATURDAY_SETUP_STAGING: '1',
		SATURDAY_MCP_STARTUP_TIMEOUT_MS: '100',
		SATURDAY_TEST_LEAK: 'should-be-stripped'
	};

	const posixEnv = buildChildEnvironment(config, '/inst/installation.json', hostile, 'darwin');
	assert.equal(posixEnv.PATH, hostile.PATH);
	assert.equal(posixEnv.HOME, hostile.HOME);
	assert.equal(posixEnv.HTTP_PROXY, hostile.HTTP_PROXY);
	assert.equal(posixEnv.HTTPS_PROXY, hostile.HTTPS_PROXY);
	assert.equal(posixEnv.NO_PROXY, hostile.NO_PROXY);
	assert.equal(posixEnv.NODE_EXTRA_CA_CERTS, hostile.NODE_EXTRA_CA_CERTS);
	assert.equal(posixEnv.SSL_CERT_FILE, hostile.SSL_CERT_FILE);
	assert.equal(posixEnv.npm_config_cafile, hostile.npm_config_cafile);
	assert.equal(posixEnv.npm_config_proxy, hostile.npm_config_proxy);
	assert.equal(posixEnv.NODE_OPTIONS, undefined);
	assert.equal(posixEnv.NODE_PATH, undefined);
	assert.equal(posixEnv.LD_PRELOAD, undefined);
	assert.equal(posixEnv.DYLD_INSERT_LIBRARIES, undefined);
	assert.equal(posixEnv.SATURDAY_MAINTENANCE_TOKEN, undefined);
	assert.equal(posixEnv.SATURDAY_SERVER_TOKEN, undefined);
	assert.equal(posixEnv.SATURDAY_SETUP_STAGING, undefined);
	assert.equal(posixEnv.SATURDAY_MCP_STARTUP_TIMEOUT_MS, undefined);
	assert.equal(posixEnv.SATURDAY_TEST_LEAK, undefined);
	assert.equal(posixEnv.SATURDAY_INSTALLATION_PATH, '/inst/installation.json');
	assert.equal(posixEnv.SATURDAY_PROJECT_ROOT, config.code_root);
	assert.equal(posixEnv.SATURDAY_DB_PATH, config.database);
	assert.equal(posixEnv.PUPPETEER_CACHE_DIR, config.pdf_cache);

	// Windows mixed-case stripping and deduplication.
	const winHostile = {
		Path: 'C:\\Windows\\System32',
		UserProfile: 'C:\\Users\\Alice',
		node_options: '--import=evil.mjs',
		Node_Path: 'C:\\evil',
		Node_Extra_Ca_Certs: 'C:\\corp\\ca.pem',
		Saturday_Db_Path: 'C:\\other\\saturday.db',
		saturday_maintenance_token: 'leaked',
		puppeteer_cache_dir: 'C:\\old-cache',
		AppInit_DLLs: 'evil.dll'
	};
	const winEnv = buildChildEnvironment(config, 'C:\\Inst\\installation.json', winHostile, 'win32');
	assert.equal(winEnv.Path, 'C:\\Windows\\System32');
	assert.equal(winEnv.Node_Extra_Ca_Certs, 'C:\\corp\\ca.pem');
	assert.equal(winEnv.node_options, undefined);
	assert.equal(winEnv.Node_Path, undefined);
	assert.equal(winEnv.Saturday_Db_Path, undefined);
	assert.equal(winEnv.saturday_maintenance_token, undefined);
	assert.equal(winEnv.AppInit_DLLs, undefined);
	assert.equal(winEnv.puppeteer_cache_dir, undefined);
	assert.equal(winEnv.PUPPETEER_CACHE_DIR, config.pdf_cache);
	assert.equal(winEnv.SATURDAY_DB_PATH, config.database);
});

test('isCapabilitySuperset accepts identical and additive capabilities and rejects downgrades', () => {
	assert.equal(
		isCapabilitySuperset({ tools: { listChanged: true } }, { tools: { listChanged: true } }),
		true
	);
	assert.equal(
		isCapabilitySuperset(
			{ tools: { listChanged: true } },
			{ tools: { listChanged: true }, logging: {}, experimental: { extra: true } }
		),
		true
	);
	assert.equal(
		isCapabilitySuperset({ tools: { listChanged: false } }, { tools: { listChanged: true } }),
		true
	);
	assert.equal(
		isCapabilitySuperset({ tools: { listChanged: true } }, { tools: { listChanged: false } }),
		false
	);
	assert.equal(isCapabilitySuperset({ tools: { listChanged: true } }, { tools: {} }), false);
	assert.equal(isCapabilitySuperset({ tools: {} }, {}), false);
});

test('evaluateHandoffState derives committed, unchanged, pending live, dead-controller backup, superseding live update, and Host Repair states', async () => {
	const f = await makeManagedFixture();
	try {
		const opState = join(f.root, 'installation.state');
		await fs.mkdir(opState, { recursive: true, mode: 0o700 });
		const opPath = join(opState, 'operation.json');
		const journalPath = join(opState, 'publication.json');
		const maintPath = join(f.data, 'server.state', 'maintenance.json');
		const opId = randomUUID();
		const retiredContext = {
			operationId: opId,
			fenceToken: 'f'.repeat(64),
			controllerPid: 999999991,
			previousBuild: f.config.build,
			retiredAt: Date.now()
		};

		// 1. Committed with restart_failed (web still down) -> ready immediately!
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: opId,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'restart_failed',
			publication: { outcome: 'committed', target: f.config.build },
			committed_target: f.config.build,
			launcher_handoff: { version: 1, state: 'committed', fence_token: retiredContext.fenceToken }
		});
		const committedRes = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(committedRes.status, 'ready');
		assert.equal(committedRes.reason, 'committed');

		// 2. Live controller pending (fence already cleared before outcome write) -> keep waiting!
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: opId,
			pid: process.pid,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'backing_up',
			previous_build: f.config.build,
			publication: { outcome: 'unchanged' },
			launcher_handoff: { version: 1, state: 'pending', fence_token: retiredContext.fenceToken }
		});
		const livePending = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: (pid) => pid === process.pid
		});
		assert.equal(livePending.status, 'wait');
		assert.equal(livePending.controllerAlive, true);

		// 3. Dead controller with pending receipt, no journals, clear/nonpersistent fence, matching prior build -> dead_controller_unchanged!
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: opId,
			pid: 999999991,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'backing_up',
			previous_build: f.config.build,
			publication: { outcome: 'unchanged' },
			launcher_handoff: { version: 1, state: 'pending', fence_token: retiredContext.fenceToken }
		});
		const deadBackup = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(deadBackup.status, 'ready');
		assert.equal(deadBackup.reason, 'dead_controller_unchanged');

		// 4. Dead controller with prepared journal present -> Host Repair!
		await atomicJson(journalPath, { format: 'saturday.update-publication', phase: 'prepared' });
		const deadJournal = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(deadJournal.status, 'terminal');
		assert.equal(deadJournal.hostRepair, true);
		await fs.rm(journalPath);

		// 5. Dead persistent maintenance -> Host Repair!
		await atomicJson(maintPath, {
			pid: 999999991,
			token: 'a'.repeat(64),
			persistent: true,
			installation_id: f.config.installation_id
		});
		const deadPersistent = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(deadPersistent.status, 'terminal');
		assert.equal(deadPersistent.hostRepair, true);
		await fs.rm(maintPath);

		// 6. Superseding receipt owned by a healthy live update -> keep waiting, NOT Host Repair!
		const supersedingId = randomUUID();
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: supersedingId,
			pid: process.pid,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'staging',
			previous_build: f.config.build,
			publication: { outcome: 'unchanged' }
		});
		const supersedingLive = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: (pid) => pid === process.pid
		});
		assert.equal(supersedingLive.status, 'wait');
		assert.equal(supersedingLive.reason, 'superseding_live_update');
		assert.equal(supersedingLive.supersedingOperation.operationId, supersedingId);

		// 6b. Superseding newly queued ordinary update before pid is written -> wait, NOT Host Repair!
		const queuedGapId = randomUUID();
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: queuedGapId,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'queued',
			started_at: new Date().toISOString(),
			previous_build: f.config.build,
			publication: { outcome: 'unchanged' }
		});
		const supersedingQueued = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(supersedingQueued.status, 'wait');
		assert.equal(supersedingQueued.reason, 'superseding_queued_update');
		assert.equal(supersedingQueued.controllerAlive, true);

		// 6c. Superseding ordinary update that failed while leaving the matching build unchanged -> ready, NOT Host Repair!
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: randomUUID(),
			pid: 999999993,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'failed',
			error: 'network check failed before publish',
			previous_build: f.config.build,
			publication: { outcome: 'unchanged', verified_unchanged: true }
		});
		const supersedingFailedUnchanged = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(supersedingFailedUnchanged.status, 'ready');
		assert.equal(supersedingFailedUnchanged.reason, 'superseding_unchanged');

		// 7. Superseding non-update / dead failed receipt -> Host Repair!
		await atomicJson(opPath, {
			format: 'saturday.operation',
			version: 1,
			id: randomUUID(),
			pid: 999999992,
			installation_id: f.config.installation_id,
			operation: 'repair',
			status: 'failed',
			error: 'boom'
		});
		const supersedingBad = evaluateHandoffState({
			descriptorPath: f.descriptor,
			expectedId: f.config.installation_id,
			retiredContext,
			probeAlive: () => false
		});
		assert.equal(supersedingBad.status, 'terminal');
		assert.equal(supersedingBad.hostRepair, true);
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('framing handles split multi-byte UTF-8 chunks, CRLF, string vs numeric IDs, server/discover legacy fallback, and frame size limits', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let client = null;
	try {
		client = await connectMcp({
			entry: f.entryPath,
			env: process.env,
			skipInitialize: true
		});

		// 1. Initial server/discover probe forwarded to real child -> SDK returns method-not-found,
		// letting client fall back to legacy initialize on the exact same pipes!
		const discoverRes = await client.requestRaw('server/discover', {}, { id: 'disc-1' });
		assert.ok(discoverRes.error, 'SDK 2.4.0 returns method-not-found for server/discover');
		assert.equal(discoverRes.id, 'disc-1');

		// 2. Fragmented CRLF + multi-byte Unicode (é, 🚀, 日本語) initialize frame split across tiny chunks.
		const initFrame =
			JSON.stringify({
				jsonrpc: '2.0',
				id: 'init-ü-🚀',
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'café-日本語-🚀', version: '1.0' }
				}
			}) + '\r\n';
		const rawBytes = Buffer.from(initFrame, 'utf8');
		const initReplyPromise = new Promise((res, rej) => {
			const timer = setTimeout(() => rej(new Error('init timeout')), 10000);
			const onData = (chunk) => {
				const text = chunk.toString('utf8');
				for (const line of text.split('\n')) {
					if (!line.trim()) continue;
					const parsed = JSON.parse(line);
					if (parsed.id === 'init-ü-🚀') {
						clearTimeout(timer);
						client.child.stdout.off('data', onData);
						res(parsed);
					}
				}
			};
			client.child.stdout.on('data', onData);
		});
		// Split right through multi-byte UTF-8 sequences!
		for (let i = 0; i < rawBytes.length; i += 3) {
			client.sendRaw(rawBytes.subarray(i, i + 3));
			await pause(1);
		}
		const initReply = await initReplyPromise;
		assert.equal(initReply.result.protocolVersion, '2025-06-18');
		assert.equal(initReply.result.serverInfo.name, 'saturday');
		client.sendRaw(
			JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\r\n'
		);

		// 3. String ID "1" and numeric ID 1 are tracked independently without colliding.
		const [resNum, resStr] = await Promise.all([
			client.requestRaw('tools/call', { name: 'get_saturday_info', arguments: {} }, { id: 1 }),
			client.requestRaw('tools/call', { name: 'get_saturday_info', arguments: {} }, { id: '1' })
		]);
		assert.equal(resNum.id, 1);
		assert.equal(resStr.id, '1');
		assert.equal(
			JSON.parse(resNum.result.content[0].text).installation_id,
			f.config.installation_id
		);
		assert.equal(
			JSON.parse(resStr.result.content[0].text).installation_id,
			f.config.installation_id
		);

		await client.close();
		client = null;

		// 4. Oversized client input frame terminates cleanly with diagnostic.
		const overClient = spawn(process.execPath, [f.entryPath], {
			env: { ...process.env, SATURDAY_MCP_CLIENT_MAX_FRAME_BYTES: '2048' },
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let overClientErr = '';
		overClient.stderr.on('data', (c) => (overClientErr += c));
		overClient.stdin.write(
			'{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"' + 'x'.repeat(4096) + '"}}\n'
		);
		const overClientCode = await new Promise((res) => overClient.once('exit', res));
		assert.equal(overClientCode, 1);
		assert.match(overClientErr, /exceeded maximum managed frame size/i);

		// 5. Oversized child output frame terminates cleanly with diagnostic.
		const overChild = spawn(process.execPath, [f.entryPath], {
			env: { ...process.env, SATURDAY_MCP_CHILD_MAX_FRAME_BYTES: '256' },
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let overChildErr = '';
		overChild.stderr.on('data', (c) => (overChildErr += c));
		overChild.stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'test', version: '1' }
				}
			}) + '\n'
		);
		const overChildCode = await new Promise((res) => overChild.once('exit', res));
		assert.equal(overChildCode, 1);
		assert.match(overChildErr, /child output frame exceeded limit/i);
	} finally {
		await client?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('acknowledged stdin cutoff handles calls at every phase, early IPC ack before final stdin bytes, malformed/schema-invalid frames, canceled handlers, missing ack timeout, and controller death after notice', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		// Part A: Direct unit test of startMcpServer with retirementBridge delivering IPC ack AHEAD of
		// the final stdin bytes, plus malformed JSON + schema-invalid frames counted on raw stream!
		const { startMcpServer } = await import('../src/lib/server/mcp-server.js');
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		let outBuf = '';
		const replies = new Map();
		stdout.on('data', (chunk) => {
			outBuf += chunk.toString('utf8');
			for (;;) {
				const nl = outBuf.indexOf('\n');
				if (nl === -1) break;
				const line = outBuf.slice(0, nl);
				outBuf = outBuf.slice(nl + 1);
				if (!line.trim()) continue;
				const parsed = JSON.parse(line);
				if (parsed.id !== undefined) replies.set(parsed.id, parsed);
			}
		});

		const opId = randomUUID();
		let noticeReceived = null;
		let resolveAck;
		const ackPromise = new Promise((r) => {
			resolveAck = r;
		});
		let retireCompleteInfo = null;
		const instance = await startMcpServer({
			stdin,
			stdout,
			managedRuntime: true,
			exitProcess: false,
			tickIntervalMs: 50,
			drainPollMs: 40,
			retirementBridge: {
				contractVersion: LAUNCHER_CONTRACT_VERSION,
				ackTimeoutMs: 5000,
				retireDeadlineMs: 10000,
				requestRetirementCutoff(notice) {
					noticeReceived = notice;
					return ackPromise;
				},
				notifyRetirementComplete(info) {
					retireCompleteInfo = info;
				}
			}
		});

		const claim = await claimInstallationMaintenance({
			persistent: false,
			operationId: opId,
			drainDeadline: Date.now() + 10000
		});

		// Send frame 1 (initialize) and frame 2 (notifications/initialized) — housekeeping allowed even while fenced!
		stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'cutoff-test', version: '1' }
				}
			}) + '\n'
		);
		for (let i = 0; i < 40 && !replies.has(1); i++) await pause(25);
		assert.ok(replies.has(1), 'initialize succeeded while fenced');
		stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

		// Send frame 3: tools/call while in phase-1 drain -> unified SATURDAY_UPDATING refusal!
		stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'get_update_status', arguments: {} }
			}) + '\n'
		);
		// Send frame 4: tools/list while in phase-1 drain -> JSON-RPC -32070!
		stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }) + '\n');
		for (let i = 0; i < 40 && (!replies.has(2) || !replies.has(3)); i++) await pause(25);
		assert.equal(replies.get(2).result.isError, true);
		const callErrBody = JSON.parse(replies.get(2).result.content[0].text);
		assert.equal(callErrBody.code, 'SATURDAY_UPDATING');
		assert.equal(callErrBody.retryable, true);
		assert.equal(replies.get(3).error.code, MAINTENANCE_ERROR_CODE);
		assert.equal(replies.get(3).error.data.code, 'SATURDAY_UPDATING');
		assert.equal(replies.get(3).error.data.retryable, true);

		// Commit phase-2 exit!
		await claim.commitExit([{ pid: instance.lease.pid, instance_id: instance.lease.instance_id }]);
		for (let i = 0; i < 40 && !noticeReceived; i++) await pause(25);
		assert.ok(noticeReceived, 'child sent retirement notice');
		assert.equal(noticeReceived.operationId, opId);

		// Simulate controller dying/releasing fence AFTER child sent notice!
		await claim.release();
		assert.equal(readMaintenanceRecord(), null);

		// Deliver IPC ack AHEAD of frames 5, 6, and 7 (finalFrameCount = 7)!
		// Frame 5 = malformed JSON, Frame 6 = schema-invalid JSON-RPC, Frame 7 = valid ping.
		resolveAck({ finalFrameCount: 7 });
		await pause(60);
		assert.equal(retireCompleteInfo, null, 'child waits for remaining stdin frames through cutoff');

		// Now deliver frames 5, 6, 7 AFTER the IPC ack arrived!
		stdin.write('{not valid json\n'); // Frame 5 (malformed JSON counted on raw stream)
		stdin.write(JSON.stringify({ notJsonRpc: true }) + '\n'); // Frame 6 (schema-invalid counted on raw stream)
		stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping', params: {} }) + '\n'); // Frame 7

		for (let i = 0; i < 80 && !retireCompleteInfo; i++) await pause(25);
		assert.ok(retireCompleteInfo, 'child completed retirement after receiving all 7 frames');
		assert.equal(retireCompleteInfo.ok, true);
		assert.equal(retireCompleteInfo.finalFrameCount, 7);
		assert.ok(replies.has(4), 'frame 7 ping answered before exit');
		assert.deepEqual(replies.get(4).result, {});
		// Lease was removed!
		const leasesAfter = await inspectProcessLeases(f.config, { includeSelf: true });
		assert.equal(leasesAfter.entries.length, 0);

		// Part B: Missing retirement acknowledgment terminates within bounded ackTimeoutMs!
		const stdin2 = new PassThrough();
		const stdout2 = new PassThrough();
		let complete2 = null;
		const instance2 = await startMcpServer({
			stdin: stdin2,
			stdout: stdout2,
			managedRuntime: true,
			exitProcess: false,
			tickIntervalMs: 40,
			drainPollMs: 40,
			retirementBridge: {
				contractVersion: LAUNCHER_CONTRACT_VERSION,
				ackTimeoutMs: 250,
				retireDeadlineMs: 1000,
				requestRetirementCutoff() {
					return new Promise((_, reject) => {
						setTimeout(() => reject(new Error('ack timeout')), 250);
					});
				},
				notifyRetirementComplete(info) {
					complete2 = info;
				}
			}
		});
		const claim2 = await claimInstallationMaintenance({
			persistent: false,
			operationId: randomUUID(),
			drainDeadline: Date.now() + 10000
		});
		const t0 = Date.now();
		await claim2.commitExit([
			{ pid: instance2.lease.pid, instance_id: instance2.lease.instance_id }
		]);
		for (let i = 0; i < 60 && !complete2; i++) await pause(25);
		await claim2.release();
		assert.ok(complete2, 'missing ack terminated retirement');
		assert.equal(complete2.ok, false, 'missing ack reported retirement failure');
		assert.ok(Date.now() - t0 < 2000, 'bounded within ackTimeoutMs');
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('launcher handles unexpected child crash (unknown outcome vs canceled), unexpected server-initiated request, capability mismatch, and additive capability superset with list_changed', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const opState = join(f.root, 'installation.state');
		await fs.mkdir(opState, { recursive: true, mode: 0o700 });

		// Create a mock child script driven by an env mode file so we can test protocol edge cases cleanly.
		const modeFile = join(f.root, 'mock-mode.json');
		const mockChildScript = join(f.root, 'mock-child.mjs');
		await fs.writeFile(
			mockChildScript,
			`import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

let startMsg = null;
let frameCount = 0;
let retiring = false;
const mode = JSON.parse(readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
const gen = mode.nextGen || 1;
const cfg = mode.generations[gen - 1] || {};

process.on('message', (msg) => {
	if (msg.type === 'launcher:start') {
		startMsg = msg;
		process.send({
			type: 'child:ready',
			contractVersion: 1,
			childToken: msg.childToken,
			pid: process.pid,
			instanceId: cfg.instanceId || 'inst-' + gen,
			build: { id: cfg.buildId || 'dev.gen' + gen, commit: null, dirty: false },
			launcherApi: 1
		});
	} else if (msg.type === 'launcher:retire-ack') {
		const target = msg.finalFrameCount;
		const finish = () => {
			if (frameCount < target) {
				setTimeout(finish, 10);
				return;
			}
			process.send({ type: 'child:retire-complete', contractVersion: 1, childToken: startMsg.childToken, finalFrameCount: target, ok: true });
			process.exit(0);
		};
		finish();
	}
});

const rl = createInterface({ input: process.stdin });
process.on('disconnect', () => {
	if (!retiring) process.exit(0);
});
rl.on('close', () => {
	if (!retiring) process.exit(0);
});
rl.on('line', (line) => {
	frameCount += 1;
	const msg = JSON.parse(line);
	if (msg.method === 'initialize') {
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				protocolVersion: cfg.protocolVersion || '2025-06-18',
				capabilities: cfg.capabilities || { tools: { listChanged: true } },
				serverInfo: { name: cfg.serverName || 'saturday', version: cfg.buildId || 'dev.gen' + gen }
			}
		}) + '\\n');
		return;
	}
	if (msg.method === 'ping') {
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
		return;
	}
	if (msg.method === 'tools/call') {
		const name = msg.params?.name;
		if (name === 'crash_mid_call') {
			// Emit progress notification first, then crash abruptly without answering!
			if (msg.params?.arguments?.progressToken) {
				process.stdout.write(JSON.stringify({
					jsonrpc: '2.0',
					method: 'notifications/progress',
					params: { progressToken: msg.params.arguments.progressToken, progress: 1, total: 2 }
				}) + '\\n');
			}
			if (msg.params?.arguments?.hangOnly) return;
			setTimeout(() => process.exit(17), 50);
			return;
		}
		if (name === 'server_initiated_request') {
			process.stdout.write(JSON.stringify({
				jsonrpc: '2.0',
				id: 999,
				method: 'sampling/createMessage',
				params: {}
			}) + '\\n');
			return;
		}
		if (name === 'trigger_retire') {
			// Answer this call AND send retire notice!
			process.stdout.write(JSON.stringify({
				jsonrpc: '2.0',
				id: msg.id,
				result: { content: [{ type: 'text', text: JSON.stringify({ gen }) }] }
			}) + '\\n');
			if (!retiring) {
				retiring = true;
				setTimeout(() => {
					process.send({
						type: 'child:retire-notice',
						contractVersion: 1,
						childToken: startMsg.childToken,
						pid: process.pid,
						instanceId: cfg.instanceId || 'inst-' + gen,
						operationId: cfg.operationId,
						fenceToken: cfg.fenceToken,
						controllerPid: process.pid
					});
				}, 20);
			}
			return;
		}
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: { content: [{ type: 'text', text: JSON.stringify({ gen, name }) }] }
		}) + '\\n');
	}
});
`
		);

		const runWithMock = async (generations) => {
			let spawnCount = 0;
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			let errText = '';
			stderr.on('data', (c) => (errText += c));
			const frames = [];
			const waiters = [];
			let buf = '';
			stdout.on('data', (c) => {
				buf += c.toString('utf8');
				for (;;) {
					const nl = buf.indexOf('\n');
					if (nl === -1) break;
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!line.trim()) continue;
					const parsed = JSON.parse(line);
					frames.push(parsed);
					for (let i = waiters.length - 1; i >= 0; i--) {
						if (waiters[i].pred(parsed)) {
							const w = waiters.splice(i, 1)[0];
							clearTimeout(w.timer);
							w.res(parsed);
						}
					}
				}
			});
			const waitFor = (pred, timeoutMs = 5000) => {
				const existing = frames.find(pred);
				if (existing) return Promise.resolve(existing);
				return new Promise((res, rej) => {
					const w = {
						pred,
						res,
						timer: setTimeout(
							() => rej(new Error(`timeout waiting for frame; stderr=${errText}`)),
							timeoutMs
						)
					};
					waiters.push(w);
				});
			};
			const send = (obj) => stdin.write(JSON.stringify(obj) + '\n');

			await fs.writeFile(modeFile, JSON.stringify({ nextGen: 1, generations }));
			const launcher = await startPersistentLauncher({
				entryPath: f.entryPath,
				descriptorPath: f.descriptor,
				expectedInstallationId: f.config.installation_id,
				stdin,
				stdout,
				stderr,
				exitProcess: false,
				spawnChild: (_node, _args, opts) => {
					spawnCount += 1;
					const current = JSON.parse(readFileSync(modeFile, 'utf8'));
					current.nextGen = spawnCount;
					// Synchronous update so child sees its generation index.
					const fsSync = require_fs_sync();
					fsSync.writeFileSync(modeFile, JSON.stringify(current));
					return spawn(process.execPath, [mockChildScript], opts);
				}
			});
			return {
				launcher,
				stdin,
				stdout,
				stderr,
				frames,
				waitFor,
				send,
				getErr: () => errText,
				getSpawns: () => spawnCount
			};
		};

		// Dynamic fs sync helper via already-imported node:fs.
		const fsSyncMod = await import('node:fs');
		const require_fs_sync = () => fsSyncMod;

		// Case 1: Unexpected child crash -> uncanceled call gets SATURDAY_OUTCOME_UNKNOWN,
		// canceled call gets NO unknown-outcome reply, progress notification was forwarded!
		{
			const h = await runWithMock([{ instanceId: 'inst-crash-1' }]);
			h.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 't', version: '1' }
				}
			});
			await h.waitFor((m) => m.id === 1);
			h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			// Send one call that will be canceled, and one that will crash mid-call!
			h.send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'crash_mid_call', arguments: { hangOnly: true } }
			});
			h.send({
				jsonrpc: '2.0',
				method: 'notifications/cancelled',
				params: { requestId: 2, reason: 'user cancelled' }
			});
			h.send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'crash_mid_call', arguments: { progressToken: 'tok-9' } }
			});
			const prog = await h.waitFor((m) => m.method === 'notifications/progress');
			assert.equal(prog.params.progressToken, 'tok-9');
			const unk = await h.waitFor((m) => m.id === 3);
			assert.equal(unk.result.isError, true);
			const unkBody = JSON.parse(unk.result.content[0].text);
			assert.equal(unkBody.code, 'SATURDAY_OUTCOME_UNKNOWN');
			assert.equal(unkBody.outcome_unknown, true);
			assert.equal(unkBody.retryable, false);
			await pause(100);
			assert.equal(
				h.frames.some((m) => m.id === 2),
				false,
				'canceled request did not produce an unknown-outcome reply'
			);
			await h.launcher.shutdown(0);
		}

		// Case 2: Unexpected child-initiated request -> clear contract failure!
		{
			const h = await runWithMock([{ instanceId: 'inst-srvreq-1' }]);
			h.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 't', version: '1' }
				}
			});
			await h.waitFor((m) => m.id === 1);
			h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			h.send({
				jsonrpc: '2.0',
				id: 10,
				method: 'tools/call',
				params: { name: 'server_initiated_request', arguments: {} }
			});
			const unk = await h.waitFor((m) => m.id === 10);
			assert.equal(JSON.parse(unk.result.content[0].text).code, 'SATURDAY_OUTCOME_UNKNOWN');
			for (let i = 0; i < 40 && h.launcher.getState().phase !== 'closed'; i++) await pause(25);
			assert.equal(h.launcher.getState().phase, 'closed');
			assert.match(h.getErr(), /unsupported server-initiated request.*sampling\/createMessage/i);
		}

		// Case 3: Replacement with additive capability superset -> succeeds, ONE outer initialize, ONE list_changed!
		{
			const opId = randomUUID();
			const fenceToken = 'b'.repeat(64);
			await atomicJson(join(opState, 'operation.json'), {
				format: 'saturday.operation',
				version: 1,
				id: opId,
				installation_id: f.config.installation_id,
				operation: 'update',
				status: 'complete',
				previous_build: f.config.build,
				committed_target: f.config.build,
				publication: { outcome: 'committed', target: f.config.build },
				launcher_handoff: { version: 1, state: 'committed', fence_token: fenceToken }
			});
			const h = await runWithMock([
				{
					instanceId: 'inst-sup-1',
					operationId: opId,
					fenceToken,
					capabilities: { tools: { listChanged: true } }
				},
				{
					instanceId: 'inst-sup-2',
					capabilities: { tools: { listChanged: true }, logging: {} }
				}
			]);
			h.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 't', version: '1' }
				}
			});
			await h.waitFor((m) => m.id === 1);
			h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			h.send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'trigger_retire', arguments: {} }
			});
			await h.waitFor((m) => m.id === 2);
			const listChanged = await h.waitFor((m) => m.method === 'notifications/tools/list_changed');
			assert.equal(listChanged.method, 'notifications/tools/list_changed');
			// Verify only ONE initialize response was ever emitted to outer client!
			assert.equal(h.frames.filter((m) => m.id === 1).length, 1);
			h.send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'hello_gen2', arguments: {} }
			});
			const gen2Reply = await h.waitFor((m) => m.id === 3);
			assert.equal(JSON.parse(gen2Reply.result.content[0].text).gen, 2);
			await h.launcher.shutdown(0);
		}

		// Case 4: Replacement with downgraded capability -> incompatible terminal failure!
		{
			const opId = randomUUID();
			const fenceToken = 'c'.repeat(64);
			await atomicJson(join(opState, 'operation.json'), {
				format: 'saturday.operation',
				version: 1,
				id: opId,
				installation_id: f.config.installation_id,
				operation: 'update',
				status: 'complete',
				previous_build: f.config.build,
				committed_target: f.config.build,
				publication: { outcome: 'committed', target: f.config.build },
				launcher_handoff: { version: 1, state: 'committed', fence_token: fenceToken }
			});
			const h = await runWithMock([
				{
					instanceId: 'inst-badcap-1',
					operationId: opId,
					fenceToken,
					capabilities: { tools: { listChanged: true } }
				},
				{
					instanceId: 'inst-badcap-2',
					capabilities: { tools: { listChanged: false } }
				}
			]);
			h.send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 't', version: '1' }
				}
			});
			await h.waitFor((m) => m.id === 1);
			h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			h.send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'trigger_retire', arguments: {} }
			});
			await h.waitFor((m) => m.id === 2);
			for (let i = 0; i < 80 && h.launcher.getState().phase !== 'closed'; i++) await pause(25);
			assert.equal(h.launcher.getState().phase, 'closed');
			assert.match(h.getErr(), /incompatible capabilities/i);
		}
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('abrupt parent death (SIGKILL), client EOF, and SIGTERM clean up active and starting children without leaving leases or startup markers', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	let client = null;
	try {
		// 1. Client EOF cleans up launcher and child and removes child lease.
		client = await connectMcp({ entry: f.entryPath, env: process.env });
		const leases1 = await inspectProcessLeases(f.config, { includeSelf: false });
		assert.equal(leases1.entries.length, 1);
		const childPid1 = leases1.entries[0].pid;
		assert.notEqual(
			childPid1,
			client.child.pid,
			'lease belongs to child process, not parent launcher'
		);
		client.endStdin();
		const eofExit = await Promise.race([
			client.exited,
			pause(5000).then(() => ({ code: 'TIMEOUT', signal: null }))
		]);
		assert.equal(eofExit.code, 0);
		for (let i = 0; i < 40; i++) {
			const remaining = await inspectProcessLeases(f.config, { includeSelf: false });
			if (remaining.entries.length === 0) break;
			await pause(50);
		}
		assert.equal((await inspectProcessLeases(f.config, { includeSelf: false })).entries.length, 0);
		client = null;

		// 2. Abrupt parent death (SIGKILL on launcher) while child is active -> child detects IPC disconnect & exits + removes lease!
		client = await connectMcp({ entry: f.entryPath, env: process.env });
		const leases2 = await inspectProcessLeases(f.config, { includeSelf: false });
		assert.equal(leases2.entries.length, 1);
		const childPid2 = leases2.entries[0].pid;
		client.child.kill('SIGKILL');
		await client.exited;
		client = null;
		let childDead = false;
		for (let i = 0; i < 80; i++) {
			try {
				process.kill(childPid2, 0);
			} catch (err) {
				if (err.code === 'ESRCH') {
					childDead = true;
					break;
				}
			}
			await pause(50);
		}
		assert.equal(childDead, true, 'active child exited promptly after launcher SIGKILL');
		assert.equal((await inspectProcessLeases(f.config, { includeSelf: false })).entries.length, 0);

		// 3. Abrupt parent death (SIGKILL on launcher) while child is starting up -> startup admission marker cleaned up!
		const bundlePath = join(f.app, 'build/mcp/index.js');
		const savedBundle = await fs.readFile(bundlePath);
		const markerSignal = join(f.root, 'starting-child.json');
		try {
			await fs.writeFile(
				bundlePath,
				`import { writeFileSync } from 'node:fs';
export async function startMcpServer() {
	writeFileSync(${JSON.stringify(markerSignal)}, JSON.stringify({ pid: process.pid }));
	await new Promise(() => {});
}
`
			);
			const launcherProc = spawn(process.execPath, [f.entryPath], {
				env: process.env,
				stdio: ['pipe', 'pipe', 'pipe']
			});
			for (let i = 0; i < 80 && !existsSync(markerSignal); i++) await pause(25);
			assert.equal(existsSync(markerSignal), true, 'starting child reached startMcpServer');
			const startingPid = JSON.parse(await fs.readFile(markerSignal, 'utf8')).pid;
			launcherProc.kill('SIGKILL');
			await new Promise((r) => launcherProc.once('exit', r));
			let startingChildDead = false;
			for (let i = 0; i < 80; i++) {
				try {
					process.kill(startingPid, 0);
				} catch (err) {
					if (err.code === 'ESRCH') {
						startingChildDead = true;
						break;
					}
				}
				await pause(50);
			}
			assert.equal(startingChildDead, true, 'starting child exited after launcher SIGKILL');
			const activitiesDir = serverPaths().activities;
			const markers = existsSync(activitiesDir) ? await fs.readdir(activitiesDir) : [];
			assert.equal(
				markers.length,
				0,
				'startup admission marker cleaned up after abrupt parent death'
			);
		} finally {
			await fs.writeFile(bundlePath, savedBundle);
		}
	} finally {
		await client?.close();
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('retirement handles calls before notice, in-flight between notice send and receipt, after gate close while last write pending, and after ack while child settles, plus slow stdout and blocked stderr backpressure', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const opState = join(f.root, 'installation.state');
		await fs.mkdir(opState, { recursive: true, mode: 0o700 });
		const opId = randomUUID();
		const fenceToken = 'd'.repeat(64);
		await atomicJson(join(opState, 'operation.json'), {
			format: 'saturday.operation',
			version: 1,
			id: opId,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'complete',
			previous_build: f.config.build,
			committed_target: f.config.build,
			publication: { outcome: 'committed', target: f.config.build },
			launcher_handoff: { version: 1, state: 'committed', fence_token: fenceToken }
		});

		const phaseLogPath = join(f.root, 'phase-child-log.json');
		const phaseChildScript = join(f.root, 'phase-child.mjs');
		await fs.writeFile(
			phaseChildScript,
			`import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

let startMsg = null;
let gen = 1;
let frameCount = 0;
let ackTarget = null;
let retiring = false;
let settledCalls = [];

const saveLog = () => {
	const prev = existsSync(${JSON.stringify(phaseLogPath)})
		? JSON.parse(readFileSync(${JSON.stringify(phaseLogPath)}, 'utf8'))
		: {};
	prev['gen' + gen] = { frameCount, ackTarget, settledCalls };
	writeFileSync(${JSON.stringify(phaseLogPath)}, JSON.stringify(prev));
};

const tryFinish = () => {
	if (!retiring || ackTarget === null || frameCount < ackTarget) return;
	// Hold settlement briefly so client can send a call AFTER ack while child is settling/flushing!
	setTimeout(() => {
		saveLog();
		process.send({ type: 'child:retire-complete', contractVersion: 1, childToken: startMsg.childToken, finalFrameCount: ackTarget, ok: true });
		process.exit(0);
	}, 180);
};

process.on('message', (msg) => {
	if (msg.type === 'launcher:start') {
		startMsg = msg;
		gen = Number(process.env.TEST_GEN || '1');
		process.send({
			type: 'child:ready',
			contractVersion: 1,
			childToken: msg.childToken,
			pid: process.pid,
			instanceId: 'phase-inst-' + gen,
			build: { id: 'dev.phase' + gen, commit: null, dirty: false },
			launcherApi: 1
		});
	} else if (msg.type === 'launcher:retire-ack') {
		ackTarget = msg.finalFrameCount;
		saveLog();
		tryFinish();
	}
});

const rl = createInterface({ input: process.stdin });
process.on('disconnect', () => { if (!retiring) process.exit(0); });
rl.on('close', () => { if (!retiring) process.exit(0); });
rl.on('line', (line) => {
	frameCount += 1;
	const msg = JSON.parse(line);
	if (msg.method === 'initialize') {
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				protocolVersion: '2025-06-18',
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: 'saturday', version: 'dev.phase' + gen }
			}
		}) + '\\n');
		return;
	}
	if (msg.method === 'ping') {
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
		tryFinish();
		return;
	}
	if (msg.method === 'tools/call') {
		const tag = msg.params?.name;
		settledCalls.push({ id: msg.id, tag });
		if (tag === 'before_notice') {
			// Emit heavy stderr noise to verify blocked stderr does not stall protocol traffic.
			process.stderr.write('x'.repeat(2048) + '\\n');
			// Delay reply slightly and trigger retirement notice!
			setTimeout(() => {
				process.stdout.write(JSON.stringify({
					jsonrpc: '2.0',
					id: msg.id,
					result: { content: [{ type: 'text', text: JSON.stringify({ handledBy: 'child', gen, tag }) }] }
				}) + '\\n');
			}, 40);
			retiring = true;
			process.send({
				type: 'child:retire-notice',
				contractVersion: 1,
				childToken: startMsg.childToken,
				pid: process.pid,
				instanceId: 'phase-inst-' + gen,
				operationId: ${JSON.stringify(opId)},
				fenceToken: ${JSON.stringify(fenceToken)},
				controllerPid: process.pid
			});
			return;
		}
		if (tag === 'during_notice_race') {
			// Forwarded before launcher closed gate -> child owns SATURDAY_UPDATING refusal and settles it!
			process.stdout.write(JSON.stringify({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					isError: true,
					content: [{ type: 'text', text: JSON.stringify({ code: 'SATURDAY_UPDATING', retryable: true, source: 'child' }) }]
				}
			}) + '\\n');
			saveLog();
			tryFinish();
			return;
		}
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: { content: [{ type: 'text', text: JSON.stringify({ handledBy: 'child', gen, tag }) }] }
		}) + '\\n');
		saveLog();
		tryFinish();
	}
});
`
		);

		// Build a slow stdout PassThrough (low highWaterMark) and a permanently-backpressured stderr stub!
		const stdin = new PassThrough();
		const stdout = new PassThrough({ highWaterMark: 128 });
		const blockedStderr = {
			destroyed: false,
			writableEnded: false,
			on() {},
			off() {},
			write() {
				return false; // Always backed up — must never stall protocol traffic!
			}
		};

		const frames = [];
		const waiters = [];
		let outBuf = '';
		// Slowly consume stdout with small pauses to exercise downstream backpressure.
		stdout.on('data', (chunk) => {
			stdout.pause();
			outBuf += chunk.toString('utf8');
			for (;;) {
				const nl = outBuf.indexOf('\n');
				if (nl === -1) break;
				const line = outBuf.slice(0, nl);
				outBuf = outBuf.slice(nl + 1);
				if (!line.trim()) continue;
				const parsed = JSON.parse(line);
				frames.push(parsed);
				for (let i = waiters.length - 1; i >= 0; i--) {
					if (waiters[i].pred(parsed)) {
						const w = waiters.splice(i, 1)[0];
						clearTimeout(w.timer);
						w.res(parsed);
					}
				}
			}
			setTimeout(() => stdout.resume(), 5);
		});
		const waitFor = (pred, timeoutMs = 8000) => {
			const existing = frames.find(pred);
			if (existing) return Promise.resolve(existing);
			return new Promise((res, rej) => {
				const w = {
					pred,
					res,
					timer: setTimeout(() => rej(new Error('timeout waiting for frame')), timeoutMs)
				};
				waiters.push(w);
			});
		};
		const send = (obj) => stdin.write(JSON.stringify(obj) + '\n');

		let genCounter = 0;
		const launcher = await startPersistentLauncher({
			entryPath: f.entryPath,
			descriptorPath: f.descriptor,
			expectedInstallationId: f.config.installation_id,
			stdin,
			stdout,
			stderr: blockedStderr,
			exitProcess: false,
			spawnChild: (_node, _args, opts) => {
				genCounter += 1;
				const child = spawn(process.execPath, [phaseChildScript], {
					...opts,
					env: { ...opts.env, TEST_GEN: String(genCounter) }
				});
				if (genCounter === 1) {
					// Intercept child's retire-notice so we can deterministically fire:
					// (b) a call sent AFTER child sent notice but BEFORE launcher receives it!
					// (c) a call sent AFTER launcher closes gate while last write is pending!
					const origOn = child.on.bind(child);
					child.on = (event, listener) => {
						if (event === 'message') {
							return origOn('message', (msg) => {
								if (msg?.type === 'child:retire-notice') {
									// Phase (b): call arrives at launcher BEFORE launcher sees retire-notice!
									send({
										jsonrpc: '2.0',
										id: 102,
										method: 'tools/call',
										params: { name: 'during_notice_race', arguments: {} }
									});
									// Let frame 102 be forwarded first, then deliver retire-notice to launcher!
									setTimeout(() => {
										listener(msg);
										// Phase (c): immediately after gate closes (while stdin write may still be flushing)!
										send({
											jsonrpc: '2.0',
											id: 103,
											method: 'tools/call',
											params: { name: 'after_gate_closed', arguments: {} }
										});
										// Phase (d): shortly after ack while child is settling/flushing (180ms delay)!
										setTimeout(() => {
											send({
												jsonrpc: '2.0',
												id: 104,
												method: 'tools/list',
												params: {}
											});
											send({ jsonrpc: '2.0', id: 105, method: 'ping', params: {} });
										}, 60);
									}, 20);
									return;
								}
								listener(msg);
							});
						}
						return origOn(event, listener);
					};
				}
				return child;
			}
		});

		send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'p', version: '1' }
			}
		});
		await waitFor((m) => m.id === 1);
		send({ jsonrpc: '2.0', method: 'notifications/initialized' });

		// Phase (a): call before notice!
		send({
			jsonrpc: '2.0',
			id: 101,
			method: 'tools/call',
			params: { name: 'before_notice', arguments: {} }
		});

		const r101 = await waitFor((m) => m.id === 101);
		const r102 = await waitFor((m) => m.id === 102);
		const r103 = await waitFor((m) => m.id === 103);
		const r104 = await waitFor((m) => m.id === 104);
		const r105 = await waitFor((m) => m.id === 105);
		const listChanged = await waitFor((m) => m.method === 'notifications/tools/list_changed');

		// Verify EVERY phase outcome and ZERO unknown outcomes!
		assert.equal(JSON.parse(r101.result.content[0].text).handledBy, 'child');
		assert.equal(JSON.parse(r101.result.content[0].text).gen, 1);
		assert.equal(r102.result.isError, true);
		assert.equal(JSON.parse(r102.result.content[0].text).code, 'SATURDAY_UPDATING');
		assert.equal(JSON.parse(r102.result.content[0].text).source, 'child');
		assert.equal(r103.result.isError, true);
		assert.equal(JSON.parse(r103.result.content[0].text).code, 'SATURDAY_UPDATING');
		assert.equal(JSON.parse(r103.result.content[0].text).retryable, true);
		assert.equal(r104.error.code, MAINTENANCE_ERROR_CODE);
		assert.equal(r104.error.data.code, 'SATURDAY_UPDATING');
		assert.deepEqual(r105.result, {}, 'ping answered locally during handoff');
		assert.equal(listChanged.method, 'notifications/tools/list_changed');

		// Verify child 1 never saw post-cutoff calls 103/104!
		const log = JSON.parse(await fs.readFile(phaseLogPath, 'utf8'));
		assert.deepEqual(
			log.gen1.settledCalls.map((c) => c.id),
			[101, 102],
			'child 1 settled only pre-cutoff calls 101 and 102'
		);

		// Verify generation 2 serves new requests cleanly!
		send({
			jsonrpc: '2.0',
			id: 106,
			method: 'tools/call',
			params: { name: 'after_resume', arguments: {} }
		});
		const r106 = await waitFor((m) => m.id === 106);
		assert.equal(JSON.parse(r106.result.content[0].text).gen, 2);
		assert.equal(
			frames.some((m) => JSON.stringify(m).includes('SATURDAY_OUTCOME_UNKNOWN')),
			false,
			'clean retirement produced zero unknown outcomes'
		);

		await launcher.shutdown(0);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('slow client stdout with several replies queued at retirement EOF drains all replies without unknown outcomes', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const opState = join(f.root, 'installation.state');
		await fs.mkdir(opState, { recursive: true, mode: 0o700 });
		const opId = randomUUID();
		const fenceToken = 'e'.repeat(64);
		await atomicJson(join(opState, 'operation.json'), {
			format: 'saturday.operation',
			version: 1,
			id: opId,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'complete',
			previous_build: f.config.build,
			committed_target: f.config.build,
			publication: { outcome: 'committed', target: f.config.build },
			launcher_handoff: { version: 1, state: 'committed', fence_token: fenceToken }
		});

		const burstChildScript = join(f.root, 'burst-eof-child.mjs');
		await fs.writeFile(
			burstChildScript,
			`import { createInterface } from 'node:readline';

let startMsg = null;
const gen = Number(process.env.TEST_GEN || '1');
let frameCount = 0;
let retiring = false;
const queuedCalls = [];

process.on('message', (msg) => {
	if (msg.type === 'launcher:start') {
		startMsg = msg;
		process.send({
			type: 'child:ready',
			contractVersion: 1,
			childToken: msg.childToken,
			pid: process.pid,
			instanceId: 'burst-inst-' + gen,
			build: { id: 'dev.burst' + gen, commit: null, dirty: false },
			launcherApi: 1
		});
	} else if (msg.type === 'launcher:retire-ack') {
		const target = msg.finalFrameCount;
		const finish = () => {
			if (frameCount < target) {
				setTimeout(finish, 5);
				return;
			}
			// Emit ALL 5 replies in a SINGLE chunk and immediately end stdout + exit(0)!
			const chunk = queuedCalls
				.map((id) =>
					JSON.stringify({
						jsonrpc: '2.0',
						id,
						result: {
							content: [{ type: 'text', text: JSON.stringify({ gen, id, pad: 'p'.repeat(2048) }) }]
						}
					}) + '\\n'
				)
				.join('');
			process.stdout.write(chunk, () => {
				process.stdout.end(() => {
					process.send({
						type: 'child:retire-complete',
						contractVersion: 1,
						childToken: startMsg.childToken,
						finalFrameCount: target,
						ok: true
					});
					process.exit(0);
				});
			});
		};
		finish();
	}
});

const rl = createInterface({ input: process.stdin });
process.on('disconnect', () => { if (!retiring) process.exit(0); });
rl.on('close', () => { if (!retiring) process.exit(0); });
rl.on('line', (line) => {
	frameCount += 1;
	const msg = JSON.parse(line);
	if (msg.method === 'initialize') {
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				protocolVersion: '2025-06-18',
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: 'saturday', version: 'dev.burst' + gen }
			}
		}) + '\\n');
		return;
	}
	if (msg.method === 'ping') {
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
		return;
	}
	if (msg.method === 'tools/call') {
		if (gen === 1) {
			queuedCalls.push(msg.id);
			if (queuedCalls.length === 5 && !retiring) {
				retiring = true;
				process.send({
					type: 'child:retire-notice',
					contractVersion: 1,
					childToken: startMsg.childToken,
					pid: process.pid,
					instanceId: 'burst-inst-1',
					operationId: ${JSON.stringify(opId)},
					fenceToken: ${JSON.stringify(fenceToken)},
					controllerPid: process.pid
				});
			}
			return;
		}
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: { content: [{ type: 'text', text: JSON.stringify({ gen, id: msg.id }) }] }
		}) + '\\n');
	}
});
`
		);

		const stdin = new PassThrough();
		// Tiny highWaterMark so writing reply #1 immediately triggers backpressure and pauses child stdoutReader!
		const stdout = new PassThrough({ highWaterMark: 64 });
		const stderr = new PassThrough();
		let errText = '';
		stderr.on('data', (c) => (errText += c));

		let gen1ExitedResolve;
		const gen1Exited = new Promise((r) => {
			gen1ExitedResolve = r;
		});
		let genCounter = 0;
		const launcher = await startPersistentLauncher({
			entryPath: f.entryPath,
			descriptorPath: f.descriptor,
			expectedInstallationId: f.config.installation_id,
			stdin,
			stdout,
			stderr,
			exitProcess: false,
			spawnChild: (_node, _args, opts) => {
				genCounter += 1;
				const child = spawn(process.execPath, [burstChildScript], {
					...opts,
					env: { ...opts.env, TEST_GEN: String(genCounter) }
				});
				if (genCounter === 1) {
					child.once('exit', () => gen1ExitedResolve());
				}
				return child;
			}
		});

		const frames = [];
		const waiters = [];
		let outBuf = '';
		const consumeData = (chunk) => {
			outBuf += chunk.toString('utf8');
			for (;;) {
				const nl = outBuf.indexOf('\n');
				if (nl === -1) break;
				const line = outBuf.slice(0, nl);
				outBuf = outBuf.slice(nl + 1);
				if (!line.trim()) continue;
				const parsed = JSON.parse(line);
				frames.push(parsed);
				for (let i = waiters.length - 1; i >= 0; i--) {
					if (waiters[i].pred(parsed)) {
						const w = waiters.splice(i, 1)[0];
						clearTimeout(w.timer);
						w.res(parsed);
					}
				}
			}
		};
		stdout.on('data', consumeData);
		const waitFor = (pred, timeoutMs = 8000) => {
			const existing = frames.find(pred);
			if (existing) return Promise.resolve(existing);
			return new Promise((res, rej) => {
				waiters.push({
					pred,
					res,
					timer: setTimeout(
						() => rej(new Error(`timeout waiting for frame; stderr=${errText}`)),
						timeoutMs
					)
				});
			});
		};
		const send = (obj) => stdin.write(JSON.stringify(obj) + '\n');

		send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'slow-reader', version: '1' }
			}
		});
		await waitFor((m) => m.id === 1);
		send({ jsonrpc: '2.0', method: 'notifications/initialized' });

		// Pause outer stdout completely BEFORE sending the 5 concurrent calls!
		stdout.pause();
		for (const id of [201, 202, 203, 204, 205]) {
			send({
				jsonrpc: '2.0',
				id,
				method: 'tools/call',
				params: { name: `call_${id}`, arguments: {} }
			});
		}

		// Wait until gen 1 has written all 5 replies in one burst, hit EOF, AND exited while stdout is paused!
		await Promise.race([
			gen1Exited,
			pause(5000).then(() => {
				throw new Error(`gen 1 did not exit while stdout paused; stderr=${errText}`);
			})
		]);
		await pause(80);

		// Now slowly resume outer stdout: all 5 queued replies MUST drain before retirement completes!
		stdout.resume();
		for (const id of [201, 202, 203, 204, 205]) {
			const reply = await waitFor((m) => m.id === id);
			assert.equal(reply.result.isError, undefined, `reply ${id} must not be an error`);
			const body = JSON.parse(reply.result.content[0].text);
			assert.equal(body.gen, 1);
			assert.equal(body.id, id);
		}
		await waitFor((m) => m.method === 'notifications/tools/list_changed');
		assert.equal(
			frames.some((m) => JSON.stringify(m).includes('SATURDAY_OUTCOME_UNKNOWN')),
			false,
			'zero unknown outcomes when draining queued replies at EOF'
		);

		send({
			jsonrpc: '2.0',
			id: 206,
			method: 'tools/call',
			params: { name: 'after_burst_resume', arguments: {} }
		});
		const r206 = await waitFor((m) => m.id === 206);
		assert.equal(JSON.parse(r206.result.content[0].text).gen, 2);
		await launcher.shutdown(0);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test('second retirement during private re-initialization keeps frame cutoff monotonic, unexpected IPC disconnect drains stdout replies, and cold-start failure returns JSON-RPC error for held initialize', async () => {
	const f = await makeManagedFixture();
	const prior = { ...process.env };
	Object.assign(process.env, f.env);
	try {
		const opState = join(f.root, 'installation.state');
		await fs.mkdir(opState, { recursive: true, mode: 0o700 });
		const opId = randomUUID();
		const fenceToken = 'f'.repeat(64);
		await atomicJson(join(opState, 'operation.json'), {
			format: 'saturday.operation',
			version: 1,
			id: opId,
			installation_id: f.config.installation_id,
			operation: 'update',
			status: 'complete',
			previous_build: f.config.build,
			committed_target: f.config.build,
			publication: { outcome: 'committed', target: f.config.build },
			launcher_handoff: { version: 1, state: 'committed', fence_token: fenceToken }
		});

		// Part A: Second retirement notice during gen 2 private re-initialization -> monotonic cutoff & gen 3 resumes!
		const reinitLogPath = join(f.root, 'reinit-retire-log.json');
		const reinitChildScript = join(f.root, 'reinit-retire-child.mjs');
		await fs.writeFile(
			reinitChildScript,
			`import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

let startMsg = null;
const gen = Number(process.env.TEST_GEN || '1');
let frameCount = 0;
let retiring = false;
let ackTarget = null;
const receivedMethods = [];

const tryFinish = () => {
	if (!retiring || ackTarget === null || frameCount < ackTarget) return;
	if (gen === 2) {
		writeFileSync(${JSON.stringify(reinitLogPath)}, JSON.stringify({ frameCount, ackTarget, receivedMethods }));
	}
	process.send({
		type: 'child:retire-complete',
		contractVersion: 1,
		childToken: startMsg.childToken,
		finalFrameCount: ackTarget,
		ok: true
	});
	process.exit(0);
};

process.on('message', (msg) => {
	if (msg.type === 'launcher:start') {
		startMsg = msg;
		process.send({
			type: 'child:ready',
			contractVersion: 1,
			childToken: msg.childToken,
			pid: process.pid,
			instanceId: 'reinit-inst-' + gen,
			build: { id: 'dev.reinit' + gen, commit: null, dirty: false },
			launcherApi: 1
		});
	} else if (msg.type === 'launcher:retire-ack') {
		ackTarget = msg.finalFrameCount;
		setTimeout(tryFinish, 20);
	}
});

const rl = createInterface({ input: process.stdin });
process.on('disconnect', () => { if (!retiring) process.exit(0); });
rl.on('close', () => { if (!retiring) process.exit(0); });
rl.on('line', (line) => {
	frameCount += 1;
	const msg = JSON.parse(line);
	receivedMethods.push(msg.method);
	if (msg.method === 'initialize') {
		if (gen === 2 && !retiring) {
			// Emit second retirement notice right as private initialize replies (before initialized/ping)!
			retiring = true;
			process.send({
				type: 'child:retire-notice',
				contractVersion: 1,
				childToken: startMsg.childToken,
				pid: process.pid,
				instanceId: 'reinit-inst-2',
				operationId: ${JSON.stringify(opId)},
				fenceToken: ${JSON.stringify(fenceToken)},
				controllerPid: process.pid
			});
		}
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				protocolVersion: '2025-06-18',
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: 'saturday', version: 'dev.reinit' + gen }
			}
		}) + '\\n');
		tryFinish();
		return;
	}
	if (msg.method === 'ping') {
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
		tryFinish();
		return;
	}
	if (msg.method === 'tools/call') {
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: { content: [{ type: 'text', text: JSON.stringify({ gen, name: msg.params?.name }) }] }
		}) + '\\n');
		if (gen === 1 && !retiring) {
			retiring = true;
			process.send({
				type: 'child:retire-notice',
				contractVersion: 1,
				childToken: startMsg.childToken,
				pid: process.pid,
				instanceId: 'reinit-inst-1',
				operationId: ${JSON.stringify(opId)},
				fenceToken: ${JSON.stringify(fenceToken)},
				controllerPid: process.pid
			});
		}
	}
});
`
		);

		{
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			let errText = '';
			stderr.on('data', (c) => (errText += c));
			const frames = [];
			const waiters = [];
			let buf = '';
			stdout.on('data', (c) => {
				buf += c.toString('utf8');
				for (;;) {
					const nl = buf.indexOf('\n');
					if (nl === -1) break;
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!line.trim()) continue;
					const parsed = JSON.parse(line);
					frames.push(parsed);
					for (let i = waiters.length - 1; i >= 0; i--) {
						if (waiters[i].pred(parsed)) {
							const w = waiters.splice(i, 1)[0];
							clearTimeout(w.timer);
							w.res(parsed);
						}
					}
				}
			});
			const waitFor = (pred, timeoutMs = 8000) => {
				const existing = frames.find(pred);
				if (existing) return Promise.resolve(existing);
				return new Promise((res, rej) => {
					waiters.push({
						pred,
						res,
						timer: setTimeout(
							() => rej(new Error(`timeout waiting for frame; stderr=${errText}`)),
							timeoutMs
						)
					});
				});
			};
			let genCounter = 0;
			const launcher = await startPersistentLauncher({
				entryPath: f.entryPath,
				descriptorPath: f.descriptor,
				expectedInstallationId: f.config.installation_id,
				stdin,
				stdout,
				stderr,
				exitProcess: false,
				spawnChild: (_node, _args, opts) => {
					genCounter += 1;
					return spawn(process.execPath, [reinitChildScript], {
						...opts,
						env: { ...opts.env, TEST_GEN: String(genCounter) }
					});
				}
			});
			const send = (obj) => stdin.write(JSON.stringify(obj) + '\n');
			send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'reinit', version: '1' }
				}
			});
			await waitFor((m) => m.id === 1);
			send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'trigger_gen1', arguments: {} }
			});
			await waitFor((m) => m.id === 2);
			await waitFor((m) => m.method === 'notifications/tools/list_changed');
			const gen2Log = JSON.parse(await fs.readFile(reinitLogPath, 'utf8'));
			assert.equal(gen2Log.frameCount, gen2Log.ackTarget, 'gen 2 received no frames past cutoff');
			assert.deepEqual(
				gen2Log.receivedMethods,
				['initialize'],
				'launcher did not send initialized or ping after gen 2 began retiring'
			);
			send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'verify_gen3', arguments: {} }
			});
			const r3 = await waitFor((m) => m.id === 3);
			assert.equal(JSON.parse(r3.result.content[0].text).gen, 3);
			await launcher.shutdown(0);
		}

		// Part B: Unexpected IPC disconnect drains already-written child stdout replies before unknown outcomes!
		const discChildScript = join(f.root, 'disconnect-drain-child.mjs');
		await fs.writeFile(
			discChildScript,
			`import { createInterface } from 'node:readline';

process.on('message', (msg) => {
	if (msg.type === 'launcher:start') {
		process.send({
			type: 'child:ready',
			contractVersion: 1,
			childToken: msg.childToken,
			pid: process.pid,
			instanceId: 'disc-inst-1',
			build: { id: 'dev.disc1', commit: null, dirty: false },
			launcherApi: 1
		});
	}
});
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
	const msg = JSON.parse(line);
	if (msg.method === 'initialize') {
		process.stdout.write(JSON.stringify({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				protocolVersion: '2025-06-18',
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: 'saturday', version: 'dev.disc1' }
			}
		}) + '\\n');
		return;
	}
	if (msg.method === 'tools/call' && msg.params?.name === 'answer_then_disconnect') {
		// Disconnect IPC first, then flush reply for id 10 and close stdout (leaving id 11 unanswered)!
		process.disconnect();
		setTimeout(() => {
			process.stdout.write(JSON.stringify({
				jsonrpc: '2.0',
				id: msg.id,
				result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, drained: true }) }] }
			}) + '\\n', () => process.exit(1));
		}, 40);
	}
});
`
		);
		{
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const frames = [];
			const waiters = [];
			let buf = '';
			stdout.on('data', (c) => {
				buf += c.toString('utf8');
				for (;;) {
					const nl = buf.indexOf('\n');
					if (nl === -1) break;
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!line.trim()) continue;
					const parsed = JSON.parse(line);
					frames.push(parsed);
					for (let i = waiters.length - 1; i >= 0; i--) {
						if (waiters[i].pred(parsed)) {
							const w = waiters.splice(i, 1)[0];
							clearTimeout(w.timer);
							w.res(parsed);
						}
					}
				}
			});
			const waitFor = (pred, timeoutMs = 5000) => {
				const existing = frames.find(pred);
				if (existing) return Promise.resolve(existing);
				return new Promise((res, rej) => {
					waiters.push({
						pred,
						res,
						timer: setTimeout(() => rej(new Error('timeout waiting for frame')), timeoutMs)
					});
				});
			};
			const launcher = await startPersistentLauncher({
				entryPath: f.entryPath,
				descriptorPath: f.descriptor,
				expectedInstallationId: f.config.installation_id,
				stdin,
				stdout,
				stderr,
				exitProcess: false,
				spawnChild: (_node, _args, opts) => spawn(process.execPath, [discChildScript], opts)
			});
			const send = (obj) => stdin.write(JSON.stringify(obj) + '\n');
			send({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'disc', version: '1' }
				}
			});
			await waitFor((m) => m.id === 1);
			send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			send({
				jsonrpc: '2.0',
				id: 11,
				method: 'tools/call',
				params: { name: 'never_answered', arguments: {} }
			});
			send({
				jsonrpc: '2.0',
				id: 10,
				method: 'tools/call',
				params: { name: 'answer_then_disconnect', arguments: {} }
			});
			const r10 = await waitFor((m) => m.id === 10);
			const r11 = await waitFor((m) => m.id === 11);
			assert.equal(r10.result.isError, undefined, 'reply written before stdout EOF was drained');
			assert.equal(JSON.parse(r10.result.content[0].text).drained, true);
			assert.equal(JSON.parse(r11.result.content[0].text).code, 'SATURDAY_OUTCOME_UNKNOWN');
			await launcher.shutdown(0);
		}

		// Part C: Cold-start terminal failure returns a JSON-RPC error for held initialize (not only stderr + EOF).
		{
			// Start with a live non-persistent fence so launcher holds initialize in pendingColdFrames,
			// then transition to terminal uninstalled state so shutdown answers the held initialize.
			const maintPath = join(f.data, 'server.state', 'maintenance.json');
			await fs.mkdir(join(f.data, 'server.state'), { recursive: true, mode: 0o700 });
			await atomicJson(maintPath, {
				pid: process.pid,
				token: 'a'.repeat(64),
				persistent: false,
				installation_id: f.config.installation_id
			});
			const proc = spawn(process.execPath, [f.entryPath], {
				env: process.env,
				stdio: ['pipe', 'pipe', 'pipe']
			});
			let out = '';
			let err = '';
			proc.stdout.on('data', (c) => (out += c));
			proc.stderr.on('data', (c) => (err += c));
			proc.stdin.write(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 77,
					method: 'initialize',
					params: {
						protocolVersion: '2025-06-18',
						capabilities: {},
						clientInfo: { name: 'cold-err', version: '1' }
					}
				}) + '\n'
			);
			await pause(120);
			const uninstalledDesc = JSON.parse(await fs.readFile(f.descriptor, 'utf8'));
			uninstalledDesc.uninstalled = true;
			await atomicJson(f.descriptor, uninstalledDesc);
			await fs.rm(maintPath, { force: true });
			const code = await new Promise((res) => proc.once('exit', res));
			assert.equal(code, 1);
			assert.match(err, /uninstalled/i);
			const lines = out
				.split('\n')
				.map((l) => l.trim())
				.filter(Boolean)
				.map((l) => JSON.parse(l));
			const initErr = lines.find((m) => m.id === 77);
			assert.ok(initErr, `expected JSON-RPC error reply for held initialize, got stdout=${out}`);
			assert.equal(typeof initErr.error?.code, 'number');
			assert.match(initErr.error.message, /uninstalled/i);
		}
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
		Object.assign(process.env, prior);
		await fs.rm(f.root, { recursive: true, force: true });
	}
});
