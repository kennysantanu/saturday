import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, unlink, writeFile, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { sourceInstallation, atomicJson, getInstallation } from '../src/lib/server/installation.js';
import {
	initializeAccessSettings,
	updateAccessSettings,
	readAccessSettings,
	accessPath,
	accessCookieName,
	defaultAccessSettings,
	parseIdleHours,
	safeReturnPath,
	localBrowser
} from '../src/lib/server/access-settings.js';
import {
	SessionStore,
	UpdateCheckLimiter,
	passwordHash,
	verifyPassword,
	checkPassword,
	authState,
	updateAccess
} from '../src/lib/server/access-auth.js';
import {
	sanitizeLanSettingsData,
	sanitizeLanUpdateView,
	sanitizeLanRestorePreview,
	sanitizeLanFilePreview,
	sanitizeLanFilePairPreview
} from '../src/lib/server/settings-filter.js';
import { withAccessChange } from '../src/lib/server/access-admin.js';
import { registerExtensionRuntime, assertWebRuntimeStopped } from '../src/lib/server/extensions.js';
import { claimInstallationMaintenance } from '../src/lib/server/server-lifecycle.js';
import {
	operationPaths,
	executeOperation,
	operationStatus,
	queueCheckedUpdate,
	localCodeState
} from '../src/lib/server/installation-operations.js';

async function fixture(work) {
	const previous = { ...process.env },
		root = await mkdtemp(join(tmpdir(), 'saturday-access-'));
	process.env.SATURDAY_PROJECT_ROOT = resolve('.');
	process.env.SATURDAY_DB_PATH = join(root, 'saturday.db');
	process.env.SATURDAY_FILES_PATH = join(root, 'files');
	process.env.SATURDAY_INSTALLATION_PATH = join(root, 'installation.json');
	const config = { ...sourceInstallation(), installation_id: randomUUID() };
	await atomicJson(process.env.SATURDAY_INSTALLATION_PATH, config);
	try {
		await work(root);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
		Object.assign(process.env, previous);
		await rm(root, { recursive: true, force: true });
	}
}

test('access initialization preserves settings and fails closed at the marker/file crash boundary', async () =>
	fixture(async () => {
		assert.deepEqual(readAccessSettings(), defaultAccessSettings());
		await initializeAccessSettings();
		assert.equal(getInstallation().initialized.access, true);
		assert.equal((await stat(accessPath())).mode & 0o777, 0o600);
		await updateAccessSettings((current) => ({ ...current, idle_timeout_seconds: null }));
		await initializeAccessSettings();
		assert.equal(readAccessSettings().idle_timeout_seconds, null);
		await unlink(accessPath());
		assert.throws(() => readAccessSettings(), /unavailable/);
		await assert.rejects(initializeAccessSettings(), /unavailable/);
		await updateAccessSettings(() => defaultAccessSettings(), { recover: true });
		assert.equal(readAccessSettings().password, null);
		await writeFile(accessPath(), '{broken');
		assert.throws(() => readAccessSettings(), /unavailable/);
		await updateAccessSettings(() => defaultAccessSettings(), { recover: true });
		const original = accessPath() + '.original';
		await writeFile(original, JSON.stringify(defaultAccessSettings()));
		await unlink(accessPath());
		await symlink(original, accessPath());
		assert.throws(() => readAccessSettings(), /unavailable/);
		await assert.rejects(
			updateAccessSettings(() => defaultAccessSettings(), { recover: true }),
			/Unsafe/
		);
	}));

test('installation operation admission blocks access changes and preserves the original file', async () =>
	fixture(async () => {
		await initializeAccessSettings();
		const before = await readFile(accessPath(), 'utf8'),
			paths = operationPaths();
		await atomicJson(paths.status, {
			format: 'saturday.operation',
			version: 1,
			installation_id: getInstallation().installation_id,
			status: 'queued',
			pid: process.pid
		});
		await assert.rejects(
			withAccessChange(() => updateAccessSettings((current) => ({ ...current, password: null }))),
			/queued or running/
		);
		assert.equal(await readFile(accessPath(), 'utf8'), before);
		// A disconnect failure saved by an older build is finished, not active.
		await atomicJson(paths.status, {
			format: 'saturday.operation',
			version: 1,
			installation_id: getInstallation().installation_id,
			status: 'waiting_for_disconnect',
			error: 'Waiting for assistant disconnect.',
			pid: process.pid
		});
		assert.equal(await withAccessChange(() => 'allowed'), 'allowed');
		await atomicJson(paths.status, {
			format: 'saturday.operation',
			version: 1,
			installation_id: getInstallation().installation_id,
			status: 'recovery_required',
			error: 'Publication interrupted.'
		});
		await assert.rejects(
			withAccessChange(() => 'blocked'),
			/queued or running/
		);
	}));

test('password changes before source setup return actionable 409 without running the change', async () =>
	fixture(async () => {
		await unlink(process.env.SATURDAY_INSTALLATION_PATH);
		process.env.SATURDAY_INSTALLATION_PATH = '';
		let called = false;
		await assert.rejects(
			withAccessChange(() => {
				called = true;
			}),
			(error) => error.status === 409 && /Finish Saturday setup/.test(error.message)
		);
		assert.equal(called, false);
		assert.equal(readAccessSettings().password, null);
	}));

