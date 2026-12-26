import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { PossibleDuplicateJobError } from '../domain/job-duplicates.js';
import { createDocumentationHelp } from '../documentation/help.js';
import { createAssistantCatalog } from '../application/assistant-catalog.js';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { localCapabilities, localPlatform } from './platform.js';
import { assistantApplication } from './application.js';
import { buildInfo } from './compatibility.js';
import { ServiceError, ValidationError } from '../domain/validation.js';
import { publicBackupError } from './backups.js';
import { publicFileError } from './files/store.js';
import { atomicJson, assertInstallationStorage, getInstallation } from './installation.js';
import { databaseIdentity, assertFileStorageCompatible } from './database.js';
import { releaseProcessLease } from './process-leases.js';
import {
	acquireServerActivity,
	readMaintenanceRecord,
	serverPaths,
	withServerActivity
} from './server-lifecycle.js';
import { recoverJobDeletion } from './job-deletion.js';
import { extensionRegistry } from './extensions.generated.js';
import {
	extensionStatus,
	runExtension,
	runExtensionTool,
	toolName,
	extensionError,
	registerExtensionRuntime
} from './extensions.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 25000;
const SHA_RE = /^[a-f0-9]{40}$/;

const delay = (ms) => new Promise((res) => setTimeout(res, ms));

function isAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === 'EPERM';
	}
}

function resolveStartupTimeoutMs(explicitTimeoutMs) {
	if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) return explicitTimeoutMs;
	const raw = process.env.SATURDAY_MCP_STARTUP_TIMEOUT_MS;
	if (raw !== undefined && raw !== '') {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_STARTUP_TIMEOUT_MS;
}

export function isStaleBuild(installedBuild, runningBuild = buildInfo) {
	if (!installedBuild || typeof installedBuild !== 'object') return false;
	if (!runningBuild || typeof runningBuild !== 'object') return false;
	const installedId = typeof installedBuild.id === 'string' ? installedBuild.id : null;
	const runningId = typeof runningBuild.id === 'string' ? runningBuild.id : null;
	if (
		installedId &&
		runningId &&
		installedId !== 'development' &&
		runningId !== 'development' &&
		installedId !== runningId
	) {
		return true;
	}
	const installedCommit =
		typeof installedBuild.commit === 'string' && SHA_RE.test(installedBuild.commit)
			? installedBuild.commit
			: null;
	const runningCommit =
		typeof runningBuild.commit === 'string' && SHA_RE.test(runningBuild.commit)
			? runningBuild.commit
			: null;
	if (installedCommit && runningCommit && installedCommit !== runningCommit) {
		return true;
	}
	return false;
}

function createTrackedStdout(rawStdout) {
	let pendingWrites = 0;
	let errored = false;
	const waiters = new Set();
	const listeners = new Set();
	const notify = () => {
		if (pendingWrites === 0 || errored) {
			for (const resolve of waiters) resolve();
			waiters.clear();
		}
		for (const fn of listeners) fn();
	};
	const onError = () => {
		errored = true;
		notify();
	};
	rawStdout.on('error', onError);
	return {
		write(chunk, encoding, callback) {
			let enc = encoding;
			let cb = callback;
			if (typeof enc === 'function') {
				cb = enc;
				enc = undefined;
			}
			pendingWrites += 1;
			let settled = false;
			const onComplete = (err) => {
				if (settled) return;
				settled = true;
				pendingWrites = Math.max(0, pendingWrites - 1);
				if (err) errored = true;
				try {
					cb?.(err);
				} finally {
					notify();
				}
			};
			try {
				return enc !== undefined
					? rawStdout.write(chunk, enc, onComplete)
					: rawStdout.write(chunk, onComplete);
			} catch (err) {
				onComplete(err);
				throw err;
			}
		},
		on: (...args) => rawStdout.on(...args),
		once: (...args) => rawStdout.once(...args),
		off: (...args) => rawStdout.off(...args),
		removeListener: (...args) => rawStdout.removeListener(...args),
		listeners: (...args) => rawStdout.listeners(...args),
		get pendingWrites() {
			return pendingWrites;
		},
		onChange(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		waitForFlush(timeoutMs = 5000) {
			if (pendingWrites === 0 || errored) return Promise.resolve(true);
			return new Promise((resolve) => {
				let settled = false;
				const done = (ok) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					waiters.delete(onFlush);
					resolve(ok);
				};
				const onFlush = () => done(true);
				const timer = setTimeout(() => done(false), timeoutMs);
				timer.unref?.();
				waiters.add(onFlush);
			});
		},
		dispose() {
			rawStdout.off('error', onError);
			listeners.clear();
			waiters.clear();
		}
	};
}

