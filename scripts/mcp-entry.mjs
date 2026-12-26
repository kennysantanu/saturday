#!/usr/bin/env node
// Saturday managed MCP launcher — installation __SATURDAY_INSTALLATION_ID__
// Persistent managed stdio launcher and child-mode runner. Uses only Node built-ins.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LAUNCHER_CONTRACT_VERSION = 1;
export const DEFAULT_COLD_START_TIMEOUT_MS = 25_000;
export const DEFAULT_ESTABLISHED_PROGRESS_MS = 5 * 60 * 1000;
export const DEFAULT_ESTABLISHED_CAP_MS = 30 * 60 * 1000;
export const DEFAULT_ACK_TIMEOUT_MS = 5_000;
export const DEFAULT_RETIRE_DEADLINE_MS = 15_000;
export const DEFAULT_CLIENT_MAX_FRAME_BYTES = 10 * 1024 * 1024 + 64 * 1024;
export const DEFAULT_CHILD_MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_REQUESTS = 1024;
export const DIAGNOSTIC_TAIL_BYTES = 64 * 1024;
export const MAINTENANCE_ERROR_CODE = -32070;
export const OUTCOME_UNKNOWN_ERROR_CODE = -32071;

const TEMPLATE_PLACEHOLDER = '__SATURDAY_' + 'INSTALLATION_ID__';
const EXPECTED_INSTALLATION_ID = '__SATURDAY_INSTALLATION_ID__';
const SHA_RE = /^[a-f0-9]{40}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ACTIVE_OP_STATES = new Set([
	'queued',
	'staging',
	'waiting_for_disconnect',
	'backing_up',
	'publishing',
	'migrating',
	'restarting',
	'removing'
]);

const STRIPPED_NODE_VARS = new Set([
	'NODE_OPTIONS',
	'NODE_PATH',
	'NODE_REPL_EXTERNAL_MODULE',
	'NODE_REDIRECT_WARNINGS',
	'NODE_ICU_DATA',
	'NODE_V8_COVERAGE'
]);
const STRIPPED_PLATFORM_PRELOAD_VARS = new Set([
	'LD_PRELOAD',
	'LD_LIBRARY_PATH',
	'LD_AUDIT',
	'LD_DEBUG',
	'LD_BIND_NOW',
	'APPINIT_DLLS'
]);

const UPDATING_REFUSAL_MESSAGE =
	'Saturday is preparing an update and pausing new assistant work. Wait for the update to finish and retry; the requested operation did not run. Check Saturday Settings or host status for progress.';
const OUTCOME_UNKNOWN_MESSAGE =
	'The Saturday MCP session ended before this request returned a reply. Inspect current Saturday state before retrying any write.';

const delay = (ms) =>
	new Promise((res) => {
		const t = setTimeout(res, ms);
		t.unref?.();
	});

function expectedInstallationId(override = null) {
	if (typeof override === 'string' && override.length > 0) return override;
	if (EXPECTED_INSTALLATION_ID && EXPECTED_INSTALLATION_ID !== TEMPLATE_PLACEHOLDER) {
		return EXPECTED_INSTALLATION_ID;
	}
	return null;
}

export function isAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === 'EPERM';
	}
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requestIdKey(id) {
	return `${typeof id}:${String(id)}`;
}

function resolvePositiveInt(explicit, envName, fallback) {
	if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
	const raw = envName ? process.env[envName] : undefined;
	if (raw !== undefined && raw !== '') {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
	}
	return fallback;
}

function readRegularJson(path) {
	let stat;
	try {
		stat = lstatSync(path);
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		const err = new Error(`Unsafe state file: ${path}`);
		err.code = 'UNSAFE_FILE';
		throw err;
	}
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
}

function isTransientReadError(err) {
	return (
		err instanceof SyntaxError ||
		err?.code === 'ENOENT' ||
		err?.code === 'EBUSY' ||
		err?.code === 'EPERM' ||
		err?.code === 'EACCES'
	);
}

export function buildChildEnvironment(
	config,
	descriptorPath,
	sourceEnv = process.env,
	platform = process.platform
) {
	const caseInsensitive = platform === 'win32';
	const out = {};
	const keyMap = new Map();

	const shouldStrip = (key) => {
		const upper = key.toUpperCase();
		if (upper.startsWith('SATURDAY_')) return true;
		if (STRIPPED_NODE_VARS.has(upper)) return true;
		if (STRIPPED_PLATFORM_PRELOAD_VARS.has(upper)) return true;
		if (upper.startsWith('DYLD_')) return true;
		return false;
	};

	for (const [key, value] of Object.entries(sourceEnv || {})) {
		if (value === undefined) continue;
		if (shouldStrip(key)) continue;
		const norm = caseInsensitive ? key.toUpperCase() : key;
		if (caseInsensitive && keyMap.has(norm)) {
			delete out[keyMap.get(norm)];
		}
		keyMap.set(norm, key);
		out[key] = value;
	}

	const setExplicit = (key, value) => {
		if (value === undefined || value === null) return;
		const norm = caseInsensitive ? key.toUpperCase() : key;
		if (caseInsensitive && keyMap.has(norm)) {
			delete out[keyMap.get(norm)];
		}
		keyMap.set(norm, key);
		out[key] = String(value);
	};

	setExplicit('SATURDAY_INSTALLATION_PATH', descriptorPath);
	setExplicit('SATURDAY_PROJECT_ROOT', config.code_root);
	setExplicit('SATURDAY_DB_PATH', config.database);
	setExplicit('SATURDAY_FILES_PATH', config.files);
	setExplicit('SATURDAY_EXTENSION_STATE_PATH', config.extension_state);
	setExplicit('SATURDAY_EXTENSIONS_PATH', config.extension_code);
	if (config.pdf_cache) {
		setExplicit('PUPPETEER_CACHE_DIR', config.pdf_cache);
	}
	return out;
}

export function isCapabilitySuperset(original, next) {
	if (!isPlainObject(original)) return true;
	if (!isPlainObject(next)) return false;
	for (const [key, origVal] of Object.entries(original)) {
		if (origVal === undefined || origVal === null) continue;
		if (!Object.hasOwn(next, key) || next[key] === undefined || next[key] === null) {
			if (origVal === false) continue;
			return false;
		}
		const nextVal = next[key];
		if (typeof origVal === 'boolean') {
			if (origVal === true && nextVal !== true) return false;
			if (typeof nextVal !== 'boolean') return false;
		} else if (isPlainObject(origVal)) {
			if (!isCapabilitySuperset(origVal, nextVal)) return false;
		} else if (Array.isArray(origVal)) {
			if (!Array.isArray(nextVal)) return false;
			for (const item of origVal) {
				if (!nextVal.some((cand) => JSON.stringify(cand) === JSON.stringify(item))) return false;
			}
		} else if (origVal !== nextVal) {
			return false;
		}
	}
	return true;
}

export function buildsMatch(actual, expected) {
	if (!expected || typeof expected !== 'object') return true;
	if (!actual || typeof actual !== 'object') return false;
	const expectedId = typeof expected.id === 'string' && expected.id ? expected.id : null;
	const actualId = typeof actual.id === 'string' && actual.id ? actual.id : null;
	if (
		expectedId &&
		actualId &&
		expectedId !== 'development' &&
		actualId !== 'development' &&
		expectedId !== actualId
	) {
		return false;
	}
	const expectedCommit =
		typeof expected.commit === 'string' && SHA_RE.test(expected.commit) ? expected.commit : null;
	const actualCommit =
		typeof actual.commit === 'string' && SHA_RE.test(actual.commit) ? actual.commit : null;
	if (expectedCommit && actualCommit && expectedCommit !== actualCommit) {
		return false;
	}
	return true;
}

const QUEUED_SPAWN_GRACE_MS = 15_000;

function readBootstrapLockLive(installRoot, probeAlive = isAlive) {
	const ownerPath = join(installRoot, 'bootstrap.lock', 'owner.json');
	try {
		const owner = readRegularJson(ownerPath);
		if (owner && Number.isSafeInteger(owner.pid) && probeAlive(owner.pid)) return true;
	} catch {
		// Fall through.
	}
	return false;
}

function readOperationLockLive(opStateRoot, probeAlive = isAlive) {
	const ownerPath = join(opStateRoot, 'lock', 'owner.json');
	try {
		const owner = readRegularJson(ownerPath);
		if (owner && Number.isSafeInteger(owner.pid) && probeAlive(owner.pid)) return true;
	} catch {
		// Fall through.
	}
	return false;
}

function isFreshQueuedSpawn(op, opStateRoot, probeAlive = isAlive) {
	if (!op || op.status !== 'queued' || op.error || op.pid) return false;
	if (readOperationLockLive(opStateRoot, probeAlive)) return true;
	const startedMs = Date.parse(op.started_at || '');
	return Number.isFinite(startedMs) && Date.now() - startedMs < QUEUED_SPAWN_GRACE_MS;
}

function readDescriptorValidated(descriptorPath, expectedId) {
	const parsed = readRegularJson(descriptorPath);
	if (!parsed) return null;
	if (
		!isPlainObject(parsed) ||
		parsed.format !== 'saturday.installation' ||
		parsed.version !== 1 ||
		parsed.mode !== 'managed' ||
		typeof parsed.installation_id !== 'string' ||
		!UUID_RE.test(parsed.installation_id) ||
		typeof parsed.code_root !== 'string' ||
		!isAbsolute(parsed.code_root) ||
		typeof parsed.data_root !== 'string' ||
		!isAbsolute(parsed.data_root) ||
		typeof parsed.node_path !== 'string' ||
		!isAbsolute(parsed.node_path)
	) {
		const err = new Error('Installation descriptor is invalid. Run Repair in Saturday Settings.');
		err.code = 'INVALID_DESCRIPTOR';
		throw err;
	}
	if (expectedId && parsed.installation_id !== expectedId) {
		const err = new Error('Installation descriptor does not match this managed MCP launcher.');
		err.code = 'INSTALLATION_MISMATCH';
		throw err;
	}
	return parsed;
}

function inspectFenceReadOnly(dataRoot, probeAlive = isAlive) {
	const maintPath = join(dataRoot, 'server.state', 'maintenance.json');
	const record = readRegularJson(maintPath);
	if (!record) return { state: 'clear', record: null };
	if (probeAlive(record.pid)) return { state: 'active', record };
	if (record.persistent) return { state: 'interrupted_persistent', record };
	return { state: 'dead_nonpersistent', record };
}

