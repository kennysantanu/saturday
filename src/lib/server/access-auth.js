import { randomBytes, scrypt as derive, timingSafeEqual, createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { getInstallation } from './installation.js';
import {
	AccessError,
	accessCookieName,
	localBrowser,
	readAccessSettings,
	sameOrigin
} from './access-settings.js';
import { allowedLanHost, allowedRequestHost } from './access-network.js';
import { networkSummary, validServerSession } from './server-lifecycle.js';
const scrypt = promisify(derive);
let hashing = 0;
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');
export async function passwordHash(password) {
	if (typeof password !== 'string' || !password.length) throw new AccessError('Enter a password.');
	if (Buffer.byteLength(password) > 1024)
		throw new AccessError('Use a password of at most 1,024 bytes.');
	if (hashing >= 2) throw new AccessError('Sign-in is busy. Try again shortly.', 429);
	hashing++;
	try {
		const salt = randomBytes(16).toString('hex');
		const hash = await scrypt(password, salt, 64, {
			N: 131072,
			r: 8,
			p: 1,
			maxmem: 256 * 1024 * 1024
		});
		return { algorithm: 'scrypt', N: 131072, r: 8, p: 1, salt, hash: hash.toString('hex') };
	} finally {
		hashing--;
	}
}
export async function verifyPassword(password, verifier) {
	if (!verifier || typeof password !== 'string' || Buffer.byteLength(password) > 1024 || !password)
		return false;
	if (hashing >= 2) throw new AccessError('Sign-in is busy. Try again shortly.', 429);
	hashing++;
	try {
		const hash = await scrypt(password, verifier.salt, 64, {
			N: verifier.N,
			r: verifier.r,
			p: verifier.p,
			maxmem: 256 * 1024 * 1024
		});
		return timingSafeEqual(hash, Buffer.from(verifier.hash, 'hex'));
	} finally {
		hashing--;
	}
}
export class SessionStore {
	constructor(now = () => Date.now()) {
		this.now = now;
		this.sessions = new Map();
	}
	prune(timeout) {
		if (timeout === null) return;
		for (const [key, session] of this.sessions)
			if (this.now() - session.lastActivity >= timeout * 1000) this.sessions.delete(key);
	}
	create(timeout) {
		this.prune(timeout);
		while (this.sessions.size >= 100) this.sessions.delete(this.sessions.keys().next().value);
		const token = randomBytes(32).toString('hex');
		this.sessions.set(tokenHash(token), { createdAt: this.now(), lastActivity: this.now() });
		return token;
	}
	valid(token, timeout, activity = false) {
		if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
		this.prune(timeout);
		const session = this.sessions.get(tokenHash(token));
		if (!session) return false;
		if (activity) session.lastActivity = this.now();
		return true;
	}
	revoke(token) {
		if (typeof token === 'string') this.sessions.delete(tokenHash(token));
	}
	clear() {
		this.sessions.clear();
	}
	changeTimeout(previous, next) {
		this.prune(previous);
		if (previous === null && next !== null)
			for (const session of this.sessions.values()) session.lastActivity = this.now();
		this.prune(next);
	}
}
const states = new Map();
export function authState(settings = readAccessSettings()) {
	const id = getInstallation().installation_id;
	let state = states.get(id);
	if (!state) {
		state = { store: new SessionStore(), settings, attempts: new Map() };
		states.set(id, state);
	}
	if (JSON.stringify(state.settings.password) !== JSON.stringify(settings.password))
		state.store.clear();
	else if (state.settings.idle_timeout_seconds !== settings.idle_timeout_seconds)
		state.store.changeTimeout(state.settings.idle_timeout_seconds, settings.idle_timeout_seconds);
	state.settings = settings;
	return state;
}
export function validLogin(event, settings = readAccessSettings(), activity = false) {
	return (
		!settings.password ||
		authState(settings).store.valid(
			event.cookies.get(accessCookieName()),
			settings.idle_timeout_seconds,
			activity
		)
	);
}
export function loginCookie(event, settings = readAccessSettings()) {
	const token = authState(settings).store.create(settings.idle_timeout_seconds);
	event.cookies.set(accessCookieName(), token, {
		path: '/',
		httpOnly: true,
		sameSite: 'strict',
		secure: event.url.protocol === 'https:'
	});
}
export function logout(event, all = false) {
	const state = authState();
	if (all) state.store.clear();
	else state.store.revoke(event.cookies.get(accessCookieName()));
	event.cookies.delete(accessCookieName(), { path: '/', secure: event.url.protocol === 'https:' });
	event.cookies.delete(accessCookieName('control'), {
		path: '/',
		secure: event.url.protocol === 'https:'
	});
}
// Bound both the number of clients and expensive failures. No permanent account lockout.
export async function checkPassword(password, address, settings = readAccessSettings()) {
	const state = authState(settings),
		now = Date.now();
	for (const [key, attempt] of state.attempts)
		if (now - attempt.started >= 15 * 60 * 1000) state.attempts.delete(key);
	const key = createHash('sha256').update(address).digest('hex');
	const attempt = state.attempts.get(key);
	if (
		(attempt?.count ?? 0) >= 10 ||
		[...state.attempts.values()].reduce((sum, a) => sum + a.count, 0) >= 100
	)
		throw new AccessError('Too many attempts. Try again in 15 minutes.', 429);
	if (!attempt && state.attempts.size >= 256)
		throw new AccessError('Sign-in is busy. Try again later.', 429);
	const counter = attempt ?? { started: now, count: 0 };
	counter.count++;
	state.attempts.set(key, counter);
	const valid = await verifyPassword(password, settings.password);
	if (valid) state.attempts.delete(key);
	return valid;
}

export class UpdateCheckLimiter {
	constructor({
		now = () => Date.now(),
		lanWindowMs = 60 * 1000,
		lanClientLimit = 6,
		lanGlobalWindowMs = 15 * 60 * 1000,
		lanGlobalLimit = 20,
		localWindowMs = 60 * 1000,
		localLimit = 30,
		maxClients = 256
	} = {}) {
		this.now = now;
		this.lanWindowMs = lanWindowMs;
		this.lanClientLimit = lanClientLimit;
		this.lanGlobalWindowMs = lanGlobalWindowMs;
		this.lanGlobalLimit = lanGlobalLimit;
		this.localWindowMs = localWindowMs;
		this.localLimit = localLimit;
		this.maxClients = maxClients;
		this.active = 0;
		this.clients = new Map();
		this.lanGlobal = [];
		this.localHits = [];
	}
	reserve(address, scope = 'lan') {
		if (this.active >= 1) throw new AccessError('An update check is already running.', 429);
		const now = this.now();
		if (scope === 'lan') {
			this.lanGlobal = this.lanGlobal.filter((t) => now - t < this.lanGlobalWindowMs);
			if (this.lanGlobal.length >= this.lanGlobalLimit)
				throw new AccessError('Too many update checks. Try again shortly.', 429);
			for (const [key, hits] of this.clients) {
				const fresh = hits.filter((t) => now - t < this.lanWindowMs);
				if (fresh.length) this.clients.set(key, fresh);
				else this.clients.delete(key);
			}
			const key = createHash('sha256')
				.update(String(address || ''))
				.digest('hex');
			const hits = this.clients.get(key) ?? [];
			if (!this.clients.has(key) && this.clients.size >= this.maxClients)
				throw new AccessError('Update checks are busy. Try again later.', 429);
			if (hits.length >= this.lanClientLimit)
				throw new AccessError('Too many update checks. Try again shortly.', 429);
			hits.push(now);
			this.clients.set(key, hits);
			this.lanGlobal.push(now);
		} else {
			this.localHits = this.localHits.filter((t) => now - t < this.localWindowMs);
			if (this.localHits.length >= this.localLimit)
				throw new AccessError('Too many update checks. Try again shortly.', 429);
			this.localHits.push(now);
		}
		this.active += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active = Math.max(0, this.active - 1);
		};
	}
}

