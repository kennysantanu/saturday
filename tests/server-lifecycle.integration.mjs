import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer as createHttpServer } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
	withServerActivity,
	startServer,
	stopForUpdate,
	claimInstallationMaintenance,
	readMaintenanceRecord,
	reserveStartLock,
	serverPaths,
	serverSummary,
	probeDetails
} from '../src/lib/server/server-lifecycle.js';
import { connectedClients } from '../src/lib/server/installation-operations.js';
import { inspectProcessLeases } from '../src/lib/server/process-leases.js';
import { getInstallation } from '../src/lib/server/installation.js';
import { waitForCondition, waitForValue } from './helpers/wait-for.mjs';
const run = (script, args, env) =>
	new Promise((res, rej) => {
		const child = spawn(process.execPath, [script, ...args], {
			env,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '',
			stderr = '';
		child.stdout.on('data', (v) => (stdout += v));
		child.stderr.on('data', (v) => (stderr += v));
		child.once('error', rej);
		child.once('close', (status) => res({ status, stdout, stderr }));
	});
const pause = () => new Promise((res) => setTimeout(res, 100));
async function waitFor(check) {
	const deadline = Date.now() + 25000;
	while (Date.now() < deadline) {
		try {
			if (await check()) return;
		} catch {}
		await pause();
	}
	throw new Error('Server transition timed out.');
}
async function waitForConnectedClients(
	config,
	expected,
	label,
	{ timeoutMs = 10000, stableMs = 0 } = {}
) {
	const count = await waitForValue(
		label,
		() => connectedClients(config),
		(seen) => seen === expected,
		{
			timeoutMs,
			intervalMs: 100,
			describe: async (seen) => ({
				connectedClients: seen,
				leases: (await inspectProcessLeases(config, { includeSelf: false })).entries
			})
		}
	);
	assert.equal(count, expected, label);
	if (stableMs > 0) {
		assert.equal(await connectedClients(config), expected, `${label} (immediate check)`);
		await new Promise((res) => setTimeout(res, stableMs));
		assert.equal(await connectedClients(config), expected, `${label} (after ${stableMs}ms)`);
	}
}
async function waitForGenuineLease(config, pid, role, label) {
	await waitForCondition(
		label,
		async () => {
			const inspected = await inspectProcessLeases(config, { includeSelf: false });
			return inspected.entries.some(
				(e) => e.pid === pid && e.status === 'genuine' && e.role === role
			);
		},
		{
			timeoutMs: 10000,
			intervalMs: 100,
			describe: async () => (await inspectProcessLeases(config, { includeSelf: false })).entries
		}
	);
}
test('owned background server reuses, handles collisions, protects active work and restarts/stops through authenticated UI', async () => {
	const root = await mkdtemp(join(tmpdir(), 'saturday-server-'));
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: join(root, 'data', 'saturday.db'),
		SATURDAY_FILES_PATH: join(root, 'data', 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'data', 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
		SATURDAY_INSTALLATION_PATH: ''
	};
	const other = createHttpServer((request, response) => {
		response.setHeader('content-type', 'application/json');
		response.end(JSON.stringify({ app: 'unrelated' }));
	});
	await new Promise((res) => other.listen(0, '127.0.0.1', res));
	env.PORT = String(other.address().port);
	const prior = { ...process.env };
	let mcp;
	try {
		const setup = await run(
			'scripts/setup.mjs',
			['--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
			env
		);
		assert.equal(setup.status, 0, setup.stderr + setup.stdout);
		env.SATURDAY_INSTALLATION_PATH = JSON.parse(setup.stdout).descriptor_path;
		Object.assign(process.env, env);
		const started = await run('scripts/start.mjs', ['--background', '--json'], env);
		assert.equal(started.status, 0, started.stderr + started.stdout);
		const first = JSON.parse(started.stdout);
		assert.equal(first.created, true);
		assert.notEqual(new URL(first.url).port, env.PORT);
		const inspectedInitial = await inspectProcessLeases(getInstallation(), { includeSelf: false });
		const webLease = inspectedInitial.entries.find(
			(entry) => entry.status === 'genuine' && entry.role === 'web'
		);
		assert.ok(webLease, 'owned web server publishes v2 lease');
		assert.equal(
			await connectedClients(getInstallation()),
			0,
			'live web lease excluded from assistant count'
		);
		const reused = await run('scripts/start.mjs', ['--background', '--json'], env);
		assert.equal(reused.status, 0, reused.stderr + reused.stdout);
		assert.equal(JSON.parse(reused.stdout).created, false);
		assert.equal(JSON.parse(reused.stdout).generation, first.generation);
		assert.equal((await run('scripts/status.mjs', ['--json'], { ...env, PORT: '' })).status, 0);
		const activity = await withServerActivity(() =>
			run('scripts/start.mjs', ['restart', '--json'], env)
		);
		assert.equal(activity.status, 1);
		assert.match(activity.stdout, /data operation is running/);
		const settings = await fetch(`${first.url}/settings`);
		const cookie = settings.headers.get('set-cookie').split(';')[0];
		const html = await settings.text();
		assert.ok(html.includes('Restart server'));
		assert.ok(
			!html.includes(
				JSON.parse(await readFile(join(root, 'data', 'server.state', 'server.json'))).token
			)
		);
		const post = async (operation, headers = {}) =>
			fetch(`${first.url}/settings?/serverControl`, {
				method: 'POST',
				headers: {
					origin: first.url,
					'content-type': 'application/x-www-form-urlencoded',
					'x-sveltekit-action': 'true',
					...headers
				},
				body: new URLSearchParams({ operation, confirm: 'true' })
			});
		const unauthorized = await (await post('restart')).json();
		assert.equal(unauthorized.type, 'failure');
		assert.equal(unauthorized.status, 403);
		assert.equal(
			(await post('restart', { cookie, origin: 'https://unrelated.example' })).status,
			403
		);
		const startup = (cookieHeader) =>
			fetch(`${first.url}/settings?/loginStartup`, {
				method: 'POST',
				headers: {
					origin: first.url,
					'content-type': 'application/x-www-form-urlencoded',
					'x-sveltekit-action': 'true',
					...(cookieHeader ? { cookie: cookieHeader } : {})
				},
				body: ''
			});
		const deniedStartup = await (await startup()).json();
		assert.equal(deniedStartup.status, 403);
		const unchangedStartup = await (await startup(cookie)).json();
		assert.equal(unchangedStartup.type, 'success'); // Already disabled: no real login registration is created.
		assert.ok(html.includes('Check for updates'));
		assert.ok(html.includes('Uninstall Saturday'));
		const progress = await fetch(`${first.url}/settings/installation`, { headers: { cookie } });
		assert.equal(progress.status, 200);
		const unauthorizedInstall = await fetch(`${first.url}/settings?/installationOperation`, {
			method: 'POST',
			headers: {
				origin: first.url,
				'content-type': 'application/x-www-form-urlencoded',
				'x-sveltekit-action': 'true'
			},
			body: 'operation=uninstall&confirm=true'
		});
		assert.equal((await unauthorizedInstall.json()).status, 403);
		const staleInstall = await fetch(`${first.url}/settings?/installationOperation`, {
			method: 'POST',
			headers: {
				cookie,
				origin: first.url,
				'content-type': 'application/x-www-form-urlencoded',
				'x-sveltekit-action': 'true'
			},
			body: 'operation=update&confirm=true&check_id=unknown'
		});
		assert.equal((await staleInstall.json()).status, 409);
		const restarted = await post('restart', { cookie });
		assert.equal(restarted.status, 200);
		const response = await restarted.json();
		assert.equal(response.type, 'success');
		await waitFor(async () => {
			const health = await (await fetch(`${first.url}/health`)).json();
			return health.server_generation !== first.generation;
		});
		const updated = await fetch(`${first.url}/settings`);
		const newCookie = updated.headers.get('set-cookie').split(';')[0];
		await updated.text();

		// Settings notice distinguishes unverified unknown leases from genuine MCP leases.
		const checkPath = join(
			dirname(env.SATURDAY_INSTALLATION_PATH),
			'installation.state',
			'check.json'
		);
		await mkdir(dirname(checkPath), { recursive: true });
		await writeFile(
			checkPath,
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				id: '11111111-1111-4111-8111-111111111111',
				installation_id: first.installation_id,
				checked_at: new Date().toISOString(),
				local: { dirty: false },
				target: {
					kind: 'development',
					commit: 'e'.repeat(40),
					available: true,
					requirements: { strict_port_api: 1, mcp_launcher_api: 1 },
					url: 'https://example.invalid/commit'
				}
			})
		);
		const unknownSleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		await new Promise((res) => unknownSleeper.once('spawn', res));
		const unknownLeasePath = join(
			root,
			'data',
			'extensions',
			'processes',
			`${unknownSleeper.pid}.json`
		);
		await writeFile(unknownLeasePath, '{corrupt');
		try {
			const unverifiedHtml = await (await fetch(`${first.url}/settings`)).text();
			assert.ok(unverifiedHtml.includes('Assistant connection unverified'));
			assert.ok(unverifiedHtml.includes('Could not verify whether an assistant is connected'));
			assert.ok(unverifiedHtml.includes(String(unknownSleeper.pid)));
			assert.ok(unverifiedHtml.includes(unknownLeasePath));
			assert.equal(unverifiedHtml.includes('An assistant is connected to Saturday'), false);
		} finally {
			unknownSleeper.kill('SIGKILL');
			await new Promise((res) => unknownSleeper.once('exit', res));
			await rm(unknownLeasePath, { force: true });
		}
		const previewMcp = spawn(process.execPath, ['build/mcp/index.js'], {
			env,
			stdio: ['pipe', 'pipe', 'pipe']
		});
		const previewMcpLeasePath = join(
			root,
			'data',
			'extensions',
			'processes',
			`${previewMcp.pid}.json`
		);
		try {
			await waitFor(async () => existsSync(previewMcpLeasePath));
			const connectedHtml = await (await fetch(`${first.url}/settings`)).text();
			assert.ok(connectedHtml.includes('Assistant connected'));
			assert.ok(connectedHtml.includes('An assistant is connected to Saturday'));
			assert.ok(connectedHtml.includes('resume automatically on the new build'));
		} finally {
			previewMcp.kill('SIGTERM');
			await new Promise((res) => previewMcp.once('exit', res));
			await rm(checkPath, { force: true });
		}

		const stopped = await post('stop', { cookie: newCookie });
		assert.equal(stopped.status, 200);
		assert.equal((await stopped.json()).type, 'success');
		await waitFor(async () => {
			const result = await run('scripts/status.mjs', ['--json'], { ...env, PORT: '' });
			return result.status === 1;
		});
		assert.equal(
			(await (await fetch(`http://127.0.0.1:${env.PORT}/health`)).json()).app,
			'unrelated'
		);
		assert.equal(
			(await inspectProcessLeases(getInstallation(), { includeSelf: false })).entries.some(
				(entry) => entry.status === 'genuine' && entry.role === 'web'
			),
			false,
			'owned web stop removes its v2 lease'
		);
		// Real stdio MCP process stays available after the UI server stops.
		mcp = spawn(process.execPath, ['build/mcp/index.js'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
		let stderr = '';
		mcp.stderr.on('data', (v) => (stderr += v));
		const lines = createInterface({ input: mcp.stdout });
		const result = await new Promise((res, rej) => {
			const timeout = setTimeout(() => rej(new Error('MCP timed out: ' + stderr)), 10000);
			lines.on('line', (line) => {
				const message = JSON.parse(line);
				if (message.id === 1) {
					mcp.stdin.write(
						JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
					);
					mcp.stdin.write(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 3,
							method: 'tools/call',
							params: { name: 'get_saturday_info', arguments: {} }
						}) + '\n'
					);
				}
				if (message.id === 3) {
					try {
						assert.notEqual(message.result.isError, true);
						const info = JSON.parse(message.result.content[0].text);
						assert.equal(info.installation_id, first.installation_id);
						assert.ok(html.includes(info.dataset_id));
						assert.ok(html.includes(info.build.id));
						assert.equal(info.jobs, 0);
					} catch (error) {
						clearTimeout(timeout);
						rej(error);
						return;
					}
					mcp.stdin.write(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 2,
							method: 'tools/call',
							params: {
								name: 'create_job',
								arguments: { job_title: 'MCP without UI', company_name: 'Example' }
							}
						}) + '\n'
					);
				}
				if (message.id === 2) {
					clearTimeout(timeout);
					res(message.result);
				}
			});
			mcp.once('error', rej);
			mcp.stdin.write(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'initialize',
					params: {
						protocolVersion: '2025-11-25',
						capabilities: {},
						clientInfo: { name: 'local-test', version: '1' }
					}
				}) + '\n'
			);
		});
		assert.notEqual(result.isError, true);
		assert.ok(JSON.parse(result.content[0].text).id);
		const mcpLeasePath = join(root, 'data', 'extensions', 'processes', `${mcp.pid}.json`);
		assert.equal(existsSync(mcpLeasePath), true, 'MCP process publishes v2 lease');
		const mcpLease = JSON.parse(await readFile(mcpLeasePath, 'utf8'));
		assert.equal(mcpLease.lease_version, 2);
		assert.equal(mcpLease.role, 'mcp');
		assert.equal(await connectedClients(getInstallation()), 1);
		assert.equal(stderr.includes(mcpLease.secret), false, 'secret is never logged to stderr');
	} finally {
		if (mcp) {
			mcp.kill('SIGTERM');
			await new Promise((res) => mcp.once('close', res));
			assert.equal(
				existsSync(join(root, 'data', 'extensions', 'processes', `${mcp.pid}.json`)),
				false,
				'MCP SIGTERM removes its v2 lease'
			);
		}
		await run('scripts/start.mjs', ['stop', '--json'], env);
		await waitFor(async () => {
			try {
				const record = JSON.parse(
					await readFile(join(root, 'data', 'server.state', 'server.json'))
				);
				try {
					process.kill(record.pid, 0);
					return false;
				} catch {
					return true;
				}
			} catch {
				return true;
			}
		});
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await new Promise((res) => other.close(res));
		await rm(root, { recursive: true, force: true });
	}
});