function createTrackedStdin(rawStdin, { onFrameStart, onFrameEnd }) {
	const adapter = new EventEmitter();
	let buffer = Buffer.alloc(0);
	let pausedForRetirement = false;
	let ended = Boolean(rawStdin.readableEnded);
	let destroyed = Boolean(rawStdin.destroyed);
	let deferredEnd = false;
	let deferredClose = false;
	let receivedFrameCount = 0;
	let cutoffFrameCount = null;
	const cutoffWaiters = new Set();

	const notifyCutoffWaiters = () => {
		for (const waiter of [...cutoffWaiters]) {
			if (receivedFrameCount >= waiter.target) {
				cutoffWaiters.delete(waiter);
				waiter.resolve(true);
			}
		}
	};

	Object.defineProperties(adapter, {
		readableEnded: { get: () => (pausedForRetirement ? false : ended) },
		destroyed: { get: () => (pausedForRetirement ? false : destroyed) }
	});
	adapter.pause = () => {
		rawStdin.pause?.();
		return adapter;
	};
	adapter.resume = () => {
		if (
			!pausedForRetirement &&
			(cutoffFrameCount === null || receivedFrameCount < cutoffFrameCount)
		) {
			rawStdin.resume?.();
		}
		return adapter;
	};

	const emitLine = (lineBuf) => {
		receivedFrameCount += 1;
		onFrameStart();
		try {
			adapter.emit('data', lineBuf);
		} finally {
			onFrameEnd();
			notifyCutoffWaiters();
		}
	};

	const reachedCutoff = () => cutoffFrameCount !== null && receivedFrameCount >= cutoffFrameCount;

	const drainBuffer = () => {
		for (;;) {
			if (pausedForRetirement || reachedCutoff()) {
				if (reachedCutoff()) rawStdin.pause?.();
				return;
			}
			const nl = buffer.indexOf(0x0a);
			if (nl === -1) break;
			const lineBuf = buffer.subarray(0, nl + 1);
			buffer = buffer.subarray(nl + 1);
			emitLine(lineBuf);
		}
	};

	const onData = (chunk) => {
		if (pausedForRetirement || reachedCutoff()) return;
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		buffer = buffer.length ? Buffer.concat([buffer, buf]) : buf;
		drainBuffer();
	};
	const onError = (err) => {
		adapter.emit('error', err);
	};
	const onEnd = () => {
		ended = true;
		if (pausedForRetirement || cutoffFrameCount !== null) {
			if (buffer.length > 0 && !pausedForRetirement && !reachedCutoff()) {
				const tail = buffer;
				buffer = Buffer.alloc(0);
				emitLine(tail);
			}
			deferredEnd = true;
			for (const waiter of [...cutoffWaiters]) {
				cutoffWaiters.delete(waiter);
				waiter.resolve(receivedFrameCount >= waiter.target);
			}
			return;
		}
		if (buffer.length > 0) {
			const tail = buffer;
			buffer = Buffer.alloc(0);
			emitLine(tail);
		}
		adapter.emit('end');
	};
	const onClose = () => {
		destroyed = true;
		if (pausedForRetirement || cutoffFrameCount !== null) {
			deferredClose = true;
			for (const waiter of [...cutoffWaiters]) {
				cutoffWaiters.delete(waiter);
				waiter.resolve(receivedFrameCount >= waiter.target);
			}
			return;
		}
		adapter.emit('close');
	};

	let started = false;
	return {
		stream: adapter,
		get receivedFrameCount() {
			return receivedFrameCount;
		},
		start() {
			if (started) return;
			started = true;
			if (rawStdin.readableEnded) {
				ended = true;
				setImmediate(() => {
					if (!pausedForRetirement && cutoffFrameCount === null) adapter.emit('end');
				});
			}
			if (rawStdin.destroyed) {
				destroyed = true;
				setImmediate(() => {
					if (!pausedForRetirement && cutoffFrameCount === null) adapter.emit('close');
				});
			}
			rawStdin.on('data', onData);
			rawStdin.on('error', onError);
			rawStdin.on('end', onEnd);
			rawStdin.on('close', onClose);
		},
		waitForFrameCount(targetCount, timeoutMs = 5000) {
			cutoffFrameCount = targetCount;
			drainBuffer();
			if (receivedFrameCount >= targetCount) {
				rawStdin.pause?.();
				return Promise.resolve(true);
			}
			if (ended || destroyed) {
				return Promise.resolve(false);
			}
			rawStdin.resume?.();
			return new Promise((resolveWait) => {
				let settled = false;
				const finish = (ok) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					cutoffWaiters.delete(waiter);
					if (ok) rawStdin.pause?.();
					resolveWait(ok);
				};
				const waiter = { target: targetCount, resolve: finish };
				const timer = setTimeout(
					() => finish(receivedFrameCount >= targetCount),
					Math.max(1, timeoutMs)
				);
				timer.unref?.();
				cutoffWaiters.add(waiter);
			});
		},
		pauseInput() {
			pausedForRetirement = true;
			rawStdin.pause?.();
		},
		dispose() {
			for (const waiter of [...cutoffWaiters]) {
				cutoffWaiters.delete(waiter);
				waiter.resolve(false);
			}
			if (started) {
				rawStdin.off('data', onData);
				rawStdin.off('error', onError);
				rawStdin.off('end', onEnd);
				rawStdin.off('close', onClose);
			}
			if (deferredEnd) adapter.emit('end');
			if (deferredClose) adapter.emit('close');
		}
	};
}

