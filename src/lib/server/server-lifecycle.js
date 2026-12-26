// Local UI process ownership. MCP remains client-owned; all control state is outside backups.
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { initializeAccessSettings, readAccessSettings } from './access-settings.js';
import { phoneAddresses } from './access-network.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
	mkdirSync,
	writeFileSync,
	readFileSync,
	existsSync,
	readdirSync,
	unlinkSync,
	appendFileSync,
	statSync,
	lstatSync
} from 'node:fs';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import {
	getInstallation,
	installationEnvironment,
	assertInstallationStorage,
	atomicJson,
	acquireDirectoryLock,
	inspectDirectoryLock
} from './installation.js';
const activity = new AsyncLocalStorage();
const activeStartLocks = new Set();
const SHA_RE = /^[a-f0-9]{40}$/;
const NON_RETRYABLE_START_CODES = new Set([
	'PORT_OCCUPIED',
	'LAN_MISMATCH',
	'BINDING_MISMATCH',
	'BUILD_MISMATCH',
	'INSTALLATION_MISMATCH',
	'GENERATION_MISMATCH',
	'ENDPOINT_MISMATCH',
	'UNMANAGED_CONFLICT',
	'UNVERIFIED_OWNERSHIP',
	'UNVERIFIED_LOCK',
	'CLEANUP_INCOMPLETE',
	'UNRELATED_LISTENER'
]);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (message, code = 'BUSY') => {
	throw Object.assign(new Error(message), { code });
};
export const serverPaths = () => {
	const root = join(getInstallation().data_root, 'server.state');
	return {
		root,
		record: join(root, 'server.json'),
		maintenance: join(root, 'maintenance.json'),
		activities: join(root, 'activities')
	};
};
function validateStatePaths() {
	const paths = serverPaths();
	for (const path of [paths.root, paths.activities]) {
		if (existsSync(path)) {
			const stat = lstatSync(path);
			if (stat.isSymbolicLink() || !stat.isDirectory())
				throw new Error('Unsafe server state directory. Repair without resetting data.');
		}
	}
	if (existsSync(paths.maintenance) && !lstatSync(paths.maintenance).isFile())
		throw new Error('Unsafe server maintenance state. Repair without resetting data.');
}
const alive = (pid) => {
	if (!Number.isSafeInteger(pid) || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
	}
};
function maintenanceActive() {
	validateStatePaths();
	const path = serverPaths().maintenance;
	if (!existsSync(path)) return false;
	const record = JSON.parse(readFileSync(path, 'utf8'));
	if (
		process.env.SATURDAY_MAINTENANCE_TOKEN &&
		record.token === process.env.SATURDAY_MAINTENANCE_TOKEN &&
		alive(record.pid)
	)
		return false;
	if (alive(record.pid)) return true;
	if (record.persistent)
		fail(
			'Interrupted installation maintenance requires repair. Run the installation repair command.'
		);
	unlinkSync(path);
	return false;
}
export function withServerActivity(operation) {
	if (activity.getStore()) return operation();
	const paths = serverPaths();
	if (!existsSync(paths.record) && !existsSync(paths.maintenance)) return operation();
	if (maintenanceActive()) fail('Saturday is stopping or restarting. Retry after it is ready.');
	mkdirSync(paths.activities, { recursive: true, mode: 0o700 });
	const marker = join(paths.activities, `${process.pid}-${randomUUID()}.json`);
	writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
	const release = () => {
		try {
			unlinkSync(marker);
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
		}
	};
	try {
		if (maintenanceActive()) fail('Saturday is stopping or restarting. Retry after it is ready.');
		const result = activity.run(true, operation);
		if (result?.then) return Promise.resolve(result).finally(release);
		release();
		return result;
	} catch (e) {
		release();
		throw e;
	}
}
export async function claimInstallationMaintenance({ persistent = false, recover = false } = {}) {
	const existing = serverPaths().maintenance;
	if (recover && existsSync(existing)) {
		const record = JSON.parse(readFileSync(existing, 'utf8'));
		if (
			!alive(record.pid) &&
			record.persistent &&
			record.installation_id === getInstallation().installation_id
		)
			await fs.rm(existing);
	}
	const paths = serverPaths();
	maintenanceActive();
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	await fs.writeFile(
		paths.maintenance,
		JSON.stringify({
			pid: process.pid,
			token: randomBytes(32).toString('hex'),
			persistent,
			installation_id: getInstallation().installation_id
		}),
		{
			flag: 'wx',
			mode: 0o600
		}
	);
	try {
		const markers = existsSync(paths.activities) ? readdirSync(paths.activities) : [];
		for (const name of markers) {
			const match = /^(\d+)-[a-f0-9-]+\.json$/.exec(name);
			if (!match) fail('Unrecognized activity state requires repair.');
			if (alive(Number(match[1])))
				fail('A data operation is running. Wait for it to finish before stopping or restarting.');
			await fs.rm(join(paths.activities, name), { force: true });
		}
		// Backup streaming holds its own operation lock outside transaction/file guards.
		const lock = join(getInstallation().database_backups, 'operations.lock');
		if (existsSync(lock) && readdirSync(lock).some((n) => alive(Number(/^(\d+)-/.exec(n)?.[1]))))
			fail('A backup operation is running. Wait for it to finish.');
		return () => fs.rm(paths.maintenance, { force: true });
	} catch (e) {
		await fs.rm(paths.maintenance, { force: true });
		throw e;
	}
}
function readRecord() {
	validateStatePaths();
	const path = serverPaths().record;
	if (!existsSync(path)) return null;
	if (lstatSync(path).isSymbolicLink())
		throw new Error('Unsafe server state. Repair this installation.');
	let record;
	try {
		record = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		throw new Error('Server state is invalid. Repair the server state without resetting data.');
	}
	if (
		record.format !== 'saturday.server' ||
		!['starting', 'running', 'restarting', 'stopping', 'stopped', 'failed'].includes(
			record.status
		) ||
		record.version !== 1 ||
		(record.allow_lan !== undefined && typeof record.allow_lan !== 'boolean') ||
		(record.child_pid !== undefined &&
			record.child_pid !== null &&
			(!Number.isSafeInteger(record.child_pid) || record.child_pid < 1)) ||
		(record.error_code !== undefined &&
			record.error_code !== null &&
			typeof record.error_code !== 'string') ||
		!Number.isSafeInteger(record.pid) ||
		record.pid < 1 ||
		!Number.isInteger(record.port) ||
		record.port < 1 ||
		record.port > 65535 ||
		record.url !== `http://127.0.0.1:${record.port}` ||
		(!(record.control_port === null && ['failed', 'stopped'].includes(record.status)) &&
			(!Number.isInteger(record.control_port) ||
				record.control_port < 1 ||
				record.control_port > 65535)) ||
		!/^[a-f0-9]{64}$/.test(record.token ?? '') ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(record.generation ?? '')
	)
		throw new Error('Unsupported or invalid server state. Repair without resetting data.');
	if (record.installation_id !== getInstallation().installation_id)
		throw new Error('Server state belongs to another installation.');
	return record;
}
export function serverSummary() {
	const record = readRecord();
	return {
		managed: Boolean(record && alive(record.pid)),
		status: record && alive(record.pid) ? record.status : 'stopped',
		pid: record?.pid ?? null,
		child_pid: record?.child_pid ?? null,
		url: record?.url ?? null,
		generation: record?.generation ?? null,
		allow_lan: record?.allow_lan ?? false,
		port: record?.port ?? null,
		installation_id: getInstallation().installation_id,
		logs: join(getInstallation().logs, 'server.log'),
		error: record?.error ?? null,
		error_code: record?.error_code ?? null
	};
}
export function networkSummary(settings = readAccessSettings(), runtimePort = null) {
	const server = serverSummary();
	const running = server.managed && server.status === 'running';
	const direct = runtimePort && process.env.SATURDAY_RUNNING_ALLOW_LAN !== undefined;
	const effective = direct
		? process.env.SATURDAY_RUNNING_ALLOW_LAN === 'true'
		: running
			? server.allow_lan
			: null;
	const port = direct ? runtimePort : server.port;
	return {
		saved_allow_lan: settings.allow_lan,
		effective_allow_lan: effective,
		restart_required: effective !== null && settings.allow_lan !== effective,
		phone_addresses: effective === true && port ? phoneAddresses(port) : [],
		local_url: server.url,
		managed: server.managed
	};
}
export function validServerSession(token) {
	const expected = process.env.SATURDAY_SERVER_TOKEN;
	return Boolean(
		expected &&
		typeof token === 'string' &&
		Buffer.byteLength(token) === Buffer.byteLength(expected) &&
		timingSafeEqual(Buffer.from(token), Buffer.from(expected))
	);
}
export async function probeDetails(
	record,
	{ requiredEndpoint = null, expectedBuild = null, rejectedGenerations = null } = {}
) {
	if (!record)
		return { ok: false, fatal: false, code: 'NO_RECORD', reason: 'Server record is missing.' };
	const installation = getInstallation();
	const requiredAllowLan =
		requiredEndpoint !== null
			? Boolean(requiredEndpoint.allowLan ?? requiredEndpoint.allow_lan)
			: null;
	if (requiredEndpoint) {
		if (
			record.port !== requiredEndpoint.port ||
			record.url !== `http://127.0.0.1:${requiredEndpoint.port}`
		)
			return {
				ok: false,
				fatal: true,
				code: 'ENDPOINT_MISMATCH',
				reason: `Expected server on port ${requiredEndpoint.port}, but found port ${record.port}.`
			};
		if (record.allow_lan === undefined && record.status === 'starting')
			return {
				ok: false,
				fatal: false,
				code: 'HEALTH_UNAVAILABLE',
				reason: 'Server is still initializing.'
			};
		if (Boolean(record.allow_lan) !== requiredAllowLan)
			return {
				ok: false,
				fatal: true,
				code: 'BINDING_MISMATCH',
				reason: 'Server LAN binding does not match the required update endpoint.'
			};
	}
	if (rejectedGenerations?.has(record.generation))
		return {
			ok: false,
			fatal: true,
			code: 'GENERATION_MISMATCH',
			reason: 'Server did not start a new generation.'
		};
	try {
		const response = await fetch(`${record.url}/health`, { signal: AbortSignal.timeout(1000) });
		let health;
		try {
			health = await response.json();
		} catch {
			return {
				ok: false,
				fatal: false,
				code: 'HEALTH_UNAVAILABLE',
				reason: 'Server health endpoint returned invalid data.'
			};
		}
		if (!response.ok) {
			if (health?.app === 'saturday' && health?.status === 'unavailable')
				return {
					ok: false,
					fatal: false,
					code: 'STORAGE_UNHEALTHY',
					reason: 'Saturday storage is not ready yet.'
				};
			return {
				ok: false,
				fatal: false,
				code: 'HEALTH_UNAVAILABLE',
				reason: `Server health check returned HTTP ${response.status}.`
			};
		}
		if (health?.app !== 'saturday')
			return {
				ok: false,
				fatal: true,
				code: 'UNRELATED_LISTENER',
				reason: 'Another service answered on the required port.'
			};
		if (health.status !== 'ready' || health.storage?.ok === false)
			return {
				ok: false,
				fatal: false,
				code: 'STORAGE_UNHEALTHY',
				reason: 'Saturday storage is not ready.'
			};
		if (health.installation_id !== installation.installation_id)
			return {
				ok: false,
				fatal: true,
				code: 'INSTALLATION_MISMATCH',
				reason: 'Another Saturday installation answered on the required port.'
			};
		if (health.server_generation !== record.generation) {
			const stale = Boolean(rejectedGenerations?.has(health.server_generation));
			return {
				ok: false,
				fatal: stale,
				code: 'GENERATION_MISMATCH',
				reason: stale
					? 'The previous server generation is still answering.'
					: 'Server generation does not match the owned supervisor yet.'
			};
		}
		if (Boolean(health.allow_lan) !== Boolean(record.allow_lan))
			return {
				ok: false,
				fatal: true,
				code: 'BINDING_MISMATCH',
				reason: 'Running server LAN mode differs from the supervisor record.'
			};
		if (requiredEndpoint && Boolean(health.allow_lan) !== requiredAllowLan)
			return {
				ok: false,
				fatal: true,
				code: 'BINDING_MISMATCH',
				reason: 'Running server LAN mode differs from the required update endpoint.'
			};
		const expectedId = expectedBuild?.id ?? installation.build?.id ?? null;
		if (expectedId && health.build?.id !== expectedId)
			return {
				ok: false,
				fatal: true,
				code: 'BUILD_MISMATCH',
				reason: `Expected build ${expectedId}, but found ${health.build?.id ?? 'unknown'}.`
			};
		const expectedCommit = expectedBuild?.commit ?? installation.build?.commit ?? null;
		if (
			typeof expectedCommit === 'string' &&
			SHA_RE.test(expectedCommit) &&
			health.build?.commit !== expectedCommit
		)
			return {
				ok: false,
				fatal: true,
				code: 'BUILD_MISMATCH',
				reason: `Expected commit ${expectedCommit.slice(0, 12)}, but found ${health.build?.commit?.slice(0, 12) ?? 'unknown'}.`
			};
		return { ok: true, fatal: false, health };
	} catch {
		return {
			ok: false,
			fatal: false,
			code: 'HEALTH_UNAVAILABLE',
			reason: 'Server health endpoint is not reachable yet.'
		};
	}
}
export async function probe(record, options = {}) {
	return (await probeDetails(record, options)).ok;
}
export async function statusServer() {
	const record = readRecord();
	if (!record || !alive(record.pid) || !(await probe(record)))
		throw new Error(
			'This Saturday server is not ready. Start it with npm run open or npm run start.'
		);
	return serverSummary();
}
export async function controlServer(operation, { defer = false } = {}) {
	if (!['stop', 'restart'].includes(operation)) throw new Error('Choose stop or restart.');
	const record = readRecord();
	if (!record || !alive(record.pid)) throw new Error('No owned Saturday supervisor is running.');
	const response = await fetch(`http://127.0.0.1:${record.control_port}/control`, {
		method: 'POST',
		headers: { authorization: `Bearer ${record.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ operation, defer }),
		signal: AbortSignal.timeout(4000)
	});
	const result = await response.json();
	if (!response.ok) throw new Error(result.error ?? 'Server control failed.');
	return result;
}
export async function commitServerControl(generation) {
	const record = readRecord();
	if (!record || !alive(record.pid)) return;
	await fetch(`http://127.0.0.1:${record.control_port}/commit`, {
		method: 'POST',
		headers: { authorization: `Bearer ${record.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ generation }),
		signal: AbortSignal.timeout(4000)
	});
}
async function freePort(preferred, host = '127.0.0.1', { strictPort = false } = {}) {
	if (!Number.isInteger(preferred) || preferred < 1 || preferred > 65535)
		throw new Error('Choose a valid port.');
	const candidates = strictPort ? [preferred] : [preferred, 0];
	for (const candidate of candidates) {
		let server;
		try {
			async function check(address, port) {
				server = createSocket();
				await new Promise((res, rej) => {
					server.once('error', rej);
					server.listen(port, address, res);
				});
				const actual = server.address().port;
				await new Promise((res) => server.close(res));
				return actual;
			}
			const port = await check(host, candidate);
			if (host === '0.0.0.0') {
				// macOS can allow a wildcard listener beside an existing specific-interface listener.
				// Probe each address without our wildcard held so Windows/Linux do not conflict with us.
				for (const address of new Set([
					'127.0.0.1',
					...phoneAddresses(port).map((entry) => entry.address)
				]))
					await check(address, port);
				await check(host, port);
			} else {
				// A loopback bind can coexist with an occupied wildcard on macOS.
				// Refuse that port instead of probing another installation's readiness.
				await check('0.0.0.0', port);
			}
			return port;
		} catch {
			server?.close();
		}
	}
	if (strictPort)
		throw Object.assign(
			new Error(`Port ${preferred} is already in use on ${host}. Leave other listeners in place.`),
			{ code: 'PORT_OCCUPIED' }
		);
	throw new Error('Could not reserve a port on the intended network interfaces.');
}
export async function reserveStartLock({ attempts = 100 } = {}) {
	const paths = serverPaths();
	validateStatePaths();
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const rawRelease = await acquireDirectoryLock(join(paths.root, 'start.lock'), { attempts });
	if (!rawRelease) fail('Another server start is already running for this installation.', 'BUSY');
	let released = false;
	const reservation = {
		async release() {
			if (released) return;
			released = true;
			activeStartLocks.delete(reservation);
			await rawRelease();
		}
	};
	activeStartLocks.add(reservation);
	return reservation;
}
function isControllerLockClear(paths) {
	return inspectDirectoryLock(join(paths.root, 'controller.lock')).clear;
}
async function cleanupOwnedSupervisor(record, paths, installation, deadline) {
	if (
		!record ||
		record.installation_id !== installation.installation_id ||
		!Number.isSafeInteger(record.pid) ||
		record.pid < 1
	)
		return {
			ok: false,
			code: 'UNVERIFIED_OWNERSHIP',
			message: 'Could not verify ownership of the previous Saturday supervisor.'
		};
	const supPid = record.pid;
	let childPid =
		Number.isSafeInteger(record.child_pid) && record.child_pid >= 1 ? record.child_pid : null;
	let signaledSup = false;
	let signaledChild = false;
	const safeKill = (pid, sig) => {
		try {
			process.kill(pid, sig);
		} catch (e) {
			if (e.code !== 'ESRCH') throw e;
		}
	};
	if (alive(supPid)) {
		signaledSup = true;
		safeKill(supPid, 'SIGTERM');
	}
	while (Date.now() < deadline) {
		try {
			const latest = readRecord();
			if (latest?.pid === supPid && Number.isSafeInteger(latest.child_pid) && latest.child_pid >= 1)
				childPid = latest.child_pid;
		} catch {
			// Record may be mid-rename or unreadable; keep checking PIDs and controller.lock.
		}
		const supAlive = alive(supPid);
		if (!supAlive && childPid && alive(childPid) && !signaledChild) {
			signaledChild = true;
			safeKill(childPid, 'SIGTERM');
		}
		const childAlive = Boolean(childPid && alive(childPid));
		if (!supAlive && !childAlive && isControllerLockClear(paths)) return { ok: true };
		await delay(100);
	}
	const supAlive = alive(supPid);
	const childAlive = Boolean(childPid && alive(childPid));
	const lockClear = isControllerLockClear(paths);
	if (!supAlive && !childAlive && lockClear) return { ok: true };
	const remaining = [
		supAlive ? `supervisor (${supPid})` : null,
		childAlive ? `web child (${childPid})` : null,
		!lockClear ? 'controller.lock' : null
	]
		.filter(Boolean)
		.join(', ');
	return {
		ok: false,
		code: 'CLEANUP_INCOMPLETE',
		message: `Previous Saturday startup did not finish cleaning up (${remaining}) before retry.`,
		signaledSup,
		signaledChild
	};
}
export async function startServer({
	open = false,
	requiredEndpoint = null,
	expectedBuild = null,
	strictPort = false,
	heldStartLock = null,
	retryOnce = false,
	budgetMs = 60000,
	attemptTimeoutMs = 20000,
	cleanupTimeoutMs = 15000
} = {}) {
	await initializeAccessSettings();
	if (maintenanceActive())
		fail('Installation maintenance is running. Wait or repair an interrupted operation.');
	assertInstallationStorage();
	const installation = getInstallation(),
		paths = serverPaths();
	if (!existsSync(join(installation.code_root, 'build', 'index.js')))
		throw new Error('Saturday is not built. Run npm run setup first.');
	validateStatePaths();
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	let release = null;
	if (heldStartLock) {
		if (!activeStartLocks.has(heldStartLock))
			throw Object.assign(new Error('Invalid or released start.lock reservation.'), {
				code: 'UNVERIFIED_LOCK'
			});
	} else {
		release = await acquireDirectoryLock(join(paths.root, 'start.lock'));
	}
	const isStrict = Boolean(requiredEndpoint) || strictPort === true || retryOnce === true;
	try {
		if (!isStrict) {
			let record = readRecord(),
				created = false;
			if (record && alive(record.pid)) {
				if (!(await probe(record)))
					throw new Error('The owned server is not ready. Check its logs before retrying.');
			} else {
				const preferred = Number(process.env.PORT || record?.port || installation.port);
				// Do not create a second instance for an unmanaged same-installation server.
				try {
					const r = await fetch(`http://127.0.0.1:${preferred}/health`, {
						signal: AbortSignal.timeout(500)
					});
					const h = await r.json();
					if (h.app === 'saturday' && h.installation_id === installation.installation_id)
						throw Object.assign(
							new Error(
								'An unmanaged Saturday server is already running. Stop its terminal before using server controls.'
							),
							{ ownedConflict: true }
						);
				} catch (e) {
					if (e.ownedConflict) throw e;
				}
				const port = await freePort(
					preferred,
					readAccessSettings().allow_lan ? '0.0.0.0' : '127.0.0.1'
				);
				const child = spawn(
					installation.node_path,
					[join(installation.code_root, 'scripts', 'start.mjs'), '--supervise', String(port)],
					{
						cwd: installation.code_root,
						env: installationEnvironment(installation),
						detached: true,
						windowsHide: true,
						stdio: 'ignore'
					}
				);
				await new Promise((res, rej) => {
					child.once('spawn', res);
					child.once('error', rej);
				});
				child.unref();
				created = true;
				const deadline = Date.now() + 20000;
				do {
					await delay(100);
					record = readRecord();
					if (record?.pid === child.pid && record.status === 'failed')
						throw new Error(record.error);
					if (record?.pid === child.pid && (await probe(record))) break;
				} while (Date.now() < deadline);
				if (!record || record.pid !== child.pid || !(await probe(record)))
					throw new Error(
						`Saturday did not become ready. Check ${join(installation.logs, 'server.log')}.`
					);
			}
			if (open) await openBrowser(record.url);
			return { ...serverSummary(), created };
		}

		// Strict-port update restart with bounded retry-once and verified cleanup.
		const existingRecord = readRecord();
		const targetPort = Number(
			requiredEndpoint?.port ?? process.env.PORT ?? existingRecord?.port ?? installation.port
		);
		if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535)
			throw Object.assign(new Error('Required update port is invalid.'), {
				code: 'ENDPOINT_MISMATCH',
				attempts: 0
			});
		const targetAllowLan =
			requiredEndpoint !== null
				? Boolean(requiredEndpoint.allowLan ?? requiredEndpoint.allow_lan)
				: readAccessSettings().allow_lan;
		const savedAllowLan = readAccessSettings().allow_lan;
		if (savedAllowLan !== targetAllowLan)
			throw Object.assign(
				new Error(
					'Saved LAN access differs from the required update endpoint. Restart Saturday to align LAN settings first.'
				),
				{ code: 'LAN_MISMATCH', attempts: 0 }
			);
		const endpoint = { port: targetPort, allowLan: targetAllowLan };
		const rejectedGenerations = new Set(
			requiredEndpoint?.generation ? [requiredEndpoint.generation] : []
		);
		const maxAttempts = retryOnce ? 2 : 1;
		const totalDeadline = Date.now() + budgetMs;

		const spawnAndObserve = async () => {
			if (Date.now() >= totalDeadline)
				return {
					ok: false,
					code: 'RESTART_TIMEOUT',
					message: 'Restart verification budget expired.',
					nonRetryable: true,
					record: null
				};
			if (!isControllerLockClear(paths))
				return {
					ok: false,
					code: 'CLEANUP_INCOMPLETE',
					message: 'controller.lock is still present; refusing to launch a duplicate supervisor.',
					nonRetryable: true,
					record: null
				};
			try {
				const r = await fetch(`http://127.0.0.1:${targetPort}/health`, {
					signal: AbortSignal.timeout(500)
				});
				const h = await r.json();
				if (h.app === 'saturday' && h.installation_id === installation.installation_id)
					return {
						ok: false,
						code: 'UNMANAGED_CONFLICT',
						message:
							'An unmanaged Saturday server is already running on the required port. Stop its terminal before retrying.',
						nonRetryable: true,
						record: null
					};
			} catch {
				// Nothing healthy answered on the required port.
			}
			try {
				await freePort(targetPort, targetAllowLan ? '0.0.0.0' : '127.0.0.1', { strictPort: true });
			} catch (e) {
				return {
					ok: false,
					code: e.code || 'PORT_OCCUPIED',
					message: e.message,
					nonRetryable: true,
					record: null
				};
			}
			const child = spawn(
				installation.node_path,
				[
					join(installation.code_root, 'scripts', 'start.mjs'),
					'--supervise',
					String(targetPort),
					'--strict-port',
					'--expected-lan',
					String(targetAllowLan)
				],
				{
					cwd: installation.code_root,
					env: installationEnvironment(installation),
					detached: true,
					windowsHide: true,
					stdio: 'ignore'
				}
			);
			await new Promise((res, rej) => {
				child.once('spawn', res);
				child.once('error', rej);
			});
			child.unref();
			const attemptDeadline = Math.min(Date.now() + attemptTimeoutMs, totalDeadline);
			let lastRecord = null;
			while (Date.now() < attemptDeadline) {
				await delay(100);
				let current = null;
				try {
					current = readRecord();
				} catch {
					// Record may be mid-write.
				}
				if (current?.pid === child.pid) lastRecord = current;
				if (current?.pid === child.pid && current.status === 'failed') {
					const code = current.error_code || 'STARTUP_FAILED';
					return {
						ok: false,
						code,
						message: current.error || 'Saturday failed during startup.',
						nonRetryable: NON_RETRYABLE_START_CODES.has(code),
						record: current
					};
				}
				if (!alive(child.pid)) {
					const code =
						(current?.pid === child.pid && current.error_code) ||
						(lastRecord?.error_code ?? 'STARTUP_EXITED');
					return {
						ok: false,
						code,
						message:
							(current?.pid === child.pid && current.error) ||
							lastRecord?.error ||
							'Saturday supervisor exited during startup.',
						nonRetryable: NON_RETRYABLE_START_CODES.has(code),
						record: current?.pid === child.pid ? current : lastRecord
					};
				}
				if (current?.pid === child.pid) {
					const detail = await probeDetails(current, {
						requiredEndpoint: endpoint,
						expectedBuild,
						rejectedGenerations
					});
					if (detail.ok) return { ok: true, created: true, record: current, health: detail.health };
					if (detail.fatal)
						return {
							ok: false,
							code: detail.code,
							message: detail.reason,
							nonRetryable: true,
							record: current
						};
				}
			}
			const finalRecord = lastRecord || {
				installation_id: installation.installation_id,
				pid: child.pid,
				child_pid: null,
				generation: null
			};
			return {
				ok: false,
				code: 'STARTUP_TIMEOUT',
				message: `Saturday did not become ready. Check ${join(installation.logs, 'server.log')}.`,
				nonRetryable: false,
				record: finalRecord
			};
		};

		let attempt1;
		if (existingRecord && alive(existingRecord.pid)) {
			// A matching live supervisor PID and generation with a failing probe is still Attempt 1.
			if (existingRecord.port !== targetPort)
				throw Object.assign(
					new Error(
						`Saturday is already running on ${existingRecord.url} (port ${existingRecord.port}) instead of the original port ${targetPort}. Keep using this running server, or stop Saturday first before retrying start on port ${targetPort}.`
					),
					{
						code: 'BINDING_MISMATCH',
						attempts: 1,
						runningUrl: existingRecord.url,
						runningPort: existingRecord.port,
						requiredPort: targetPort
					}
				);
			if (Boolean(existingRecord.allow_lan) !== targetAllowLan)
				throw Object.assign(
					new Error(
						`Saturday is already running with LAN access ${existingRecord.allow_lan ? 'enabled' : 'disabled'}, which differs from the original update endpoint. Stop Saturday or align LAN settings before retrying start.`
					),
					{ code: 'BINDING_MISMATCH', attempts: 1 }
				);
			if (rejectedGenerations.has(existingRecord.generation))
				throw Object.assign(
					new Error('The previous Saturday server generation is still running.'),
					{ code: 'GENERATION_MISMATCH', attempts: 1 }
				);
			const observedPid = existingRecord.pid;
			const observedGeneration = existingRecord.generation;
			const attemptDeadline = Math.min(Date.now() + attemptTimeoutMs, totalDeadline);
			let observedRecord = existingRecord;
			let finished = null;
			while (Date.now() < attemptDeadline) {
				const detail = await probeDetails(observedRecord, {
					requiredEndpoint: endpoint,
					expectedBuild,
					rejectedGenerations
				});
				if (detail.ok) {
					finished = { ok: true, created: false, record: observedRecord, health: detail.health };
					break;
				}
				if (detail.fatal) {
					finished = {
						ok: false,
						code: detail.code,
						message: detail.reason,
						nonRetryable: true,
						record: observedRecord
					};
					break;
				}
				if (!alive(observedPid)) {
					const code = observedRecord.error_code || 'STARTUP_EXITED';
					finished = {
						ok: false,
						code,
						message: observedRecord.error || 'Owned Saturday supervisor exited during startup.',
						nonRetryable: NON_RETRYABLE_START_CODES.has(code),
						record: observedRecord
					};
					break;
				}
				if (observedRecord.status === 'failed') {
					const code = observedRecord.error_code || 'STARTUP_FAILED';
					finished = {
						ok: false,
						code,
						message: observedRecord.error || 'Owned Saturday supervisor failed during startup.',
						nonRetryable: NON_RETRYABLE_START_CODES.has(code),
						record: observedRecord
					};
					break;
				}
				if (
					observedRecord.child_pid &&
					!alive(observedRecord.child_pid) &&
					observedRecord.status === 'starting'
				) {
					finished = {
						ok: false,
						code: 'CHILD_EXITED',
						message: 'Owned Saturday web child exited before becoming ready.',
						nonRetryable: false,
						record: observedRecord
					};
					break;
				}
				await delay(100);
				try {
					const refreshed = readRecord();
					if (refreshed?.pid === observedPid && refreshed.generation === observedGeneration)
						observedRecord = refreshed;
					else if (!alive(observedPid)) {
						finished = {
							ok: false,
							code: 'STARTUP_EXITED',
							message: 'Owned Saturday supervisor exited during startup.',
							nonRetryable: false,
							record: observedRecord
						};
						break;
					} else {
						finished = {
							ok: false,
							code: 'UNVERIFIED_OWNERSHIP',
							message: 'Server state changed while observing the owned supervisor.',
							nonRetryable: true,
							record: observedRecord
						};
						break;
					}
				} catch {
					// Record may be mid-write.
				}
			}
			attempt1 = finished || {
				ok: false,
				code: 'STARTUP_TIMEOUT',
				message: `The owned server did not become ready. Check ${join(installation.logs, 'server.log')}.`,
				nonRetryable: false,
				record: observedRecord
			};
		} else {
			attempt1 = await spawnAndObserve();
		}

		if (attempt1.ok) {
			if (open) await openBrowser(attempt1.record.url);
			return {
				...serverSummary(),
				created: attempt1.created,
				attempts: 1,
				health: attempt1.health,
				build: attempt1.health.build
			};
		}

		if (attempt1.record?.generation) rejectedGenerations.add(attempt1.record.generation);

		if (maxAttempts < 2 || attempt1.nonRetryable || Date.now() >= totalDeadline) {
			throw Object.assign(new Error(attempt1.message), {
				code: attempt1.code || 'RESTART_FAILED',
				attempts: 1
			});
		}

		if (attempt1.record) {
			const cleaned = await cleanupOwnedSupervisor(
				attempt1.record,
				paths,
				installation,
				Math.min(Date.now() + cleanupTimeoutMs, totalDeadline)
			);
			if (!cleaned.ok)
				throw Object.assign(new Error(cleaned.message), {
					code: cleaned.code,
					attempts: 1
				});
		} else if (!isControllerLockClear(paths)) {
			throw Object.assign(
				new Error('Could not verify ownership of controller.lock before retrying startup.'),
				{ code: 'UNVERIFIED_OWNERSHIP', attempts: 1 }
			);
		}

		const attempt2 = await spawnAndObserve();
		if (attempt2.ok) {
			if (open) await openBrowser(attempt2.record.url);
			return {
				...serverSummary(),
				created: true,
				attempts: 2,
				health: attempt2.health,
				build: attempt2.health.build
			};
		}
		throw Object.assign(new Error(attempt2.message), {
			code: attempt2.code || 'RESTART_FAILED',
			attempts: 2
		});
	} finally {
		if (release) await release();
	}
}
async function openBrowser(url) {
	const command =
		process.platform === 'darwin'
			? 'open'
			: process.platform === 'win32'
				? 'rundll32.exe'
				: 'xdg-open';
	const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
	await new Promise((res, rej) => {
		const child = spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore' });
		child.once('error', rej);
		child.once('close', (code) =>
			code === 0 ? res() : rej(new Error(`Browser opening failed. Open ${url} manually.`))
		);
	});
}
export async function runSupervisor(port, { strictPort = false, expectedLan } = {}) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a valid port.');
	const installation = getInstallation(),
		paths = serverPaths();
	validateStatePaths();
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	await fs.mkdir(installation.logs, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(join(paths.root, 'controller.lock'), { attempts: 0 });
	if (!release) throw new Error('Another supervisor owns this installation.');
	let child,
		closing = false,
		operation = false;
	const record = {
		format: 'saturday.server',
		version: 1,
		installation_id: installation.installation_id,
		pid: process.pid,
		child_pid: null,
		port,
		url: `http://127.0.0.1:${port}`,
		allow_lan: typeof expectedLan === 'boolean' ? expectedLan : readAccessSettings().allow_lan,
		token: randomBytes(32).toString('hex'),
		generation: randomUUID(),
		status: 'starting',
		control_port: null,
		error: null,
		error_code: null
	};
	const save = () => atomicJson(paths.record, record);
	const log = (value) => {
		const path = join(installation.logs, 'server.log');
		try {
			if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Unsafe log path');
			appendFileSync(path, value, { mode: 0o600 });
			if (statSync(path).size > 1024 * 1024)
				writeFileSync(path, readFileSync(path).subarray(-1024 * 1024), { mode: 0o600 });
		} catch {
			record.error = 'Server log could not be written. Check disk space and permissions.';
		}
	};
	async function launch({ strict = false, requiredLan } = {}) {
		const savedLan = readAccessSettings().allow_lan;
		if (strict && requiredLan !== undefined && savedLan !== requiredLan)
			throw Object.assign(
				new Error('Saved LAN access differs from the required bind mode for this update.'),
				{ code: 'LAN_MISMATCH' }
			);
		record.allow_lan = savedLan;
		// The prior port may now be occupied on a non-loopback interface.
		record.port = await freePort(record.port, record.allow_lan ? '0.0.0.0' : '127.0.0.1', {
			strictPort: strict
		});
		record.url = `http://127.0.0.1:${record.port}`;
		record.status = 'starting';
		record.child_pid = null;
		record.error = null;
		record.error_code = null;
		await save();
		child = spawn(installation.node_path, [join(installation.code_root, 'scripts', 'web.mjs')], {
			cwd: installation.code_root,
			env: {
				...installationEnvironment(installation),
				PORT: String(record.port),
				SATURDAY_LOCAL_ORIGIN: record.url,
				SATURDAY_RUNNING_ALLOW_LAN: String(record.allow_lan),
				BODY_SIZE_LIMIT: 'Infinity',
				SATURDAY_SERVER_TOKEN: record.token,
				SATURDAY_SERVER_GENERATION: record.generation
			},
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		for (const stream of [child.stdout, child.stderr]) stream.on('data', log);
		child.once('error', (e) => {
			record.error = e.message;
		});
		child.once('exit', () => {
			if (record.child_pid === child?.pid) record.child_pid = null;
			if (!closing && !operation && record.status === 'running') {
				record.status = 'failed';
				record.error =
					record.error ||
					'Web server exited. Start Saturday again; inspect server logs if it repeats.';
				void finish();
			}
		});
		await new Promise((res, rej) => {
			child.once('spawn', res);
			child.once('error', rej);
		});
		record.child_pid = child.pid;
		await save();
		const deadline = Date.now() + 15000;
		while (Date.now() < deadline) {
			if (closing) throw new Error('Server startup stopped.');
			if (child.exitCode !== null || child.signalCode)
				throw new Error(record.error || 'Server exited during startup.');
			if (await probe(record)) {
				record.status = 'running';
				await save();
				return;
			}
			await delay(100);
		}
		throw new Error('Server startup timed out.');
	}
	async function halt() {
		if (!child || !child.pid || child.exitCode !== null || child.signalCode) {
			record.child_pid = null;
			return;
		}
		const stopped = new Promise((res) => child.once('exit', res));
		child.kill('SIGTERM');
		const timer = setTimeout(() => child?.kill('SIGKILL'), 8000);
		await stopped;
		clearTimeout(timer);
		record.child_pid = null;
	}
	let pending;
	const controller = createServer(async (request, response) => {
		try {
			if (
				request.method !== 'POST' ||
				!['/control', '/commit'].includes(request.url) ||
				request.headers.authorization !== `Bearer ${record.token}`
			) {
				response.writeHead(403);
				response.end(JSON.stringify({ error: 'Unauthorized server control.' }));
				return;
			}
			let body = '';
			for await (const chunk of request) {
				body += chunk;
				if (body.length > 1024) throw new Error('Control request is too large.');
			}
			const input = JSON.parse(body);
			if (request.url === '/commit') {
				if (!pending || input.generation !== record.generation)
					throw new Error('No matching pending operation.');
				pending.run();
				response.writeHead(202, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ accepted: true }));
				return;
			}
			const action = input.operation;
			if (!['stop', 'restart'].includes(action)) throw new Error('Invalid server operation.');
			if (operation) {
				response.writeHead(409);
				response.end(JSON.stringify({ error: 'A server operation is already running.' }));
				return;
			}
			const previous = { ...record };
			const restoreAdmission = await claimInstallationMaintenance();
			try {
				operation = true;
				record.status = action === 'stop' ? 'stopping' : 'restarting';
				record.generation = randomUUID();
				await save();
			} catch (e) {
				operation = false;
				Object.assign(record, previous);
				await restoreAdmission();
				throw e;
			}
			const run = () => {
				if (!pending) return;
				clearTimeout(pending.timer);
				pending = null;
				setTimeout(async () => {
					try {
						await halt();
						if (action === 'restart') {
							await restoreAdmission();
							await launch();
							operation = false;
						} else {
							closing = true;
							record.status = 'stopped';
							await restoreAdmission();
							await finish();
						}
					} catch (e) {
						record.status = 'failed';
						record.error = e.message;
						record.error_code = e.code ?? null;
						await restoreAdmission();
						await finish();
					}
				}, 200);
			};
			pending = {
				run,
				timer: setTimeout(async () => {
					pending = null;
					operation = false;
					Object.assign(record, previous);
					await restoreAdmission();
					await save();
				}, 15000)
			};
			response.writeHead(202, { 'content-type': 'application/json', 'cache-control': 'no-store' });
			response.end(
				JSON.stringify({
					accepted: true,
					operation: action,
					generation: record.generation,
					url: record.url,
					installation_id: record.installation_id
				})
			);
			if (input.defer !== true) run();
		} catch (e) {
			response.writeHead(409, { 'content-type': 'application/json' });
			response.end(JSON.stringify({ error: e.message }));
		}
	});
	let finishing;
	async function finish() {
		if (finishing) return finishing;
		finishing = (async () => {
			closing = true;
			if (pending) {
				clearTimeout(pending.timer);
				pending = null;
			}
			await halt();
			try {
				await save();
			} catch {
				log('Server state could not be saved during shutdown. Check disk space and permissions.\n');
			}
			try {
				await new Promise((res) => controller.close(res));
			} finally {
				await release();
			}
		})();
		return finishing;
	}
	try {
		await new Promise((res, rej) => {
			controller.once('error', rej);
			controller.listen(0, '127.0.0.1', res);
		});
		record.control_port = controller.address().port;
		await save();
		for (const signal of ['SIGINT', 'SIGTERM'])
			process.once(signal, () => {
				record.status = 'stopped';
				void finish();
			});
		await launch({ strict: strictPort, requiredLan: expectedLan });
	} catch (e) {
		record.status = 'failed';
		record.error = e.message;
		record.error_code = e.code ?? null;
		log(`${e.message}\n`);
		await finish();
	}
}