test('access maintenance permits MCP but refuses independent web runtimes and prevents new admission', async () =>
	fixture(async () => {
		await registerExtensionRuntime();
		await assertWebRuntimeStopped();
		await registerExtensionRuntime('web');
		await assert.rejects(assertWebRuntimeStopped(), /independently launched/);
		await atomicJson(join(getInstallation().extension_state, 'processes', `${process.pid}.json`), {
			pid: process.pid
		});
		await assert.rejects(assertWebRuntimeStopped(), /unclassified runtime/);
		await registerExtensionRuntime();
		await assertWebRuntimeStopped();

		// Stale v2 web lease for an unrelated live PID does not block, while unknown v2 version does.
		const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		const probe = createServer();
		try {
			await new Promise((r) => sleeper.once('spawn', r));
			await new Promise((r) => probe.listen(0, '127.0.0.1', r));
			const refusedPort = probe.address().port;
			await new Promise((r) => probe.close(r));
			const leasePath = join(getInstallation().extension_state, 'processes', `${sleeper.pid}.json`);
			await atomicJson(leasePath, {
				pid: sleeper.pid,
				role: 'web',
				lease_version: 2,
				instance_id: randomUUID(),
				secret: randomBytes(32).toString('hex'),
				identity_port: refusedPort
			});
			await assertWebRuntimeStopped();
			await atomicJson(leasePath, {
				pid: sleeper.pid,
				role: 'mcp',
				lease_version: 99,
				instance_id: randomUUID(),
				secret: randomBytes(32).toString('hex'),
				identity_port: refusedPort
			});
			await assert.rejects(assertWebRuntimeStopped(), /unsupported lease version/);
			await unlink(leasePath);
		} finally {
			sleeper.kill();
		}

		const release = await claimInstallationMaintenance();
		try {
			await assert.rejects(registerExtensionRuntime('web'), /stopping or restarting/);
		} finally {
			await release();
		}
	}));

test('inactivity settings and return paths reject invalid/unsafe inputs', () => {
	assert.equal(parseIdleHours('0.25'), 900);
	assert.equal(parseIdleHours('720'), 2592000);
	assert.equal(parseIdleHours('0.5'), 1800);
	assert.equal(parseIdleHours(null, true), null);
	for (const value of ['', ' ', '0', '-1', 'Infinity', 'NaN', '1e309', '721'])
		assert.throws(() => parseIdleHours(value));
	for (const value of [
		'https://evil.test',
		'//evil.test',
		'/\\evil.test',
		'/signin',
		'/auth/session',
		'/\nredirect'
	])
		assert.equal(safeReturnPath(value), '/');
	assert.equal(safeReturnPath('/jobs/3?edit=true#notes'), '/jobs/3?edit=true#notes');
	assert.equal(
		localBrowser({ getClientAddress: () => '192.168.1.2', url: new URL('http://127.0.0.1:3000') }),
		false
	);
});

test('sessions expire independently, do not revive, and support all timeout-mode transitions', () => {
	let now = 0;
	const store = new SessionStore(() => now);
	const first = store.create(900),
		second = store.create(900);
	now = 899000;
	assert.equal(store.valid(first, 900, true), true);
	now = 900000;
	assert.equal(store.valid(second, 900, true), false);
	assert.equal(store.valid(first, 900), true);
	store.changeTimeout(900, null);
	now = 1e10;
	assert.equal(store.valid(first, null), true);
	assert.equal(store.valid(second, null), false);
	store.changeTimeout(null, 900);
	now += 899000;
	assert.equal(store.valid(first, 900), true);
	now += 1000;
	assert.equal(store.valid(first, 900), false);
	const third = store.create(3600);
	now += 1000000;
	store.changeTimeout(3600, 900);
	assert.equal(store.valid(third, 900), false);
	const fourth = store.create(null);
	store.revoke(fourth);
	assert.equal(store.valid(fourth, null), false);
});

test('session capacity evicts oldest creation, logout-all removes every token, and tokens are stored hashed', () => {
	const store = new SessionStore();
	const first = store.create(null);
	for (let i = 1; i < 100; i++) store.create(null);
	assert.equal(store.sessions.size, 100);
	const newest = store.create(null);
	assert.equal(store.valid(first, null), false);
	assert.equal(store.valid(newest, null), true);
	assert.equal(store.sessions.has(newest), false);
	store.clear();
	assert.equal(store.valid(newest, null), false);
});

test('salted scrypt verification, bounded failures and installation cookie isolation', async () =>
	fixture(async () => {
		const verifier = await passwordHash('correct long password');
		assert.equal(await verifyPassword('correct long password', verifier), true);
		assert.equal(await verifyPassword('incorrect password', verifier), false);
		const shortVerifier = await passwordHash('7');
		assert.equal(await verifyPassword('7', shortVerifier), true);
		assert.equal(await verifyPassword('8', shortVerifier), false);
		await assert.rejects(passwordHash(''), /Enter a password/);
		await assert.rejects(passwordHash('x'.repeat(1025)), /at most 1,024 bytes/);
		await initializeAccessSettings();
		await updateAccessSettings((current) => ({ ...current, password: verifier }));
		const settings = readAccessSettings(),
			state = authState(settings);
		const token = state.store.create(settings.idle_timeout_seconds);
		await updateAccessSettings((current) => ({ ...current, allow_lan: true }));
		assert.equal(
			authState(readAccessSettings()).store.valid(token, 3600),
			true,
			'saving LAN preference must not revoke an active login'
		);
		for (let i = 0; i < 10; i++) assert.equal(await checkPassword('', 'client', settings), false);
		await assert.rejects(checkPassword('', 'client', settings), /Too many attempts/);
		assert.equal(state.store.valid(token, 3600), true, 'failed logins do not evict sessions');
		const names = [
			accessCookieName(),
			accessCookieName('control'),
			accessCookieName('login', { installation_id: randomUUID() })
		];
		assert.equal(new Set(names).size, 3);
		await updateAccessSettings((current) => ({ ...current, password: null }));
		assert.equal(authState(readAccessSettings()).store.sessions.size, 0);
	}));