test('production MCP EOF/SIGINT/SIGKILL and web SIGINT/forced-timeout shutdown honor process lease lifetime', async () => {
	const root = await mkdtemp(join(tmpdir(), 'saturday-lease-lifecycle-'));
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: join(root, 'data', 'saturday.db'),
		SATURDAY_FILES_PATH: join(root, 'data', 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'data', 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
		SATURDAY_INSTALLATION_PATH: ''
	};
	const prior = { ...process.env };
	const children = [];
	try {
		const setup = await run(
			'scripts/setup.mjs',
			['--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
			env
		);
		assert.equal(setup.status, 0, setup.stderr + setup.stdout);
		env.SATURDAY_INSTALLATION_PATH = JSON.parse(setup.stdout).descriptor_path;
		Object.assign(process.env, env);
		const config = getInstallation();
		const leasesDir = join(config.extension_state, 'processes');

		// 1. Built MCP stdin EOF triggers exit hook and removes lease without leaking secret on stdout.
		const mcpEof = spawn(process.execPath, ['build/mcp/index.js'], {
			env,
			stdio: ['pipe', 'pipe', 'pipe']
		});
		children.push(mcpEof);
		let mcpOut = '';
		mcpEof.stdout.on('data', (d) => (mcpOut += d));
		const eofLeasePath = join(leasesDir, `${mcpEof.pid}.json`);
		await waitFor(async () => existsSync(eofLeasePath));
		const eofLease = JSON.parse(await readFile(eofLeasePath, 'utf8'));
		await waitForConnectedClients(config, 1, 'MCP EOF connected client count to be 1');
		mcpEof.stdin.end();
		const eofExit = await new Promise((res) => mcpEof.once('exit', res));
		assert.equal(eofExit, 0);
		assert.equal(existsSync(eofLeasePath), false, 'MCP EOF removes its lease');
		assert.equal(mcpOut.includes(eofLease.secret), false);

		// 1b. Built MCP SIGINT triggers exit handler (130) and removes its v2 lease.
		const mcpInt = spawn(process.execPath, ['build/mcp/index.js'], {
			env,
			stdio: ['pipe', 'pipe', 'pipe']
		});
		children.push(mcpInt);
		const intLeasePath = join(leasesDir, `${mcpInt.pid}.json`);
		await waitFor(async () => existsSync(intLeasePath));
		await waitForConnectedClients(config, 1, 'MCP SIGINT connected client count to be 1');
		mcpInt.kill('SIGINT');
		const intExit = await new Promise((res) => mcpInt.once('exit', res));
		assert.equal(intExit, 130);
		assert.equal(existsSync(intLeasePath), false, 'MCP SIGINT removes its v2 lease');
		await waitForConnectedClients(config, 0, 'MCP SIGINT connected client count to return to 0');

		// 2. Built MCP SIGKILL leaves crash debris, which is ignored on death and synthetic PID reuse.
		const mcpKill = spawn(process.execPath, ['build/mcp/index.js'], {
			env,
			stdio: ['pipe', 'pipe', 'pipe']
		});
		children.push(mcpKill);
		const killLeasePath = join(leasesDir, `${mcpKill.pid}.json`);
		await waitFor(async () => existsSync(killLeasePath));
		mcpKill.kill('SIGKILL');
		await new Promise((res) => mcpKill.once('exit', res));
		assert.equal(existsSync(killLeasePath), true, 'SIGKILL leaves crash lease file');
		await waitForConnectedClients(config, 0, 'dead SIGKILL lease is ignored', {
			timeoutMs: 3000,
			stableMs: 300
		});
		const killLease = JSON.parse(await readFile(killLeasePath, 'utf8'));
		const reusedSleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		children.push(reusedSleeper);
		await new Promise((res) => reusedSleeper.once('spawn', res));
		await writeFile(
			join(leasesDir, `${reusedSleeper.pid}.json`),
			JSON.stringify({ ...killLease, pid: reusedSleeper.pid })
		);
		await waitForConnectedClients(config, 0, 'synthetic PID reuse with dead endpoint is ignored', {
			timeoutMs: 3000,
			stableMs: 300
		});

		// 3. Production web forced-timeout SIGTERM branch (7s) removes its own v2 lease.
		const probePort = createHttpServer();
		await new Promise((res) => probePort.listen(0, '127.0.0.1', res));
		const webPort = probePort.address().port;
		await new Promise((res) => probePort.close(res));

		const webProc = spawn(process.execPath, ['scripts/web.mjs'], {
			env: { ...env, PORT: String(webPort) },
			stdio: ['ignore', 'pipe', 'pipe']
		});
		children.push(webProc);
		let webOut = '';
		webProc.stdout.on('data', (d) => (webOut += d));
		await waitFor(async () => webOut.includes('Listening on'));
		const webLeasePath = join(leasesDir, `${webProc.pid}.json`);
		await waitFor(async () => existsSync(webLeasePath));
		await waitForGenuineLease(config, webProc.pid, 'web', 'web forced-timeout genuine v2 lease');
		// Hold an active (incomplete) HTTP request so server.closeIdleConnections() cannot drain it
		// and the 7s forced-timeout branch in scripts/web.mjs runs.
		const heldSocket = connect({ host: '127.0.0.1', port: webPort });
		heldSocket.on('error', () => {});
		await new Promise((res) => heldSocket.once('connect', res));
		heldSocket.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n');
		await new Promise((res) => setTimeout(res, 100));
		const stopStarted = Date.now();
		webProc.kill('SIGTERM');
		const webExit = await new Promise((res) => webProc.once('exit', res));
		const elapsed = Date.now() - stopStarted;
		heldSocket.destroy();
		assert.equal(webExit, 0);
		assert.ok(elapsed >= 6500, `expected forced-timeout shutdown (>=6500ms), got ${elapsed}ms`);
		assert.equal(existsSync(webLeasePath), false, 'web forced-timeout branch removes v2 lease');

		// 4. Production web SIGINT shutdown removes its own v2 lease.
		const probeIntPort = createHttpServer();
		await new Promise((res) => probeIntPort.listen(0, '127.0.0.1', res));
		const webIntPort = probeIntPort.address().port;
		await new Promise((res) => probeIntPort.close(res));

		const webIntProc = spawn(process.execPath, ['scripts/web.mjs'], {
			env: { ...env, PORT: String(webIntPort) },
			stdio: ['ignore', 'pipe', 'pipe']
		});
		children.push(webIntProc);
		let webIntOut = '';
		webIntProc.stdout.on('data', (d) => (webIntOut += d));
		await waitFor(async () => webIntOut.includes('Listening on'));
		const webIntLeasePath = join(leasesDir, `${webIntProc.pid}.json`);
		await waitFor(async () => existsSync(webIntLeasePath));
		await waitForGenuineLease(config, webIntProc.pid, 'web', 'web SIGINT genuine v2 lease');
		webIntProc.kill('SIGINT');
		const webIntExit = await new Promise((res) => webIntProc.once('exit', res));
		assert.equal(webIntExit, 0);
		assert.equal(existsSync(webIntLeasePath), false, 'web SIGINT shutdown removes v2 lease');
	} finally {
		for (const child of children) {
			if (child && child.exitCode === null && child.signalCode === null) {
				child.kill('SIGKILL');
				await new Promise((res) => child.once('exit', res));
			}
		}
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await rm(root, { recursive: true, force: true });
	}
});

test('strict-port update restart enforces exact port at both launch points, verifies probes, retries live unready supervisor after full cleanup, and keeps ordinary fallback', async () => {
	const root = await mkdtemp(join(tmpdir(), 'saturday-strict-restart-'));
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: join(root, 'data', 'saturday.db'),
		SATURDAY_FILES_PATH: join(root, 'data', 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'data', 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
		SATURDAY_INSTALLATION_PATH: ''
	};
	const prior = { ...process.env };
	const extraProcs = [];
	const listeners = [];
	try {
		const setup = await run(
			'scripts/setup.mjs',
			['--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
			env
		);
		assert.equal(setup.status, 0, setup.stderr + setup.stdout);
		env.SATURDAY_INSTALLATION_PATH = JSON.parse(setup.stdout).descriptor_path;
		Object.assign(process.env, env);
		const installation = getInstallation();

		// Bind an unrelated listener on port A.
		const unrelated = createHttpServer((_req, res) => res.end('keep-me-alive'));
		listeners.push(unrelated);
		await new Promise((r) => unrelated.listen(0, '127.0.0.1', r));
		const occupiedPort = unrelated.address().port;

		// 1. Launch point 1 (startServer strict): rejects PORT_OCCUPIED with no fallback, unrelated listener survives.
		await assert.rejects(
			startServer({
				requiredEndpoint: { port: occupiedPort, allowLan: false },
				strictPort: true,
				retryOnce: true
			}),
			(err) => err.code === 'PORT_OCCUPIED' && err.attempts === 1
		);
		assert.equal(await (await fetch(`http://127.0.0.1:${occupiedPort}`)).text(), 'keep-me-alive');

		// 2. Launch point 2 (runSupervisor --strict-port): fails with PORT_OCCUPIED, no fallback, unrelated listener survives.
		const supRun = await run(
			'scripts/start.mjs',
			['--supervise', String(occupiedPort), '--strict-port', '--expected-lan', 'false'],
			env
		);
		assert.equal(supRun.status, 0); // runSupervisor records failed state and exits cleanly.
		const failedRec = JSON.parse(await readFile(serverPaths().record, 'utf8'));
		assert.equal(failedRec.status, 'failed');
		assert.equal(failedRec.error_code, 'PORT_OCCUPIED');
		assert.equal(failedRec.port, occupiedPort);
		assert.equal(await (await fetch(`http://127.0.0.1:${occupiedPort}`)).text(), 'keep-me-alive');

		// 3. Ordinary start retains fallback on occupied port.
		env.PORT = String(occupiedPort);
		process.env.PORT = String(occupiedPort);
		const ordinary = await startServer();
		assert.notEqual(ordinary.port, occupiedPort, 'ordinary start falls back to another port');
		assert.equal(await (await fetch(`http://127.0.0.1:${occupiedPort}`)).text(), 'keep-me-alive');
		const fallbackPort = ordinary.port;
		await run('scripts/start.mjs', ['stop', '--json'], env);
		await waitFor(async () => {
			try {
				process.kill(ordinary.pid, 0);
				return false;
			} catch {
				return true;
			}
		});

		// 4. Live unready supervisor -> Attempt 1 observes it, stops it, waits for BOTH web child and supervisor exit AND controller.lock clearance, then Attempt 2 succeeds with NEW generation!
		const paths = serverPaths();
		const lockDir = join(paths.root, 'controller.lock');
		await mkdir(lockDir, { recursive: true });
		const fakeChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		extraProcs.push(fakeChild);
		let fakeChildExitedAt = null;
		fakeChild.once('exit', () => {
			fakeChildExitedAt = Date.now();
		});
		await new Promise((r) => fakeChild.once('spawn', r));

		const fakeSupScript = `
			import fs from 'node:fs';
			const childPid = Number(process.argv[1]);
			const lockDir = process.argv[2];
			const ownerFile = process.argv[3];
			process.on('SIGTERM', () => {
				setTimeout(() => {
					try { process.kill(childPid, 'SIGTERM'); } catch {}
					setTimeout(() => {
						try { fs.unlinkSync(ownerFile); } catch {}
						try { fs.rmdirSync(lockDir); } catch {}
						process.exit(0);
					}, 300);
				}, 300);
			});
			process.stdout.write('ready\\n');
			setInterval(() => {}, 60000);
		`;
		const fakeOwnerFile = join(lockDir, 'fake.owner');
		const fakeSup = spawn(
			process.execPath,
			['--input-type=module', '-e', fakeSupScript, String(fakeChild.pid), lockDir, fakeOwnerFile],
			{ stdio: ['ignore', 'pipe', 'ignore'] }
		);
		extraProcs.push(fakeSup);
		let fakeSupExitedAt = null;
		fakeSup.once('exit', () => {
			fakeSupExitedAt = Date.now();
		});
		await new Promise((resolveReady, rejectReady) => {
			let out = '';
			fakeSup.once('error', rejectReady);
			fakeSup.once('exit', (code, signal) =>
				rejectReady(new Error(`fakeSup exited before ready (${code ?? signal})`))
			);
			fakeSup.stdout.on('data', (chunk) => {
				out += chunk.toString();
				if (out.includes('ready')) resolveReady();
			});
		});
		await writeFile(fakeOwnerFile, '');

		const deadGen = '11111111-1111-4111-8111-111111111111';
		await writeFile(
			paths.record,
			JSON.stringify({
				format: 'saturday.server',
				version: 1,
				installation_id: installation.installation_id,
				pid: fakeSup.pid,
				child_pid: fakeChild.pid,
				port: fallbackPort,
				url: `http://127.0.0.1:${fallbackPort}`,
				token: 'a'.repeat(64),
				generation: deadGen,
				allow_lan: false,
				status: 'starting',
				control_port: 45123,
				error: null
			})
		);

		const held = await reserveStartLock();
		let retried;
		try {
			retried = await startServer({
				requiredEndpoint: {
					port: fallbackPort,
					allowLan: false,
					generation: '00000000-0000-4000-8000-000000000000'
				},
				expectedBuild: installation.build,
				heldStartLock: held,
				retryOnce: true,
				attemptTimeoutMs: 2500,
				cleanupTimeoutMs: 5000,
				budgetMs: 30000
			});
		} finally {
			await held.release();
		}
		assert.equal(
			retried.attempts,
			2,
			'recovered on second attempt after cleaning up live unready supervisor'
		);
		assert.equal(retried.port, fallbackPort);
		assert.notEqual(retried.generation, deadGen, 'Attempt 2 verified a brand-new generation');
		// Confirm both fake processes exited and previous controller.lock owner cleared before Attempt 2 succeeded.
		assert.equal(fakeSup.exitCode, 0, 'fake supervisor exited cleanly after cleanup');
		assert.equal(fakeChild.signalCode, 'SIGTERM', 'fake web child was terminated by SIGTERM');
		assert.notEqual(fakeSupExitedAt, null);
		assert.notEqual(fakeChildExitedAt, null);
		assert.equal(
			existsSync(fakeOwnerFile),
			false,
			'previous controller.lock owner cleared before retry'
		);

		// 5. Probe mismatch (wrong build ID and wrong commit) fails without retrying.
		await assert.rejects(
			startServer({
				requiredEndpoint: { port: fallbackPort, allowLan: false },
				expectedBuild: { id: 'dev.000000000000', commit: '0'.repeat(40) },
				retryOnce: true,
				attemptTimeoutMs: 1500
			}),
			(err) => err.code === 'BUILD_MISMATCH' && err.attempts === 1
		);

		// Stop the running server.
		await run('scripts/start.mjs', ['stop', '--json'], env);
		await waitFor(async () => {
			try {
				process.kill(retried.pid, 0);
				return false;
			} catch {
				return true;
			}
		});

		// 6. Retry exhaustion when both attempts time out (must fail with attempts === 2, never pass on success, and clean up the final failed supervisor).
		const exhausted = await startServer({
			requiredEndpoint: { port: fallbackPort, allowLan: false },
			expectedBuild: installation.build,
			retryOnce: true,
			attemptTimeoutMs: 50,
			cleanupTimeoutMs: 5000,
			budgetMs: 20000
		}).then(
			() => ({ ok: true }),
			(err) => ({ ok: false, code: err.code, attempts: err.attempts, message: err.message })
		);
		assert.equal(
			exhausted.ok,
			false,
			'retry exhaustion test must not silently pass when startup succeeds'
		);
		assert.equal(
			exhausted.code,
			'STARTUP_TIMEOUT',
			`expected STARTUP_TIMEOUT on exhaustion: ${JSON.stringify(exhausted)}`
		);
		assert.equal(
			exhausted.attempts,
			2,
			`expected 2 attempts on exhaustion: ${JSON.stringify(exhausted)}`
		);
		assert.equal(
			serverSummary().managed,
			false,
			'final failed supervisor is cleaned up before retry exhaustion rejects'
		);
		assert.equal(
			existsSync(lockDir),
			false,
			'controller.lock is cleared before retry exhaustion rejects'
		);
		await run('scripts/start.mjs', ['stop', '--json'], env).catch(() => {});
		await waitFor(async () => {
			try {
				const rec = JSON.parse(await readFile(serverPaths().record, 'utf8'));
				try {
					process.kill(rec.pid, 0);
					return false;
				} catch {
					return true;
				}
			} catch {
				return true;
			}
		});

		// 7. Dead-owner controller.lock (SIGKILL / power loss / Windows non-cooperative kill) is treated as clear and reclaimed.
		const deadOwnerProc = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
		await new Promise((r) => deadOwnerProc.once('exit', r));
		await mkdir(lockDir, { recursive: true });
		const deadOwnerFile = join(
			lockDir,
			`${deadOwnerProc.pid}-11111111-1111-4111-8111-111111111111.owner`
		);
		await writeFile(deadOwnerFile, '');
		const reclaimed = await startServer({
			requiredEndpoint: { port: fallbackPort, allowLan: false },
			expectedBuild: installation.build,
			strictPort: true,
			retryOnce: true
		});
		assert.equal(reclaimed.created, true, 'dead-owner lock reclaim launches a fresh supervisor');
		assert.equal(
			reclaimed.port,
			fallbackPort,
			'dead-owner controller.lock reclaimed for Retry start'
		);
		assert.equal(existsSync(deadOwnerFile), false, 'stale dead owner file removed during reclaim');

		// 8. Retry start when Saturday is already running on another port explains the running address.
		// Also confirm probeDetails does not fatally fail with BINDING_MISMATCH while a starting supervisor has not yet written allow_lan.
		const startingLanProbe = await probeDetails(
			{
				port: fallbackPort,
				url: `http://127.0.0.1:${fallbackPort}`,
				status: 'starting',
				generation: '33333333-3333-4333-8333-333333333333'
			},
			{ requiredEndpoint: { port: fallbackPort, allowLan: true } }
		);
		assert.equal(startingLanProbe.ok, false);
		assert.equal(startingLanProbe.fatal, false);
		assert.equal(startingLanProbe.code, 'HEALTH_UNAVAILABLE');

		await assert.rejects(
			startServer({
				requiredEndpoint: { port: occupiedPort, allowLan: false },
				expectedBuild: installation.build,
				strictPort: true,
				retryOnce: true
			}),
			(err) =>
				err.code === 'BINDING_MISMATCH' &&
				err.message.includes(String(fallbackPort)) &&
				err.message.includes(String(occupiedPort)) &&
				err.message.includes('already running')
		);

		// Stop server and confirm a LIVE-owner controller.lock remains protected.
		await run('scripts/start.mjs', ['stop', '--json'], env);
		await waitFor(async () => {
			try {
				process.kill(reclaimed.pid, 0);
				return false;
			} catch {
				return true;
			}
		});
		const liveOwnerProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore'
		});
		extraProcs.push(liveOwnerProc);
		await new Promise((r) => liveOwnerProc.once('spawn', r));
		await mkdir(lockDir, { recursive: true });
		const liveOwnerFile = join(
			lockDir,
			`${liveOwnerProc.pid}-22222222-2222-4222-8222-222222222222.owner`
		);
		await writeFile(liveOwnerFile, '');
		await assert.rejects(
			startServer({
				requiredEndpoint: { port: fallbackPort, allowLan: false },
				expectedBuild: installation.build,
				strictPort: true,
				retryOnce: true
			}),
			(err) => err.code === 'CLEANUP_INCOMPLETE'
		);
		liveOwnerProc.kill('SIGKILL');
		await new Promise((r) => liveOwnerProc.once('exit', r));

		// Verify real supervisor /stop-for-update validates controller's live claim and retains sole claim ownership.
		const startedForUpdate = await startServer({
			requiredEndpoint: { port: fallbackPort, allowLan: false },
			expectedBuild: installation.build,
			strictPort: true
		});
		assert.equal(startedForUpdate.managed, true);
		const opId = '44444444-4444-4444-8444-444444444444';
		const claim = await claimInstallationMaintenance({
			persistent: false,
			operationId: opId,
			drainDeadline: Date.now() + 10000
		});
		try {
			// Wrong generation is rejected without stopping supervisor.
			await assert.rejects(
				stopForUpdate({
					operationId: opId,
					expectedGeneration: '55555555-5555-4555-8555-555555555555',
					token: claim.token
				}),
				{ code: 'SERVER_GENERATION_MISMATCH' }
			);
			// Wrong maintenance token is rejected by the supervisor.
			await assert.rejects(
				stopForUpdate({
					operationId: opId,
					expectedGeneration: startedForUpdate.generation,
					token: '0'.repeat(64)
				}),
				{ code: 'INVALID_MAINTENANCE_CLAIM' }
			);
			// Valid live claim stops the owned supervisor and child while keeping maintenance.json owned by the controller!
			const stopped = await stopForUpdate({
				operationId: opId,
				expectedGeneration: startedForUpdate.generation,
				token: claim.token
			});
			assert.equal(stopped.accepted, true);
			assert.equal(stopped.managed, true);
			await waitFor(async () => {
				try {
					process.kill(startedForUpdate.pid, 0);
					return false;
				} catch {
					return true;
				}
			});
			const stillOwned = readMaintenanceRecord();
			assert.equal(
				stillOwned?.token,
				claim.token,
				'controller retains sole ownership of maintenance.json'
			);
			assert.equal(stillOwned?.persistent, false);
		} finally {
			await claim.release();
		}
	} finally {
		for (const p of extraProcs) {
			if (p && p.exitCode === null && p.signalCode === null) {
				p.kill('SIGKILL');
				await new Promise((r) => p.once('exit', r));
			}
		}
		for (const s of listeners) {
			s.closeAllConnections?.();
			await new Promise((r) => s.close(r));
		}
		await run('scripts/start.mjs', ['stop', '--json'], env).catch(() => {});
		for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
		Object.assign(process.env, prior);
		await rm(root, { recursive: true, force: true });
	}
});