function requestIdKey(id) {
	return `${typeof id}:${String(id)}`;
}

function toolError(error) {
	if (error instanceof PossibleDuplicateJobError)
		return {
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						code: error.code,
						message: error.message,
						matches: error.matches,
						total: error.total
					})
				}
			],
			isError: true
		};
	const message =
		error instanceof ValidationError
			? Object.values(error.fieldErrors).join(' ')
			: error instanceof Error
				? error.message
				: String(error);
	return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}
function toolResult(value) {
	return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}
function publicNetworkError(error) {
	if (error?.code === 'BUSY') return { code: 'BUSY', message: error.message };
	if (error instanceof ValidationError)
		return { code: 'validation_error', message: error.message, fields: error.fieldErrors };
	if (error instanceof ServiceError) return { code: error.code, message: error.message };
	return {
		code: 'operation_failed',
		message: 'Saturday could not complete this Network operation. Try again.'
	};
}
function publicDeletionError(error) {
	if (error instanceof ValidationError)
		return { code: 'validation_error', message: error.message, fields: error.fieldErrors };
	if (error instanceof ServiceError) return { code: error.code, message: error.message };
	return publicFileError(error);
}

const UPDATE_FENCE_MESSAGE_MANAGED =
	'Saturday is preparing an update and pausing new assistant work. Wait for the update to finish and retry; the requested operation did not run. Check Saturday Settings or host status for progress.';
const UPDATE_FENCE_MESSAGE_DIRECT =
	'Saturday is preparing an update and pausing new assistant work. Wait for the update to finish and retry, or use Reconnect Saturday once ready; the requested operation did not run.';
const MAINTENANCE_JSONRPC_ERROR_CODE = -32070;
const HOUSEKEEPING_METHODS = new Set(['initialize', 'ping', 'server/discover']);

function updateFenceToolError(managedRuntime = false) {
	const message = managedRuntime ? UPDATE_FENCE_MESSAGE_MANAGED : UPDATE_FENCE_MESSAGE_DIRECT;
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify({
					code: 'SATURDAY_UPDATING',
					retryable: true,
					message
				})
			}
		],
		isError: true
	};
}

function updateFenceJsonRpcError(managedRuntime = false) {
	const message = managedRuntime ? UPDATE_FENCE_MESSAGE_MANAGED : UPDATE_FENCE_MESSAGE_DIRECT;
	return {
		code: MAINTENANCE_JSONRPC_ERROR_CODE,
		message,
		data: {
			code: 'SATURDAY_UPDATING',
			retryable: true,
			message
		}
	};
}

function readActiveFenceForInstallation(installationId) {
	let record;
	try {
		record = readMaintenanceRecord();
	} catch {
		return null;
	}
	if (!record || typeof record !== 'object') return null;
	if (installationId && record.installation_id && record.installation_id !== installationId) {
		return null;
	}
	if (!isAlive(record.pid)) return null;
	return record;
}