export function evaluateHandoffState({
	descriptorPath,
	expectedId = expectedInstallationId(),
	retiredContext = null,
	probeAlive = isAlive
}) {
	const installRoot = dirname(descriptorPath);
	let config;
	try {
		config = readDescriptorValidated(descriptorPath, expectedId);
	} catch (err) {
		if (isTransientReadError(err)) {
			return { status: 'wait', reason: 'descriptor_transient', controllerAlive: false };
		}
		return {
			status: 'terminal',
			code: err.code || 'INVALID_DESCRIPTOR',
			message: err.message,
			hostRepair: true
		};
	}
	if (!config) {
		return { status: 'wait', reason: 'descriptor_missing', controllerAlive: false };
	}
	if (config.uninstalled === true) {
		return {
			status: 'terminal',
			code: 'UNINSTALLED',
			message:
				'Saturday is uninstalled. Reinstall or repair Saturday before reconnecting your assistant.',
			hostRepair: false
		};
	}
	const expectedAppRoot = join(installRoot, 'app');
	if (resolve(config.code_root) !== resolve(expectedAppRoot)) {
		return {
			status: 'terminal',
			code: 'INVALID_LAYOUT',
			message: 'Managed application layout does not match the installation root. Run Host Repair.',
			hostRepair: true
		};
	}

	let maint;
	try {
		maint = inspectFenceReadOnly(config.data_root, probeAlive);
	} catch (err) {
		if (isTransientReadError(err)) {
			return { status: 'wait', reason: 'maintenance_transient', controllerAlive: false };
		}
		return {
			status: 'terminal',
			code: 'MAINTENANCE_UNSAFE',
			message:
				'Saturday maintenance state is unreadable or unsafe. Run Host Repair in Saturday Settings or from the host terminal.',
			hostRepair: true
		};
	}

	if (maint.state === 'interrupted_persistent') {
		return {
			status: 'terminal',
			code: 'INTERRUPTED_MAINTENANCE',
			message:
				'Saturday update or maintenance was interrupted and requires Host Repair. Open Saturday Settings or run the host repair command, then reconnect.',
			hostRepair: true
		};
	}

	const opStateRoot = join(installRoot, 'installation.state');
	const updateJournalPath = join(opStateRoot, 'publication.json');
	const bootstrapJournalPath = join(installRoot, 'install-publication.json');
	const operationPath = join(opStateRoot, 'operation.json');

	let op = null;
	try {
		op = readRegularJson(operationPath);
	} catch (err) {
		if (isTransientReadError(err)) {
			return { status: 'wait', reason: 'operation_transient', controllerAlive: false };
		}
		return {
			status: 'terminal',
			code: 'OPERATION_UNSAFE',
			message: 'Saturday operation state is unreadable or unsafe. Run Host Repair.',
			hostRepair: true
		};
	}

	const updateJournalExists = existsSync(updateJournalPath);
	const bootstrapJournalExists = existsSync(bootstrapJournalPath);
	const opOwnerAlive = Boolean(op?.pid && probeAlive(op.pid));

	if (updateJournalExists || bootstrapJournalExists) {
		if (maint.state === 'active' || opOwnerAlive) {
			return {
				status: 'wait',
				reason: 'journal_active',
				controllerAlive: true,
				controllerPid: maint.record?.pid ?? op?.pid ?? null
			};
		}
		if (bootstrapJournalExists && readBootstrapLockLive(installRoot, probeAlive)) {
			return {
				status: 'wait',
				reason: 'bootstrap_journal_active',
				controllerAlive: true,
				controllerPid: null
			};
		}
		return {
			status: 'terminal',
			code: 'HOST_REPAIR_REQUIRED',
			message:
				'Saturday publication was interrupted with a pending journal and requires Host Repair. Run Repair in Saturday Settings or from the host terminal.',
			hostRepair: true
		};
	}

	if (maint.state === 'active') {
		return {
			status: 'wait',
			reason: 'fence_active',
			controllerAlive: true,
			controllerPid: maint.record.pid
		};
	}

	// Journals are absent and fence is clear or dead nonpersistent.
	if (retiredContext) {
		if (!op || !isPlainObject(op) || op.installation_id !== config.installation_id) {
			return {
				status: 'terminal',
				code: 'HOST_REPAIR_REQUIRED',
				message:
					'Saturday update receipt is missing or no longer matches this installation. Run Host Repair to verify the installation.',
				hostRepair: true
			};
		}

		// Superseding receipt check: do not falsely report Host Repair when a
		// healthy live or freshly queued ordinary update owns the superseding receipt,
		// or when a superseding ordinary update failed before changing the build.
		if (op.id !== retiredContext.operationId) {
			const isOrdinaryUpdate = op.operation === 'update' && op.reset_data !== true;
			const isLiveHealthy =
				isOrdinaryUpdate &&
				ACTIVE_OP_STATES.has(op.status) &&
				!op.error &&
				Boolean(op.pid && probeAlive(op.pid));
			if (isLiveHealthy) {
				return {
					status: 'wait',
					reason: 'superseding_live_update',
					controllerAlive: true,
					controllerPid: op.pid,
					supersedingOperation: {
						operationId: op.id,
						controllerPid: op.pid,
						previousBuild: op.previous_build ?? retiredContext.previousBuild
					}
				};
			}
			if (isOrdinaryUpdate && isFreshQueuedSpawn(op, opStateRoot, probeAlive)) {
				return {
					status: 'wait',
					reason: 'superseding_queued_update',
					controllerAlive: true,
					controllerPid: null
				};
			}
			if (
				isOrdinaryUpdate &&
				op.publication?.outcome === 'committed' &&
				buildsMatch(config.build, op.committed_target || op.target_build)
			) {
				const expectedBuild = op.committed_target || op.target_build || config.build || null;
				if (!existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))) {
					return { status: 'wait', reason: 'bundle_missing', controllerAlive: false };
				}
				return { status: 'ready', reason: 'superseding_committed', config, expectedBuild };
			}
			const isSupersedingUnchanged =
				isOrdinaryUpdate &&
				(op.launcher_handoff?.state === 'unchanged' ||
					op.publication?.verified_unchanged === true ||
					(op.status === 'failed' &&
						op.publication?.outcome === 'unchanged' &&
						op.launcher_handoff?.state !== 'pending') ||
					(op.status === 'queued' && !op.pid && !op.error));
			if (isSupersedingUnchanged) {
				const expectedBuild = op.previous_build || retiredContext.previousBuild || null;
				if (
					expectedBuild &&
					buildsMatch(config.build, expectedBuild) &&
					existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))
				) {
					return { status: 'ready', reason: 'superseding_unchanged', config, expectedBuild };
				}
			}
			return {
				status: 'terminal',
				code: 'HOST_REPAIR_REQUIRED',
				message:
					'A superseding installation operation removed the update handoff proof. Check Saturday status or run Host Repair.',
				hostRepair: true
			};
		}

		// Matching operation receipt.
		const handoffState = op.launcher_handoff?.state ?? null;
		const pubOutcome = op.publication?.outcome ?? null;

		if (
			handoffState === 'blocked' ||
			op.status === 'recovery_required' ||
			pubOutcome === 'interrupted'
		) {
			return {
				status: 'terminal',
				code: 'HOST_REPAIR_REQUIRED',
				message:
					'Saturday update publication did not finish cleanly and requires Host Repair. Open Saturday Settings or run the host repair command.',
				hostRepair: true
			};
		}

		if (pubOutcome === 'committed' || handoffState === 'committed') {
			const expectedBuild = op.committed_target || op.target_build || config.build || null;
			if (!buildsMatch(config.build, expectedBuild)) {
				if (opOwnerAlive) {
					return {
						status: 'wait',
						reason: 'commit_descriptor_settling',
						controllerAlive: true,
						controllerPid: op.pid
					};
				}
				return {
					status: 'terminal',
					code: 'HOST_REPAIR_REQUIRED',
					message:
						'Installed build identity does not match the committed update receipt. Run Host Repair.',
					hostRepair: true
				};
			}
			if (!existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))) {
				if (opOwnerAlive) {
					return {
						status: 'wait',
						reason: 'bundle_missing',
						controllerAlive: true,
						controllerPid: op.pid
					};
				}
				return {
					status: 'terminal',
					code: 'HOST_REPAIR_REQUIRED',
					message: 'Committed Saturday MCP bundle is missing. Run Host Repair.',
					hostRepair: true
				};
			}
			return { status: 'ready', reason: 'committed', config, expectedBuild };
		}

		const isProvenUnchanged =
			handoffState === 'unchanged' ||
			op.publication?.verified_unchanged === true ||
			(op.status === 'failed' && pubOutcome === 'unchanged' && handoffState !== 'pending');
		if (isProvenUnchanged) {
			const expectedBuild = retiredContext.previousBuild || op.previous_build || config.build;
			if (!buildsMatch(config.build, expectedBuild)) {
				return {
					status: 'terminal',
					code: 'HOST_REPAIR_REQUIRED',
					message:
						'Installed build identity changed unexpectedly after an unchanged update receipt. Run Host Repair.',
					hostRepair: true
				};
			}
			if (!existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))) {
				return {
					status: 'terminal',
					code: 'HOST_REPAIR_REQUIRED',
					message: 'Saturday MCP bundle is missing on the unchanged build. Run Host Repair.',
					hostRepair: true
				};
			}
			return { status: 'ready', reason: 'unchanged', config, expectedBuild };
		}

		// Publication outcome is still pending (e.g., interval between fence clearance and outcome write,
		// or controller died during backup before journal preparation).
		const matchingOwnerPid = op.pid ?? retiredContext.controllerPid ?? null;
		const matchingOwnerAlive = Boolean(
			(op.pid && probeAlive(op.pid)) ||
			(!op.pid && retiredContext.controllerPid && probeAlive(retiredContext.controllerPid)) ||
			isFreshQueuedSpawn(op, opStateRoot, probeAlive)
		);
		if (matchingOwnerAlive) {
			return {
				status: 'wait',
				reason: 'pending_live_controller',
				controllerAlive: true,
				controllerPid: matchingOwnerPid
			};
		}

		// Dead controller with a pending receipt: resolve read-only as unchanged when ordinary update,
		// both journals absent, maintenance clear or dead nonpersistent, and installed build matches prior build.
		const expectedPriorBuild = op.previous_build || retiredContext.previousBuild || null;
		if (
			op.operation === 'update' &&
			op.reset_data !== true &&
			expectedPriorBuild &&
			buildsMatch(config.build, expectedPriorBuild) &&
			existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))
		) {
			return {
				status: 'ready',
				reason: 'dead_controller_unchanged',
				config,
				expectedBuild: expectedPriorBuild
			};
		}
		return {
			status: 'terminal',
			code: 'HOST_REPAIR_REQUIRED',
			message:
				'The update controller stopped in an uncertain state and cannot prove the installed build is unchanged. Run Host Repair.',
			hostRepair: true
		};
	}

	// Cold launch (no prior retirement).
	if (op && isPlainObject(op) && op.installation_id === config.installation_id) {
		if (op.status === 'recovery_required' || op.publication?.outcome === 'interrupted') {
			return {
				status: 'terminal',
				code: 'HOST_REPAIR_REQUIRED',
				message:
					'Saturday update or maintenance requires Host Repair. Open Saturday Settings or run the host repair command.',
				hostRepair: true
			};
		}
		if (
			op.operation === 'update' &&
			op.reset_data !== true &&
			op.launcher_handoff?.state === 'pending'
		) {
			if (op.pid && probeAlive(op.pid)) {
				return {
					status: 'wait',
					reason: 'pending_live_controller',
					controllerAlive: true,
					controllerPid: op.pid
				};
			}
			// Dead controller with pending receipt on cold launch: prove unchanged before serving.
			if (!op.previous_build || !buildsMatch(config.build, op.previous_build)) {
				return {
					status: 'terminal',
					code: 'HOST_REPAIR_REQUIRED',
					message:
						'The previous update controller stopped with a mismatched build identity. Run Host Repair.',
					hostRepair: true
				};
			}
		}
	}

	if (!existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))) {
		return { status: 'wait', reason: 'bundle_missing', controllerAlive: false };
	}

	return {
		status: 'ready',
		reason: 'cold',
		config,
		expectedBuild: config.build ?? null
	};
}