const checkLimiters = new Map();
export function reserveUpdateCheck(
	address,
	{ scope = 'lan', installationId = getInstallation().installation_id } = {}
) {
	let limiter = checkLimiters.get(installationId);
	if (!limiter) {
		limiter = new UpdateCheckLimiter();
		checkLimiters.set(installationId, limiter);
	}
	return limiter.reserve(address, scope);
}

export function updateAccess(
	event,
	{
		write = false,
		settings: explicitSettings,
		network: explicitNetwork,
		installation: explicitInstallation,
		interfaces,
		runningAllowLan
	} = {}
) {
	if (write && !sameOrigin(event)) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'origin'
		};
	}
	const installation = explicitInstallation ?? getInstallation();
	const settings = explicitSettings ?? readAccessSettings(installation);
	const port = Number(event.url.port || (event.url.protocol === 'https:' ? 443 : 80));
	const host = event.request.headers.get('host');
	const local = localBrowser(event);

	if (local) {
		if (!allowedRequestHost(host, port, false, interfaces)) {
			return {
				allowed: false,
				scope: 'none',
				local: true,
				authenticated: false,
				status: 403,
				authRequired: false,
				reason: 'host'
			};
		}
		let parsedHost;
		try {
			parsedHost = new URL(`http://${host}`);
		} catch {
			parsedHost = null;
		}
		if (!parsedHost || parsedHost.hostname !== event.url.hostname) {
			return {
				allowed: false,
				scope: 'none',
				local: true,
				authenticated: false,
				status: 403,
				authRequired: false,
				reason: 'host'
			};
		}
		const hasControl = validServerSession(
			event.cookies.get(accessCookieName('control', installation))
		);
		if (!hasControl) {
			return {
				allowed: false,
				scope: 'none',
				local: true,
				authenticated: false,
				status: 403,
				authRequired: false,
				reason: 'control_cookie'
			};
		}
		if (settings.password) {
			const sessionOk = authState(settings).store.valid(
				event.cookies.get(accessCookieName('login', installation)),
				settings.idle_timeout_seconds,
				false
			);
			if (!sessionOk) {
				return {
					allowed: false,
					scope: 'none',
					local: true,
					authenticated: false,
					status: 401,
					authRequired: true,
					reason: 'session'
				};
			}
		}
		return {
			allowed: true,
			scope: 'local',
			local: true,
			authenticated: true,
			status: 200,
			authRequired: false,
			reason: 'ok'
		};
	}

	if (!installation?.descriptor_path) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'setup_required'
		};
	}
	const clientAddress =
		typeof event.getClientAddress === 'function' ? event.getClientAddress() : '';
	if (typeof clientAddress !== 'string' || isIP(clientAddress) === 0) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'client_address'
		};
	}
	if (!allowedLanHost(host, port, interfaces)) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'host'
		};
	}
	let parsedHost;
	try {
		parsedHost = new URL(`http://${host}`);
	} catch {
		parsedHost = null;
	}
	if (!parsedHost || parsedHost.hostname !== event.url.hostname) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'host'
		};
	}
	let network = explicitNetwork;
	if (network === undefined) {
		try {
			network = networkSummary(settings, port);
		} catch {
			network = null;
		}
	}
	const effectiveRunning =
		runningAllowLan !== undefined
			? Boolean(runningAllowLan)
			: process.env.SATURDAY_RUNNING_ALLOW_LAN === 'true';
	if (
		settings.allow_lan !== true ||
		network?.saved_allow_lan !== true ||
		network?.effective_allow_lan !== true ||
		!effectiveRunning ||
		network?.restart_required === true ||
		network?.managed !== true
	) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'lan_unavailable'
		};
	}
	// validLogin succeeds when password login is off, so require explicit password login enabled first.
	if (!settings.password) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 403,
			authRequired: false,
			reason: 'password_required'
		};
	}
	const sessionOk = authState(settings).store.valid(
		event.cookies.get(accessCookieName('login', installation)),
		settings.idle_timeout_seconds,
		false
	);
	if (!sessionOk) {
		return {
			allowed: false,
			scope: 'none',
			local: false,
			authenticated: false,
			status: 401,
			authRequired: true,
			reason: 'session'
		};
	}
	return {
		allowed: true,
		scope: 'lan',
		local: false,
		authenticated: true,
		status: 200,
		authRequired: false,
		reason: 'ok'
	};
}
