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
		const lanBackup = await http(lan, '/settings?/backup', {
			method: 'POST',
			fields: { contents: 'all' },
			headers: { origin: lan, accept: 'text/html' }
		});
		assert.equal(lanBackup.status, 303, 'permitted backup creation remains available on LAN');
		// Unknown UUIDs on LAN backup/restore actions must never leak host filesystem paths (passwordless LAN).
		const unknownUuid = '00000000-0000-4000-8000-000000000001';
		for (const [actionPath, fields] of [
			['/settings?/fileRestore', { restore_id: unknownUuid, confirm: 'true' }],
			['/settings?/filePrepare', { backup_id: unknownUuid, mode: 'replace' }],
			['/settings?/filePairPrepare', { file_backup_id: unknownUuid }],
			['/settings?/filePairRestore', { restore_id: unknownUuid, confirm: 'true' }],
			['/settings?/prepare', { backup_id: `files:${unknownUuid}` }]
		]) {
			const res = await http(lan, actionPath, {
				method: 'POST',
				fields,
				headers: {
					origin: lan,
					accept: 'application/json',
					'x-sveltekit-action': 'true'
				}
			});
			assert.equal(
				res.status,
				200,
				`passwordless LAN ${actionPath} returns action failure envelope`
			);
			const parsed = JSON.parse(res.text);
			assert.equal(parsed.type, 'failure', `passwordless LAN ${actionPath} fails cleanly`);
			assert.equal(parsed.status, 400);
			assert.equal(
				res.text.includes(root),
				false,
				`passwordless LAN ${actionPath} must not leak data root path`
			);
			assert.equal(
				res.text.includes('ENOENT'),
				false,
				`passwordless LAN ${actionPath} must not leak raw ENOENT error`
			);
		}
		// Plant a saved operation receipt and an unknown process lease (generating assistantNotice with path & PID)
		// to verify non-local allowlists omit host paths, tokens, logs, poll_url and assistantNotice.
		const opStateDir = join(root, 'installation.state');
		await mkdir(opStateDir, { recursive: true });
		const processLeaseDir = join(root, 'extensions', 'processes');
		await mkdir(processLeaseDir, { recursive: true });
		const plantedLeasePid = 999999;
		const plantedLeaseFile = join(processLeaseDir, `${plantedLeasePid}.json`);
		await writeFile(
			plantedLeaseFile,
			JSON.stringify({
				pid: process.pid,
				role: 'mcp',
				lease_version: 99,
				instance_id: '12345678-1234-4123-8123-123456789012',
				secret: 'e'.repeat(64),
				identity_port: 41235
			})
		);
		const plantedGeneration = '99999999-8888-4777-8666-555555555555';
		const plantedCommit = 'd'.repeat(40);
		const plantedPollUrl = 'http://127.0.0.1:41234/status?id=planted';
		const plantedLogPath = join(opStateDir, 'planted-secret-log.log');
		const plantedToken = 'f'.repeat(64);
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
				step: `Port occupied token=${plantedToken} log=${plantedLogPath}`,
				error: `Port occupied at ${root} PID ${plantedLeasePid}`,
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
				readiness: { verified: false, error: `Port occupied ${plantedToken}`, attempts: 2 },
				live_setup: { pid: process.pid, started_at: new Date().toISOString() },
				poll_url: plantedPollUrl,
				log: plantedLogPath,
				logs: plantedLogPath,
				started_at: new Date().toISOString(),
				completed_at: new Date().toISOString()
			})
		);
		const forbiddenAllRemoteStrings = [
			'assistantNotice',
			'assistantConnected',
			'databasePath',
			'databasePaths',
			'filePaths',
			'mcpPath',
			'configurationToml',
			'branchSwitch',
			'deleteDataPaths',
			'deletionUnavailable',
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
			plantedCommit,
			plantedPollUrl,
			plantedLogPath,
			plantedToken,
			plantedLeaseFile,
			String(plantedLeasePid),
			root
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
		for (const needle of [...forbiddenAllRemoteStrings, 'updateView']) {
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
		for (const needle of [...forbiddenAllRemoteStrings, 'updateView']) {
			assert.equal(
				phoneData.text.includes(needle),
				false,
				`remote passwordless framework data excludes ${needle}`
			);
		}
		assert.equal(
			(
				await http(lan, '/settings/installation?scope=update', {
					headers: { accept: 'application/json' }
				})
			).status,
			403,
			'passwordless LAN is denied scoped update progress'
		);
		const localData = await http(local, '/settings/__data.json', {
			headers: { accept: 'application/json' }
		});
		assert.equal(localData.status, 200);
		assert.equal(
			localData.text.includes('updateView'),
			true,
			'authorized loopback framework data includes updateView'
		);
		assert.equal(
			localData.text.includes('assistantNotice'),
			true,
			'authorized loopback framework data still includes assistantNotice'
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
				['/settings?/installationOperation', { operation: 'uninstall', confirm: 'true' }],
				['/settings?/installationOperation', { operation: 'repair' }],
				['/settings?/branches', {}],
				['/settings?/branchCompatibility', { ref: 'main' }],
				['/settings?/switchBranch', { ref: 'main', confirm: 'true' }]
			])
				assert.equal(
					(await http(lan, path, { method: 'POST', fields, headers })).status,
					403,
					path
				);
			assert.equal((await http(lan, '/settings/installation', { headers })).status, 403);
			assert.equal((await http(lan, '/settings/installation?view=1', { headers })).status, 403);
			assert.equal(
				(await http(lan, '/settings/installation?scope=update', { headers })).status,
				403
			);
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
		// Signed-in eligible LAN receives the scoped sanitized updateView while excluding host paths,
		// tokens, logs, poll_url, assistantNotice, raw receipt fields and host-only actions.
		assert.equal(
			await phone.evaluate(() => Boolean(document.querySelector('[data-update-status-region]'))),
			true,
			'signed-in eligible LAN renders the scoped update status region'
		);
		assert.equal(
			await phone.evaluate(() =>
				[...document.querySelectorAll('#updates button')].some((b) =>
					/Retry start|Repair now|Repair installation/.test(b.textContent || '')
				)
			),
			false,
			'signed-in LAN never renders host-only Retry start or Repair buttons'
		);
		const signedInPhoneCookie = (await phone.cookies())
			.map((c) => `${c.name}=${c.value}`)
			.join('; ');
		const signedInRemoteHtml = await http(lan, '/settings', {
			headers: { cookie: signedInPhoneCookie }
		});
		assert.equal(signedInRemoteHtml.status, 200);
		assert.equal(signedInRemoteHtml.text.includes('data-update-status-region'), true);
		for (const needle of forbiddenAllRemoteStrings) {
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
		assert.equal(signedInRemoteData.text.includes('updateView'), true);
		for (const needle of forbiddenAllRemoteStrings) {
			assert.equal(
				signedInRemoteData.text.includes(needle),
				false,
				`signed-in remote framework data excludes ${needle}`
			);
		}
		// Scoped update endpoint succeeds for signed-in LAN (passive, no-store, sanitized), while unscoped stays 403.
		const scopedStatus = await http(lan, '/settings/installation?scope=update', {
			headers: { cookie: signedInPhoneCookie, accept: 'application/json' }
		});
		assert.equal(scopedStatus.status, 200);
		assert.equal(scopedStatus.headers['cache-control'], 'no-store');
		for (const needle of forbiddenAllRemoteStrings) {
			assert.equal(
				scopedStatus.text.includes(needle),
				false,
				`scoped update endpoint excludes ${needle}`
			);
		}
		const scopedJson = JSON.parse(scopedStatus.text);
		assert.equal(scopedJson.scope, 'lan');
		assert.equal(scopedJson.state, 'restart_failed');
		assert.equal(scopedJson.action.kind, 'none');
		assert.equal(
			(
				await http(lan, '/settings/installation', {
					headers: { cookie: signedInPhoneCookie, accept: 'application/json' }
				})
			).status,
			403,
			'unscoped progress remains local-only for signed-in LAN'
		);
		assert.equal(
			(
				await http(lan, '/settings/installation?view=1', {
					headers: { cookie: signedInPhoneCookie, accept: 'application/json' }
				})
			).status,
			403,
			'local view=1 endpoint remains local-only for signed-in LAN'
		);
		// Negative write checks on signed-in LAN: missing/null/cross-origin Origin, extra startUpdate fields, remote maintenance controls.
		for (const [actionPath, fields] of [
			['/settings?/checkUpdates', {}],
			['/settings?/startUpdate', { check_id: 'x', confirm: 'true' }]
		]) {
			for (const badOrigin of [undefined, 'null', 'http://evil.example']) {
				const hdrs = { cookie: signedInPhoneCookie };
				if (badOrigin !== undefined) hdrs.origin = badOrigin;
				assert.equal(
					(await http(lan, actionPath, { method: 'POST', fields, headers: hdrs })).status,
					403,
					`signed-in LAN ${actionPath} denies origin ${String(badOrigin)}`
				);
			}
		}
		assert.equal(
			(
				await http(lan, '/settings?/startUpdate', {
					method: 'POST',
					fields: { check_id: 'x', confirm: 'true', server_generation: 'forged' },
					headers: { cookie: signedInPhoneCookie, origin: lan }
				})
			).status,
			400,
			'LAN startUpdate rejects fields other than check_id and confirm'
		);
		for (const [path, fields] of [
			['/settings?/lan', { operation: 'disable' }],
			['/settings?/password', { operation: 'timeout', hours: '2' }],
			['/settings?/serverControl', { operation: 'stop', confirm: 'true' }],
			['/settings?/loginStartup', {}],
			['/settings?/openFolder', {}],
			['/settings?/retryUpdateStart', { operation_id: 'x' }],
			['/settings?/installationOperation', { operation: 'repair' }],
			['/settings?/installationOperation', { operation: 'uninstall', confirm: 'true' }],
			['/settings?/branches', {}],
			['/settings?/switchBranch', { ref: 'main', confirm: 'true' }]
		]) {
			assert.equal(
				(
					await http(lan, path, {
						method: 'POST',
						fields,
						headers: { cookie: signedInPhoneCookie, origin: lan }
					})
				).status,
				403,
				`signed-in LAN denies host-only ${path}`
			);
		}
		// Expired/revoked session is denied with 401 on scoped status and update actions.
		for (const [method, path, fields] of [
			['GET', '/settings/installation?scope=update', undefined],
			['POST', '/settings?/checkUpdates', {}],
			['POST', '/settings?/startUpdate', { check_id: 'x', confirm: 'true' }]
		]) {
			const unauth = await http(lan, path, {
				method,
				fields,
				headers: { origin: lan, accept: 'application/json' }
			});
			assert.equal(unauth.status, 401, `unauthenticated LAN ${path} returns 401`);
			assert.equal(unauth.headers['x-saturday-auth'], 'required');
		}
		// Unknown UUIDs on signed-in LAN backup/restore actions also omit host filesystem paths.
		for (const [actionPath, fields] of [
			['/settings?/fileRestore', { restore_id: unknownUuid, confirm: 'true' }],
			['/settings?/prepare', { backup_id: `files:${unknownUuid}` }]
		]) {
			const res = await http(lan, actionPath, {
				method: 'POST',
				fields,
				headers: {
					cookie: signedInPhoneCookie,
					origin: lan,
					accept: 'application/json',
					'x-sveltekit-action': 'true'
				}
			});
			assert.equal(res.status, 200);
			const parsed = JSON.parse(res.text);
			assert.equal(parsed.type, 'failure');
			assert.equal(parsed.status, 400);
			assert.equal(
				res.text.includes(root),
				false,
				`signed-in LAN ${actionPath} must not leak data root path`
			);
			assert.equal(
				res.text.includes('ENOENT'),
				false,
				`signed-in LAN ${actionPath} must not leak raw ENOENT error`
			);
		}
		// Page load (SSR HTML and __data.json) over signed-in LAN preserves coded failure reasons (no double filtering).
		await writeFile(
			join(opStateDir, 'operation.json'),
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef',
				revision: 4,
				installation_id: setup.installation_id,
				operation: 'update',
				status: 'failed',
				error_code: 'DRAIN_TIMEOUT',
				step: `Active work timed out at ${root}`,
				error: `Active work timed out at ${root} ${plantedToken}`,
				started_at: new Date().toISOString(),
				completed_at: new Date().toISOString()
			})
		);
		const codedHtml = await http(lan, '/settings', {
			headers: { cookie: signedInPhoneCookie }
		});
		assert.equal(codedHtml.status, 200);
		assert.equal(
			codedHtml.text.includes('Active work did not finish in time'),
			true,
			'signed-in LAN SSR HTML keeps coded DRAIN_TIMEOUT failure title'
		);
		assert.equal(
			codedHtml.text.includes('Update failed'),
			false,
			'signed-in LAN SSR HTML must not collapse coded failure to generic Update failed'
		);
		assert.equal(codedHtml.text.includes(root), false);
		assert.equal(codedHtml.text.includes(plantedToken), false);
		const codedData = await http(lan, '/settings/__data.json', {
			headers: { cookie: signedInPhoneCookie, accept: 'application/json' }
		});
		assert.equal(codedData.status, 200);
		assert.equal(
			codedData.text.includes('Active work did not finish in time'),
			true,
			'signed-in LAN __data.json keeps coded DRAIN_TIMEOUT failure title'
		);
		assert.equal(
			codedData.text.includes('Update failed'),
			false,
			'signed-in LAN __data.json must not collapse coded failure to generic Update failed'
		);
		assert.equal(codedData.text.includes(root), false);
		assert.equal(codedData.text.includes(plantedToken), false);
		// Authenticated LAN update journey: active polling, refresh, network loss, fenced 409 sign-in, and return to saved receipt.
		await rm(plantedLeaseFile, { force: true });
		await writeFile(
			join(opStateDir, 'operation.json'),
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: '11111111-2222-4333-8444-555555555556',
				revision: 2,
				installation_id: setup.installation_id,
				pid: process.pid,
				operation: 'update',
				status: 'backing_up',
				step: 'Capturing verified database, files and extension recovery',
				started_at: new Date().toISOString()
			})
		);
		await phone.goto(lan + '/settings?lan_poll=1#updates', { waitUntil: 'domcontentloaded' });
		await phone.waitForFunction(() =>
			document
				.querySelector('#updates')
				?.textContent?.includes('Capturing verified database, files and extension recovery')
		);
		// Refresh preserves active status.
		await phone.reload({ waitUntil: 'domcontentloaded' });
		await phone.waitForFunction(() =>
			document
				.querySelector('#updates')
				?.textContent?.includes('Capturing verified database, files and extension recovery')
		);
		// Intercept poll to simulate network loss (retains last confirmed step) followed by 401 -> /signin?next=%2Fsettings%23updates.
		let lanPollMode = 'drop';
		await phone.setRequestInterception(true);
		const onPhoneRequest = (req) => {
			if (req.url().includes('/settings/installation?scope=update')) {
				if (lanPollMode === 'drop') return req.abort('failed');
				if (lanPollMode === 'unauth') {
					return req.respond({
						status: 401,
						headers: { 'content-type': 'application/json', 'x-saturday-auth': 'required' },
						body: JSON.stringify({ auth_required: true })
					});
				}
			}
			return req.continue();
		};
		phone.on('request', onPhoneRequest);
		await phone.waitForFunction(() =>
			document
				.querySelector('#updates')
				?.textContent?.includes('Connection lost while checking status')
		);
		assert.ok(
			await phone.$eval('#updates', (el) =>
				el.textContent.includes('Capturing verified database, files and extension recovery')
			),
			'network loss retains last confirmed step'
		);
		// Now clear session cookies (simulating server restart / session expiration) and restore network:
		// the real server returns 401 on /settings/installation?scope=update -> navigates to /signin?next=%2Fsettings%23updates.
		const maintPath = join(root, 'server.state', 'maintenance.json');
		await writeFile(
			maintPath,
			JSON.stringify({
				format: 'saturday.maintenance',
				version: 1,
				installation_id: setup.installation_id,
				pid: process.pid,
				token: 'c'.repeat(64),
				persistent: false,
				operation_id: '11111111-2222-4333-8444-555555555556',
				phase: 'drain',
				started_at: new Date().toISOString()
			})
		);
		await phone.deleteCookie(...(await phone.cookies()));
		phone.off('request', onPhoneRequest);
		await phone.setRequestInterception(false);
		await phone.waitForFunction(() => location.pathname === '/signin', { timeout: 10000 });
		await phone.waitForSelector('#signin-password');
		assert.equal(
			new URL(phone.url()).searchParams.get('next'),
			'/settings#updates',
			'sign-in preserves safe relative Settings return'
		);
		// Submit while fenced -> HTTP 409 + Updating, keeping the safe return path.
		// Wrong-origin and missing-origin enhanced POSTs while fenced must return HTTP 403, not 409, and issue no session.
		for (const badOrigin of [undefined, 'http://evil.example']) {
			const hdrs = {
				accept: 'application/json',
				'x-sveltekit-action': 'true'
			};
			if (badOrigin !== undefined) hdrs.origin = badOrigin;
			const res = await http(lan, '/signin', {
				method: 'POST',
				fields: { password: '7' },
				headers: hdrs
			});
			assert.equal(
				res.status,
				403,
				`fenced enhanced sign-in with origin ${String(badOrigin)} returns HTTP 403, not HTTP 409`
			);
			assert.equal((res.headers['set-cookie'] ?? []).length, 0);
		}
		await phone.type('#signin-password', '7');
		const [fencedResponse] = await Promise.all([
			phone.waitForResponse((r) => r.url().includes('/signin') && r.request().method() === 'POST'),
			phone.click('button[type="submit"]')
		]);
		assert.equal(fencedResponse.status(), 409, 'fenced sign-in POST returns HTTP 409');
		await phone.waitForFunction(() => document.body.innerText.includes('Updating'));
		assert.equal(
			new URL(phone.url()).searchParams.get('next'),
			'/settings#updates',
			'safe return path is retained after fenced 409'
		);
		// Lift the fence and persist the completed update receipt. First verify a network error does NOT show Updating.
		await rm(maintPath, { force: true });
		await phone.setRequestInterception(true);
		const onDropSignin = (req) => {
			if (req.url().includes('/signin') && req.method() === 'POST') {
				return req.abort('failed');
			}
			return req.continue();
		};
		phone.on('request', onDropSignin);
		await phone.click('button[type="submit"]');
		await phone.waitForFunction(() => document.body.innerText.includes('Could not reach Saturday'));
		assert.equal(
			await phone.evaluate(() => document.body.innerText.includes('Updating')),
			false,
			'network error on sign-in must not display Updating'
		);
		phone.off('request', onDropSignin);
		await phone.setRequestInterception(false);
		await writeFile(
			join(opStateDir, 'operation.json'),
			JSON.stringify({
				format: 'saturday.operation',
				version: 1,
				id: '11111111-2222-4333-8444-555555555556',
				revision: 5,
				installation_id: setup.installation_id,
				operation: 'update',
				status: 'complete',
				step: 'Installation ready',
				started_at: new Date().toISOString(),
				completed_at: new Date().toISOString()
			})
		);
		await phone.click('button[type="submit"]');
		await phone.waitForFunction(() => location.pathname === '/settings');
		await phone.waitForNetworkIdle();
		await phone.waitForFunction(() =>
			document.querySelector('#updates')?.textContent?.includes('Update ready')
		);
		await rm(join(opStateDir, 'operation.json'), { force: true });
		// Verify actionable LAN update form sends only check_id + confirm and a lost POST never repeats Start.
		const actionableCheckId = '22222222-3333-4444-8555-666666666666';
		const liveDescriptor = JSON.parse(await readFile(setup.descriptor_path, 'utf8'));
		await writeFile(
			join(opStateDir, 'check.json'),
			JSON.stringify({
				format: 'saturday.update-check',
				version: 1,
				purpose: 'update',
				id: actionableCheckId,
				installation_id: setup.installation_id,
				checked_at: new Date().toISOString(),
				installed: liveDescriptor.build,
				installed_version: '0.1.8',
				local: { dirty: false, fingerprint: '2'.repeat(64) },
				target: {
					kind: 'release',
					release: '0.1.9',
					version: '0.1.9',
					commit: '3'.repeat(40),
					available: true,
					url: 'https://github.com/kennysantanu/saturday/releases/tag/v0.1.9',
					notes: 'LAN release test notes',
					requirements: {
						strict_port_api: 1,
						mcp_launcher_api: 1,
						installation_api: 1,
						access_api: 1,
						lan_api: 1
					}
				}
			})
		);
		await phone.goto(lan + '/settings?lan_start=1#updates', { waitUntil: 'networkidle0' });
		const startFormFields = await phone.$eval('#update-saturday', (form) =>
			[...form.querySelectorAll('input[name]')].map((el) => el.getAttribute('name')).sort()
		);
		assert.deepEqual(
			startFormFields,
			['check_id', 'confirm'],
			'LAN startUpdate form submits only check_id and confirm'
		);
		let startPosts = 0;
		await phone.setRequestInterception(true);
		const onLostStart = (req) => {
			if (req.url().includes('?/startUpdate') && req.method() === 'POST') {
				startPosts += 1;
				return req.abort('failed');
			}
			return req.continue();
		};
		phone.on('request', onLostStart);
		await phone.locator('#updates button::-p-text(Update Saturday)').click();
		await phone.waitForSelector('button[form="update-saturday"]', { visible: true });
		await phone.click('button[form="update-saturday"]');
		await phone.waitForNetworkIdle({ idleTime: 300 });
		phone.off('request', onLostStart);
		await phone.setRequestInterception(false);
		assert.equal(startPosts, 1, 'a lost startUpdate POST response never triggers a repeated Start');
		await rm(join(opStateDir, 'check.json'), { force: true });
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
		// Saved/effective LAN mismatch (saved false, running true) revokes LAN update access immediately.
		await phone.goto(lan + '/signin?next=%2Fsettings%23updates', { waitUntil: 'networkidle0' });
		await phone.type('#signin-password', '7');
		await phone.click('button[type="submit"]');
		await phone.waitForFunction(() => location.pathname === '/settings');
		await phone.waitForNetworkIdle();
		assert.equal(
			await phone.evaluate(() => Boolean(document.querySelector('[data-update-status-region]'))),
			false,
			'saved/effective LAN mismatch removes updateView from signed-in LAN Settings'
		);
		const mismatchCookie = (await phone.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
		assert.equal(
			(
				await http(lan, '/settings/installation?scope=update', {
					headers: { cookie: mismatchCookie, accept: 'application/json' }
				})
			).status,
			403,
			'saved/effective LAN mismatch denies scoped update progress'
		);
		assert.equal(
			(
				await http(lan, '/settings?/checkUpdates', {
					method: 'POST',
					fields: {},
					headers: { cookie: mismatchCookie, origin: lan }
				})
			).status,
			403,
			'saved/effective LAN mismatch denies checkUpdates'
		);
		assert.equal(
			(
				await http(lan, '/settings?/startUpdate', {
					method: 'POST',
					fields: { check_id: 'x', confirm: 'true' },
					headers: { cookie: mismatchCookie, origin: lan }
				})
			).status,
			403,
			'saved/effective LAN mismatch denies startUpdate'
		);
		await desktop.bringToFront();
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