function tryCleanupDeadNonPersistentMaintenance(stateRoot, expectedToken) {
	const lockDir = join(stateRoot, 'maintenance.lock');
	const maintPath = join(stateRoot, 'maintenance.json');
	let ownerFile = null;
	try {
		mkdirSync(lockDir, { mode: 0o700 });
		ownerFile = join(lockDir, `${process.pid}-${randomUUID()}.owner`);
		writeFileSync(ownerFile, '', { flag: 'wx', mode: 0o600 });
	} catch (err) {
		if (err.code === 'EEXIST' || err.code === 'ENOENT') return;
		throw err;
	}
	try {
		const current = readRegularJson(maintPath);
		if (!current) return;
		if (!current.persistent && !isAlive(current.pid) && current.token === expectedToken) {
			try {
				unlinkSync(maintPath);
			} catch (err) {
				if (err.code !== 'ENOENT') throw err;
			}
			if (typeof current.operation_id === 'string' && UUID_RE.test(current.operation_id)) {
				try {
					const drainRoot = join(stateRoot, 'drain');
					if (existsSync(drainRoot)) {
						const drainStat = lstatSync(drainRoot);
						if (!drainStat.isSymbolicLink() && drainStat.isDirectory()) {
							const opDir = join(drainRoot, current.operation_id);
							if (existsSync(opDir)) {
								const opStat = lstatSync(opDir);
								if (!opStat.isSymbolicLink() && opStat.isDirectory()) {
									rmSync(opDir, { recursive: true, force: true });
								}
							}
						}
					}
				} catch {
					// Best-effort cleanup of abandoned drain acknowledgments.
				}
			}
		}
	} finally {
		try {
			if (ownerFile) unlinkSync(ownerFile);
		} catch {
			// Ignore ENOENT during lock release.
		}
		try {
			rmdirSync(lockDir);
		} catch {
			// Ignore ENOENT/ENOTEMPTY during lock release.
		}
	}
}

function acquireStartupAdmission(dataRoot) {
	const stateRoot = join(dataRoot, 'server.state');
	const activitiesDir = join(stateRoot, 'activities');
	mkdirSync(activitiesDir, { recursive: true, mode: 0o700 });
	const markerPath = join(activitiesDir, `${process.pid}-${randomUUID()}.json`);
	writeFileSync(markerPath, '', { flag: 'wx', mode: 0o600 });
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		try {
			unlinkSync(markerPath);
		} catch (err) {
			if (err.code !== 'ENOENT') throw err;
		}
	};
	return { markerPath, release };
}

function createFramedReader(stream, { maxFrameBytes, onFrame, onOversized, onEnd, onError }) {
	let chunks = [];
	let bufferedBytes = 0;
	let paused = false;
	let closed = false;
	let streamEnded = false;
	let queue = [];
	let draining = false;

	const clearBuffered = () => {
		chunks = [];
		bufferedBytes = 0;
	};

	const pump = () => {
		if (draining || closed) return;
		draining = true;
		try {
			while (!paused && !closed && queue.length > 0) {
				const frame = queue.shift();
				onFrame(frame);
			}
		} finally {
			draining = false;
		}
		if (!paused && !closed && streamEnded && queue.length === 0) {
			closed = true;
			onEnd?.();
		}
	};

	const onData = (chunk) => {
		if (closed || streamEnded) return;
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		let start = 0;
		for (;;) {
			const nl = buf.indexOf(0x0a, start);
			if (nl === -1) {
				const tail = start === 0 ? buf : buf.subarray(start);
				if (tail.length > 0) {
					bufferedBytes += tail.length;
					if (bufferedBytes > maxFrameBytes) {
						const size = bufferedBytes;
						clearBuffered();
						closed = true;
						stream.pause?.();
						onOversized(size);
						return;
					}
					chunks.push(tail);
				}
				break;
			}
			const piece = buf.subarray(start, nl + 1);
			const lineLength = bufferedBytes + piece.length;
			if (lineLength > maxFrameBytes) {
				clearBuffered();
				closed = true;
				stream.pause?.();
				onOversized(lineLength);
				return;
			}
			const rawWithNewline =
				chunks.length === 0 ? piece : Buffer.concat([...chunks, piece], lineLength);
			clearBuffered();
			const end =
				lineLength >= 2 && rawWithNewline[lineLength - 2] === 0x0d
					? lineLength - 2
					: lineLength - 1;
			const text = rawWithNewline.subarray(0, end).toString('utf8');
			queue.push({ text, raw: rawWithNewline });
			start = nl + 1;
		}
		pump();
		if (paused) stream.pause?.();
	};

	const handleEnd = () => {
		if (closed || streamEnded) return;
		streamEnded = true;
		if (bufferedBytes > 0) {
			if (bufferedBytes > maxFrameBytes) {
				const size = bufferedBytes;
				clearBuffered();
				closed = true;
				onOversized(size);
				return;
			}
			const tail = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
			clearBuffered();
			const end = tail.length > 0 && tail[tail.length - 1] === 0x0d ? tail.length - 1 : tail.length;
			queue.push({ text: tail.subarray(0, end).toString('utf8'), raw: tail });
		}
		pump();
	};

	const handleError = (err) => {
		if (closed) return;
		closed = true;
		clearBuffered();
		onError?.(err);
	};

	stream.on('data', onData);
	stream.on('end', handleEnd);
	stream.on('close', handleEnd);
	stream.on('error', handleError);

	return {
		pause() {
			paused = true;
			stream.pause?.();
		},
		resume() {
			if (!paused || closed) return;
			paused = false;
			pump();
			if (!paused && !closed && !streamEnded) stream.resume?.();
		},
		dispose() {
			closed = true;
			queue = [];
			clearBuffered();
			stream.off('data', onData);
			stream.off('end', handleEnd);
			stream.off('close', handleEnd);
			stream.off('error', handleError);
		}
	};
}

function createSerializedWriter(stream, { onBackpressure, onDrain, onError } = {}) {
	let pending = 0;
	let errored = false;
	let ended = false;
	const flushWaiters = new Set();

	const notifyFlush = () => {
		if (pending === 0 || errored) {
			for (const resolve of flushWaiters) resolve(!errored);
			flushWaiters.clear();
		}
	};

	const handleDrain = () => {
		if (!errored) onDrain?.();
	};
	const handleError = (err) => {
		errored = true;
		notifyFlush();
		onError?.(err);
	};

	stream.on('drain', handleDrain);
	stream.on('error', handleError);

	return {
		get pending() {
			return pending;
		},
		get errored() {
			return errored;
		},
		write(chunk) {
			if (errored || ended || stream.destroyed || stream.writableEnded) {
				errored = true;
				notifyFlush();
				return false;
			}
			pending += 1;
			let settled = false;
			const done = (err) => {
				if (settled) return;
				settled = true;
				pending = Math.max(0, pending - 1);
				if (err) {
					errored = true;
					onError?.(err);
				}
				notifyFlush();
			};
			try {
				const ok = stream.write(chunk, done);
				if (!ok) onBackpressure?.();
				return ok;
			} catch (err) {
				done(err);
				return false;
			}
		},
		writeJson(message) {
			return this.write(JSON.stringify(message) + '\n');
		},
		waitForFlush(timeoutMs = 5000) {
			if (pending === 0 || errored) return Promise.resolve(!errored);
			return new Promise((resolve) => {
				let settled = false;
				const finish = (ok) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					flushWaiters.delete(onDone);
					resolve(ok);
				};
				const onDone = (ok) => finish(ok);
				const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
				timer.unref?.();
				flushWaiters.add(onDone);
			});
		},
		end() {
			ended = true;
			try {
				if (!stream.destroyed && !stream.writableEnded) stream.end();
			} catch {
				// Ignore end errors on closing pipes.
			}
		},
		dispose() {
			stream.off('drain', handleDrain);
			stream.off('error', handleError);
			flushWaiters.clear();
		}
	};
}

function createDiagnosticSink(stderrStream) {
	let tail = '';
	let backedUp = false;
	const onDrain = () => {
		backedUp = false;
	};
	const onError = () => {
		backedUp = true;
	};
	stderrStream?.on?.('drain', onDrain);
	stderrStream?.on?.('error', onError);

	const appendTail = (text) => {
		tail = tail + text;
		if (Buffer.byteLength(tail, 'utf8') > DIAGNOSTIC_TAIL_BYTES) {
			const buf = Buffer.from(tail, 'utf8');
			tail = buf.subarray(buf.length - DIAGNOSTIC_TAIL_BYTES).toString('utf8');
		}
	};

	const emit = (text) => {
		if (!text) return;
		appendTail(text);
		if (!stderrStream || stderrStream.destroyed || stderrStream.writableEnded || backedUp) return;
		try {
			const ok = stderrStream.write(text);
			if (!ok) backedUp = true;
		} catch {
			backedUp = true;
		}
	};

	return {
		log(message) {
			emit(message.endsWith('\n') ? message : `${message}\n`);
		},
		forwardChildChunk(chunk) {
			const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
			emit(text);
		},
		getTail() {
			return tail;
		},
		dispose() {
			stderrStream?.off?.('drain', onDrain);
			stderrStream?.off?.('error', onError);
		}
	};
}

function maintenanceRefusalResponse(msg) {
	if (msg.method === 'tools/call') {
		return {
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				content: [
					{
						type: 'text',
						text: JSON.stringify({
							code: 'SATURDAY_UPDATING',
							retryable: true,
							message: UPDATING_REFUSAL_MESSAGE
						})
					}
				],
				isError: true
			}
		};
	}
	return {
		jsonrpc: '2.0',
		id: msg.id,
		error: {
			code: MAINTENANCE_ERROR_CODE,
			message: UPDATING_REFUSAL_MESSAGE,
			data: {
				code: 'SATURDAY_UPDATING',
				retryable: true,
				message: UPDATING_REFUSAL_MESSAGE
			}
		}
	};
}

function unknownOutcomeResponse(entry) {
	if (entry.method === 'tools/call') {
		return {
			jsonrpc: '2.0',
			id: entry.id,
			result: {
				content: [
					{
						type: 'text',
						text: JSON.stringify({
							code: 'SATURDAY_OUTCOME_UNKNOWN',
							retryable: false,
							outcome_unknown: true,
							message: OUTCOME_UNKNOWN_MESSAGE
						})
					}
				],
				isError: true
			}
		};
	}
	return {
		jsonrpc: '2.0',
		id: entry.id,
		error: {
			code: OUTCOME_UNKNOWN_ERROR_CODE,
			message: OUTCOME_UNKNOWN_MESSAGE,
			data: {
				code: 'SATURDAY_OUTCOME_UNKNOWN',
				retryable: false,
				outcome_unknown: true,
				message: OUTCOME_UNKNOWN_MESSAGE
			}
		}
	};
}

function resolveAdjacentDescriptorPath(entryFilePath, explicitDescriptorPath = null) {
	const entryDir = dirname(entryFilePath);
	const adjacent = resolve(join(entryDir, 'installation.json'));
	if (explicitDescriptorPath) {
		const requested = resolve(explicitDescriptorPath);
		let same = requested === adjacent;
		if (!same) {
			try {
				same = realpathSync(requested) === realpathSync(adjacent);
			} catch {
				same = false;
			}
		}
		if (!same) {
			const err = new Error(
				'Configured installation descriptor conflicts with this managed MCP launcher directory.'
			);
			err.code = 'DESCRIPTOR_CONFLICT';
			throw err;
		}
	}
	return adjacent;
}