export async function startMcpServer({
	stdin = process.stdin,
	stdout = process.stdout,
	startupAdmission = null,
	startupDeadline = null,
	expectedBuild = null,
	managedRuntime = false,
	retirementBridge = null,
	exitProcess = true,
	tickIntervalMs = 1000,
	drainPollMs = 100
} = {}) {
	const createTimeoutError = () => {
		const err = new Error(
			'Saturday is still updating or starting up. Check completion in Saturday Settings, then use Reconnect Saturday.'
		);
		err.code = 'STARTUP_TIMEOUT';
		return err;
	};
	const checkDeadline = () => {
		if (Number.isFinite(startupDeadline) && Date.now() >= startupDeadline) {
			throw createTimeoutError();
		}
	};
	const withStartupBudget = (promise, onLateResolve = null) => {
		if (!Number.isFinite(startupDeadline)) return promise;
		const remaining = startupDeadline - Date.now();
		if (remaining <= 0) {
			if (onLateResolve) {
				Promise.resolve(promise).then(onLateResolve, () => {});
			} else {
				Promise.resolve(promise).catch(() => {});
			}
			return Promise.reject(createTimeoutError());
		}
		let timedOut = false;
		let timer;
		const tracked = Promise.resolve(promise).then(
			(value) => {
				if (timedOut && onLateResolve) {
					void Promise.resolve(onLateResolve(value)).catch(() => {});
				}
				return value;
			},
			(err) => {
				if (!timedOut) throw err;
			}
		);
		return Promise.race([
			tracked,
			new Promise((_, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					reject(createTimeoutError());
				}, remaining);
				timer.unref?.();
			})
		]).finally(() => clearTimeout(timer));
	};

	const config = getInstallation();
	const buildToCheck = expectedBuild ?? (config.descriptor_path ? config.build : null);
	if (isStaleBuild(buildToCheck, buildInfo)) {
		const err = new Error(
			`This Saturday MCP process loaded an older build (${buildInfo.id}) than the installed build (${buildToCheck?.id ?? 'unknown'}). Use Reconnect Saturday so your assistant launches the new build.`
		);
		err.code = 'STALE_BUILD';
		throw err;
	}
	checkDeadline();

	const server = new McpServer(
		{ name: 'saturday', version: buildInfo.id },
		{
			instructions:
				'For help with Saturday installation, phone/LAN access, password recovery, usage or development, call search_documentation then read_documentation. These bundled guides match this build. Recovery instructions require separate authorized host-terminal actions; help tools cannot execute them.'
		}
	);
	const help = createDocumentationHelp(undefined, buildInfo);

	let lease = null;
	let startupRecoveryInFlight = 0;
	let extensionRefreshInFlight = 0;
	let inFlightRawFrames = 0;
	let inFlightToolHandlers = 0;
	const pendingRequests = new Set();
	let activeFence = null;
	let quietAckKey = null;
	let writingQuietAck = false;
	let retiring = false;
	let stopping = false;
	let tickTimer = null;
	let fastDrainTimer = null;

	const trackedStdout = createTrackedStdout(stdout);
	const trackedStdin = createTrackedStdin(stdin, {
		onFrameStart() {
			inFlightRawFrames += 1;
		},
		onFrameEnd() {
			inFlightRawFrames = Math.max(0, inFlightRawFrames - 1);
			scheduleQuietCheck();
		}
	});

	const isFencedNow = () => {
		if (retiring || stopping) return true;
		const live = readActiveFenceForInstallation(config.installation_id);
		if (live) {
			activeFence = live;
			return true;
		}
		activeFence = null;
		return false;
	};

	const isQuiet = () =>
		startupRecoveryInFlight === 0 &&
		extensionRefreshInFlight === 0 &&
		inFlightRawFrames === 0 &&
		pendingRequests.size === 0 &&
		inFlightToolHandlers === 0 &&
		trackedStdout.pendingWrites === 0;

	const matchesRetireTarget = (record) => {
		if (!lease || !Array.isArray(record?.retire_instances)) return false;
		return record.retire_instances.some(
			(target) => target && target.pid === lease.pid && target.instance_id === lease.instance_id
		);
	};

	const writeQuietAck = async (record) => {
		if (!lease || !record?.operation_id || !record?.token) return;
		const key = `${record.operation_id}:${record.token}`;
		if (quietAckKey === key || writingQuietAck) return;
		if (!isQuiet()) return;
		// Confirm the fence is still live and in drain phase right before writing.
		const latest = readActiveFenceForInstallation(config.installation_id);
		if (
			!latest ||
			latest.phase !== 'drain' ||
			latest.operation_id !== record.operation_id ||
			latest.token !== record.token
		)
			return;
		writingQuietAck = true;
		try {
			const paths = serverPaths();
			const drainDir = join(paths.drain, record.operation_id);
			if (existsSync(paths.drain) && lstatSync(paths.drain).isSymbolicLink()) return;
			if (existsSync(drainDir) && lstatSync(drainDir).isSymbolicLink()) return;
			const ackPath = join(drainDir, `${lease.instance_id}.json`);
			await atomicJson(ackPath, {
				format: 'saturday.drain-ack',
				version: 1,
				installation_id: config.installation_id,
				operation_id: record.operation_id,
				fence_token: record.token,
				fence_pid: record.pid,
				pid: lease.pid,
				instance_id: lease.instance_id,
				state: 'quiet',
				acknowledged_at: new Date().toISOString()
			});
			quietAckKey = key;
		} catch {
			// Will retry on next tick while fence remains active.
		} finally {
			writingQuietAck = false;
		}
	};

	let retirePromise = null;
	const beginRetirement = (liveRecord = null) => {
		if (retirePromise) return retirePromise;
		// Once retirement starts (and notice is sent), the child finishes
		// retiring even if the update controller dies afterward.
		retiring = true;
		stopping = true;
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = null;
		}
		if (fastDrainTimer) {
			clearInterval(fastDrainTimer);
			fastDrainTimer = null;
		}
		retirePromise = (async () => {
			let retirementOk = true;
			let finalFrameCount = null;
			const totalRetireMs =
				Number.isFinite(retirementBridge?.retireDeadlineMs) && retirementBridge.retireDeadlineMs > 0
					? retirementBridge.retireDeadlineMs
					: 15000;
			const retireDeadline = Date.now() + totalRetireMs;

			if (retirementBridge && typeof retirementBridge.requestRetirementCutoff === 'function') {
				try {
					// Keep stdin open while sending notice, awaiting launcher cutoff ack,
					// receiving frames through finalFrameCount, settling handlers, and flushing stdout!
					const cutoff = await retirementBridge.requestRetirementCutoff({
						pid: lease?.pid ?? process.pid,
						instanceId: lease?.instance_id ?? null,
						operationId: liveRecord?.operation_id ?? null,
						fenceToken: liveRecord?.token ?? null,
						controllerPid: liveRecord?.pid ?? null
					});
					finalFrameCount = cutoff.finalFrameCount;
					const framesOk = await trackedStdin.waitForFrameCount(
						finalFrameCount,
						Math.max(100, retireDeadline - Date.now())
					);
					if (!framesOk) {
						retirementOk = false;
					} else {
						while (
							(inFlightToolHandlers > 0 || pendingRequests.size > 0 || inFlightRawFrames > 0) &&
							Date.now() < retireDeadline
						) {
							await delay(20);
						}
						if (inFlightToolHandlers > 0 || pendingRequests.size > 0 || inFlightRawFrames > 0) {
							retirementOk = false;
						} else {
							const flushed = await trackedStdout.waitForFlush(
								Math.max(100, retireDeadline - Date.now())
							);
							if (!flushed) retirementOk = false;
						}
					}
				} catch {
					retirementOk = false;
				}
				trackedStdin.pauseInput();
			} else {
				// Direct / legacy one-shot path: pause stdin without synthesizing EOF so in-flight
				// SDK request signals are not aborted, wait for active handlers, then flush stdout.
				trackedStdin.pauseInput();
				const handlerDeadline = Date.now() + 5000;
				while (
					(inFlightToolHandlers > 0 || pendingRequests.size > 0 || inFlightRawFrames > 0) &&
					Date.now() < handlerDeadline
				) {
					await delay(25);
				}
				await trackedStdout.waitForFlush(5000);
			}

			try {
				await server.close();
			} catch {
				// Ignore close errors during cooperative exit.
			}
			trackedStdin.dispose();
			trackedStdout.dispose();
			try {
				await releaseProcessLease(config);
			} catch {
				// Exit hook also removes our lease file.
			}
			try {
				retirementBridge?.notifyRetirementComplete?.({ finalFrameCount, ok: retirementOk });
			} catch {
				// Best-effort completion notice.
			}
			if (exitProcess) {
				process.exit(retirementOk ? 0 : 1);
			}
			return { ok: retirementOk, finalFrameCount };
		})();
		return retirePromise;
	};

	const ensureFastDrainPolling = (enable) => {
		if (enable && !fastDrainTimer && !retiring) {
			fastDrainTimer = setInterval(() => void checkMaintenanceState(), drainPollMs);
			fastDrainTimer.unref?.();
		} else if (!enable && fastDrainTimer) {
			clearInterval(fastDrainTimer);
			fastDrainTimer = null;
		}
	};

	const checkMaintenanceState = async () => {
		if (retiring) return;
		const live = readActiveFenceForInstallation(config.installation_id);
		if (!live) {
			activeFence = null;
			quietAckKey = null;
			ensureFastDrainPolling(false);
			return;
		}
		activeFence = live;
		if (live.phase === 'exit') {
			// Runtimes ignore exit instructions from dead owners (readActiveFenceForInstallation
			// already verified live.pid is alive). Once beginRetirement latches retiring=true,
			// the child keeps retiring even if the controller dies afterward.
			if (matchesRetireTarget(live)) {
				void beginRetirement(live);
			}
			return;
		}
		if (live.phase === 'drain') {
			ensureFastDrainPolling(true);
			if (isQuiet()) {
				await writeQuietAck(live);
			}
		}
	};

	const scheduleQuietCheck = () => {
		if (retiring) return;
		if (activeFence?.phase === 'drain' && isQuiet()) {
			void writeQuietAck(activeFence);
		}
	};

	trackedStdout.onChange(scheduleQuietCheck);

	const runTrackedTool = async (_errorGroup, fn) => {
		if (isFencedNow()) return updateFenceToolError(managedRuntime);
		inFlightToolHandlers += 1;
		try {
			return await fn();
		} finally {
			inFlightToolHandlers = Math.max(0, inFlightToolHandlers - 1);
			scheduleQuietCheck();
		}
	};

	for (const [name, description, inputSchema, execute] of [
		[
			'check_for_updates',
			'Check for a verified Saturday release for this installation. Returns a check ID and target. Read the result and obtain explicit user approval before update_saturday. Does not install software.',
			z.object({}).strict(),
			() => localPlatform.checkUpdates()
		],
		[
			'get_update_status',
			'Read the last Saturday installation operation and update check without starting another operation. On a managed launcher connection, wait for the same connection to resume and call this tool to read the result; on a direct connection, reconnect if needed and compare version/installation/dataset/build with Settings.',
			z.object({}).strict(),
			() => ({ operation: localPlatform.operationStatus(), check: localPlatform.installedCheck() })
		],
		[
			'update_saturday',
			'Queue the exact checked Saturday update after explicit user approval. Requires check_id from check_for_updates and confirm:true. A queued receipt means the update was accepted, not finished. The independent controller stages software, waits up to two minutes for active work to finish, cooperatively hands off managed connections or disconnects direct runtimes, then backs up, migrates and publishes. On a managed launcher connection, wait for the same connection to resume, then check get_update_status, call get_saturday_info and read a known record. On a direct connection, use Reconnect Saturday after completion in Settings. No arbitrary commands, paths, password changes or uninstall.',
			z.object({ check_id: z.string().uuid(), confirm: z.literal(true) }).strict(),
			async ({ check_id, confirm }) => ({
				operation: await localPlatform.queueOperation('update', {
					check_id,
					confirm,
					wait_for_disconnect: true
				}),
				reconnect_required: !managedRuntime,
				next_step: managedRuntime
					? 'The update has been accepted and queued. The independent controller will stage the build, wait for active work to finish, and hand off this managed assistant connection to the new build automatically. Wait for the same connection to resume, then call get_update_status and get_saturday_info and read a known record. If your client disconnects instead of resuming, use Reconnect Saturday.'
					: 'The update has been accepted and queued. The independent controller will stage the build, wait for active work to finish, and disconnect connected runtimes automatically. Check completion in Settings, use Reconnect Saturday if your client does not reconnect automatically, then call get_saturday_info and read a known record.'
			})
		],
		[
			'search_documentation',
			'Search this build’s bundled Saturday guides for setup, phone/LAN, forgotten passwords, usage and development. Omit query for the guide index. Read-only, offline; does not access career records or execute recovery.',
			z
				.object({
					query: z.string().max(200).optional(),
					limit: z.number().int().min(1).max(10).optional()
				})
				.strict(),
			(input) => help.search(input)
		],
		[
			'read_documentation',
			'Read a bundled Saturday guide or section by IDs returned from search_documentation. Follow remaining_sections for long guides. Accepts no file paths or URLs; cannot execute commands or reset passwords.',
			z
				.object({ document_id: z.string().max(80), section_id: z.string().max(200).optional() })
				.strict(),
			(input) => help.read(input)
		]
	])
		server.registerTool(
			name,
			{
				description,
				inputSchema,
				annotations: {
					readOnlyHint: name !== 'update_saturday',
					destructiveHint: name === 'update_saturday',
					openWorldHint: name === 'update_saturday' || name === 'check_for_updates'
				}
			},
			async (input) =>
				runTrackedTool(null, async () => {
					try {
						return toolResult(await execute(input));
					} catch (error) {
						return toolError(error);
					}
				})
		);

	// Preserve existing MCP response/error envelopes outside the shared command catalog.
	const responseGroups = {
		backup: [
			'import_backup_bundle',
			'create_backup',
			'list_backups',
			'prepare_restore',
			'restore_backup',
			'list_backup_history',
			'delete_backup',
			'export_backup'
		],
		file: [
			'create_backup_pair',
			'prepare_backup_pair_restore',
			'restore_backup_pair',
			'list_documents',
			'get_document',
			'create_document',
			'edit_document',
			'copy_document',
			'delete_document',
			'set_master_document',
			'generate_document_pdf',
			'create_file_backup',
			'list_file_backups',
			'prepare_file_restore',
			'restore_files'
		],
		network: [
			'list_networks',
			'get_network',
			'create_network',
			'edit_network',
			'link_job_network',
			'edit_job_network',
			'unlink_job_network',
			'list_network_updates',
			'add_network_update',
			'edit_network_update',
			'delete_network_update'
		],
		deletion: ['delete_job', 'delete_network']
	};
	const formatters = {
		backup: publicBackupError,
		file: publicFileError,
		network: publicNetworkError,
		deletion: publicDeletionError
	};
	for (const { name, description, inputSchema, annotations, execute } of createAssistantCatalog(
		assistantApplication,
		localCapabilities
	)) {
		const errorGroup = Object.keys(responseGroups).find((group) =>
			responseGroups[group].includes(name)
		);
		server.registerTool(
			name,
			{ description, inputSchema, ...(annotations ? { annotations } : {}) },
			async (input) =>
				runTrackedTool(errorGroup, async () => {
					try {
						let value = await withServerActivity(() => execute(input));
						if (name === 'get_saturday_info')
							value = {
								...value,
								documentation: {
									search_tool: 'search_documentation',
									read_tool: 'read_documentation'
								}
							};
						return toolResult(errorGroup ? { ok: true, ...value } : value);
					} catch (error) {
						if (!errorGroup) return toolError(error);
						return {
							content: [
								{
									type: 'text',
									text: JSON.stringify({ ok: false, error: formatters[errorGroup](error) })
								}
							],
							isError: true
						};
					}
				})
		);
	}

	// Registration is local to this process; every invocation still checks persisted enablement.
	const extensionTools = new Map();
	let refreshingExtensions = false;
	async function refreshExtensionTools() {
		if (refreshingExtensions || retiring || isFencedNow()) return;
		refreshingExtensions = true;
		extensionRefreshInFlight += 1;
		try {
			const active = new Set();
			const status = await extensionStatus(extensionRegistry);
			for (const entry of status.installed.filter((e) => e.available)) {
				if (retiring || isFencedNow()) break;
				try {
					await runExtension(entry.id, extensionRegistry, async (mod) => {
						for (const [local, definition] of Object.entries(mod.tools ?? {})) {
							const name = toolName(entry.id, local);
							if (!extensionTools.has(name))
								extensionTools.set(
									name,
									server.registerTool(
										name,
										{
											description: `${entry.manifest.name}: ${definition.description}`,
											inputSchema: definition.inputSchema,
											annotations: definition.annotations
										},
										async (input) =>
											runTrackedTool('extension', async () => {
												try {
													return toolResult(
														await runExtensionTool(entry.id, local, input, extensionRegistry)
													);
												} catch (e) {
													return {
														content: [
															{
																type: 'text',
																text: JSON.stringify({ ok: false, error: extensionError(e) })
															}
														],
														isError: true
													};
												}
											})
									)
								);
							active.add(name);
							if (!extensionTools.get(name).enabled) extensionTools.get(name).enable();
						}
					});
				} catch (e) {
					console.error(`Extension ${entry.id}: ${extensionError(e).message}`);
				}
			}
			for (const [name, tool] of extensionTools)
				if (!active.has(name) && tool.enabled) tool.disable();
		} catch (e) {
			for (const tool of extensionTools.values()) if (tool.enabled) tool.disable();
			console.error(`Extensions unavailable: ${extensionError(e).message}`);
		} finally {
			refreshingExtensions = false;
			extensionRefreshInFlight = Math.max(0, extensionRefreshInFlight - 1);
			scheduleQuietCheck();
		}
	}

	const signalHandlers = [];
	if (exitProcess) {
		for (const [signal, code] of [
			['SIGTERM', 143],
			['SIGINT', 130]
		]) {
			const handler = () => {
				if (stopping) return;
				stopping = true;
				process.exit(code);
			};
			process.on(signal, handler);
			signalHandlers.push([signal, handler]);
		}
	}

	try {
		startupRecoveryInFlight += 1;
		try {
			await withStartupBudget(recoverJobDeletion());
		} finally {
			startupRecoveryInFlight = Math.max(0, startupRecoveryInFlight - 1);
		}
		checkDeadline();

		// Validate storage compatibility and health before registering a lease.
		assertInstallationStorage();
		if (config.descriptor_path && config.initialized?.database && config.initialized?.files) {
			databaseIdentity();
			assertFileStorageCompatible();
		}
		checkDeadline();

		try {
			lease = await withStartupBudget(registerExtensionRuntime('mcp', { drainApi: 1 }), () =>
				releaseProcessLease(config).catch(() => {})
			);
		} catch (e) {
			if (e?.code !== 'BUSY' && e?.code !== 'STARTUP_TIMEOUT') {
				console.error(`Extension runtime registration failed: ${e.message}`);
			}
			throw e;
		}
		checkDeadline();

		await withStartupBudget(refreshExtensionTools());
		checkDeadline();

		const transport = new StdioServerTransport(trackedStdin.stream, trackedStdout);
		const origSend = transport.send.bind(transport);
		transport.send = async (message, options) => {
			try {
				return await origSend(message, options);
			} finally {
				if (
					message &&
					typeof message === 'object' &&
					message.id !== undefined &&
					message.id !== null &&
					('result' in message || 'error' in message)
				) {
					pendingRequests.delete(requestIdKey(message.id));
					scheduleQuietCheck();
				}
			}
		};

		await withStartupBudget(server.connect(transport), () => server.close().catch(() => {}));
		// Wrap transport.onmessage AFTER server.connect attaches its handler so we track
		// every admitted JSON-RPC request and cancellation without interfering with SDK parsing,
		// and enforce unified maintenance refusals for non-housekeeping requests while fenced.
		const sdkOnMessage = transport.onmessage;
		transport.onmessage = (message, extra) => {
			if (message && typeof message === 'object') {
				if (typeof message.method === 'string' && message.id !== undefined && message.id !== null) {
					pendingRequests.add(requestIdKey(message.id));
					if (!HOUSEKEEPING_METHODS.has(message.method) && isFencedNow()) {
						const reply =
							message.method === 'tools/call'
								? {
										jsonrpc: '2.0',
										id: message.id,
										result: updateFenceToolError(managedRuntime)
									}
								: {
										jsonrpc: '2.0',
										id: message.id,
										error: updateFenceJsonRpcError(managedRuntime)
									};
						void transport.send(reply).catch(() => {
							pendingRequests.delete(requestIdKey(message.id));
							scheduleQuietCheck();
						});
						return;
					}
				} else if (
					message.method === 'notifications/cancelled' &&
					message.params?.requestId !== undefined &&
					message.params?.requestId !== null
				) {
					const cancelledKey = requestIdKey(message.params.requestId);
					// Defer removal one turn so a handler just entering execution increments
					// inFlightToolHandlers before pendingRequests drops this ID.
					setImmediate(() => {
						pendingRequests.delete(cancelledKey);
						scheduleQuietCheck();
					});
				}
			}
			return sdkOnMessage?.(message, extra);
		};
		trackedStdin.start();

		// Arm the 1-second tick (reused for extension refresh + maintenance watching) BEFORE
		// releasing startup admission so there is no unguarded window.
		tickTimer = setInterval(() => {
			void checkMaintenanceState().then(() => {
				if (!retiring && !isFencedNow()) void refreshExtensionTools();
			});
		}, tickIntervalMs);
		tickTimer.unref?.();

		if (startupAdmission) {
			startupAdmission.release();
		}
		void checkMaintenanceState();

		return {
			server,
			transport,
			lease,
			build: buildInfo,
			isQuiet,
			get receivedFrameCount() {
				return trackedStdin.receivedFrameCount;
			},
			async close() {
				if (tickTimer) {
					clearInterval(tickTimer);
					tickTimer = null;
				}
				if (fastDrainTimer) {
					clearInterval(fastDrainTimer);
					fastDrainTimer = null;
				}
				for (const [signal, handler] of signalHandlers) {
					process.off(signal, handler);
				}
				trackedStdin.dispose();
				trackedStdout.dispose();
				try {
					await server.close();
				} finally {
					await releaseProcessLease(config);
				}
			}
		};
	} catch (err) {
		if (tickTimer) clearInterval(tickTimer);
		if (fastDrainTimer) clearInterval(fastDrainTimer);
		for (const [signal, handler] of signalHandlers) {
			process.off(signal, handler);
		}
		trackedStdin.dispose();
		trackedStdout.dispose();
		if (lease) {
			await releaseProcessLease(config).catch(() => {});
		}
		startupAdmission?.release();
		throw err;
	}
}