test('protected installation maintenance retains access settings without creating a progress gateway', async () =>
	fixture(async (root) => {
		await initializeAccessSettings();
		const verifier = await passwordHash('protected maintenance password');
		await updateAccessSettings((current) => ({ ...current, password: verifier }));
		const config = getInstallation(),
			id = randomUUID(),
			paths = operationPaths();
		const before = await readFile(accessPath(), 'utf8');
		await atomicJson(join(root, 'server.state', 'server.json'), {
			format: 'saturday.server',
			version: 1,
			installation_id: config.installation_id,
			pid: 2147483647,
			port: 3000,
			url: 'http://127.0.0.1:3000',
			token: 'a'.repeat(64),
			generation: randomUUID(),
			status: 'stopped',
			control_port: null,
			error: null
		});
		await atomicJson(paths.status, {
			format: 'saturday.operation',
			version: 1,
			id,
			installation_id: config.installation_id,
			operation: 'uninstall',
			status: 'queued',
			config,
			delete_data: false,
			log: join(paths.root, 'operation.log'),
			pid: process.pid
		});
		await executeOperation(id, {});
		assert.equal(operationStatus().status, 'complete');
		assert.equal(
			operationStatus().poll_url,
			undefined,
			'a retained loopback address must not create a control-cookie-only progress gateway'
		);
		assert.equal(await readFile(accessPath(), 'utf8'), before);
	}));

function makeEvent({
	url = 'http://192.168.1.25:3000/settings',
	clientAddress = '192.168.1.50',
	host,
	origin,
	extraHeaders = {},
	cookies = {}
} = {}) {
	const parsed = new URL(url);
	const headers = new Headers(extraHeaders);
	if (host !== undefined) {
		if (host !== null) headers.set('host', host);
	} else {
		headers.set('host', parsed.host);
	}
	if (origin !== undefined && origin !== null) headers.set('origin', origin);
	return {
		url: parsed,
		request: { headers },
		getClientAddress: () => clientAddress,
		cookies: { get: (name) => cookies[name] }
	};
}