function parseCliDescriptorArg(argv) {
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--installation' && argv[i + 1]) return argv[i + 1];
	}
	return process.env.SATURDAY_INSTALLATION_PATH || null;
}

function validateRetireNoticeAgainstState(notice, child, descriptorPath, expectedId) {
	if (
		!isPlainObject(notice) ||
		notice.contractVersion !== LAUNCHER_CONTRACT_VERSION ||
		notice.childToken !== child.token ||
		notice.pid !== child.pid ||
		notice.instanceId !== child.instanceId ||
		typeof notice.operationId !== 'string' ||
		!UUID_RE.test(notice.operationId) ||
		typeof notice.fenceToken !== 'string' ||
		!notice.fenceToken
	) {
		return { ok: false, reason: 'malformed or mismatched retirement notice identity' };
	}
	let config;
	try {
		config = readDescriptorValidated(descriptorPath, expectedId);
	} catch (err) {
		return {
			ok: false,
			transient: isTransientReadError(err),
			reason: `descriptor validation failed: ${err.message}`
		};
	}
	if (!config) return { ok: false, transient: true, reason: 'installation descriptor missing' };

	const installRoot = dirname(descriptorPath);
	const opPath = join(installRoot, 'installation.state', 'operation.json');
	let op;
	try {
		op = readRegularJson(opPath);
	} catch (err) {
		return {
			ok: false,
			transient: isTransientReadError(err),
			reason: `operation receipt unreadable: ${err.message}`
		};
	}
	if (!op) {
		return { ok: false, transient: true, reason: 'operation receipt missing' };
	}
	if (
		op.id !== notice.operationId ||
		op.installation_id !== config.installation_id ||
		op.operation !== 'update' ||
		op.reset_data === true
	) {
		return { ok: false, reason: 'retirement notice does not match active update receipt' };
	}

	const maintPath = join(config.data_root, 'server.state', 'maintenance.json');
	let maint = null;
	try {
		maint = readRegularJson(maintPath);
	} catch (err) {
		return {
			ok: false,
			transient: isTransientReadError(err),
			reason: `maintenance fence unreadable: ${err.message}`
		};
	}
	if (maint) {
		const targetMatch =
			Array.isArray(maint.retire_instances) &&
			maint.retire_instances.some(
				(t) => t && t.pid === child.pid && t.instance_id === child.instanceId
			);
		if (
			maint.installation_id !== config.installation_id ||
			maint.operation_id !== notice.operationId ||
			maint.token !== notice.fenceToken ||
			maint.phase !== 'exit' ||
			!targetMatch
		) {
			return { ok: false, reason: 'retirement notice does not match live exit fence' };
		}
	} else {
		// Controller may have died or cleared right after the child sent its notice; verify
		// the notice's fence token against the persisted operation handoff marker.
		if (
			op.launcher_handoff?.version !== LAUNCHER_CONTRACT_VERSION ||
			op.launcher_handoff?.fence_token !== notice.fenceToken
		) {
			return { ok: false, reason: 'retirement notice has no matching fence or handoff proof' };
		}
	}
	return {
		ok: true,
		previousBuild: op.previous_build ?? config.build ?? null,
		controllerPid: op.pid ?? notice.controllerPid ?? null
	};
}

