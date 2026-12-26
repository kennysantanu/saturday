import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { request } from 'node:http';
import puppeteer from 'puppeteer';
import { phoneAddresses } from '../src/lib/server/access-network.js';
const exec = promisify(execFile);
async function waitFor(check) {
	const end = Date.now() + 25000;
	while (Date.now() < end) {
		try {
			if (await check()) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error('LAN transition timed out.');
}
function http(base, path, { method = 'GET', fields, headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const body = fields ? new URLSearchParams(fields).toString() : undefined;
		const req = request(
			new URL(path, base),
			{
				method,
				headers: {
					accept: 'text/html',
					...(fields !== undefined
						? {
								'content-type': 'application/x-www-form-urlencoded',
								'content-length': Buffer.byteLength(body)
							}
						: {}),
					...headers
				}
			},
			(res) => {
				let text = '';
				res.setEncoding('utf8');
				res.on('data', (c) => (text += c));
				res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
			}
		);
		req.setTimeout(2000, () => req.destroy(new Error('HTTP timeout')));
		req.on('error', reject);
		req.end(body);
	});
}
test('LAN opt-in, pending restart, all password modes, actual network origins, and remote host-control isolation', async (t) => {
	const candidates = phoneAddresses(3000).filter((a) => !a.virtual);
	if (!candidates.length)
		return t.skip('No external IPv4 interface is available; actual-address testing requires one.');
	if (!existsSync(await puppeteer.executablePath()))
		return t.skip('Chrome is required for LAN Settings workflow verification.');
	const root = await mkdtemp(join(tmpdir(), 'saturday-lan-'));
	const socket = createServer();
	await new Promise((r) => socket.listen(0, '127.0.0.1', r));
	const port = socket.address().port;
	await new Promise((r) => socket.close(r));
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: join(root, 'saturday.db'),
		SATURDAY_FILES_PATH: join(root, 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
		SATURDAY_INSTALLATION_PATH: '',
		PORT: String(port),
		ADDRESS_HEADER: 'x-forwarded-for',
		HOST_HEADER: 'x-forwarded-host',
		PROTOCOL_HEADER: 'x-forwarded-proto'
	};
	const run = async (file, ...args) =>
		JSON.parse(
			(await exec(process.execPath, [file, ...args], { env, maxBuffer: 1024 * 1024 })).stdout
		);
	const settings = async () => JSON.parse(await readFile(join(root, 'access.json')));
	const status = () => run('scripts/access.mjs', 'status', '--json');
	let browser,
		stage = 'setup';
	const local = `http://127.0.0.1:${port}`;
	let lan = `http://${candidates[0].address}:${port}`;
	try {
		const setup = await run(
			'scripts/setup.mjs',
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		);
		env.SATURDAY_INSTALLATION_PATH = setup.descriptor_path;
		await run('scripts/start.mjs', '--background', '--json');
		assert.equal((await status()).effective_allow_lan, false);
		await assert.rejects(http(lan, '/jobs'));
		await assert.rejects(run('scripts/access.mjs', 'lan', '--enable'));
		assert.equal((await settings()).allow_lan, false);
		const cliEnabled = await run('scripts/access.mjs', 'lan', '--enable', '--confirm');
		assert.equal(cliEnabled.saved_allow_lan, true);
		assert.equal(cliEnabled.effective_allow_lan, false);
		assert.equal(cliEnabled.restart_required, true);
		assert.equal(cliEnabled.server_stopped, false);
		await run('scripts/access.mjs', 'lan', '--disable');
		assert.equal((await status()).restart_required, false);
		browser = await puppeteer.launch({ headless: true, protocolTimeout: 10000 });
		const desktop = await browser.newPage();
		await desktop.setViewport({ width: 1280, height: 960 });
		await desktop.goto(local + '/settings#lan', { waitUntil: 'networkidle0' });
		await desktop.click('#lan button[type="button"]');
		await desktop.waitForSelector('[role="dialog"]');
		assert.ok(
			(await desktop.$eval('[role="dialog"]', (e) => e.innerText)).includes('HTTP does not encrypt')
		);
		await desktop.click('[role="dialog"] button[type="button"]');
		await desktop.waitForSelector('[role="dialog"]', { hidden: true });
		assert.equal(
			(await settings()).allow_lan,
			false,
			'cancelling must not change saved preference'
		);
		const unconfirmed = await http(local, '/settings?/lan', {
			method: 'POST',
			fields: { operation: 'enable' },
			headers: { origin: local }
		});
		assert.equal(unconfirmed.status, 400);
		await desktop.click('#lan button[type="button"]');
		await desktop.waitForSelector('button[form="allow-lan"]', { visible: true });
		await desktop.click('button[form="allow-lan"]');
		await desktop.waitForFunction(() =>
			document.body.innerText.includes('Restart Saturday to apply this change?')
		);
		const later = await desktop.evaluateHandle(() =>
			[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Later')
		);
		await later.asElement().click();
		await desktop.waitForNetworkIdle();
		assert.equal((await status()).saved_allow_lan, true);
		assert.equal((await status()).effective_allow_lan, false);
		assert.equal((await status()).restart_required, true);
		assert.equal((await run('scripts/start.mjs', '--background', '--json')).created, false);
		await assert.rejects(
			http(lan, '/jobs'),
			'opening a running instance must not apply pending LAN'
		);
		stage = 'apply LAN';
		await desktop.click('#lan-restart button');
		await waitFor(async () => (await status()).effective_allow_lan === true);
		await desktop.waitForSelector('#phone-address-0');
		await desktop.waitForNetworkIdle();
		lan = (await status()).phone_addresses.find((a) => a.address === candidates[0].address).url;
		assert.equal((await http(lan, '/jobs')).status, 200);
		assert.equal((await http(lan, '/health')).status, 404);
		assert.equal(
			(await http(lan, '/jobs', { headers: { host: 'evil.example:' + port } })).status,
			421
		);
		assert.equal(
			(
				await http(lan, '/jobs/new', {
					method: 'POST',
					fields: { job_title: 'No CSRF', company_name: 'No' },
					headers: { origin: 'http://evil.example' }
				})
			).status,
			403
		);
		const workflowChange = await http(lan, '/settings?/workflow', {
			method: 'POST',
			fields: { kind: 'add', name: 'LAN workflow stage' },
			headers: { origin: lan, accept: 'text/html' }
		});
		assert.equal(workflowChange.status, 200, 'workflow data controls remain available on LAN');
		assert(workflowChange.text.includes('LAN workflow stage'));
		// Plant a saved operation receipt on disk to verify remote Settings loaders never leak receipt fields.
		const opStateDir = join(root, 'installation.state');
		await mkdir(opStateDir, { recursive: true });
		const plantedGeneration = '99999999-8888-4777-8666-555555555555';
		const plantedCommit = 'd'.repeat(40);
		await writeFile(
			join(opStateDir, 'operation.json'),
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
				revision: 7,
				installation_id: setup.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'restart_failed',
				check_id: '11111111-2222-4333-8444-555555555555',
				consumed_check_id: '11111111-2222-4333-8444-555555555555',
				step: 'Port occupied',
				error: 'Port occupied',
				error_code: 'PORT_OCCUPIED',
				previous_build: { version: '0.1.7', id: 'dev.000000000000', commit: '0'.repeat(40) },
				target_build: {
					version: '0.1.8',
					id: `dev.${plantedCommit.slice(0, 12)}`,
					commit: plantedCommit
				},
				committed_target: {
					version: '0.1.8',
					id: `dev.${plantedCommit.slice(0, 12)}`,
					commit: plantedCommit
				},
				original_endpoint: { port, allowLan: true, generation: plantedGeneration },
				publication: { outcome: 'committed', committed_at: new Date().toISOString() },
				readiness: { verified: false, error: 'Port occupied', attempts: 2 },
				live_setup: { pid: process.pid, started_at: new Date().toISOString() },
				poll_url: 'http://127.0.0.1:41234/status?id=planted',
				started_at: new Date().toISOString(),
				completed_at: new Date().toISOString()
			})
		);
		const forbiddenRemoteReceiptStrings = [
			'updateView',
			'liveSetupActive',
			'serverGeneration',
			'original_endpoint',
			'publication',
			'readiness',
			'live_setup',
			'live_setup_active',
			'previous_build',
			'target_build',
			'committed_target',
			'consumed_check_id',
			plantedGeneration,
			plantedCommit
		];
		const phoneSettings = await http(lan, '/settings');
		assert.equal(phoneSettings.status, 200);
		assert.ok(
			!(phoneSettings.headers['set-cookie'] ?? []).some((c) => c.startsWith('saturday-control-'))
		);
		assert.equal(
			phoneSettings.text.includes('data-update-status-region'),
			false,
			'remote passwordless Settings HTML excludes updateView'
		);
		for (const needle of forbiddenRemoteReceiptStrings) {
			assert.equal(
				phoneSettings.text.includes(needle),
				false,
				`remote passwordless Settings HTML excludes ${needle}`
			);
		}
		const phoneData = await http(lan, '/settings/__data.json', {
			headers: { accept: 'application/json' }
		});
		assert.equal(phoneData.status, 200);
		for (const needle of forbiddenRemoteReceiptStrings) {
			assert.equal(
				phoneData.text.includes(needle),
				false,
				`remote passwordless framework data excludes ${needle}`
			);
		}
		const localData = await http(local, '/settings/__data.json', {
			headers: { accept: 'application/json' }
		});
		assert.equal(localData.status, 200);
		assert.equal(
			localData.text.includes('updateView'),
			true,
			'authorized loopback framework data includes updateView'
		);
		await desktop.goto(local + '/settings#lan', { waitUntil: 'networkidle0' });
		await desktop.evaluate(() =>
			Object.defineProperty(navigator, 'clipboard', {
				configurable: true,
				value: { writeText: () => Promise.reject(new Error('Clipboard unavailable')) }
			})
		);
		const copy = await desktop.evaluateHandle(() =>
			[...document.querySelectorAll('#lan button')].find(
				(b) => b.textContent?.trim() === 'Copy phone address'
			)
		);
		await copy.asElement().click();
		await desktop.waitForFunction(() =>
			document.body.innerText.includes('Select the address text')
		);
		await desktop.$eval('#lan', (e) => e.scrollIntoView());
		await desktop.screenshot({ path: '/tmp/saturday-lan-desktop.png' });
		const blockHostControls = async () => {
			const cookie = (await desktop.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
			const headers = {
				cookie,
				host: new URL(local).host,
				origin: local,
				'x-forwarded-for': '127.0.0.1',
				'x-forwarded-host': new URL(local).host,
				'x-forwarded-proto': 'http',
				'x-saturday-protocol': 'https'
			};
			for (const [path, fields] of [
				['/settings?/lan', { operation: 'disable' }],
				['/settings?/password', { operation: 'timeout', hours: '2' }],
				['/settings?/serverControl', { operation: 'stop', confirm: 'true' }],
				['/settings?/loginStartup', {}],
				['/settings?/openFolder', {}],
				['/settings?/checkUpdates', {}],
				['/settings?/startUpdate', { check_id: 'x', confirm: 'true' }],
				['/settings?/retryUpdateStart', { operation_id: 'x' }],
				['/settings?/installationOperation', { operation: 'uninstall', confirm: 'true' }]
			])
				assert.equal(
					(await http(lan, path, { method: 'POST', fields, headers })).status,
					403,
					path
				);
			assert.equal((await http(lan, '/settings/installation', { headers })).status, 403);
			assert.equal((await http(lan, '/health', { headers })).status, 404);
		};
		await blockHostControls();
		stage = 'protect LAN';
		await desktop.goto(local + '/settings#password', { waitUntil: 'networkidle0' });
		await desktop.click('details:has(#enable-password) > summary');
		await desktop.type('#enable-password', '7');
		await desktop.type('#enable-confirm', '7');
		await desktop.click('form[action="?/password"] button[type="submit"]');
		await desktop.waitForSelector('#logout-all');
		await desktop.waitForNetworkIdle();
		await blockHostControls();
		assert.equal(
			(await http(lan, '/jobs', { headers: { accept: 'application/json' } })).status,
			401
		);
		const context = await browser.createBrowserContext(),
			phone = await context.newPage();
		await phone.setViewport({ width: 390, height: 844 });
		await phone.goto(lan + '/settings', { waitUntil: 'networkidle0' });
		assert.ok(phone.url().includes('/signin'));
		await phone.type('#signin-password', '7');
		await phone.click('button[type="submit"]');
		await phone.waitForFunction(() => location.pathname === '/settings');
		await phone.waitForNetworkIdle();
		// A LAN client sees LAN status read-only: no enable/disable controls at all.
		assert.equal(
			await phone.evaluate(() =>
				[...document.querySelectorAll('#lan button')].some((b) => /LAN access/.test(b.textContent))
			),
			false
		);
		// Signed-in remote Settings HTML and framework data exclude updateView and host update receipt details; Updates remain loopback-only.
		assert.equal(
			await phone.evaluate(() => Boolean(document.querySelector('[data-update-status-region]'))),
			false,
			'signed-in remote Settings HTML excludes updateView'
		);
		const signedInPhoneCookie = (await phone.cookies())
			.map((c) => `${c.name}=${c.value}`)
			.join('; ');
		const signedInRemoteHtml = await http(lan, '/settings', {
			headers: { cookie: signedInPhoneCookie }
		});
		assert.equal(signedInRemoteHtml.status, 200);
		assert.equal(signedInRemoteHtml.text.includes('data-update-status-region'), false);
		for (const needle of forbiddenRemoteReceiptStrings) {
			assert.equal(
				signedInRemoteHtml.text.includes(needle),
				false,
				`signed-in remote Settings HTML excludes ${needle}`
			);
		}
		const signedInRemoteData = await http(lan, '/settings/__data.json', {
			headers: { cookie: signedInPhoneCookie, accept: 'application/json' }
		});
		assert.equal(signedInRemoteData.status, 200);
		for (const needle of forbiddenRemoteReceiptStrings) {
			assert.equal(
				signedInRemoteData.text.includes(needle),
				false,
				`signed-in remote framework data excludes ${needle}`
			);
		}
		await rm(join(opStateDir, 'operation.json'), { force: true });
		assert.equal(
			await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
			true
		);
		await phone.$eval('#lan', (e) => e.scrollIntoView());
		await phone.screenshot({ path: '/tmp/saturday-lan-mobile.png' });
		await phone.goto(lan + '/jobs/new', { waitUntil: 'networkidle0' });
		await phone.type('input[name="job_title"]', 'Phone LAN capture');
		await phone.type('input[name="company_name"]', 'Network test');
		await phone.click('button[type="submit"]');
		await phone.waitForFunction(() =>
			document.querySelector('h1')?.textContent?.includes('Phone LAN capture')
		);
		await phone.goto(lan + '/documents', { waitUntil: 'networkidle0' });
		const file = join(root, 'phone-upload.txt');
		await writeFile(file, 'LAN upload and download');
		await (await phone.$('input[type="file"]')).uploadFile(file);
		await phone.waitForFunction(() =>
			[...document.querySelectorAll('a')].some((a) => a.textContent?.includes('phone-upload.txt'))
		);
		const href = await phone.evaluate(() =>
			[...document.querySelectorAll('a')]
				.find((a) => a.textContent?.includes('phone-upload.txt'))
				.getAttribute('href')
		);
		const docId = href.split('/').pop().split('?')[0];
		const phoneCookie = (await phone.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
		const download = await http(lan, `/api/files/${docId}?scope=documents`, {
			headers: { cookie: phoneCookie }
		});
		assert.equal(download.status, 200);
		assert.equal(download.text, 'LAN upload and download');
		await phone.goto(lan + '/settings#password', { waitUntil: 'networkidle0' });
		await Promise.all([
			phone.waitForNavigation({ waitUntil: 'networkidle0' }),
			phone.click('form[action="?/logout"] button')
		]);
		assert.ok(phone.url().includes('/signin'));
		stage = 'disable LAN';
		await phone.type('#signin-password', '7');
		await phone.click('button[type="submit"]');
		await phone.waitForFunction(() => location.pathname !== '/signin');
		await phone.goto(lan + '/settings#password', { waitUntil: 'networkidle0' });
		const logoutAll = await phone.evaluateHandle(() =>
			[...document.querySelectorAll('button')].find(
				(b) => b.textContent?.trim() === 'Log out all devices'
			)
		);
		await logoutAll.asElement().click();
		await phone.waitForSelector('[role="dialog"]');
		await Promise.all([
			phone.waitForNavigation({ waitUntil: 'networkidle0' }),
			phone.click('button[form="logout-all"]')
		]);
		assert.ok(phone.url().includes('/signin'));
		await desktop.bringToFront();
		await desktop.goto(local + '/settings#lan', { waitUntil: 'networkidle0' });
		assert.ok(
			desktop.url().includes('/signin'),
			'phone logout-all must revoke the desktop login too'
		);
		await desktop.type('#signin-password', '7');
		await desktop.click('button[type="submit"]');
		await desktop.waitForFunction(() => location.pathname === '/settings');
		await desktop.waitForNetworkIdle();
		await desktop.click('#lan form[action="?/lan"] button');
		await desktop.waitForFunction(() =>
			document.body.innerText.includes('Restart Saturday to apply this change?')
		);
		const laterDisable = await desktop.evaluateHandle(() =>
			[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Later')
		);
		await laterDisable.asElement().click();
		await desktop.waitForNetworkIdle();
		assert.equal((await status()).effective_allow_lan, true);
		assert.equal((await status()).saved_allow_lan, false);
		assert.equal((await http(lan, '/signin')).status, 200);
		await desktop.click('#lan-restart button');
		await waitFor(async () => (await status()).effective_allow_lan === false);
		await desktop.waitForFunction(() => location.pathname === '/signin');
		await assert.rejects(http(lan, '/signin'));
		assert.equal(
			(await http(local, '/jobs', { headers: { accept: 'application/json' } })).status,
			401,
			'local-only mode still requires the password'
		);
		assert.equal((await settings()).password !== null, true);
	} catch (error) {
		console.error({ stage }, await readFile(join(root, 'logs/server.log'), 'utf8').catch(() => ''));
		throw error;
	} finally {
		await browser?.close();
		await run('scripts/start.mjs', 'stop', '--json').catch(() => {});
		await waitFor(async () => !(await status()).managed).catch(() => {});
		await rm(root, { recursive: true, force: true });
	}
});

test('LAN startup chooses a free port across all interfaces and keeps supervisor control on loopback', async (t) => {
	const candidate = phoneAddresses(3000).find((a) => !a.virtual);
	if (!candidate) return t.skip('No external IPv4 interface is available.');
	const root = await mkdtemp(join(tmpdir(), 'saturday-lan-port-'));
	const occupied = createServer();
	await new Promise((r) => occupied.listen(0, candidate.address, r));
	const port = occupied.address().port;
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: join(root, 'saturday.db'),
		SATURDAY_FILES_PATH: join(root, 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
		SATURDAY_INSTALLATION_PATH: '',
		PORT: String(port)
	};
	const run = async (file, ...args) =>
		JSON.parse(
			(await exec(process.execPath, [file, ...args], { env, maxBuffer: 1024 * 1024 })).stdout
		);
	try {
		const setup = await run(
			'scripts/setup.mjs',
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		);
		env.SATURDAY_INSTALLATION_PATH = setup.descriptor_path;
		await run('scripts/access.mjs', 'lan', '--enable', '--confirm');
		// Strict LAN update launch on occupied interface port fails without fallback and preserves listener.
		await exec(
			process.execPath,
			['scripts/start.mjs', '--supervise', String(port), '--strict-port', '--expected-lan', 'true'],
			{ env, maxBuffer: 1024 * 1024 }
		);
		const strictRecord = JSON.parse(await readFile(join(root, 'server.state', 'server.json')));
		assert.equal(strictRecord.status, 'failed');
		assert.equal(strictRecord.error_code, 'PORT_OCCUPIED');
		assert.equal(strictRecord.port, port);
		assert.equal(occupied.listening, true, 'unrelated LAN listener survives strict failure');

		const started = await run('scripts/start.mjs', '--background', '--json');
		assert.notEqual(Number(new URL(started.url).port), port);
		assert.equal(started.allow_lan, true);
		assert.equal(
			(await run('scripts/status.mjs', '--json')).url,
			started.url,
			'status reports the actual port rather than the occupied preference'
		);
		const record = JSON.parse(await readFile(join(root, 'server.state', 'server.json')));
		await assert.rejects(http(`http://${candidate.address}:${record.control_port}`, '/control'));
		assert.equal((await http(`http://${candidate.address}:${record.port}`, '/jobs')).status, 200);
		assert.equal(occupied.listening, true, 'unrelated listener survives');
	} finally {
		await run('scripts/start.mjs', 'stop', '--json').catch(() => {});
		await waitFor(async () => !(await run('scripts/access.mjs', 'status')).managed).catch(() => {});
		occupied.closeAllConnections?.();
		await new Promise((r) => occupied.close(r));
		await rm(root, { recursive: true, force: true });
	}
});

test('local-only startup avoids an existing wildcard listener without touching it', async () => {
	const root = await mkdtemp(join(tmpdir(), 'saturday-local-port-'));
	const occupied = createHttpServer((_request, response) => response.end('unrelated listener'));
	await new Promise((resolve) => occupied.listen(0, '0.0.0.0', resolve));
	const port = occupied.address().port;
	const env = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_INSTALLATION_PATH: '',
		SATURDAY_DB_PATH: join(root, 'saturday.db'),
		SATURDAY_FILES_PATH: join(root, 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'extension-code'),
		PORT: String(port)
	};
	const run = async (file, ...args) =>
		JSON.parse(
			(await exec(process.execPath, [file, ...args], { env, maxBuffer: 1024 * 1024 })).stdout
		);
	let pid;
	try {
		const setup = await run(
			'scripts/setup.mjs',
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		);
		env.SATURDAY_INSTALLATION_PATH = setup.descriptor_path;
		const started = await run('scripts/start.mjs', '--background', '--json');
		pid = JSON.parse(await readFile(join(root, 'server.state/server.json'))).pid;
		assert.equal(started.allow_lan, false);
		assert.notEqual(Number(new URL(started.url).port), port);
		const health = await (await fetch(new URL('/health', started.url))).json();
		assert.equal(health.installation_id, setup.installation_id);
		assert.equal(
			await (await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(3000) })).text(),
			'unrelated listener'
		);
	} finally {
		await run('scripts/start.mjs', 'stop', '--json').catch(() => {});
		if (pid)
			await waitFor(() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch (e) {
					if (e.code === 'ESRCH') return true;
					throw e;
				}
			});
		occupied.closeAllConnections?.();
		await new Promise((resolve) => occupied.close(resolve));
		await rm(root, { recursive: true, force: true });
	}
});