test('updateAccess enforces loopback control cookie, explicit LAN password + session, allowed Host, saved/effective LAN and sameOrigin', async () =>
	fixture(async () => {
		await initializeAccessSettings();
		const verifier = await passwordHash('lan-update-secret');
		const installation = getInstallation();
		const lanInterfaces = {
			en0: [{ address: '192.168.1.25', family: 'IPv4', internal: false }]
		};
		const managedLanNetwork = {
			saved_allow_lan: true,
			effective_allow_lan: true,
			restart_required: false,
			managed: true,
			phone_addresses: [
				{
					interface: 'en0',
					address: '192.168.1.25',
					url: 'http://192.168.1.25:3000',
					virtual: false
				}
			]
		};
		const controlName = accessCookieName('control', installation);
		const loginName = accessCookieName('login', installation);
		process.env.SATURDAY_SERVER_TOKEN = 'c'.repeat(64);

		// 1. Loopback passwordless requires control cookie; with control cookie succeeds.
		const localNoControl = updateAccess(
			makeEvent({ url: 'http://127.0.0.1:3000/settings', clientAddress: '127.0.0.1' }),
			{ write: false, interfaces: lanInterfaces }
		);
		assert.equal(localNoControl.allowed, false);
		assert.equal(localNoControl.status, 403);
		assert.equal(localNoControl.reason, 'control_cookie');

		const localAllowed = updateAccess(
			makeEvent({
				url: 'http://127.0.0.1:3000/settings',
				clientAddress: '127.0.0.1',
				origin: 'http://127.0.0.1:3000',
				cookies: { [controlName]: process.env.SATURDAY_SERVER_TOKEN }
			}),
			{ write: true, interfaces: lanInterfaces }
		);
		assert.equal(localAllowed.allowed, true);
		assert.equal(localAllowed.scope, 'local');

		// 2. Passwordless LAN is denied even with an active session token in the store.
		await updateAccessSettings((current) => ({ ...current, allow_lan: true, password: null }));
		const passwordlessSettings = readAccessSettings();
		const passwordlessToken = authState(passwordlessSettings).store.create(
			passwordlessSettings.idle_timeout_seconds
		);
		const lanNoPassword = updateAccess(makeEvent({ cookies: { [loginName]: passwordlessToken } }), {
			write: false,
			network: managedLanNetwork,
			runningAllowLan: true,
			interfaces: lanInterfaces
		});
		assert.equal(lanNoPassword.allowed, false);
		assert.equal(lanNoPassword.status, 403);
		assert.equal(lanNoPassword.reason, 'password_required');

		// 3. Enable password login + create session.
		await updateAccessSettings((current) => ({ ...current, allow_lan: true, password: verifier }));
		const settings = readAccessSettings();
		const token = authState(settings).store.create(settings.idle_timeout_seconds);

		// Loopback with password enabled requires both control cookie and valid session.
		const localExpired = updateAccess(
			makeEvent({
				url: 'http://127.0.0.1:3000/settings',
				clientAddress: '127.0.0.1',
				cookies: { [controlName]: process.env.SATURDAY_SERVER_TOKEN }
			}),
			{ write: false, interfaces: lanInterfaces }
		);
		assert.equal(localExpired.allowed, false);
		assert.equal(localExpired.status, 401);
		assert.equal(localExpired.authRequired, true);

		const localSignedIn = updateAccess(
			makeEvent({
				url: 'http://127.0.0.1:3000/settings',
				clientAddress: '127.0.0.1',
				cookies: {
					[controlName]: process.env.SATURDAY_SERVER_TOKEN,
					[loginName]: token
				}
			}),
			{ write: false, interfaces: lanInterfaces }
		);
		assert.equal(localSignedIn.allowed, true);
		assert.equal(localSignedIn.scope, 'local');

		// 4. Eligible signed-in LAN succeeds for passive read and same-origin write.
		const lanRead = updateAccess(makeEvent({ cookies: { [loginName]: token } }), {
			write: false,
			network: managedLanNetwork,
			runningAllowLan: true,
			interfaces: lanInterfaces
		});
		assert.equal(lanRead.allowed, true);
		assert.equal(lanRead.scope, 'lan');

		const lanWrite = updateAccess(
			makeEvent({ origin: 'http://192.168.1.25:3000', cookies: { [loginName]: token } }),
			{
				write: true,
				network: managedLanNetwork,
				runningAllowLan: true,
				interfaces: lanInterfaces
			}
		);
		assert.equal(lanWrite.allowed, true);
		assert.equal(lanWrite.scope, 'lan');

		// 5. Write denies missing, null, and cross-origin Origin headers.
		for (const badOrigin of [
			undefined,
			'null',
			'http://evil.example:3000',
			'http://127.0.0.1:3000'
		]) {
			const denied = updateAccess(
				makeEvent({ origin: badOrigin, cookies: { [loginName]: token } }),
				{
					write: true,
					network: managedLanNetwork,
					runningAllowLan: true,
					interfaces: lanInterfaces
				}
			);
			assert.equal(denied.allowed, false, `origin ${String(badOrigin)} must be denied`);
			assert.equal(denied.status, 403);
			assert.equal(denied.reason, 'origin');
		}

		// 6. Forged Host or forwarded locality over LAN socket is denied even with control + login cookies.
		const forgedLoopbackHost = updateAccess(
			makeEvent({
				url: 'http://127.0.0.1:3000/settings',
				clientAddress: '192.168.1.50',
				host: '127.0.0.1:3000',
				extraHeaders: {
					'x-forwarded-for': '127.0.0.1',
					'x-forwarded-host': '127.0.0.1:3000'
				},
				cookies: {
					[controlName]: process.env.SATURDAY_SERVER_TOKEN,
					[loginName]: token
				}
			}),
			{
				write: false,
				network: managedLanNetwork,
				runningAllowLan: true,
				interfaces: lanInterfaces
			}
		);
		assert.equal(forgedLoopbackHost.allowed, false);
		assert.equal(forgedLoopbackHost.status, 403);
		assert.equal(forgedLoopbackHost.reason, 'host');

		const forgedEvilHost = updateAccess(
			makeEvent({
				host: 'evil.example:3000',
				cookies: { [loginName]: token }
			}),
			{
				write: false,
				network: managedLanNetwork,
				runningAllowLan: true,
				interfaces: lanInterfaces
			}
		);
		assert.equal(forgedEvilHost.allowed, false);
		assert.equal(forgedEvilHost.status, 403);
		assert.equal(forgedEvilHost.reason, 'host');

		// 7. Saved/effective LAN mismatch is denied.
		const mismatchEffectiveOff = updateAccess(makeEvent({ cookies: { [loginName]: token } }), {
			write: false,
			network: { ...managedLanNetwork, effective_allow_lan: false, restart_required: true },
			runningAllowLan: false,
			interfaces: lanInterfaces
		});
		assert.equal(mismatchEffectiveOff.allowed, false);
		assert.equal(mismatchEffectiveOff.status, 403);
		assert.equal(mismatchEffectiveOff.reason, 'lan_unavailable');

		await updateAccessSettings((current) => ({ ...current, allow_lan: false }));
		const mismatchSavedOff = updateAccess(makeEvent({ cookies: { [loginName]: token } }), {
			write: false,
			network: { ...managedLanNetwork, saved_allow_lan: false, restart_required: true },
			runningAllowLan: true,
			interfaces: lanInterfaces
		});
		assert.equal(mismatchSavedOff.allowed, false);
		assert.equal(mismatchSavedOff.status, 403);
		assert.equal(mismatchSavedOff.reason, 'lan_unavailable');

		// 8. Revoked / missing session on LAN returns 401 authRequired.
		await updateAccessSettings((current) => ({ ...current, allow_lan: true }));
		authState(readAccessSettings()).store.revoke(token);
		const revoked = updateAccess(makeEvent({ cookies: { [loginName]: token } }), {
			write: false,
			network: managedLanNetwork,
			runningAllowLan: true,
			interfaces: lanInterfaces
		});
		assert.equal(revoked.allowed, false);
		assert.equal(revoked.status, 401);
		assert.equal(revoked.authRequired, true);
	}));