export async function startPersistentLauncher(options = {}) {
	const entryFilePath = resolve(options.entryPath || fileURLToPath(import.meta.url));
	const explicitDescriptor = options.descriptorPath || parseCliDescriptorArg(process.argv.slice(2));
	const descriptorPath = resolveAdjacentDescriptorPath(entryFilePath, explicitDescriptor);
	const expectedId = expectedInstallationId(options.expectedInstallationId);
	const stdin = options.stdin || process.stdin;
	const stdout = options.stdout || process.stdout;
	const stderr = options.stderr || process.stderr;
	const exitProcess = options.exitProcess !== false;

	const coldStartTimeoutMs = resolvePositiveInt(
		options.coldStartTimeoutMs,
		'SATURDAY_MCP_STARTUP_TIMEOUT_MS',
		DEFAULT_COLD_START_TIMEOUT_MS
	);
	const establishedProgressMs = resolvePositiveInt(
		options.establishedProgressMs,
		'SATURDAY_MCP_PROGRESS_THRESHOLD_MS',
		DEFAULT_ESTABLISHED_PROGRESS_MS
	);
	const establishedCapMs = resolvePositiveInt(
		options.establishedCapMs,
		'SATURDAY_MCP_HANDOFF_CAP_MS',
		DEFAULT_ESTABLISHED_CAP_MS
	);
	const ackTimeoutMs = resolvePositiveInt(
		options.ackTimeoutMs,
		'SATURDAY_MCP_ACK_TIMEOUT_MS',
		DEFAULT_ACK_TIMEOUT_MS
	);
	const retireDeadlineMs = resolvePositiveInt(
		options.retireDeadlineMs,
		'SATURDAY_MCP_RETIRE_DEADLINE_MS',
		DEFAULT_RETIRE_DEADLINE_MS
	);
	const clientMaxFrameBytes = resolvePositiveInt(
		options.clientMaxFrameBytes,
		'SATURDAY_MCP_CLIENT_MAX_FRAME_BYTES',
		DEFAULT_CLIENT_MAX_FRAME_BYTES
	);
	const childMaxFrameBytes = resolvePositiveInt(
		options.childMaxFrameBytes,
		'SATURDAY_MCP_CHILD_MAX_FRAME_BYTES',
		DEFAULT_CHILD_MAX_FRAME_BYTES
	);
	const maxPendingRequests = resolvePositiveInt(
		options.maxPendingRequests,
		null,
		DEFAULT_MAX_PENDING_REQUESTS
	);
	const spawnChildFn = options.spawnChild || spawn;

	const diagnostics = createDiagnosticSink(stderr);
	const startedAt = Date.now();
	const coldDeadline = startedAt + coldStartTimeoutMs;

	let phase = 'cold_starting'; // cold_starting | active | retiring | suspended | replacing | closing | closed
	let forwardingOpen = false;
	let generation = 0;
	let currentChild = null;
	let retiredContext = null;
	let shutdownPromise = null;
	let closingExitCode = 0;

	// Outer negotiated session state.
	let pendingColdFrames = []; // Opening frames held only before first child is ready.
	let pendingInitKey = null;
	let savedInitParams = null;
	let savedProtocolVersion = null;
	let savedServerName = null;
	let savedServerCapabilities = null;
	let savedInitializedNotification = null;
	let initResultExposed = false;

	// Track requests forwarded to the current active child.
	const inFlightRequests = new Map();
	// Private initialization requests sent by launcher during replacement.
	const privateRequests = new Map();

	const clientWriter = createSerializedWriter(stdout, {
		onBackpressure() {
			currentChild?.stdoutReader?.pause();
		},
		onDrain() {
			if (currentChild && !currentChild.stdoutPausedByShutdown) {
				currentChild.stdoutReader?.resume();
			}
		},
		onError(err) {
			diagnostics.log(`Saturday MCP client output closed: ${err?.code || err?.message || err}`);
			void shutdown(0, null);
		}
	});

	let clientReader = null;
	let signalHandlers = [];

	const failUnknownInFlight = () => {
		for (const [key, entry] of inFlightRequests.entries()) {
			inFlightRequests.delete(key);
			if (entry.cancelled) continue;
			clientWriter.writeJson(unknownOutcomeResponse(entry));
		}
	};

	const unrefDelay = (ms) =>
		new Promise((res) => {
			const t = setTimeout(res, ms);
			t.unref?.();
		});

	const terminateChildHandle = async (childInfo) => {
		if (!childInfo || !childInfo.proc) return;
		const proc = childInfo.proc;
		childInfo.stdoutReader?.dispose();
		childInfo.stdinWriter?.dispose();
		try {
			proc.stdout?.resume?.();
			proc.stderr?.resume?.();
		} catch {
			// Ignore.
		}
		try {
			if (proc.stdin && !proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end();
		} catch {
			// Ignore.
		}
		try {
			if (proc.connected) proc.disconnect();
		} catch {
			// Ignore.
		}
		if (proc.exitCode !== null || proc.signalCode !== null) {
			return;
		}
		const exitedGracefully = await Promise.race([
			childInfo.exitedPromise.then(() => true),
			unrefDelay(2000).then(() => false)
		]);
		if (exitedGracefully || proc.exitCode !== null || proc.signalCode !== null) return;
		try {
			proc.kill('SIGTERM');
		} catch {
			// Process may already have exited.
		}
		const exitedAfterTerm = await Promise.race([
			childInfo.exitedPromise.then(() => true),
			unrefDelay(1500).then(() => false)
		]);
		if (exitedAfterTerm || proc.exitCode !== null || proc.signalCode !== null) return;
		try {
			proc.kill('SIGKILL');
		} catch {
			// Process may already have exited.
		}
		await Promise.race([childInfo.exitedPromise, unrefDelay(1500)]);
	};

	const shutdown = async (exitCode = 0, terminalMessage = null, { notifyUnknown = false } = {}) => {
		if (shutdownPromise) return shutdownPromise;
		phase = 'closing';
		forwardingOpen = false;
		closingExitCode = exitCode;
		shutdownPromise = (async () => {
			clientReader?.dispose();
			for (const [sig, fn] of signalHandlers) process.off(sig, fn);
			signalHandlers = [];
			for (const waiter of privateRequests.values()) {
				clearTimeout(waiter.timer);
				waiter.reject(new Error(terminalMessage || 'Launcher shutting down.'));
			}
			privateRequests.clear();
			const heldCold = pendingColdFrames;
			pendingColdFrames = [];
			if (exitCode !== 0 && heldCold.length > 0) {
				const coldErrorMsg =
					terminalMessage ||
					'Saturday MCP launcher could not start. Check Saturday Settings or host status.';
				for (const item of heldCold) {
					if (!item.isRequest) continue;
					clientWriter.writeJson({
						jsonrpc: '2.0',
						id: item.msg.id,
						error: {
							code: -32000,
							message: coldErrorMsg
						}
					});
				}
			}
			if (notifyUnknown) {
				failUnknownInFlight();
			} else {
				inFlightRequests.clear();
			}
			if (terminalMessage) {
				diagnostics.log(terminalMessage);
			}
			if (currentChild) {
				const childToStop = currentChild;
				currentChild = null;
				await terminateChildHandle(childToStop);
			}
			// Flush any final unknown-outcome replies briefly; never hang if client stopped reading.
			await clientWriter.waitForFlush(500);
			clientWriter.dispose();
			diagnostics.dispose();
			phase = 'closed';
			if (exitProcess) {
				process.exitCode = closingExitCode;
				const force = setTimeout(() => process.exit(closingExitCode), 150);
				force.unref?.();
			}
			return { exitCode: closingExitCode, diagnosticTail: diagnostics.getTail() };
		})();
		return shutdownPromise;
	};

	const assignToChild = (childInfo, rawLine, { allowPrivate = false } = {}) => {
		if (!childInfo || childInfo !== currentChild || childInfo.retiring) return false;
		if (!forwardingOpen && !allowPrivate) return false;
		const payload =
			typeof rawLine === 'string' ? (rawLine.endsWith('\n') ? rawLine : `${rawLine}\n`) : rawLine;
		childInfo.assignedFrameCount += 1;
		childInfo.stdinWriter.write(payload);
		return true;
	};

	const sendPrivateRequest = (childInfo, method, params, timeoutMs) => {
		const id = `__saturday_launcher_${method.replace(/[^a-z0-9]/gi, '_')}_${childInfo.generation}_${randomUUID()}`;
		const key = requestIdKey(id);
		return new Promise((resolveReq, rejectReq) => {
			const timer = setTimeout(
				() => {
					privateRequests.delete(key);
					rejectReq(new Error(`Private ${method} request timed out after ${timeoutMs}ms.`));
				},
				Math.max(1, timeoutMs)
			);
			timer.unref?.();
			privateRequests.set(key, {
				resolve: resolveReq,
				reject: rejectReq,
				timer,
				childToken: childInfo.token
			});
			const ok = assignToChild(
				childInfo,
				JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
				{ allowPrivate: true }
			);
			if (!ok) {
				clearTimeout(timer);
				privateRequests.delete(key);
				rejectReq(new Error(`Could not write private ${method} request to replacement child.`));
			}
		});
	};

	const handleChildFrame = (childInfo, frame) => {
		if (phase === 'closing' || phase === 'closed') return;
		if (!frame.text.trim()) return;
		let msg;
		try {
			msg = JSON.parse(frame.text);
		} catch {
			void shutdown(
				1,
				'Saturday MCP child emitted malformed JSON output. Closing this session; reconnect to retry.',
				{ notifyUnknown: true }
			);
			return;
		}
		if (!isPlainObject(msg)) {
			void shutdown(
				1,
				'Saturday MCP child emitted a non-object JSON-RPC frame. Closing this session; reconnect to retry.',
				{ notifyUnknown: true }
			);
			return;
		}

		// Unexpected child-initiated JSON-RPC request (server->client request) is a contract failure.
		if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
			void shutdown(
				1,
				`Saturday MCP child sent an unsupported server-initiated request (${msg.method}). Closing this session.`,
				{ notifyUnknown: true }
			);
			return;
		}

		// Response to a private replacement handshake request.
		if (msg.id !== undefined && msg.id !== null && ('result' in msg || 'error' in msg)) {
			const key = requestIdKey(msg.id);
			const priv = privateRequests.get(key);
			if (priv && priv.childToken === childInfo.token) {
				privateRequests.delete(key);
				clearTimeout(priv.timer);
				if ('error' in msg && msg.error) {
					priv.reject(
						new Error(
							`Replacement child rejected private handshake: ${msg.error.message || JSON.stringify(msg.error)}`
						)
					);
				} else {
					priv.resolve(msg.result);
				}
				return;
			}

			// Response to a client request.
			const tracked = inFlightRequests.get(key);
			if (!tracked || tracked.childToken !== childInfo.token) {
				// Orphaned reply from a prior generation or unknown ID: discard safely.
				return;
			}
			inFlightRequests.delete(key);

			// Capture negotiated initialize result before exposing to client.
			if (pendingInitKey && key === pendingInitKey) {
				pendingInitKey = null;
				if (msg.result && isPlainObject(msg.result)) {
					savedProtocolVersion =
						typeof msg.result.protocolVersion === 'string' ? msg.result.protocolVersion : null;
					savedServerName =
						typeof msg.result.serverInfo?.name === 'string' ? msg.result.serverInfo.name : null;
					savedServerCapabilities = isPlainObject(msg.result.capabilities)
						? JSON.parse(JSON.stringify(msg.result.capabilities))
						: {};
					initResultExposed = true;
				}
			}

			if (tracked.cancelled) {
				return;
			}
			clientWriter.write(frame.raw);
			return;
		}

		// Server notification (e.g., notifications/progress, notifications/tools/list_changed).
		if (typeof msg.method === 'string') {
			if (childInfo !== currentChild) return;
			if (phase === 'replacing') return; // Discard transient notifications during private init.
			clientWriter.write(frame.raw);
		}
	};

	const handleClientFrame = (frame) => {
		if (phase === 'closing' || phase === 'closed') return;
		if (!frame.text.trim()) return;

		let msg = null;
		try {
			msg = JSON.parse(frame.text);
		} catch {
			// Forward malformed JSON while gate is open so child counts it on the raw stream.
			if (forwardingOpen && currentChild) {
				assignToChild(currentChild, frame.raw);
			}
			return;
		}

		if (!isPlainObject(msg)) {
			if (forwardingOpen && currentChild) {
				assignToChild(currentChild, frame.raw);
			}
			return;
		}

		const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;
		const isNotification =
			typeof msg.method === 'string' && (msg.id === undefined || msg.id === null);

		// Track notifications/initialized whenever received.
		if (isNotification && msg.method === 'notifications/initialized') {
			savedInitializedNotification = frame.text;
		}

		// Handle cancellation notification.
		if (isNotification && msg.method === 'notifications/cancelled') {
			const cancelledId = msg.params?.requestId;
			if (cancelledId !== undefined && cancelledId !== null) {
				const entry = inFlightRequests.get(requestIdKey(cancelledId));
				if (entry) entry.cancelled = true;
			}
			if (forwardingOpen && currentChild) {
				assignToChild(currentChild, frame.raw);
			}
			return;
		}

		// Cold startup before first child is active: hold ONLY the initial handshake frames
		// (server/discover probe, initialize, notifications/initialized) and answer ping locally.
		if (phase === 'cold_starting' && !initResultExposed) {
			if (isRequest && msg.method === 'ping') {
				clientWriter.writeJson({ jsonrpc: '2.0', id: msg.id, result: {} });
				return;
			}
			const isOpeningFrame =
				(isRequest && (msg.method === 'initialize' || msg.method === 'server/discover')) ||
				(isNotification && msg.method === 'notifications/initialized');
			if (isOpeningFrame) {
				if (isRequest && msg.method === 'initialize' && isPlainObject(msg.params)) {
					savedInitParams = JSON.parse(JSON.stringify(msg.params));
				}
				if (pendingColdFrames.length >= 16) {
					void shutdown(1, 'Too many buffered opening handshake frames during cold start.');
					return;
				}
				pendingColdFrames.push({ frame, msg, isRequest });
				return;
			}
			if (isRequest) {
				clientWriter.writeJson(maintenanceRefusalResponse(msg));
			}
			return;
		}

		// Active forwarding gate open.
		if (forwardingOpen && currentChild) {
			if (isRequest) {
				if (inFlightRequests.size >= maxPendingRequests) {
					clientWriter.writeJson({
						jsonrpc: '2.0',
						id: msg.id,
						error: {
							code: -32072,
							message:
								'Too many concurrent MCP requests in flight. Retry after pending calls settle.'
						}
					});
					return;
				}
				const key = requestIdKey(msg.id);
				if (msg.method === 'initialize' && !initResultExposed && isPlainObject(msg.params)) {
					savedInitParams = JSON.parse(JSON.stringify(msg.params));
					pendingInitKey = key;
				}
				inFlightRequests.set(key, {
					id: msg.id,
					method: msg.method,
					cancelled: false,
					childToken: currentChild.token
				});
			}
			assignToChild(currentChild, frame.raw);
			return;
		}

		// Gate is closed (retiring, suspended, or replacing).
		if (isRequest) {
			if (msg.method === 'ping') {
				clientWriter.writeJson({ jsonrpc: '2.0', id: msg.id, result: {} });
				return;
			}
			// If first handshake wasn't exposed yet and client sends initialize/discover during early retire:
			if (!initResultExposed && (msg.method === 'initialize' || msg.method === 'server/discover')) {
				if (msg.method === 'initialize' && isPlainObject(msg.params)) {
					savedInitParams = JSON.parse(JSON.stringify(msg.params));
				}
				if (pendingColdFrames.length < 16) {
					pendingColdFrames.push({ frame, msg, isRequest });
					return;
				}
			}
			clientWriter.writeJson(maintenanceRefusalResponse(msg));
			return;
		}
		// Transient non-initialized notifications during suspension are discarded.
	};

	const flushColdFramesToChild = (childInfo) => {
		const queued = pendingColdFrames;
		pendingColdFrames = [];
		for (const item of queued) {
			if (!forwardingOpen || currentChild !== childInfo) {
				pendingColdFrames.unshift(item);
				break;
			}
			if (item.isRequest) {
				const key = requestIdKey(item.msg.id);
				if (item.msg.method === 'initialize' && !initResultExposed) {
					pendingInitKey = key;
				}
				inFlightRequests.set(key, {
					id: item.msg.id,
					method: item.msg.method,
					cancelled: false,
					childToken: childInfo.token
				});
			}
			assignToChild(childInfo, item.frame.raw);
		}
	};

	const handleRetireNotice = async (childInfo, notice) => {
		if (phase === 'closing' || phase === 'closed') return;
		if (childInfo !== currentChild || childInfo.retiring) return;
		childInfo.retiring = true;

		// Close forwarding gate synchronously in the same serialized turn that assigns writes,
		// freezing assignedFrameCount monotonically before any async validation or flush.
		forwardingOpen = false;
		phase = 'retiring';
		const finalFrameCount = childInfo.assignedFrameCount;
		const retireDeadline = Date.now() + retireDeadlineMs;

		let validation = validateRetireNoticeAgainstState(
			notice,
			childInfo,
			descriptorPath,
			expectedId
		);
		for (const waitMs of [20, 40, 80, 120, 160]) {
			if (validation.ok || !validation.transient || phase === 'closing' || phase === 'closed') {
				break;
			}
			const remaining = retireDeadline - Date.now();
			if (remaining <= 0) break;
			await delay(Math.min(waitMs, remaining));
			validation = validateRetireNoticeAgainstState(notice, childInfo, descriptorPath, expectedId);
		}
		if (phase === 'closing' || phase === 'closed') return;
		if (!validation.ok) {
			await shutdown(
				1,
				`Saturday MCP retirement failed validation (${validation.reason}). Closing connection.`,
				{ notifyUnknown: true }
			);
			return;
		}

		const stdinWaitMs = Math.min(ackTimeoutMs, Math.max(100, retireDeadline - Date.now()));
		const stdinFlushed = await childInfo.stdinWriter.waitForFlush(stdinWaitMs);
		if (!stdinFlushed || childInfo.stdinWriter.errored) {
			await shutdown(
				1,
				'Saturday MCP launcher could not flush assigned frames before retirement cutoff.',
				{ notifyUnknown: true }
			);
			return;
		}

		if (phase === 'closing' || phase === 'closed') return;
		if (!childInfo.proc.connected) {
			await shutdown(
				1,
				'Saturday MCP child IPC disconnected before retirement acknowledgment could be sent.',
				{ notifyUnknown: true }
			);
			return;
		}

		try {
			await new Promise((res, rej) => {
				childInfo.proc.send(
					{
						type: 'launcher:retire-ack',
						contractVersion: LAUNCHER_CONTRACT_VERSION,
						childToken: childInfo.token,
						pid: childInfo.pid,
						instanceId: childInfo.instanceId,
						operationId: notice.operationId,
						fenceToken: notice.fenceToken,
						finalFrameCount
					},
					(err) => (err ? rej(err) : res())
				);
			});
		} catch (err) {
			await shutdown(1, `Saturday MCP retirement acknowledgment failed: ${err?.message || err}`, {
				notifyUnknown: true
			});
			return;
		}

		// Wait for: (1) child stdout EOF (all frames received), (2) child normal exit (code 0, no signal),
		// and (3) launcher's own pending client stdout writes to flush.
		const remainingForExit = Math.max(100, retireDeadline - Date.now());
		const exitOutcome = await Promise.race([
			Promise.all([childInfo.stdoutEndedPromise, childInfo.closedPromise]).then(([, closed]) => ({
				timedOut: false,
				closed
			})),
			delay(remainingForExit).then(() => ({ timedOut: true, closed: null }))
		]);

		if (phase === 'closing' || phase === 'closed') return;

		if (
			exitOutcome.timedOut ||
			!exitOutcome.closed ||
			exitOutcome.closed.code !== 0 ||
			exitOutcome.closed.signal !== null
		) {
			const detail = exitOutcome.timedOut
				? 'retiring child did not finish within the retirement deadline'
				: `retiring child exited unexpectedly (code=${exitOutcome.closed?.code}, signal=${exitOutcome.closed?.signal})`;
			await shutdown(1, `Saturday MCP retirement did not complete cleanly: ${detail}.`, {
				notifyUnknown: true
			});
			return;
		}

		const clientFlushed = await clientWriter.waitForFlush(
			Math.max(500, retireDeadline - Date.now())
		);
		if (!clientFlushed && clientWriter.errored) {
			await shutdown(0, null);
			return;
		}

		// Verify no forwarded, uncanceled client request lost its reply.
		const lostUncanceled = [...inFlightRequests.values()].filter(
			(entry) => entry.childToken === childInfo.token && !entry.cancelled
		);
		if (lostUncanceled.length > 0) {
			await shutdown(
				1,
				`Saturday MCP child retired with ${lostUncanceled.length} unanswered request(s). Closing session.`,
				{ notifyUnknown: true }
			);
			return;
		}
		inFlightRequests.clear();
		for (const [key, waiter] of privateRequests.entries()) {
			if (waiter.childToken === childInfo.token) {
				clearTimeout(waiter.timer);
				privateRequests.delete(key);
				waiter.reject(new Error('Replacement child retired during private initialization.'));
			}
		}
		childInfo.stdoutReader?.dispose();
		childInfo.stdinWriter?.dispose();
		if (currentChild === childInfo) currentChild = null;

		phase = 'suspended';
		retiredContext = {
			operationId: notice.operationId,
			fenceToken: notice.fenceToken,
			controllerPid: validation.controllerPid,
			previousBuild: validation.previousBuild,
			retiredAt: Date.now(),
			progressLogged: false
		};
		diagnostics.log(
			`Saturday MCP generation ${childInfo.generation} retired cleanly at frame ${finalFrameCount}; waiting for handoff.`
		);

		void runReplacementLoop();
	};

	const spawnAndStartChild = async (readyState, attemptDeadline) => {
		const { config, expectedBuild, reason } = readyState;
		const installRoot = dirname(descriptorPath);
		const childToken = randomBytes(32).toString('hex');
		generation += 1;
		const childGen = generation;

		const childEnv = buildChildEnvironment(config, descriptorPath, process.env, process.platform);
		const proc = spawnChildFn(config.node_path, [entryFilePath, '--child'], {
			cwd: installRoot,
			env: childEnv,
			stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
			shell: false,
			detached: false,
			windowsHide: true
		});

		let resolveStdoutEnded;
		const stdoutEndedPromise = new Promise((r) => {
			resolveStdoutEnded = r;
		});
		let resolveExited;
		const exitedPromise = new Promise((r) => {
			resolveExited = r;
		});
		let resolveClosed;
		const closedPromise = new Promise((r) => {
			resolveClosed = r;
		});

		const childInfo = {
			generation: childGen,
			token: childToken,
			proc,
			pid: null,
			instanceId: null,
			build: null,
			assignedFrameCount: 0,
			retiring: false,
			ready: false,
			stdoutPausedByShutdown: false,
			stdoutEndedPromise,
			exitedPromise,
			closedPromise,
			stdinWriter: null,
			stdoutReader: null
		};

		childInfo.stdinWriter = createSerializedWriter(proc.stdin, {
			onBackpressure() {
				clientReader?.pause();
			},
			onDrain() {
				if (phase !== 'closing' && phase !== 'closed') {
					clientReader?.resume();
				}
			},
			onError() {
				// Handled via child exit / retirement checks.
			}
		});

		childInfo.stdoutReader = createFramedReader(proc.stdout, {
			maxFrameBytes: childMaxFrameBytes,
			onFrame(frame) {
				handleChildFrame(childInfo, frame);
			},
			onOversized(size) {
				void shutdown(
					1,
					`Saturday MCP child output frame exceeded limit (${size} bytes > ${childMaxFrameBytes} bytes). Use direct entry for larger responses.`,
					{ notifyUnknown: true }
				);
			},
			onEnd() {
				resolveStdoutEnded();
			},
			onError() {
				resolveStdoutEnded();
			}
		});

		proc.stderr.on('data', (chunk) => diagnostics.forwardChildChunk(chunk));

		let startupSettled = false;
		let resolveStartup;
		const startupPromise = new Promise((r) => {
			resolveStartup = r;
		});
		const settleStartup = (outcome) => {
			if (startupSettled) return;
			startupSettled = true;
			resolveStartup(outcome);
		};

		proc.on('message', (msg) => {
			if (!isPlainObject(msg)) return;
			if (msg.contractVersion !== LAUNCHER_CONTRACT_VERSION || msg.childToken !== childToken) {
				if (!startupSettled) {
					settleStartup({
						outcome: 'error',
						code: 'CONTRACT_MISMATCH',
						message: 'Saturday MCP child returned an incompatible IPC contract version or token.',
						hostRepair: false
					});
				} else if (childInfo === currentChild) {
					void shutdown(
						1,
						'Saturday MCP child sent an IPC message with an incompatible contract or token.',
						{ notifyUnknown: true }
					);
				}
				return;
			}
			if (msg.type === 'child:ready') {
				if (
					msg.launcherApi !== LAUNCHER_CONTRACT_VERSION ||
					msg.pid !== proc.pid ||
					typeof msg.instanceId !== 'string' ||
					!msg.instanceId
				) {
					settleStartup({
						outcome: 'error',
						code: 'CONTRACT_MISMATCH',
						message: 'Saturday MCP child ready message failed identity or contract validation.',
						hostRepair: false
					});
					return;
				}
				childInfo.pid = msg.pid;
				childInfo.instanceId = msg.instanceId;
				childInfo.build = msg.build ?? null;
				childInfo.ready = true;
				settleStartup({ outcome: 'ready', childInfo });
				return;
			}
			if (msg.type === 'child:defer') {
				settleStartup({
					outcome: 'defer',
					code: msg.code || 'FENCE_RACE',
					message: msg.message || 'Startup race deferred.'
				});
				return;
			}
			if (msg.type === 'child:error') {
				settleStartup({
					outcome: 'error',
					code: msg.code || 'CHILD_START_FAILED',
					message: msg.message || 'Saturday MCP child failed to start.',
					hostRepair: Boolean(msg.hostRepair)
				});
				return;
			}
			if (msg.type === 'child:retire-notice') {
				void handleRetireNotice(childInfo, msg);
				return;
			}
		});

		proc.once('error', (err) => {
			resolveStdoutEnded();
			resolveExited({ code: null, signal: null, error: err });
			resolveClosed({ code: null, signal: null, error: err });
			settleStartup({
				outcome: 'error',
				code: 'SPAWN_FAILED',
				message: `Could not launch Saturday MCP child (${err.code || err.message}).`,
				hostRepair: false
			});
		});

		proc.once('exit', (code, signal) => {
			resolveExited({ code, signal });
		});

		const handleUnexpectedChildEnd = async (message) => {
			if (
				childInfo !== currentChild ||
				childInfo.retiring ||
				phase === 'closing' ||
				phase === 'closed'
			) {
				return;
			}
			forwardingOpen = false;
			// Allow already-written child stdout frames to drain before reporting unknown outcomes.
			await Promise.race([childInfo.stdoutEndedPromise, unrefDelay(500)]);
			if (
				childInfo !== currentChild ||
				childInfo.retiring ||
				phase === 'closing' ||
				phase === 'closed'
			) {
				return;
			}
			await shutdown(1, message, { notifyUnknown: true });
		};

		proc.once('close', (code, signal) => {
			resolveExited({ code, signal });
			resolveClosed({ code, signal });
			if (!startupSettled) {
				resolveStdoutEnded();
				settleStartup({
					outcome: 'error',
					code: 'CHILD_EXITED_EARLY',
					message: `Saturday MCP child exited during startup (code=${code}, signal=${signal}).`,
					hostRepair: false
				});
				return;
			}
			void handleUnexpectedChildEnd(
				`Saturday MCP child exited unexpectedly (code=${code}, signal=${signal}). Reconnect to start a fresh session.`
			);
		});

		proc.once('disconnect', () => {
			if (!startupSettled) {
				settleStartup({
					outcome: 'error',
					code: 'IPC_DISCONNECTED',
					message: 'Saturday MCP child IPC disconnected before startup completed.',
					hostRepair: false
				});
				return;
			}
			void handleUnexpectedChildEnd(
				'Saturday MCP child IPC disconnected unexpectedly. Reconnect to start a fresh session.'
			);
		});

		// Wait for spawn before sending launcher:start.
		const spawned = await new Promise((res) => {
			proc.once('spawn', () => res(true));
			proc.once('error', () => res(false));
		});
		if (!spawned) return startupPromise;

		try {
			proc.send({
				type: 'launcher:start',
				contractVersion: LAUNCHER_CONTRACT_VERSION,
				childToken,
				descriptorPath,
				expectedBuild,
				handoffReason: reason,
				startupDeadline: attemptDeadline,
				ackTimeoutMs,
				retireDeadlineMs
			});
		} catch (err) {
			settleStartup({
				outcome: 'error',
				code: 'IPC_SEND_FAILED',
				message: `Could not send startup handshake to Saturday MCP child: ${err.message}`,
				hostRepair: false
			});
		}

		const remaining = Math.max(1, attemptDeadline - Date.now());
		const result = await Promise.race([
			startupPromise,
			delay(remaining).then(() => ({
				outcome: 'timeout',
				code: 'STARTUP_TIMEOUT',
				message: 'Saturday MCP child did not become ready within the startup budget.'
			}))
		]);

		if (result.outcome !== 'ready') {
			await terminateChildHandle(childInfo);
		}
		return result;
	};

	const activateReplacementChild = async (childInfo, budgetDeadline) => {
		currentChild = childInfo;
		if (!initResultExposed) {
			phase = 'active';
			forwardingOpen = true;
			flushColdFramesToChild(childInfo);
			return { ok: true };
		}

		// Private initialization while outer forwarding gate stays closed.
		phase = 'replacing';
		forwardingOpen = false;
		const remaining = Math.max(500, budgetDeadline - Date.now());
		const initParams = {
			...(savedInitParams || {}),
			protocolVersion: savedProtocolVersion || savedInitParams?.protocolVersion || '2025-06-18',
			capabilities: savedInitParams?.capabilities ?? {},
			clientInfo: savedInitParams?.clientInfo ?? { name: 'saturday-launcher', version: '1' }
		};

		let initResult;
		try {
			initResult = await sendPrivateRequest(
				childInfo,
				'initialize',
				initParams,
				Math.min(remaining, 15_000)
			);
		} catch (err) {
			if (childInfo !== currentChild || childInfo.retiring) {
				return { ok: true };
			}
			return {
				ok: false,
				message: `Replacement Saturday MCP child failed private initialization: ${err.message}`
			};
		}

		if (phase === 'closing' || phase === 'closed') return { ok: false, message: null };
		if (childInfo !== currentChild || childInfo.retiring) {
			return { ok: true };
		}

		// Verify negotiated protocol revision, server name, and capability superset.
		const nextVersion = initResult?.protocolVersion ?? null;
		const nextName = initResult?.serverInfo?.name ?? null;
		const nextCapabilities = isPlainObject(initResult?.capabilities) ? initResult.capabilities : {};

		if (savedProtocolVersion && nextVersion !== savedProtocolVersion) {
			return {
				ok: false,
				message: `Replacement Saturday MCP build negotiated incompatible protocol revision (${nextVersion} !== ${savedProtocolVersion}). Reconnect Saturday.`
			};
		}
		if (savedServerName && nextName !== savedServerName) {
			return {
				ok: false,
				message: `Replacement Saturday MCP server name changed (${nextName} !== ${savedServerName}). Reconnect Saturday.`
			};
		}
		if (!isCapabilitySuperset(savedServerCapabilities, nextCapabilities)) {
			return {
				ok: false,
				message:
					'Replacement Saturday MCP build advertises incompatible capabilities compared to the initial session. Reconnect Saturday.'
			};
		}

		// Replay saved notifications/initialized and confirm processing before opening admission.
		if (savedInitializedNotification) {
			if (childInfo !== currentChild || childInfo.retiring) {
				return { ok: true };
			}
			const sentInitNotif = assignToChild(childInfo, savedInitializedNotification + '\n', {
				allowPrivate: true
			});
			if (!sentInitNotif) {
				if (childInfo !== currentChild || childInfo.retiring) return { ok: true };
				return {
					ok: false,
					message: 'Replacement Saturday MCP child could not accept initialized notification.'
				};
			}
			try {
				await sendPrivateRequest(
					childInfo,
					'ping',
					{},
					Math.min(Math.max(500, budgetDeadline - Date.now()), 10_000)
				);
			} catch (err) {
				if (childInfo !== currentChild || childInfo.retiring) {
					return { ok: true };
				}
				return {
					ok: false,
					message: `Replacement Saturday MCP child did not settle initialized notification: ${err.message}`
				};
			}
		}

		if (phase === 'closing' || phase === 'closed') return { ok: false, message: null };
		if (childInfo !== currentChild || childInfo.retiring) {
			return { ok: true };
		}

		phase = 'active';
		forwardingOpen = true;
		retiredContext = null;

		if (savedServerCapabilities?.tools?.listChanged === true && savedInitializedNotification) {
			clientWriter.writeJson({
				jsonrpc: '2.0',
				method: 'notifications/tools/list_changed'
			});
		}
		diagnostics.log(
			`Saturday MCP session resumed on generation ${childInfo.generation} (build ${childInfo.build?.id ?? 'unknown'}).`
		);
		return { ok: true };
	};

	const runReplacementLoop = async () => {
		let backoffMs = 50;
		const isEstablished = Boolean(initResultExposed && retiredContext);
		const loopStart = retiredContext?.retiredAt ?? startedAt;
		const progressDeadline = isEstablished ? loopStart + establishedProgressMs : coldDeadline;
		const hardCapDeadline = isEstablished ? loopStart + establishedCapMs : coldDeadline;

		while (phase !== 'closing' && phase !== 'closed') {
			const now = Date.now();
			if (now >= hardCapDeadline) {
				const seconds = Math.max(1, Math.round((hardCapDeadline - loopStart) / 1000));
				await shutdown(
					1,
					isEstablished
						? `Saturday update handoff exceeded the ${seconds}-second cap. Check Saturday Settings or host status, then reconnect.`
						: `Saturday is still updating or starting up (timed out after ${seconds} seconds). Check completion in Saturday Settings, then use Reconnect Saturday in your assistant client.`
				);
				return;
			}

			const evaluation = evaluateHandoffState({
				descriptorPath,
				expectedId,
				retiredContext
			});

			if (evaluation.status === 'terminal') {
				await shutdown(1, evaluation.message);
				return;
			}

			if (evaluation.status === 'wait') {
				if (evaluation.supersedingOperation && retiredContext) {
					retiredContext = {
						...retiredContext,
						operationId: evaluation.supersedingOperation.operationId,
						controllerPid: evaluation.supersedingOperation.controllerPid,
						previousBuild: evaluation.supersedingOperation.previousBuild
					};
				}
				if (isEstablished && now >= progressDeadline) {
					if (evaluation.controllerAlive) {
						if (retiredContext && !retiredContext.progressLogged) {
							retiredContext.progressLogged = true;
							diagnostics.log(
								'Saturday update controller is still running past the progress threshold; continuing to wait up to the handoff cap.'
							);
						}
					} else {
						await shutdown(
							1,
							'Saturday update handoff did not complete within the progress threshold and no live controller is active. Check Saturday Settings or run Host Repair, then reconnect.'
						);
						return;
					}
				}
				const cap =
					isEstablished && evaluation.controllerAlive ? hardCapDeadline : progressDeadline;
				const remaining = Math.max(1, cap - Date.now());
				await delay(Math.min(backoffMs, remaining));
				backoffMs = Math.min(1000, backoffMs * 2);
				continue;
			}

			// Ready to spawn a child!
			const childAttemptBudget = isEstablished
				? Math.min(hardCapDeadline, Date.now() + DEFAULT_COLD_START_TIMEOUT_MS)
				: coldDeadline;
			const startResult = await spawnAndStartChild(evaluation, childAttemptBudget);
			if (phase === 'closing' || phase === 'closed') return;

			if (startResult.outcome === 'defer') {
				// Only identified startup race is retryable within the same budget.
				backoffMs = Math.min(1000, Math.max(50, backoffMs));
				const remaining = Math.max(1, hardCapDeadline - Date.now());
				await delay(Math.min(backoffMs, remaining));
				backoffMs = Math.min(1000, backoffMs * 2);
				continue;
			}

			if (startResult.outcome === 'timeout') {
				const seconds = Math.max(1, Math.round((Date.now() - loopStart) / 1000));
				await shutdown(
					1,
					`Saturday MCP startup timed out after ${seconds} seconds. Check Saturday Settings, then use Reconnect Saturday in your assistant client.`
				);
				return;
			}

			if (startResult.outcome === 'error') {
				await shutdown(1, startResult.message);
				return;
			}

			if (startResult.outcome === 'ready') {
				const activated = await activateReplacementChild(startResult.childInfo, childAttemptBudget);
				if (!activated.ok) {
					await shutdown(1, activated.message);
				}
				return;
			}
		}
	};

	clientReader = createFramedReader(stdin, {
		maxFrameBytes: clientMaxFrameBytes,
		onFrame: handleClientFrame,
		onOversized(size) {
			void shutdown(
				1,
				`Incoming MCP request exceeded maximum managed frame size (${size} bytes > ${clientMaxFrameBytes} bytes).`
			);
		},
		onEnd() {
			void shutdown(0, null);
		},
		onError() {
			void shutdown(0, null);
		}
	});

	if (exitProcess) {
		for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
			const handler = () => {
				void shutdown(0, null);
			};
			try {
				process.on(sig, handler);
				signalHandlers.push([sig, handler]);
			} catch {
				// Ignore unsupported signals on Windows.
			}
		}
	}

	void runReplacementLoop();

	return {
		shutdown: (code = 0, msg = null) => shutdown(code, msg),
		getState: () => ({
			phase,
			forwardingOpen,
			generation,
			initResultExposed,
			currentChildPid: currentChild?.pid ?? null,
			currentChildInstanceId: currentChild?.instanceId ?? null,
			inFlightCount: inFlightRequests.size,
			diagnosticTail: diagnostics.getTail()
		})
	};
}