test(
	'strict-port restart kills a SIGTERM-ignoring web child when supervisor is signalled during failure shutdown and completes attempt 2',
	{ skip: process.platform === 'win32' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'saturday-sigterm-child-'));
		const env = {
			...process.env,
			SATURDAY_PROJECT_ROOT: resolve('.'),
			SATURDAY_DB_PATH: join(root, 'data', 'saturday.db'),
			SATURDAY_FILES_PATH: join(root, 'data', 'files'),
			SATURDAY_EXTENSION_STATE_PATH: join(root, 'data', 'extensions'),
			SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
			SATURDAY_INSTALLATION_PATH: ''
		};
		const prior = { ...process.env };
		let attempt1ChildPid = null;
		try {
			const setup = await run(
				'scripts/setup.mjs',
				['--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
				env
			);
			assert.equal(setup.status, 0, setup.stderr + setup.stdout);
			const descriptorPath = JSON.parse(setup.stdout).descriptor_path;
			const descriptor = JSON.parse(await readFile(descriptorPath, 'utf8'));

			// Pick an available port for strict-port restart.
			const portProbe = createHttpServer();
			await new Promise((r) => portProbe.listen(0, '127.0.0.1', r));
			const targetPort = portProbe.address().port;
			await new Promise((r) => portProbe.close(r));

			// Point a temporary code_root to real scripts/start.mjs and a test scripts/web.mjs:
			// Attempt 1 holds targetPort unready and ignores SIGTERM; Attempt 2 serves valid /health.
			const codeRoot = join(root, 'code-root');
			await mkdir(join(codeRoot, 'scripts'), { recursive: true });
			await mkdir(join(codeRoot, 'build'), { recursive: true });
			await writeFile(join(codeRoot, 'build', 'index.js'), 'export {};\n');
			await writeFile(
				join(codeRoot, 'scripts', 'start.mjs'),
				`await import(${JSON.stringify(pathToFileURL(resolve('scripts/start.mjs')).href)});\n`
			);
			const attempt1InfoPath = join(root, 'attempt1-web.json');
			const sigtermFlagPath = join(root, 'attempt1-sigterm.flag');
			const webScript = `
import { createServer } from 'node:http';
import { existsSync, writeFileSync } from 'node:fs';

const port = Number(process.env.PORT);
const attempt1InfoPath = ${JSON.stringify(attempt1InfoPath)};
const sigtermFlagPath = ${JSON.stringify(sigtermFlagPath)};
const installationId = ${JSON.stringify(descriptor.installation_id)};
const buildInfo = ${JSON.stringify(descriptor.build)};

if (!existsSync(attempt1InfoPath)) {
	process.on('SIGTERM', () => {
		writeFileSync(sigtermFlagPath, String(Date.now()));
	});
	const server = createServer((_req, res) => {
		res.writeHead(503, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ app: 'saturday', status: 'unavailable' }));
	});
	server.listen(port, '127.0.0.1', () => {
		writeFileSync(
			attempt1InfoPath,
			JSON.stringify({
				pid: process.pid,
				port,
				generation: process.env.SATURDAY_SERVER_GENERATION
			})
		);
	});
	setInterval(() => {}, 60000);
} else {
	const server = createServer((req, res) => {
		if (req.url === '/health') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					app: 'saturday',
					status: 'ready',
					storage: { ok: true },
					installation_id: installationId,
					server_generation: process.env.SATURDAY_SERVER_GENERATION,
					allow_lan: process.env.SATURDAY_RUNNING_ALLOW_LAN === 'true',
					build: buildInfo
				})
			);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	server.listen(port, '127.0.0.1');
	const stop = () => {
		server.closeAllConnections?.();
		server.close(() => process.exit(0));
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
}
`;
			await writeFile(join(codeRoot, 'scripts', 'web.mjs'), webScript);
			descriptor.code_root = codeRoot;
			await writeFile(descriptorPath, JSON.stringify(descriptor, null, 2));

			env.SATURDAY_PROJECT_ROOT = codeRoot;
			env.SATURDAY_INSTALLATION_PATH = descriptorPath;
			Object.assign(process.env, env);

			// launch() times out at 15s and enters finish() -> halt() (SIGTERM + 8s SIGKILL).
			// attemptTimeoutMs: 17000 triggers cleanupOwnedSupervisor's SIGTERM right during failure shutdown.
			const retried = await startServer({
				requiredEndpoint: { port: targetPort, allowLan: false },
				expectedBuild: descriptor.build,
				strictPort: true,
				retryOnce: true,
				attemptTimeoutMs: 17000,
				cleanupTimeoutMs: 15000,
				budgetMs: 45000
			});

			assert.equal(existsSync(attempt1InfoPath), true, 'attempt 1 web child started');
			const attempt1Info = JSON.parse(await readFile(attempt1InfoPath, 'utf8'));
			attempt1ChildPid = attempt1Info.pid;
			assert.equal(
				existsSync(sigtermFlagPath),
				true,
				'attempt 1 web child received and ignored SIGTERM during supervisor failure shutdown'
			);
			assert.throws(
				() => process.kill(attempt1Info.pid, 0),
				{ code: 'ESRCH' },
				'attempt 1 SIGTERM-ignoring web child was killed by supervisor SIGKILL'
			);
			assert.equal(retried.attempts, 2, 'attempt 2 ran and succeeded after full cleanup');
			assert.equal(retried.port, targetPort);
			assert.notEqual(retried.generation, attempt1Info.generation);
			assert.equal(retried.managed, true);

			// Stop attempt 2 and confirm controller.lock is clear.
			await run('scripts/start.mjs', ['stop', '--json'], env);
			const lockDir = join(serverPaths().root, 'controller.lock');
			await waitFor(async () => {
				try {
					process.kill(retried.pid, 0);
					return false;
				} catch {
					return !existsSync(lockDir);
				}
			});
			assert.equal(existsSync(lockDir), false, 'controller.lock is clear after shutdown');
		} finally {
			if (attempt1ChildPid) {
				try {
					process.kill(attempt1ChildPid, 'SIGKILL');
				} catch {
					// Already dead.
				}
			}
			await run('scripts/start.mjs', ['stop', '--json'], env).catch(() => {});
			for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
			Object.assign(process.env, prior);
			await rm(root, { recursive: true, force: true });
		}
	}
);