test('UpdateCheckLimiter bounds check concurrency and LAN frequency', () => {
	let now = 1000;
	const limiter = new UpdateCheckLimiter({
		now: () => now,
		lanWindowMs: 60_000,
		lanClientLimit: 2,
		lanGlobalWindowMs: 120_000,
		lanGlobalLimit: 3
	});
	const release1 = limiter.reserve('192.168.1.50', 'lan');
	assert.throws(() => limiter.reserve('192.168.1.51', 'lan'), /already running/);
	release1();
	const release2 = limiter.reserve('192.168.1.50', 'lan');
	release2();
	assert.throws(() => limiter.reserve('192.168.1.50', 'lan'), /Too many update checks/);
	const release3 = limiter.reserve('192.168.1.51', 'lan');
	release3();
	assert.throws(() => limiter.reserve('192.168.1.52', 'lan'), /Too many update checks/);
	now += 121_000;
	const release4 = limiter.reserve('192.168.1.50', 'lan');
	release4();
});

test('explicit non-local allowlists strip host paths, tokens, logs, poll_url, assistantNotice and nested secrets', () => {
	const plantedPath = '/Users/secret-host/Library/Application Support/Saturday/data';
	const plantedLeasePath = '/Users/secret-host/extensions/processes/98765.json';
	const plantedToken = 'deadbeef'.repeat(8);
	const plantedPollUrl = 'http://127.0.0.1:49876/status?id=planted-op';
	const plantedLog = '/Users/secret-host/installation.state/op.log';
	const backupId = randomUUID();
	const fileBackupId = randomUUID();
	const checkId = randomUUID();
	const opId = randomUUID();

	const rawAvailableView = {
		installed: {
			version: '0.1.8',
			id: `dev.123456789abc`,
			commit: 'a'.repeat(40),
			shortCommit: 'aaaaaaaaaaaa',
			release: null,
			trackingRef: 'main',
			dirty: false,
			display: '0.1.8 (aaaaaaaaaaaa)'
		},
		target: {
			kind: 'release',
			version: '0.1.9',
			release: '0.1.9',
			ref: null,
			commit: 'b'.repeat(40),
			shortCommit: 'bbbbbbbbbbbb',
			url: 'https://github.com/kennysantanu/saturday/releases/tag/v0.1.9',
			compareUrl: 'https://github.com/kennysantanu/saturday/compare/aaa...bbb',
			notes: 'Bug fixes',
			direction: null,
			heldBack: null,
			available: true,
			display: '0.1.9 (bbbbbbbbbbbb)'
		},
		check: {
			id: checkId,
			checkedAt: '2026-12-26T10:00:00.000Z',
			expired: false,
			localUnknown: false
		},
		operation: {
			id: opId,
			revision: 4,
			operation: 'update',
			status: 'staging',
			step: `Raw step leaking ${plantedPath} ${plantedToken}`,
			logs: plantedLog,
			pollUrl: plantedPollUrl,
			url: 'http://127.0.0.1:3000',
			error: `Raw error ${plantedLeasePath} PID 98765`,
			startedAt: '2026-12-26T10:01:00.000Z',
			completedAt: null
		},
		serverGeneration: randomUUID(),
		liveSetupActive: true,
		assistantWarning: {
			title: 'Assistant connected',
			message: `Connected at ${plantedLeasePath} PID 98765`
		},
		outcome: 'available',
		blockedReason: null,
		tone: 'info',
		state: 'available',
		phase: null,
		title: 'Release 0.1.9 available',
		reason: `Leaked ${plantedPath}`,
		step: null,
		action: { kind: 'update', label: 'Update Saturday', checkId }
	};

	const rawSettings = {
		navigationSettings: { enabled: true, limit: 10, secret: plantedToken },
		tagCollections: { job: [], person: [] },
		access: {
			password_enabled: true,
			authenticated: true,
			idle_timeout_seconds: 3600,
			local: false,
			password: { hash: plantedToken }
		},
		workflowStages: [],
		workflowError: null,
		network: {
			saved_allow_lan: true,
			effective_allow_lan: true,
			restart_required: false,
			local_url: 'http://127.0.0.1:3000',
			managed: true,
			phone_addresses: [
				{ interface: 'en0', url: 'http://192.168.1.25:3000', virtual: false, secret: plantedToken }
			]
		},
		server: {
			managed: true,
			status: 'running',
			controlsAvailable: true,
			pid: 98765,
			token: plantedToken,
			logs: plantedLog,
			error: `Server error at ${plantedPath}`
		},
		setupRequired: false,
		installationMode: 'managed',
		loginStartup: { available: true, enabled: false, error: plantedPath },
		extensionsEnabled: false,
		extensionsError: null,
		diagnostics: {
			databaseVersion: 1,
			databaseFormat: 'saturday.database',
			datasetId: randomUUID(),
			manifestVersion: 1,
			manifestFormat: 'saturday.files',
			databasePaths: { database: plantedPath, backups: plantedPath, restore: plantedPath },
			filePaths: { root: plantedPath, backups: plantedPath, state: plantedPath }
		},
		backupHistory: [
			{
				backup_id: backupId,
				kind: 'manual',
				created_at: '2026-12-26T09:00:00.000Z',
				status: 'complete',
				contents: 'all',
				bytes: 1024,
				job_count: 2,
				filename: 'saturday-backup.zip',
				path: plantedPath,
				sha256: plantedToken,
				files: { file_count: 1, bytes: 512, path: plantedPath, secret: plantedToken }
			}
		],
		backupPage: 1,
		backupPages: 1,
		backupTotal: 1,
		applicationVersion: '0.1.8',
		buildInfo: { id: 'dev.123456789abc', commit: 'a'.repeat(40), dirty: false },
		storageCompatibility: {
			database: { format: 'saturday.database', currentVersion: 1 },
			manifest: { format: 'saturday.files', version: 1 }
		},
		filesError: null,
		fileSummary: {
			count: 3,
			bytes: 4096,
			dataset_matches_database: true,
			root: plantedPath,
			dataset_id: randomUUID(),
			unmatched: ['42', plantedPath]
		},
		capabilities: {
			records: true,
			documents: true,
			pdf: true,
			'recovery.database': true,
			'recovery.files': true,
			'recovery.paired': true,
			'host.files': true,
			'host.controls': true,
			'host.installation': true,
			extensions: true,
			'assistant.stdio': true
		},
		fileBackups: [
			{
				backup_id: fileBackupId,
				kind: 'manual',
				created_at: '2026-12-26T09:00:00.000Z',
				file_count: 1,
				bytes: 512,
				path: plantedPath,
				sha256: plantedToken
			}
		],
		pdfStatus: { ready: false, message: `Run ${plantedPath}/chrome` }
	};

	const passwordless = sanitizeLanSettingsData({ ...rawSettings, updateView: null });
	assert.equal('updateView' in passwordless, false);
	assert.equal('installation' in passwordless, false);
	assert.equal('assistantNotice' in passwordless, false);
	assert.equal('databasePath' in passwordless, false);
	assert.equal('configuration' in passwordless, false);
	assert.equal(passwordless.server.controlsAvailable, false);
	assert.equal(passwordless.capabilities['host.installation'], false);
	assert.equal(passwordless.capabilities['host.controls'], false);
	assert.deepEqual(passwordless.fileSummary.unmatched, ['42']);
	assert.equal('root' in passwordless.fileSummary, false);
	assert.equal('local_url' in passwordless.network, false);
	const passwordlessJson = JSON.stringify(passwordless);
	for (const forbidden of [
		plantedPath,
		plantedLeasePath,
		plantedToken,
		plantedPollUrl,
		plantedLog,
		'98765',
		'assistantNotice'
	]) {
		assert.equal(
			passwordlessJson.includes(forbidden),
			false,
			`passwordless LAN leaked ${forbidden}`
		);
	}

	const signedIn = sanitizeLanSettingsData({ ...rawSettings, updateView: rawAvailableView });
	assert.ok(signedIn.updateView);
	assert.equal(signedIn.updateView.scope, 'lan');
	assert.equal(signedIn.updateView.check.id, checkId, 'actionable check includes check ID');
	assert.equal(signedIn.updateView.action.kind, 'update');
	assert.equal(signedIn.updateView.action.checkId, checkId);
	assert.equal(signedIn.updateView.operation.id, opId);
	assert.equal(signedIn.updateView.operation.revision, 4);
	assert.equal('serverGeneration' in signedIn.updateView, false);
	assert.equal('liveSetupActive' in signedIn.updateView, false);
	assert.equal('pollUrl' in signedIn.updateView.operation, false);
	assert.equal('logs' in signedIn.updateView.operation, false);
	const signedInJson = JSON.stringify(signedIn);
	for (const forbidden of [
		plantedPath,
		plantedLeasePath,
		plantedToken,
		plantedPollUrl,
		plantedLog,
		'98765',
		'assistantNotice',
		'a'.repeat(40),
		'b'.repeat(40)
	]) {
		assert.equal(signedInJson.includes(forbidden), false, `signed-in LAN leaked ${forbidden}`);
	}

	// Non-actionable views omit check.id and never expose host-only repair or retry_start actions.
	const blockedView = sanitizeLanUpdateView({
		...rawAvailableView,
		state: 'blocked',
		blockedReason: 'assistant_unverified',
		action: { kind: 'check', label: 'Check again' }
	});
	assert.equal('id' in blockedView.check, false);
	assert.equal(JSON.stringify(blockedView).includes(plantedLeasePath), false);

	const restartFailedView = sanitizeLanUpdateView({
		...rawAvailableView,
		state: 'restart_failed',
		action: { kind: 'retry_start', label: 'Retry start', operationId: opId }
	});
	assert.equal(restartFailedView.action.kind, 'none');
	assert.match(restartFailedView.reason, /host-admin connection/i);

	const recoveryView = sanitizeLanUpdateView({
		...rawAvailableView,
		state: 'recovery_required',
		liveSetupActive: false,
		action: { kind: 'repair', label: 'Repair now' }
	});
	assert.equal(recoveryView.action.kind, 'none');
	assert.match(recoveryView.reason, /host-admin connection/i);

	// Action preview sanitizers strip dataset IDs and extra fields while preserving mismatch warnings.
	const matchedRestorePreview = sanitizeLanRestorePreview({
		restore_id: opId,
		expires_at: '2026-12-26T10:15:00.000Z',
		file_dataset_id: plantedToken,
		files_match_incoming: true,
		current: { job_count: 3, secret: plantedPath },
		incoming: { job_count: 4 },
		unmatched_job_folders: ['12', plantedPath],
		warning: plantedPath
	});
	assert.equal(JSON.stringify(matchedRestorePreview).includes(plantedPath), false);
	assert.equal(JSON.stringify(matchedRestorePreview).includes(plantedToken), false);
	assert.deepEqual(matchedRestorePreview.unmatched_job_folders, ['12']);
	assert.doesNotMatch(matchedRestorePreview.warning, /blocked until matching files are restored/i);

	const noFileStoreRestorePreview = sanitizeLanRestorePreview({
		restore_id: opId,
		expires_at: '2026-12-26T10:15:00.000Z',
		file_dataset_id: null,
		files_match_incoming: false,
		current: { job_count: 3 },
		incoming: { job_count: 4 },
		unmatched_job_folders: [],
		warning: plantedPath
	});
	assert.doesNotMatch(
		noFileStoreRestorePreview.warning,
		/blocked until matching files are restored/i
	);

	const mismatchedRestorePreview = sanitizeLanRestorePreview({
		restore_id: opId,
		expires_at: '2026-12-26T10:15:00.000Z',
		file_dataset_id: plantedToken,
		files_match_incoming: false,
		current: { job_count: 3 },
		incoming: { job_count: 4 },
		unmatched_job_folders: ['12'],
		warning: plantedPath
	});
	assert.equal(JSON.stringify(mismatchedRestorePreview).includes(plantedPath), false);
	assert.equal(JSON.stringify(mismatchedRestorePreview).includes(plantedToken), false);
	assert.match(mismatchedRestorePreview.warning, /blocked until matching files are restored/i);

	for (const mode of ['replace', 'add']) {
		const matchedFilePreview = sanitizeLanFilePreview({
			restore_id: opId,
			expires_at: '2026-12-26T10:15:00.000Z',
			mode,
			current_dataset_id: plantedToken,
			files_match_database: true,
			current_count: 1,
			incoming_count: 2,
			result_count: 2,
			removed: 0,
			designations_before: { master_cv: 'cv.md', bad: plantedPath },
			designations_after: { master_cv: 'cv2.md' },
			warning: plantedPath
		});
		assert.equal(JSON.stringify(matchedFilePreview).includes(plantedPath), false);
		assert.equal(JSON.stringify(matchedFilePreview).includes(plantedToken), false);
		assert.doesNotMatch(
			matchedFilePreview.warning,
			/unavailable until a database from the same dataset is restored/i
		);

		const mismatchedFilePreview = sanitizeLanFilePreview({
			restore_id: opId,
			expires_at: '2026-12-26T10:15:00.000Z',
			mode,
			current_dataset_id: plantedToken,
			files_match_database: false,
			current_count: 1,
			incoming_count: 2,
			result_count: 2,
			removed: 0,
			designations_before: { master_cv: 'cv.md' },
			designations_after: { master_cv: 'cv2.md' },
			warning: plantedPath
		});
		assert.equal(JSON.stringify(mismatchedFilePreview).includes(plantedPath), false);
		assert.equal(JSON.stringify(mismatchedFilePreview).includes(plantedToken), false);
		assert.match(
			mismatchedFilePreview.warning,
			/unavailable until a database from the same dataset is restored/i
		);
	}

	const pairPreview = sanitizeLanFilePairPreview({
		restore_id: opId,
		expires_at: '2026-12-26T10:15:00.000Z',
		dataset_id: plantedToken,
		database: { current: { job_count: 1 }, incoming: { job_count: 2 }, warning: plantedPath },
		files: { current_count: 1, result_count: 2, removed: 0, warning: plantedPath }
	});
	assert.equal(JSON.stringify(pairPreview).includes(plantedPath), false);
	assert.equal(JSON.stringify(pairPreview).includes(plantedToken), false);

	// Single-pass sanitizeLanSettingsData preserves coded failure titles, live setup waiting, and drain progress.
	const codedFailures = [
		['DRAIN_TIMEOUT', 'Active work did not finish in time'],
		['OLD_RUNTIME_CONNECTED', 'Older assistant runtime connected'],
		['UNMANAGED_WEB_RUNTIME', 'Unmanaged Saturday server running'],
		['UNVERIFIED_RUNTIME', 'Assistant connection unverified'],
		['RETIRE_FAILED', 'Assistant disconnect incomplete'],
		['LAN_ACCESS_REVOKED', 'LAN access changed before update'],
		['LAN_RESTART_REQUIRED', 'LAN access changed before update'],
		['SERVER_GENERATION_MISMATCH', 'Saturday restarted before update'],
		['MCP_CONNECTED', 'Assistant still connected']
	];
	for (const [errorCode, expectedTitle] of codedFailures) {
		const sanitized = sanitizeLanSettingsData({
			...rawSettings,
			updateView: {
				...rawAvailableView,
				state: 'failed',
				tone: 'error',
				operation: {
					...rawAvailableView.operation,
					status: 'failed',
					errorCode
				}
			}
		});
		assert.equal(sanitized.updateView.title, expectedTitle, `preserves ${errorCode}`);
		assert.equal(JSON.stringify(sanitized).includes(plantedPath), false);
	}

	const liveSetupWaiting = sanitizeLanSettingsData({
		...rawSettings,
		updateView: {
			...rawAvailableView,
			state: 'recovery_required',
			liveSetupActive: true
		}
	});
	assert.equal(liveSetupWaiting.updateView.title, 'Repair waiting for storage setup');
	assert.equal(liveSetupWaiting.updateView.action.kind, 'refresh');

	const drainingSettings = sanitizeLanSettingsData({
		...rawSettings,
		updateView: {
			...rawAvailableView,
			state: 'updating',
			phase: 'waiting_for_disconnect',
			operation: {
				...rawAvailableView.operation,
				status: 'waiting_for_disconnect',
				drain: { phase: 'draining', quiet: 1, total: 2 }
			}
		}
	});
	assert.match(drainingSettings.updateView.step, /1\/2 quiet/);
});