// ============================================================================
// Child mode (--child): runs on current descriptor's Node over private IPC.
// ============================================================================

async function runChildMode() {
	if (typeof process.send !== 'function') {
		process.stderr.write(
			'Saturday MCP child mode requires an inherited private IPC channel from the managed launcher.\n'
		);
		process.exit(1);
	}

	let shuttingDown = false;
	let activeServer = null;
	let activeAdmission = null;
	let childToken = null;
	let retirementRequested = false;

	const safeSend = (payload) => {
		try {
			if (process.connected && typeof process.send === 'function') {
				process.send(payload);
				return true;
			}
		} catch {
			// Parent already closed IPC.
		}
		return false;
	};

	const emergencyShutdown = async (code = 0) => {
		if (shuttingDown) return;
		shuttingDown = true;
		activeAdmission?.release();
		activeAdmission = null;
		const hardTimer = setTimeout(() => process.exit(code), 3000);
		hardTimer.unref?.();
		try {
			if (activeServer) {
				await Promise.race([activeServer.close().catch(() => {}), delay(2500)]);
			}
		} finally {
			clearTimeout(hardTimer);
			process.exit(code);
		}
	};

	// Install abrupt parent-death handlers BEFORE importing app bundle!
	process.on('disconnect', () => {
		if (!retirementRequested) {
			void emergencyShutdown(0);
		}
	});
	process.stdin.on('end', () => {
		if (!retirementRequested) {
			void emergencyShutdown(0);
		}
	});
	process.stdin.on('close', () => {
		if (!retirementRequested) {
			void emergencyShutdown(0);
		}
	});
	for (const sig of ['SIGTERM', 'SIGINT']) {
		process.on(sig, () => {
			void emergencyShutdown(0);
		});
	}

	// Wait for launcher:start over IPC.
	const startMsg = await new Promise((resolveStart, rejectStart) => {
		const timer = setTimeout(() => {
			rejectStart(new Error('Timed out waiting for launcher startup handshake.'));
		}, 5000);
		timer.unref?.();
		const onMessage = (msg) => {
			if (!isPlainObject(msg) || msg.type !== 'launcher:start') return;
			clearTimeout(timer);
			process.off('message', onMessage);
			resolveStart(msg);
		};
		process.on('message', onMessage);
	}).catch((err) => {
		process.stderr.write(`${err.message}\n`);
		process.exit(1);
	});

	if (
		startMsg.contractVersion !== LAUNCHER_CONTRACT_VERSION ||
		typeof startMsg.childToken !== 'string' ||
		!startMsg.childToken ||
		typeof startMsg.descriptorPath !== 'string'
	) {
		safeSend({
			type: 'child:error',
			contractVersion: LAUNCHER_CONTRACT_VERSION,
			childToken: startMsg.childToken ?? null,
			code: 'CONTRACT_MISMATCH',
			message: 'Invalid launcher startup contract or token.',
			hostRepair: false
		});
		process.exit(1);
	}

	childToken = startMsg.childToken;
	const entryFilePath = resolve(fileURLToPath(import.meta.url));
	let descriptorPath;
	try {
		descriptorPath = resolveAdjacentDescriptorPath(entryFilePath, startMsg.descriptorPath);
	} catch (err) {
		safeSend({
			type: 'child:error',
			contractVersion: LAUNCHER_CONTRACT_VERSION,
			childToken,
			code: err.code || 'DESCRIPTOR_CONFLICT',
			message: err.message,
			hostRepair: true
		});
		process.exit(1);
	}

	const expectedId = expectedInstallationId();
	const startupDeadline = Number.isFinite(startMsg.startupDeadline)
		? startMsg.startupDeadline
		: Date.now() + DEFAULT_COLD_START_TIMEOUT_MS;
	const ackTimeoutMs = Number.isFinite(startMsg.ackTimeoutMs)
		? startMsg.ackTimeoutMs
		: DEFAULT_ACK_TIMEOUT_MS;
	const retireDeadlineMs = Number.isFinite(startMsg.retireDeadlineMs)
		? startMsg.retireDeadlineMs
		: DEFAULT_RETIRE_DEADLINE_MS;

	const sendDefer = (code, message) => {
		activeAdmission?.release();
		activeAdmission = null;
		safeSend({
			type: 'child:defer',
			contractVersion: LAUNCHER_CONTRACT_VERSION,
			childToken,
			code,
			message
		});
		setTimeout(() => process.exit(0), 25).unref?.();
	};

	const sendError = (code, message, hostRepair = false) => {
		activeAdmission?.release();
		activeAdmission = null;
		safeSend({
			type: 'child:error',
			contractVersion: LAUNCHER_CONTRACT_VERSION,
			childToken,
			code,
			message,
			hostRepair
		});
		setTimeout(() => process.exit(1), 25).unref?.();
	};

	try {
		let initialConfig;
		try {
			initialConfig = readDescriptorValidated(descriptorPath, expectedId);
		} catch (err) {
			if (isTransientReadError(err)) return sendDefer('DESCRIPTOR_TRANSIENT', err.message);
			return sendError(err.code || 'INVALID_DESCRIPTOR', err.message, true);
		}
		if (!initialConfig) return sendDefer('DESCRIPTOR_MISSING', 'Installation descriptor missing.');
		if (initialConfig.uninstalled === true) {
			return sendError(
				'UNINSTALLED',
				'Saturday is uninstalled. Reinstall or repair Saturday before reconnecting.',
				false
			);
		}

		// Take startup admission BEFORE rechecking fence, journals, identity, or importing bundle.
		activeAdmission = acquireStartupAdmission(initialConfig.data_root);

		// Clean dead nonpersistent maintenance safely under maintenance.lock.
		const preFence = inspectFenceReadOnly(initialConfig.data_root);
		if (preFence.state === 'dead_nonpersistent' && preFence.record?.token) {
			tryCleanupDeadNonPersistentMaintenance(
				join(initialConfig.data_root, 'server.state'),
				preFence.record.token
			);
		}

		// Recheck descriptor, journals, fence, and handoff state under startup admission.
		const recheck = evaluateHandoffState({
			descriptorPath,
			expectedId,
			retiredContext: null
		});
		if (recheck.status === 'terminal') {
			return sendError(recheck.code, recheck.message, recheck.hostRepair);
		}
		if (recheck.status === 'wait') {
			return sendDefer('FENCE_RACE', `Deferred under startup admission (${recheck.reason}).`);
		}

		const freshConfig = recheck.config;
		const installRoot = dirname(descriptorPath);
		const expectedAppRoot = join(installRoot, 'app');
		if (resolve(freshConfig.code_root) !== resolve(expectedAppRoot)) {
			return sendError(
				'INVALID_LAYOUT',
				'Managed application root does not match expected layout. Run Host Repair.',
				true
			);
		}

		// Verify candidate launcher contract in installed package.json before importing bundle.
		const pkgPath = join(freshConfig.code_root, 'package.json');
		let installedPkg;
		try {
			installedPkg = readRegularJson(pkgPath);
		} catch (err) {
			if (isTransientReadError(err)) return sendDefer('BUNDLE_MISSING', err.message);
			return sendError('UNSUPPORTED_CONTRACT', `Could not read package.json: ${err.message}`, true);
		}
		if (installedPkg?.saturday?.mcp_launcher_api !== LAUNCHER_CONTRACT_VERSION) {
			return sendError(
				'UNSUPPORTED_CONTRACT',
				'Installed Saturday build does not declare the required managed MCP launcher contract (mcp_launcher_api: 1).',
				false
			);
		}

		// Verify build identity against expectedBuild if provided.
		const expectedBuild = startMsg.expectedBuild ?? freshConfig.build ?? null;
		if (expectedBuild && !buildsMatch(freshConfig.build, expectedBuild)) {
			return sendDefer('STALE_BUILD', 'Descriptor build identity changed during startup.');
		}

		const bundlePath = join(freshConfig.code_root, 'build', 'mcp', 'index.js');
		let bundleStat;
		try {
			bundleStat = statSync(bundlePath);
			if (!bundleStat.isFile()) return sendDefer('BUNDLE_MISSING', 'MCP bundle is not a file.');
		} catch {
			return sendDefer('BUNDLE_MISSING', 'MCP bundle is not yet available.');
		}

		if (Date.now() >= startupDeadline) {
			return sendError('STARTUP_TIMEOUT', 'Startup budget exceeded before importing MCP bundle.');
		}

		// Ensure process.env matches validated descriptor paths.
		Object.assign(process.env, {
			SATURDAY_INSTALLATION_PATH: descriptorPath,
			SATURDAY_PROJECT_ROOT: freshConfig.code_root,
			SATURDAY_DB_PATH: freshConfig.database,
			SATURDAY_FILES_PATH: freshConfig.files,
			SATURDAY_EXTENSION_STATE_PATH: freshConfig.extension_state,
			SATURDAY_EXTENSIONS_PATH: freshConfig.extension_code,
			...(freshConfig.pdf_cache ? { PUPPETEER_CACHE_DIR: freshConfig.pdf_cache } : {})
		});

		const withStartupBudget = (promise) => {
			const remaining = startupDeadline - Date.now();
			if (remaining <= 0) {
				Promise.resolve(promise).catch(() => {});
				const err = new Error('Startup budget exceeded.');
				err.code = 'STARTUP_TIMEOUT';
				return Promise.reject(err);
			}
			let timer;
			return Promise.race([
				Promise.resolve(promise),
				new Promise((_, reject) => {
					timer = setTimeout(() => {
						const err = new Error('Startup budget exceeded.');
						err.code = 'STARTUP_TIMEOUT';
						reject(err);
					}, remaining);
					timer.unref?.();
				})
			]).finally(() => clearTimeout(timer));
		};

		const loadedMod = await withStartupBudget(import(pathToFileURL(bundlePath).href));
		if (typeof loadedMod?.startMcpServer !== 'function') {
			return sendError(
				'UNSUPPORTED_BUNDLE',
				'Installed Saturday MCP bundle does not export startMcpServer(). Run Host Repair.',
				true
			);
		}

		const retirementBridge = {
			contractVersion: LAUNCHER_CONTRACT_VERSION,
			ackTimeoutMs,
			retireDeadlineMs,
			requestRetirementCutoff({ pid, instanceId, operationId, fenceToken, controllerPid }) {
				retirementRequested = true;
				return new Promise((resolveCutoff, rejectCutoff) => {
					const cleanup = () => {
						clearTimeout(timer);
						process.off('message', onAck);
						process.off('disconnect', onDisconnect);
					};
					const onDisconnect = () => {
						cleanup();
						const err = new Error('Launcher IPC disconnected before retirement acknowledgment.');
						err.code = 'RETIRE_IPC_DISCONNECTED';
						rejectCutoff(err);
					};
					const timer = setTimeout(() => {
						cleanup();
						const err = new Error(
							`Launcher did not acknowledge retirement within ${ackTimeoutMs}ms.`
						);
						err.code = 'RETIRE_ACK_TIMEOUT';
						rejectCutoff(err);
					}, ackTimeoutMs);
					timer.unref?.();

					const onAck = (msg) => {
						if (!isPlainObject(msg) || msg.type !== 'launcher:retire-ack') return;
						cleanup();
						if (
							msg.contractVersion !== LAUNCHER_CONTRACT_VERSION ||
							msg.childToken !== childToken ||
							msg.pid !== pid ||
							msg.instanceId !== instanceId ||
							msg.operationId !== operationId ||
							msg.fenceToken !== fenceToken ||
							!Number.isSafeInteger(msg.finalFrameCount) ||
							msg.finalFrameCount < 0
						) {
							const err = new Error('Launcher retirement acknowledgment failed validation.');
							err.code = 'RETIRE_ACK_MISMATCH';
							rejectCutoff(err);
							return;
						}
						resolveCutoff({ finalFrameCount: msg.finalFrameCount });
					};

					process.on('message', onAck);
					process.once('disconnect', onDisconnect);
					const sent = safeSend({
						type: 'child:retire-notice',
						contractVersion: LAUNCHER_CONTRACT_VERSION,
						childToken,
						pid,
						instanceId,
						operationId,
						fenceToken,
						controllerPid
					});
					if (!sent) {
						cleanup();
						const err = new Error('Could not send retirement notice over launcher IPC.');
						err.code = 'RETIRE_IPC_FAILED';
						rejectCutoff(err);
					}
				});
			},
			notifyRetirementComplete({ finalFrameCount, ok }) {
				safeSend({
					type: 'child:retire-complete',
					contractVersion: LAUNCHER_CONTRACT_VERSION,
					childToken,
					finalFrameCount,
					ok: Boolean(ok)
				});
			}
		};

		// Keep activeAdmission referenced until startMcpServer returns so abrupt parent death
		// during startup still releases the admission marker (release() is idempotent).
		const handedOffAdmission = activeAdmission;
		try {
			activeServer = await loadedMod.startMcpServer({
				startupAdmission: handedOffAdmission,
				startupDeadline,
				expectedBuild,
				managedRuntime: true,
				retirementBridge,
				exitProcess: true
			});
			activeAdmission = null;
		} catch (err) {
			activeAdmission?.release();
			activeAdmission = null;
			if (
				err?.code === 'BUSY' ||
				err?.code === 'MAINTENANCE_ACTIVE' ||
				err?.code === 'STALE_BUILD'
			) {
				return sendDefer(err.code, err.message);
			}
			if (err?.code === 'INTERRUPTED_MAINTENANCE') {
				return sendError('INTERRUPTED_MAINTENANCE', err.message, true);
			}
			if (err?.code === 'STARTUP_TIMEOUT') {
				return sendError(
					'STARTUP_TIMEOUT',
					'Saturday MCP startup timed out. Check Saturday Settings, then use Reconnect Saturday in your assistant client.',
					false
				);
			}
			return sendError(err?.code || 'CHILD_START_FAILED', err?.message || String(err), false);
		}

		safeSend({
			type: 'child:ready',
			contractVersion: LAUNCHER_CONTRACT_VERSION,
			childToken,
			pid: process.pid,
			instanceId: activeServer.lease?.instance_id ?? null,
			build: activeServer.build ?? freshConfig.build ?? null,
			launcherApi: LAUNCHER_CONTRACT_VERSION
		});
	} catch (err) {
		return sendError(err?.code || 'CHILD_START_FAILED', err?.message || String(err), false);
	}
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
	if (process.argv.includes('--child')) {
		void runChildMode();
	} else {
		startPersistentLauncher().catch((err) => {
			process.stderr.write(
				`Saturday MCP launcher failed: ${err instanceof Error ? err.message : String(err)}\n`
			);
			process.exitCode = 1;
			const force = setTimeout(() => process.exit(1), 150);
			force.unref?.();
		});
	}
}