async function runDirectEntry() {
	const timeoutMs = resolveStartupTimeoutMs();
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		let record = null;
		try {
			record = readMaintenanceRecord();
		} catch (err) {
			const isTransient =
				err instanceof SyntaxError ||
				err?.code === 'ENOENT' ||
				err?.code === 'EBUSY' ||
				err?.code === 'EPERM';
			if (isTransient && Date.now() < deadline) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				await delay(Math.min(100, remaining));
				continue;
			}
			process.stderr.write(`Saturday MCP startup failed: ${err.message}\n`);
			process.exitCode = 1;
			return;
		}
		if (record) {
			if (isAlive(record.pid)) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				await delay(Math.min(100, remaining));
				continue;
			}
			if (record.persistent) {
				process.stderr.write(
					'Saturday update or maintenance was interrupted and requires repair. Open Saturday Settings or run the host repair command, then use Reconnect Saturday.\n'
				);
				process.exitCode = 1;
				return;
			}
		}

		let admission = null;
		try {
			admission = acquireServerActivity();
		} catch (err) {
			if (err?.code === 'BUSY') {
				const liveMaint = readMaintenanceRecord();
				if (liveMaint && !isAlive(liveMaint.pid) && liveMaint.persistent) {
					process.stderr.write(
						'Saturday update or maintenance was interrupted and requires repair. Open Saturday Settings or run the host repair command, then use Reconnect Saturday.\n'
					);
					process.exitCode = 1;
					return;
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				await delay(Math.min(100, remaining));
				continue;
			}
			throw err;
		}

		try {
			const config = getInstallation();
			await startMcpServer({
				startupAdmission: admission,
				startupDeadline: deadline,
				expectedBuild: config.descriptor_path ? config.build : null,
				exitProcess: true
			});
			return;
		} catch (err) {
			admission?.release();
			if (err?.code === 'STALE_BUILD') {
				process.stderr.write(`${err.message}\n`);
				process.exitCode = 1;
				return;
			}
			if (err?.code === 'STARTUP_TIMEOUT') {
				break;
			}
			if (err?.code === 'BUSY' || err?.code === 'MAINTENANCE_ACTIVE') {
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				await delay(Math.min(100, remaining));
				continue;
			}
			process.stderr.write(
				`Saturday MCP server stopped: ${err instanceof Error ? err.message : String(err)}\n`
			);
			process.exitCode = 1;
			return;
		}
	}

	const seconds = Math.max(1, Math.round(timeoutMs / 1000));
	process.stderr.write(
		`Saturday is still updating or starting up (timed out after ${seconds} seconds). Check completion in Saturday Settings, then use Reconnect Saturday in your assistant client.\n`
	);
	process.exitCode = 1;
	const forceExit = setTimeout(() => process.exit(1), 100);
	forceExit.unref?.();
}

function isMainEntry() {
	if (!process.argv[1]) return false;
	const argvPath = resolve(process.argv[1]);
	if (import.meta.url === pathToFileURL(argvPath).href) return true;
	try {
		return import.meta.url === pathToFileURL(realpathSync(argvPath)).href;
	} catch {
		return false;
	}
}

if (isMainEntry()) {
	void runDirectEntry();
}