test('LAN Start validates owned server generation and cutover rechecks saved access before retirement', async () =>
	fixture(async (root) => {
		const appDir = join(root, 'app');
		await atomicJson(join(appDir, 'package.json'), { name: 'saturday', version: '0.1.8' });
		const baseConfig = getInstallation();
		const managedConfig = {
			...baseConfig,
			mode: 'managed',
			code_root: appDir,
			code_owned: true,
			node_path: process.execPath
		};
		await atomicJson(process.env.SATURDAY_INSTALLATION_PATH, managedConfig);
		delete process.env.SATURDAY_PROJECT_ROOT;
		await initializeAccessSettings();
		const verifier = await passwordHash('cutover-check-password');
		await updateAccessSettings((current) => ({ ...current, allow_lan: true, password: verifier }));
		const config = getInstallation();
		const paths = operationPaths(config);
		const generation = randomUUID();
		await atomicJson(join(root, 'server.state', 'server.json'), {
			format: 'saturday.server',
			version: 1,
			installation_id: config.installation_id,
			pid: process.pid,
			child_pid: process.pid,
			port: 3456,
			url: 'http://127.0.0.1:3456',
			token: 'a'.repeat(64),
			generation,
			allow_lan: true,
			status: 'running',
			control_port: 3457,
			error: null
		});
		const local = await localCodeState(config);
		assert.equal(local.dirty, false);
		const checkId = randomUUID();
		const targetCommit = 'c'.repeat(40);
		await atomicJson(paths.check, {
			format: 'saturday.update-check',
			version: 1,
			purpose: 'update',
			id: checkId,
			installation_id: config.installation_id,
			checked_at: new Date().toISOString(),
			installed: config.build,
			local,
			target: {
				kind: 'development',
				ref: 'main',
				commit: targetCommit,
				available: true,
				requirements: {
					strict_port_api: 1,
					mcp_launcher_api: 1,
					installation_api: 1,
					access_api: 1,
					lan_api: 1
				}
			}
		});

		// Mismatched generation rejected at Start.
		await assert.rejects(
			queueCheckedUpdate(
				{ checkId, confirm: true, waitForDisconnect: true },
				{
					expectedServerGeneration: randomUUID(),
					initiatedBy: 'lan',
					spawnWorker: async () => process.pid
				}
			),
			(err) => err.code === 'SERVER_GENERATION_MISMATCH'
		);

		// Matching generation succeeds and marks initiated_by: 'lan'.
		const queued = await queueCheckedUpdate(
			{ checkId, confirm: true, waitForDisconnect: true },
			{
				expectedServerGeneration: generation,
				initiatedBy: 'lan',
				spawnWorker: async () => process.pid
			}
		);
		assert.equal(queued.status, 'queued');

		// Cutover recheck: disable password right after fence claim, before retirement.
		let retiredCalled = false;
		const stagedDir = join(root, 'staged-candidate');
		await atomicJson(join(stagedDir, 'package.json'), {
			name: 'saturday',
			version: '0.1.9',
			engines: { node: '>=22.13.0' },
			saturday: {
				installation_api: 1,
				access_api: 1,
				lan_api: 1,
				strict_port_api: 1,
				mcp_launcher_api: 1,
				node_minimum: '22.13.0',
				storage: {
					database: { format: 'saturday.database', minimumVersion: 1, currentVersion: 1 },
					manifest: { format: 'saturday.files', minimumVersion: 1, version: 1 }
				}
			}
		});
		await executeOperation(queued.id, {
			resolveTarget: async () => ({
				kind: 'development',
				ref: 'main',
				commit: targetCommit,
				available: true
			}),
			downloadSource: async () => ({ source: stagedDir }),
			copySource: async (src, dst) => {
				const pkg = await readFile(join(src, 'package.json'), 'utf8');
				await atomicJson(join(dst, 'package.json'), JSON.parse(pkg));
			},
			onRun: async () => {},
			onAfterFenceClaim: async () => {
				await updateAccessSettings((current) => ({ ...current, password: null }));
			},
			onAfterCommitExit: async () => {
				retiredCalled = true;
			},
			preflightOptions: {
				serverRecord: {
					pid: process.pid,
					child_pid: process.pid,
					generation,
					port: 3456,
					allow_lan: true
				},
				probeServer: async () => ({ ok: true })
			}
		});
		assert.equal(
			retiredCalled,
			false,
			'cutover must abort before retiring runtimes when saved access changed'
		);
		const finalStatus = operationStatus();
		assert.equal(finalStatus.status, 'failed');
		assert.equal(finalStatus.error_code, 'LAN_ACCESS_REVOKED');
		assert.equal(finalStatus.publication?.outcome, 'unchanged');
	}));
