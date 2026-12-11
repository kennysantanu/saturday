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
import {
	SHA_RE,
	branchError,
	assertManagedMode,
	validateBranchRef,
	currentTrackedRef,
	CHECK_TTL_MS,
	activeStates,
	operationPaths,
	operationStatus,
	installedCheck,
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
async function enqueueWorkerOperation(
	config,
	paths,
	{
		operation,
		selected,
		delete_data = false,
		reset_data = false,
		branch_switch = null,
		source = null,
		retry_pdf = false,
		wait_for_disconnect = false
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
		installation_id: config.installation_id,
		operation,
		status: 'queued',
		step: 'Preparing operation',
		started_at: new Date().toISOString(),
		config,
		selected,
		delete_data,
		...(reset_data ? { reset_data: true, branch_switch } : {}),
		source: source ? resolve(source) : null,
		retry_pdf,
		wait_for_disconnect: operation === 'update' && wait_for_disconnect === true,
		worker,
		log: join(paths.root, `${id}.log`)
	};
	await atomicJson(paths.status, state);
	if (spawnWorker) {
		const pid = await spawnWorker({ node, worker, id, config, state });
		state.pid = pid ?? process.pid;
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
	await atomicJson(paths.status, state);
	return operationStatus(config);
}
export async function queueOperation(
	operation,
	{
		check_id,
		confirm = false,
		delete_data = false,
		source,
		retry_pdf = false,
		wait_for_disconnect = false
	} = {}
) {
	if (!['update', 'repair', 'uninstall'].includes(operation))
		throw new Error('Choose update, repair or uninstall.');
	if (source && operation !== 'repair')
		throw new Error(
			'Local source snapshots are only accepted for explicit repair, never as a substitute for a checked update.'
		);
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
		if (operation !== 'repair' && existsSync(paths.journal))
			throw new Error('Repair the interrupted publication before another operation.');
		let selected;
		if (operation === 'update') {
			const check = installedCheck(config);
			if (check?.purpose && check.purpose !== 'update')
				throw branchError('CHECK_PURPOSE', 'Review a normal update check before updating.');
			if (
				!check?.id ||
				check.id !== check_id ||
				check.error ||
				check.installation_id !== config.installation_id ||
				Date.now() - Date.parse(check.checked_at) > CHECK_TTL_MS
			)
				throw new Error('The update check is stale. Check again.');
			if (check.target?.available !== true) throw new Error('No checked update is available.');
			if (check.local.dirty)
				throw new Error('Local source changes must be preserved/reviewed before updating.');
			selected = check;
		}
		// Without a disconnect wait, refuse now instead of after a multi-minute build.
		if (operation !== 'uninstall' && !(operation === 'update' && wait_for_disconnect)) {
			const blocking = await blockingClientLeases(config);
			if (blocking.length) {
				const hasGenuine = blocking.some((entry) => entry.status === 'genuine');
				const extra = blocking
					.filter((entry) => entry.status === 'legacy' || entry.status === 'unknown')
					.map(formatLeaseDiagnostic)
					.join(' ');
				const lead = hasGenuine
					? `An assistant is connected to Saturday. Quit the assistant app or disconnect Saturday, then ${operation === 'update' ? 'update' : 'repair'}.`
					: `Could not verify whether an assistant is connected to Saturday. Resolve the process lease below before trying to ${operation === 'update' ? 'update' : 'repair'}.`;
				throw Object.assign(new Error(`${lead}${extra ? ` ${extra}` : ''}`), {
					code: 'MCP_CONNECTED'
				});
			}
		}
		if (operation === 'uninstall') {
			const targets = ownedRemovalTargets(config, delete_data);
			await assertSafeRemoval(targets);
		}
		return await enqueueWorkerOperation(config, paths, {
			operation,
			selected,
			delete_data,
			source,
			retry_pdf,
			wait_for_disconnect
		});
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
				wait_for_disconnect: true
			},
			{ spawnWorker }
		);
	} finally {
		await release();
	}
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
		return { connected: false, verified: false, blocking, notice: null };
	}
	const verified = blocking.some((entry) => entry.status === 'genuine');
	const diagnostics = blocking
		.filter((entry) => entry.status === 'legacy' || entry.status === 'unknown')
		.map(formatLeaseDiagnostic)
		.join(' ');
	if (verified) {
		return {
			connected: true,
			verified: true,
			blocking,
			notice: {
				title: 'Assistant connected',
				message:
					'An assistant is connected to Saturday. Quit the assistant app or disconnect Saturday before the update finishes building. Saturday waits up to two minutes, then stops without changing anything.' +
					(diagnostics ? ` ${diagnostics}` : '')
			}
		};
	}
	return {
		connected: true,
		verified: false,
		blocking,
		notice: {
			title: 'Assistant connection unverified',
			message: `Could not verify whether an assistant is connected. Saturday blocks updates until the lease is resolved. ${diagnostics}`
		}
	};
}
export async function assistantConnectionNotice(config = getInstallation(), options = {}) {
	return formatAssistantConnectionNotice(await blockingClientLeases(config, options));
}
// Counts live assistant (MCP) processes. Web UI leases are excluded; they stop with the UI.
export async function connectedClients(config = getInstallation(), options = {}) {
	return (await blockingClientLeases(config, options)).length;
}
