import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	getInstallation,
	installationEnvironment,
	atomicJson,
	acquireDirectoryLock
} from '../installation.js';
import { inspectProcessLeases, formatLeaseDiagnostic } from '../process-leases.js';
import { readAccessSettings } from '../access-settings.js';
import { probeDetails, readServerRecord, serverSummary, startServer } from '../server-lifecycle.js';
import {
	SHA_RE,
	branchError,
	assertManagedMode,
	validateBranchRef,
	currentTrackedRef,
	CHECK_TTL_MS,
	activeStates,
	alive,
	operationPaths,
	operationStatus,
	installedCheck,
	buildSnapshot,
	targetSnapshot,
	inspectLiveSetup,
	markCheckConsumed,
	readJson,
	github,
	readLiveStorageFormats,
	computeCompatibility,
	localCodeState,
	validateSwitchCheck,
	readExportFile
} from './shared.js';
import { resolveBranchCommit } from './branch.js';
import { ownedRemovalTargets, assertSafeRemoval, validateResetOwnership } from './removal.js';
import { pruneOperationArtifacts } from './execute.js';
function captureOriginalEndpoint() {
	try {
		const server = serverSummary();
		if (!server.managed) return null;
		return {
			port: server.port,
			allowLan: Boolean(server.allow_lan),
			generation: server.generation
		};
	} catch {
		return null;
	}
}
function matchesExactOrdinaryUpdate(running, checkId, check) {
	if (
		!running ||
		!activeStates.includes(running.status) ||
		running.error ||
		running.operation !== 'update' ||
		running.reset_data === true
	)
		return false;
	if (typeof checkId !== 'string' || !checkId || running.check_id !== checkId) return false;
	if (check && check.id === checkId && running.target_build) {
		if ((running.target_build.commit ?? null) !== (check.target?.commit ?? null)) return false;
		if ((running.target_build.release ?? null) !== (check.target?.release ?? null)) return false;
	}
	return true;
}
async function enqueueWorkerOperation(
	config,
	paths,
	{
		operation,
		selected,
		check_id = null,
		original_endpoint = null,
		previous_build = null,
		target_build = null,
		delete_data = false,
		reset_data = false,
		branch_switch = null,
		source = null,
		retry_pdf = false,
		wait_for_disconnect = false,
		initiated_by = 'local'
	},
	{ spawnWorker } = {}
) {
	await pruneOperationArtifacts(paths);
	const id = randomUUID(),
		worker = join(paths.root, `controller-${id}`);
	await fs.mkdir(worker, { recursive: true, mode: 0o700 });
	await fs.mkdir(join(worker, 'scripts'), { recursive: true });
	await fs.mkdir(join(worker, 'src/lib/server'), { recursive: true });
	await fs.mkdir(join(worker, 'src/lib/server/installation'), { recursive: true });
	await fs.writeFile(join(worker, 'package.json'), '{"type":"module"}');
	// Helpers come from the code doing this operation first, then the installed app. An older
	// installation cannot supply a helper that only a newer source has, which is exactly the
	// upgrade case, so each file is resolved on its own instead of pinning one root.
	const helperRoots = [
		fileURLToPath(new URL('../../../../', import.meta.url)),
		config.code_root
	].filter((root) => root && existsSync(root));
	for (const file of [
		'scripts/install.mjs',
		'scripts/mcp-entry.mjs',
		'src/lib/distribution.js',
		'src/lib/server/installation.js',
		'src/lib/server/access-settings.js',
		'src/lib/server/access-network.js',
		'src/lib/server/server-lifecycle.js',
		'src/lib/server/process-leases.js',
		'src/lib/server/installation-operations.js',
		'src/lib/server/installation/shared.js',
		'src/lib/server/installation/update.js',
		'src/lib/server/installation/branch.js',
		'src/lib/server/installation/removal.js',
		'src/lib/server/installation/queue.js',
		'src/lib/server/installation/execute.js'
	]) {
		const from = helperRoots.find((root) => existsSync(join(root, file)));
		if (!from) throw new Error(`Missing maintenance helper: ${file}`);
		await fs.copyFile(join(from, file), join(worker, file));
	}
	let node = existsSync(config.node_path) ? config.node_path : process.execPath;
	if (process.platform === 'win32') {
		node = join(worker, 'node.exe');
		await fs.copyFile(existsSync(config.node_path) ? config.node_path : process.execPath, node);
	}
	const state = {
		format: 'saturday.operation',
		version: 1,
		id,
		revision: 1,
		installation_id: config.installation_id,
		operation,
		status: 'queued',
		step: 'Preparing operation',
		started_at: new Date().toISOString(),
		check_id: check_id ?? selected?.id ?? null,
		previous_build: previous_build ?? buildSnapshot(config),
		target_build: target_build ?? (selected?.target ? targetSnapshot(selected.target) : null),
		original_endpoint: original_endpoint ?? captureOriginalEndpoint(),
		publication: operation === 'update' ? { outcome: 'unchanged' } : null,
		readiness: null,
		live_setup: null,
		config,
		selected,
		delete_data,
		...(reset_data ? { reset_data: true, branch_switch } : {}),
		source: source ? resolve(source) : null,
		retry_pdf,
		wait_for_disconnect: operation === 'update' && wait_for_disconnect === true,
		initiated_by: initiated_by === 'lan' ? 'lan' : 'local',
		worker,
		log: join(paths.root, `${id}.log`)
	};
	await atomicJson(paths.status, state);
	if (spawnWorker) {
		const pid = await spawnWorker({ node, worker, id, config, state });
		state.pid = pid ?? process.pid;
		state.revision += 1;
		await atomicJson(paths.status, state);
		return operationStatus(config);
	}
	const child = spawn(
		node,
		[
			join(worker, 'scripts/install.mjs'),
			'execute',
			'--operation-id',
			id,
			'--installation',
			config.descriptor_path
		],
		{
			cwd: worker,
			env: installationEnvironment(config),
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
	state.pid = child.pid;
	state.revision += 1;
	await atomicJson(paths.status, state);
	return operationStatus(config);
}
export async function queueCheckedUpdate(
	{ checkId, confirm = false, waitForDisconnect = false, retryPdf = false } = {},
	{ expectedServerGeneration, initiatedBy = 'local', spawnWorker, config: explicitConfig } = {}
) {
	if (confirm !== true)
		throw branchError('CONFIRM_REQUIRED', 'Confirm the installation operation.');
	const config = explicitConfig || getInstallation(),
		paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	// Pre-lock fast path: match repeat confirmations only to the exact running ordinary update.
	const running = operationStatus(config);
	if (running && activeStates.includes(running.status) && !running.error) {
		if (matchesExactOrdinaryUpdate(running, checkId, installedCheck(config))) return running;
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	}
	const release = await acquireDirectoryLock(paths.lock, { attempts: 20 });
	if (!release)
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	try {
		const previous = operationStatus(config);
		const check = installedCheck(config);
		if (previous && activeStates.includes(previous.status) && !previous.error) {
			if (matchesExactOrdinaryUpdate(previous, checkId, check)) return previous;
			throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
		}
		if (existsSync(paths.journal))
			throw branchError(
				'RECOVERY_REQUIRED',
				'Repair the interrupted publication before another operation.'
			);
		if (check?.purpose && check.purpose !== 'update')
			throw branchError('CHECK_PURPOSE', 'Review a normal update check before updating.');
		if (!check?.id || typeof checkId !== 'string' || check.id !== checkId)
			throw branchError(
				'CHECK_SUPERSEDED',
				'The update check is stale or superseded. Check again.'
			);
		if (
			check.consumed_at ||
			(previous?.status === 'complete' &&
				(previous.consumed_check_id === check.id || previous.check_id === check.id))
		)
			throw branchError(
				'CHECK_CONSUMED',
				'This update check has already been installed. Check again.'
			);
		if (
			check.error ||
			check.installation_id !== config.installation_id ||
			!Number.isFinite(Date.parse(check.checked_at)) ||
			Date.now() - Date.parse(check.checked_at) > CHECK_TTL_MS
		)
			throw branchError('CHECK_STALE', 'The update check is stale. Check again.');
		if (check.target?.available !== true)
			throw branchError('NO_UPDATE', 'No checked update is available.');
		if (check.local?.dirty)
			throw branchError(
				'LOCAL_DIRTY',
				'Local source changes must be preserved/reviewed before updating.'
			);
		const currentLocal = await localCodeState(config);
		if (
			currentLocal.dirty ||
			(check.local?.fingerprint && currentLocal.fingerprint !== check.local.fingerprint)
		)
			throw branchError('CHECK_STALE', 'Installed source changed after the check. Check again.');
		if (check.target?.requirements?.strict_port_api !== 1)
			throw branchError(
				'CANDIDATE_METADATA',
				'This candidate does not support strict-port update restarts. Keep the current build or choose a newer build.'
			);
		if (
			config.mode === 'managed' &&
			config.mcp_launcher &&
			check.target?.requirements?.mcp_launcher_api !== config.mcp_launcher.contract_version
		)
			throw branchError(
				'CANDIDATE_METADATA',
				'This candidate does not support the installed managed MCP launcher contract. Keep the current build or choose a compatible build.'
			);
		const server = serverSummary();
		const savedAccess = readAccessSettings();
		if (initiatedBy === 'lan') {
			if (
				!server.managed ||
				typeof expectedServerGeneration !== 'string' ||
				!expectedServerGeneration ||
				server.generation !== expectedServerGeneration
			)
				throw branchError(
					'SERVER_GENERATION_MISMATCH',
					'Saturday restarted or is not running under its managed launcher. Refresh Settings and try again.'
				);
			if (!savedAccess.allow_lan || !savedAccess.password || !server.allow_lan)
				throw branchError(
					'LAN_ACCESS_REVOKED',
					'LAN updates require saved and running LAN mode with password login enabled.'
				);
		} else if (
			expectedServerGeneration !== undefined &&
			expectedServerGeneration !== null &&
			(!server.managed || server.generation !== expectedServerGeneration)
		)
			throw branchError(
				'SERVER_GENERATION_MISMATCH',
				'Saturday restarted since this page loaded. Refresh Settings and try again.'
			);
		if (server.managed) {
			if (Boolean(savedAccess.allow_lan) !== Boolean(server.allow_lan))
				throw branchError(
					'LAN_RESTART_REQUIRED',
					'Saved LAN access differs from the running server. Restart Saturday in Server settings before updating so network access does not change unexpectedly.'
				);
		}
		const preflight = await inspectUpdatePreflightLeases(config);
		if (!preflight.ok) {
			throw formatPreflightBlockError(preflight);
		}
		const original_endpoint = server.managed
			? {
					port: server.port,
					allowLan: Boolean(server.allow_lan),
					generation: server.generation
				}
			: null;
		return await enqueueWorkerOperation(
			config,
			paths,
			{
				operation: 'update',
				selected: check,
				check_id: check.id,
				original_endpoint,
				previous_build: buildSnapshot(config),
				target_build: targetSnapshot(check.target),
				retry_pdf: retryPdf,
				wait_for_disconnect: waitForDisconnect,
				initiated_by: initiatedBy === 'lan' ? 'lan' : 'local'
			},
			{ spawnWorker }
		);
	} finally {
		await release();
	}
}
export async function queueOperation(
	operation,
	{
		check_id,
		confirm = false,
		delete_data = false,
		source,
		retry_pdf = false,
		wait_for_disconnect = false,
		expectedServerGeneration,
		spawnWorker
	} = {}
) {
	if (!['update', 'repair', 'uninstall'].includes(operation))
		throw new Error('Choose update, repair or uninstall.');
	if (source && operation !== 'repair')
		throw new Error(
			'Local source snapshots are only accepted for explicit repair, never as a substitute for a checked update.'
		);
	if (operation === 'update') {
		return queueCheckedUpdate(
			{
				checkId: check_id,
				confirm,
				waitForDisconnect: wait_for_disconnect,
				retryPdf: retry_pdf
			},
			{ expectedServerGeneration, spawnWorker }
		);
	}
	if (operation !== 'repair' && !confirm) throw new Error('Confirm the installation operation.');
	const config = getInstallation(),
		paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const running = operationStatus(config);
	if (running && activeStates.includes(running.status) && !running.error) {
		if (running.operation === operation && !running.reset_data) return running;
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	}
	const release = await acquireDirectoryLock(paths.lock, { attempts: 20 });
	if (!release)
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	try {
		const previous = operationStatus(config);
		if (previous && activeStates.includes(previous.status) && !previous.error) {
			if (previous.operation === operation && !previous.reset_data) return previous;
			throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
		}
		if (operation === 'repair') {
			const liveSetup = await inspectLiveSetup(config, previous, readJson(paths.journal));
			if (liveSetup.active)
				throw branchError(
					'LIVE_SETUP_ACTIVE',
					liveSetup.pid
						? `Live storage setup (PID ${liveSetup.pid}) is still running. Wait for it to finish before running Repair.`
						: 'Live storage setup is still running. Wait for it to finish before running Repair.'
				);
		}
		if (operation !== 'repair' && existsSync(paths.journal))
			throw new Error('Repair the interrupted publication before another operation.');
		if (operation !== 'uninstall') {
			const blocking = await blockingClientLeases(config);
			if (blocking.length) {
				const hasGenuine = blocking.some((entry) => entry.status === 'genuine');
				const extra = blocking
					.filter((entry) => entry.status === 'legacy' || entry.status === 'unknown')
					.map(formatLeaseDiagnostic)
					.join(' ');
				const lead = hasGenuine
					? 'An assistant is connected to Saturday. Quit the assistant app or disconnect Saturday, then repair.'
					: 'Could not verify whether an assistant is connected to Saturday. Resolve the process lease below before trying to repair.';
				throw Object.assign(new Error(`${lead}${extra ? ` ${extra}` : ''}`), {
					code: 'MCP_CONNECTED'
				});
			}
		}
		if (operation === 'uninstall') {
			const targets = ownedRemovalTargets(config, delete_data);
			await assertSafeRemoval(targets);
		}
		return await enqueueWorkerOperation(
			config,
			paths,
			{
				operation,
				selected: undefined,
				delete_data,
				source,
				retry_pdf,
				wait_for_disconnect: false
			},
			{ spawnWorker }
		);
	} finally {
		await release();
	}
}
export async function retryUpdateStart(
	{ operationId } = {},
	{ config: explicitConfig, start = startServer } = {}
) {
	const config = explicitConfig || getInstallation(),
		paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(paths.lock, { attempts: 20 });
	if (!release)
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	try {
		const state = readJson(paths.status);
		if (
			!state ||
			state.format !== 'saturday.operation' ||
			state.version !== 1 ||
			state.installation_id !== config.installation_id
		)
			throw branchError('RETRY_MISMATCH', 'No saved update receipt matches this installation.');
		if (operationId !== undefined && state.id !== operationId)
			throw branchError(
				'RETRY_MISMATCH',
				'The saved update receipt changed. Refresh Settings before retrying.'
			);
		const interruptedCommitted =
			activeStates.includes(state.status) &&
			!state.error &&
			state.publication?.outcome === 'committed' &&
			(!state.pid || !alive(state.pid));
		if (state.status !== 'restart_failed' && !interruptedCommitted)
			throw branchError(
				'RETRY_NOT_APPLICABLE',
				'Retry start is only available after a committed update failed to restart.'
			);
		if (state.publication?.outcome !== 'committed' || !state.committed_target)
			throw branchError(
				'RETRY_UNCOMMITTED',
				'Publication did not commit. Run Repair or check for updates instead.'
			);
		if (existsSync(paths.journal))
			throw branchError(
				'RECOVERY_REQUIRED',
				'An unresolved publication journal exists. Run Repair instead of Retry start.'
			);
		const liveConfig = explicitConfig || getInstallation();
		const target = state.committed_target;
		if (liveConfig.installation_id !== state.installation_id)
			throw branchError(
				'TARGET_MISMATCH',
				'Installed workspace no longer matches the update receipt.'
			);
		if (target.id && liveConfig.build?.id !== target.id)
			throw branchError(
				'TARGET_MISMATCH',
				`Installed build (${liveConfig.build?.id ?? 'unknown'}) does not match the committed update (${target.id}).`
			);
		if (target.commit && SHA_RE.test(target.commit) && liveConfig.build?.commit !== target.commit)
			throw branchError(
				'TARGET_MISMATCH',
				'Installed commit does not match the committed update receipt.'
			);
		if (target.release !== undefined && (liveConfig.release ?? null) !== (target.release ?? null))
			throw branchError(
				'TARGET_MISMATCH',
				'Installed release does not match the committed update receipt.'
			);
		const endpoint = state.original_endpoint;
		if (
			!endpoint ||
			!Number.isInteger(endpoint.port) ||
			endpoint.port < 1 ||
			endpoint.port > 65535 ||
			typeof (endpoint.allowLan ?? endpoint.allow_lan) !== 'boolean'
		)
			throw branchError(
				'ENDPOINT_MISMATCH',
				'Saved update endpoint is missing or invalid. Start Saturday from the host shortcut.'
			);
		const requiredAllowLan = Boolean(endpoint.allowLan ?? endpoint.allow_lan);
		const savedAllowLan = Boolean(readAccessSettings().allow_lan);
		if (savedAllowLan !== requiredAllowLan)
			throw branchError(
				'LAN_MISMATCH',
				'Saved LAN access differs from the update endpoint. Start Saturday from the host shortcut or align LAN settings first.'
			);
		state.status = 'restarting';
		state.pid = process.pid;
		state.step = 'Retrying start and verifying the installed build';
		delete state.error;
		delete state.error_code;
		delete state.poll_url;
		state.revision = (Number.isSafeInteger(state.revision) ? state.revision : 1) + 1;
		await atomicJson(paths.status, state);
		try {
			const result = await start({
				requiredEndpoint: {
					port: endpoint.port,
					allowLan: requiredAllowLan,
					generation: endpoint.generation ?? null
				},
				expectedBuild: target,
				strictPort: true,
				retryOnce: true
			});
			state.url = result.url;
			state.readiness = {
				verified: true,
				url: result.url,
				port: result.port ?? endpoint.port,
				allowLan: Boolean(result.allow_lan ?? requiredAllowLan),
				generation: result.generation ?? null,
				build_id: result.build?.id ?? target.id ?? null,
				commit: result.build?.commit ?? target.commit ?? null,
				checked_at: new Date().toISOString(),
				attempts: result.attempts ?? 1
			};
			state.status = 'complete';
			state.step = 'Installation ready; reconnect your assistant to load the new MCP code';
			state.completed_at = new Date().toISOString();
			state.reconnect_required = true;
			state.revision += 1;
			await atomicJson(paths.status, state);
			await markCheckConsumed(paths, state.check_id, state.id);
			return operationStatus(liveConfig);
		} catch (err) {
			state.status = 'restart_failed';
			state.step = err.message;
			state.error = err.message;
			state.error_code =
				typeof err.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(err.code)
					? err.code
					: 'RESTART_FAILED';
			state.url = null;
			state.readiness = {
				verified: false,
				error: err.message,
				error_code: state.error_code,
				checked_at: new Date().toISOString(),
				attempts: err.attempts ?? 1
			};
			state.completed_at = new Date().toISOString();
			state.revision += 1;
			await atomicJson(paths.status, state);
			throw err;
		}
	} finally {
		await release();
	}
}
export async function queueBranchSwitch(
	{
		ref,
		commit,
		check_id,
		export_id,
		backup_id,
		download_sha256,
		download_bytes,
		export_proof: requestedExportProof,
		confirm = false,
		confirmation = ''
	} = {},
	{ config = getInstallation(), request = github, spawnWorker } = {}
) {
	assertManagedMode(config);
	validateBranchRef(ref);
	if (typeof commit !== 'string' || !SHA_RE.test(commit))
		throw branchError(
			'SWITCH_CHECK',
			'The branch review is stale or changed. Choose the branch again.'
		);
	if (confirm !== true)
		throw branchError('SWITCH_CONFIRM', 'Confirm moving this installation and clearing its data.');
	const paths = operationPaths(config);
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(paths.lock, { attempts: 20 });
	if (!release)
		throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
	try {
		const previous = operationStatus(config);
		if (previous && activeStates.includes(previous.status) && !previous.error)
			throw branchError('OPERATION_BUSY', 'An installation operation is already running.');
		if (existsSync(paths.journal))
			throw new Error('Repair the interrupted publication before another operation.');
		const strictBlocking = await blockingClientLeases(config);
		if (strictBlocking.length) {
			const hasGenuine = strictBlocking.some((entry) => entry.status === 'genuine');
			const extra = strictBlocking
				.filter((entry) => entry.status === 'legacy' || entry.status === 'unknown')
				.map(formatLeaseDiagnostic)
				.join(' ');
			const lead = hasGenuine
				? 'An assistant is connected to Saturday. Quit the assistant app or disconnect Saturday before moving branches.'
				: 'Could not verify whether an assistant is connected to Saturday. Resolve the process lease below before moving branches.';
			throw Object.assign(new Error(`${lead}${extra ? ` ${extra}` : ''}`), {
				code: 'MCP_CONNECTED'
			});
		}
		const check = validateSwitchCheck(installedCheck(config), config, { check_id, ref, commit });
		const currentLocal = await localCodeState(config);
		if (currentLocal.dirty || currentLocal.fingerprint !== check.local.fingerprint)
			throw branchError(
				'SWITCH_CHECK',
				'The branch review is stale or changed. Choose the branch again.'
			);
		const liveFormats = await readLiveStorageFormats(config);
		const verdict = computeCompatibility(liveFormats, check.target.requirements.storage);
		if (verdict !== check.compatibility.verdict)
			throw branchError(
				'SWITCH_CHECK',
				'The branch review is stale or changed. Choose the branch again.'
			);
		if (verdict !== 'compatible' && confirmation !== 'MOVE')
			throw branchError('SWITCH_TYPED_CONFIRM', 'Type MOVE to confirm clearing incompatible data.');
		validateResetOwnership(config);
		try {
			await assertSafeRemoval([config.data_root, config.extension_code]);
		} catch (e) {
			throw branchError('RESET_UNSAFE', e.message);
		}
		const liveCommit = await resolveBranchCommit(ref, request);
		if (liveCommit !== commit)
			throw branchError(
				'BRANCH_CHANGED',
				'The branch changed on GitHub. Review it and download a new backup; no substitute was installed.'
			);
		let audit;
		const releaseExport = await acquireDirectoryLock(paths.switch_export_lock);
		try {
			const receipt = readExportFile(paths, config);
			if (
				!receipt ||
				Date.now() > Date.parse(receipt.expires_at) ||
				receipt.status !== 'complete' ||
				receipt.id !== export_id ||
				receipt.backup_id !== backup_id ||
				receipt.check_id !== check.id ||
				receipt.ref !== ref ||
				receipt.commit !== commit ||
				receipt.installation_id !== config.installation_id ||
				receipt.contents !== 'all'
			)
				throw branchError(
					'EXPORT_REQUIRED',
					'Download a new database and files backup for this branch before moving.'
				);
			const hasDownloadSha = download_sha256 !== undefined && download_sha256 !== null;
			const hasDownloadBytes = download_bytes !== undefined && download_bytes !== null;
			let export_proof;
			if (hasDownloadSha) {
				if (typeof download_sha256 !== 'string' || download_sha256 !== receipt.sha256)
					throw branchError(
						'EXPORT_REQUIRED',
						'The downloaded backup does not match the one Saturday prepared. Download it again.'
					);
				if (hasDownloadBytes) {
					const parsedBytes =
						typeof download_bytes === 'number'
							? download_bytes
							: typeof download_bytes === 'string' && /^[1-9]\d*$/.test(download_bytes)
								? Number(download_bytes)
								: NaN;
					if (
						!Number.isSafeInteger(parsedBytes) ||
						parsedBytes < 1 ||
						parsedBytes !== receipt.bytes
					)
						throw branchError(
							'EXPORT_REQUIRED',
							'The downloaded backup does not match the one Saturday prepared. Download it again.'
						);
				}
				export_proof = 'received-bytes';
			} else {
				if (hasDownloadBytes || requestedExportProof !== 'server-eof')
					throw branchError(
						'EXPORT_REQUIRED',
						'Download a new database and files backup for this branch before moving.'
					);
				export_proof = 'server-eof';
			}
			audit = {
				filename: receipt.filename,
				bytes: receipt.bytes,
				sha256: receipt.sha256,
				export_proof
			};
			await fs.rm(paths.switch_export, { force: true });
		} finally {
			await releaseExport();
		}
		const branch_switch = {
			ref,
			commit,
			check_id: check.id,
			export_id,
			backup_id,
			filename: audit.filename,
			bytes: audit.bytes,
			sha256: audit.sha256,
			export_proof: audit.export_proof,
			compatibility: check.compatibility,
			from_ref: currentTrackedRef(config),
			from_commit: config.build?.commit ?? null
		};
		return await enqueueWorkerOperation(
			config,
			paths,
			{
				operation: 'update',
				selected: check,
				delete_data: false,
				reset_data: true,
				branch_switch,
				source: null,
				retry_pdf: false,
				wait_for_disconnect: false
			},
			{ spawnWorker }
		);
	} finally {
		await release();
	}
}
function readServerRecordSafely() {
	try {
		return readServerRecord();
	} catch {
		return null;
	}
}
export async function inspectUpdatePreflightLeases(config = getInstallation(), options = {}) {
	const {
		serverRecord: explicitServerRecord,
		probeServer = probeDetails,
		...leaseOptions
	} = options && typeof options === 'object' ? options : {};
	const { entries } = await inspectProcessLeases(config, { ...leaseOptions, includeSelf: false });
	const capableMcp = [];
	const oldMcp = [];
	const legacy = [];
	const unknown = [];
	const webEntries = [];
	for (const entry of entries) {
		if (entry.status === 'dead' || entry.status === 'stale') continue;
		if (entry.status === 'legacy') {
			legacy.push(entry);
		} else if (entry.status === 'unknown') {
			unknown.push(entry);
		} else if (entry.status === 'genuine') {
			if (entry.role === 'mcp') {
				if (entry.drain_api === 1) capableMcp.push(entry);
				else oldMcp.push(entry);
			} else if (entry.role === 'web') {
				webEntries.push(entry);
			} else {
				unknown.push(entry);
			}
		}
	}
	let expectedWeb = null;
	const unmanagedWeb = [];
	const record =
		explicitServerRecord !== undefined ? explicitServerRecord : readServerRecordSafely();
	const hasLiveManagedChild = Boolean(
		record &&
		alive(record.pid) &&
		Number.isSafeInteger(record.child_pid) &&
		record.child_pid >= 1 &&
		alive(record.child_pid)
	);
	if (webEntries.length > 0) {
		let endpointVerified = false;
		let endpointTransientFailure = false;
		if (hasLiveManagedChild) {
			try {
				const detail = await probeServer(record);
				endpointVerified = Boolean(detail?.ok);
				endpointTransientFailure = Boolean(detail && !detail.ok && !detail.fatal);
			} catch {
				endpointVerified = false;
				endpointTransientFailure = true;
			}
		}
		for (const entry of webEntries) {
			const matchesOwnedChild =
				hasLiveManagedChild &&
				entry.pid === record.child_pid &&
				entry.server_generation === record.generation;
			if (matchesOwnedChild && endpointVerified && expectedWeb === null) {
				expectedWeb = entry;
			} else if (matchesOwnedChild && endpointTransientFailure) {
				unknown.push({
					...entry,
					status: 'unknown',
					reason: 'web_health_unavailable'
				});
			} else {
				unmanagedWeb.push(entry);
			}
		}
	}
	if (
		hasLiveManagedChild &&
		record.child_pid !== process.pid &&
		!expectedWeb &&
		!entries.some(
			(entry) =>
				entry.pid === record.child_pid && entry.status !== 'dead' && entry.status !== 'stale'
		)
	) {
		unknown.push({
			name: `${record.child_pid}.json`,
			path: join(config.extension_state, 'processes', `${record.child_pid}.json`),
			pid: record.child_pid,
			role: 'web',
			status: 'unknown',
			reason: 'missing_web_lease'
		});
	}
	const blocking = [...legacy, ...oldMcp, ...unknown, ...unmanagedWeb];
	const blockedKind =
		unmanagedWeb.length > 0
			? 'unmanaged_web'
			: oldMcp.length > 0 || legacy.length > 0
				? 'old_runtime'
				: unknown.length > 0
					? 'unverified'
					: null;
	return {
		entries,
		capableMcp,
		oldMcp,
		legacy,
		unknown,
		expectedWeb,
		unmanagedWeb,
		blocking,
		blockedKind,
		ok: blocking.length === 0
	};
}
export function formatPreflightBlockError(preflight) {
	const parts = [];
	if (preflight.unmanagedWeb?.length) {
		const pids = preflight.unmanagedWeb.map((e) => e.pid).join(', ');
		parts.push(
			`An unmanaged or extra Saturday web server (PID ${pids}) is running. Stop that terminal or extra server process, then retry.`
		);
	}
	if (preflight.oldMcp?.length) {
		const pids = preflight.oldMcp.map((e) => e.pid).join(', ');
		parts.push(
			`An older Saturday assistant runtime (PID ${pids}) is connected without cooperative update support. Quit the assistant app or disconnect Saturday, then update.`
		);
	}
	if (preflight.legacy?.length) {
		const diagnostics = preflight.legacy.map(formatLeaseDiagnostic).join(' ');
		parts.push(`An older Saturday runtime with a legacy lease is running. ${diagnostics}`);
	}
	if (preflight.unknown?.length) {
		const diagnostics = preflight.unknown.map(formatLeaseDiagnostic).join(' ');
		parts.push(
			`Could not verify whether a Saturday runtime is active. Resolve the process lease below before trying to update. ${diagnostics}`
		);
	}
	const code =
		preflight.blockedKind === 'unmanaged_web'
			? 'UNMANAGED_WEB_RUNTIME'
			: preflight.blockedKind === 'old_runtime'
				? 'OLD_RUNTIME_CONNECTED'
				: 'UNVERIFIED_RUNTIME';
	return Object.assign(
		new Error(parts.join(' ') || 'A connected Saturday runtime blocked the update.'),
		{ code }
	);
}
export async function blockingClientLeases(config = getInstallation(), options = {}) {
	const inspectionOptions =
		options && typeof options === 'object'
			? { ...options, includeSelf: false }
			: { includeSelf: false };
	const { entries } = await inspectProcessLeases(config, inspectionOptions);
	return entries.filter(
		(entry) =>
			entry.status === 'unknown' ||
			((entry.status === 'genuine' || entry.status === 'legacy') && entry.role !== 'web')
	);
}
export function formatAssistantConnectionNotice(blocking) {
	if (!blocking.length) {
		return {
			connected: false,
			verified: false,
			capable: false,
			blockedKind: null,
			blocking,
			notice: null
		};
	}
	const capableMcp = blocking.filter(
		(entry) => entry.status === 'genuine' && entry.role === 'mcp' && entry.drain_api === 1
	);
	const oldMcp = blocking.filter(
		(entry) => entry.status === 'genuine' && entry.role === 'mcp' && entry.drain_api !== 1
	);
	const unmanagedWeb = blocking.filter(
		(entry) => entry.status === 'genuine' && entry.role === 'web'
	);
	const legacy = blocking.filter((entry) => entry.status === 'legacy');
	const unknown = blocking.filter((entry) => entry.status === 'unknown');
	if (unmanagedWeb.length > 0) {
		const pids = unmanagedWeb.map((e) => e.pid).join(', ');
		return {
			connected: true,
			verified: false,
			capable: false,
			blockedKind: 'unmanaged_web',
			blocking,
			notice: {
				title: 'Unmanaged Saturday server running',
				message: `An unmanaged or extra Saturday web server (PID ${pids}) is running. Stop that terminal or extra server process, then check again.`
			}
		};
	}
	if (oldMcp.length > 0 || legacy.length > 0) {
		const diagnostics = legacy.map(formatLeaseDiagnostic).join(' ');
		const oldPids = oldMcp.map((e) => e.pid).join(', ');
		const lead = oldMcp.length
			? `An older Saturday assistant runtime (PID ${oldPids}) is connected without cooperative update support. Quit the assistant app or disconnect Saturday, then update.`
			: 'An older Saturday runtime with a legacy lease is running. Quit the assistant app or stop older Saturday runtimes, then update.';
		return {
			connected: true,
			verified: false,
			capable: false,
			blockedKind: 'old_runtime',
			blocking,
			notice: {
				title: 'Older assistant runtime connected',
				message: `${lead}${diagnostics ? ` ${diagnostics}` : ''}`
			}
		};
	}
	if (unknown.length > 0) {
		const diagnostics = unknown.map(formatLeaseDiagnostic).join(' ');
		return {
			connected: true,
			verified: false,
			capable: false,
			blockedKind: 'unverified',
			blocking,
			notice: {
				title: 'Assistant connection unverified',
				message: `Could not verify whether an assistant is connected. Saturday blocks updates until the lease is resolved. ${diagnostics}`
			}
		};
	}
	if (capableMcp.length > 0) {
		return {
			connected: true,
			verified: true,
			capable: true,
			blockedKind: null,
			blocking,
			notice: {
				title: 'Assistant connected',
				message:
					'An assistant is connected to Saturday. Saturday will wait for active assistant work to finish before updating. Managed launcher connections stay open and resume automatically on the new build; direct connections disconnect and may need Reconnect Saturday afterward.'
			}
		};
	}
	return {
		connected: false,
		verified: false,
		capable: false,
		blockedKind: null,
		blocking: [],
		notice: null
	};
}
export async function assistantConnectionNotice(config = getInstallation(), options = {}) {
	const preflight = await inspectUpdatePreflightLeases(config, options);
	const allRelevant = [...preflight.blocking, ...preflight.capableMcp];
	const formatted = formatAssistantConnectionNotice(allRelevant);
	return {
		...formatted,
		capableMcp: preflight.capableMcp,
		oldMcp: preflight.oldMcp,
		legacy: preflight.legacy,
		unknown: preflight.unknown,
		unmanagedWeb: preflight.unmanagedWeb
	};
}
// Counts live assistant (MCP) processes. Web UI leases are excluded; they stop with the UI.
export async function connectedClients(config = getInstallation(), options = {}) {
	return (await blockingClientLeases(config, options)).length;
}
