import { compareVersions, validateRelease } from '../../distribution.js';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { getInstallation, atomicJson, acquireDirectoryLock } from '../installation.js';
import {
	repository,
	api,
	SHA_RE,
	CHECK_TTL_MS,
	activeStates,
	alive,
	validateBranchRef,
	operationPaths,
	operationStatus,
	installedCheck,
	installedPackage,
	shortCommit,
	isDirectoryLockLive,
	activeLiveSetupPid,
	readJson,
	github,
	candidateMetadata,
	command,
	localCodeState,
	hashFile
} from './shared.js';
import { networkSummary, serverSummary } from '../server-lifecycle.js';
import { selectBranchTarget } from './branch.js';
export async function prepareRuntime(config, metadata, currentVersion = process.versions.node) {
	if (compareVersions(currentVersion, metadata.node_minimum) >= 0) return config;
	const runtime = metadata.runtime,
		key = `${process.platform}-${process.arch}`;
	if (
		!runtime ||
		compareVersions(runtime.version, metadata.node_minimum) < 0 ||
		!/^[a-f0-9]{64}$/.test(runtime.hashes?.[key] || '')
	)
		throw new Error(
			'The candidate needs a newer runtime but supplies no supported pinned runtime artifact. Use a compatible installer.'
		);
	const root = join(dirname(config.descriptor_path), 'runtime'),
		os = process.platform === 'win32' ? 'win' : process.platform,
		name = `node-v${runtime.version}-${os}-${process.arch}`,
		target = join(root, name);
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	if ((await fs.lstat(root)).isSymbolicLink())
		throw new Error('Runtime directory cannot be linked.');
	if (existsSync(target)) {
		const stamp = readJson(join(target, 'saturday-runtime.json'));
		if (stamp?.sha256 !== runtime.hashes[key] || stamp?.installation_id !== config.installation_id)
			throw new Error('An unverified runtime occupies the candidate path. Preserve it for review.');
	} else {
		const stage = await fs.mkdtemp(join(root, 'stage-')),
			archive = join(stage, process.platform === 'win32' ? 'runtime.zip' : 'runtime.tar.gz');
		try {
			const response = await fetch(
				`https://nodejs.org/dist/v${runtime.version}/${name}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`,
				{ signal: AbortSignal.timeout(120000) }
			);
			if (!response.ok) throw new Error(`Runtime download failed (${response.status}).`);
			const stream = await fs.open(archive, 'wx', 0o600);
			try {
				for await (const chunk of response.body) await stream.write(chunk);
			} finally {
				await stream.close();
			}
			if ((await hashFile(archive)) !== runtime.hashes[key])
				throw new Error('Runtime SHA-256 validation failed.');
			await command('tar', ['-xf', archive, '-C', stage]);
			const candidate = join(stage, name),
				node = join(candidate, process.platform === 'win32' ? 'node.exe' : 'bin/node');
			if ((await command(node, ['--version'])) !== `v${runtime.version}`)
				throw new Error('Runtime identity differs from the pinned artifact.');
			await command(node, [
				'--input-type=module',
				'-e',
				"import {DatabaseSync} from 'node:sqlite';new DatabaseSync(':memory:').close();"
			]);
			await atomicJson(join(candidate, 'saturday-runtime.json'), {
				format: 'saturday.runtime',
				version: 1,
				installation_id: config.installation_id,
				sha256: runtime.hashes[key]
			});
			await fs.rename(candidate, target);
		} finally {
			await fs.rm(stage, { recursive: true, force: true });
		}
	}
	return {
		...config,
		node_path: join(target, process.platform === 'win32' ? 'node.exe' : 'bin/node'),
		runtime_root: target,
		runtime_owned: true,
		runtime_history: [
			...(config.runtime_history || []),
			{ root: config.runtime_root, node_path: config.node_path, owned: config.runtime_owned }
		]
	};
}
// A development (main) build moves to releases only when that is a move forward. A build
// ahead of the newest release, or with newer storage, stays put instead of being "updated" to
// code that cannot read its data. Returns the reason to hold, or null.
export function developmentHold(config, metadata) {
	if (config.build?.commit && config.build.commit === metadata.commit)
		return `This build is release ${metadata.release}.`;
	const installed = installedPackage(config);
	if (!installed) return null;
	const storage = installed.saturday?.storage;
	if (
		storage &&
		(metadata.storage.database.currentVersion < storage.database?.currentVersion ||
			metadata.storage.manifest.version < storage.manifest?.version)
	)
		return `Your data uses a newer storage format than release ${metadata.release} supports. Saturday keeps this build until a compatible release is published.`;
	try {
		if (compareVersions(metadata.release, installed.version) < 0)
			return `This build (${installed.version}) is newer than the latest release (${metadata.release}). Saturday keeps it until a newer release is published.`;
	} catch {
		// An unrecognized installed version cannot be ordered; storage checks above still apply.
	}
	return null;
}
export async function selectTarget(config, request = github, assetRequest = fetch) {
	if (config?.tracking_ref !== undefined) {
		const ref = validateBranchRef(config.tracking_ref);
		return selectBranchTarget(ref, config, request);
	}
	let releases = [];
	for (let page = 1; ; page++) {
		const result = await request(`/releases?per_page=100&page=${page}`);
		if (!Array.isArray(result)) throw new Error('Invalid release response.');
		releases.push(...result);
		if (result.length < 100) break;
		if (page >= 10) throw new Error('Release history needs an updated selector.');
	}
	const eligible = releases
		.filter(
			(r) =>
				!r.draft &&
				!r.prerelease &&
				/^(v)?\d+\.\d+\.\d+$/.test(r.tag_name || '') &&
				(r.assets || []).some((a) => a.name === 'saturday-release.json' && a.state === 'uploaded')
		)
		.sort((a, b) => compareVersions(b.tag_name.replace(/^v/, ''), a.tag_name.replace(/^v/, '')));
	if (eligible.length) {
		const r = eligible[0],
			asset = r.assets.find((a) => a.name === 'saturday-release.json');
		if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest || '') || !Number.isSafeInteger(asset.id))
			throw new Error('Release metadata is missing its published SHA-256 digest.');
		const response = await assetRequest(`${api}/releases/assets/${asset.id}`, {
			headers: { accept: 'application/octet-stream', 'user-agent': 'Saturday updater' },
			signal: AbortSignal.timeout(15000)
		});
		if (!response.ok) throw new Error('Release metadata could not be downloaded. Retry the check.');
		const bytes = Buffer.from(await response.arrayBuffer());
		if (
			bytes.length > 1024 * 1024 ||
			`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest
		)
			throw new Error('Release metadata integrity check failed.');
		const metadata = validateRelease(JSON.parse(bytes), r),
			commit = await request(`/commits/${encodeURIComponent(r.tag_name)}`);
		if (commit.sha !== metadata.commit)
			throw new Error('Release tag does not match its source metadata.');
		const hold = config.release ? null : developmentHold(config, metadata);
		return {
			kind: 'release',
			commit: metadata.commit,
			release: metadata.release,
			release_id: r.id,
			metadata_digest: asset.digest,
			metadata,
			url: `https://github.com/${repository}/releases/tag/${encodeURIComponent(r.tag_name)}`,
			notes: (r.body || '').slice(0, 8000),
			available: config.release ? compareVersions(metadata.release, config.release) > 0 : !hold,
			...(hold ? { held_back: hold } : {})
		};
	}
	if (config.release)
		return {
			kind: 'release',
			release: config.release,
			available: false,
			url: `https://github.com/${repository}/releases`
		};
	return selectBranchTarget('main', config, request);
}
export async function checkUpdates({ request } = {}) {
	const config = getInstallation(),
		paths = operationPaths();
	await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(join(paths.root, 'check.lock'), { attempts: 0 });
	if (!release) throw new Error('An update check is already running.');
	try {
		const local = await localCodeState(config),
			target = await selectTarget(config, request);
		if (target.available === true) {
			const candidate = await candidateMetadata(target.commit, request || github, target, {
				config
			});
			target.requirements = candidate.requirements;
			target.version = candidate.version;
			if (config.build?.commit && target.commit && config.build.commit !== target.commit)
				target.compare_url = `https://github.com/${repository}/compare/${config.build.commit}...${target.commit}`;
		}
		const result = {
			format: 'saturday.update-check',
			version: 1,
			purpose: 'update',
			id: randomUUID(),
			installation_id: config.installation_id,
			checked_at: new Date().toISOString(),
			installed: config.build,
			installed_version: installedPackage(config)?.version ?? null,
			installed_release: config.release || null,
			local,
			target
		};
		await atomicJson(paths.check, result);
		return result;
	} catch (e) {
		await atomicJson(paths.check, {
			format: 'saturday.update-check',
			version: 1,
			purpose: 'update',
			installation_id: config.installation_id,
			error: e.message,
			checked_at: new Date().toISOString()
		});
		throw e;
	} finally {
		await release();
	}
}

function formatBuildDisplay({ version, release, ref, commit, id } = {}) {
	const short = shortCommit(commit);
	const ver = release || version || null;
	if (ver && ref && short) return `${ver} (${ref}@${short})`;
	if (ver && short) return `${ver} (${short})`;
	if (ver) return ver;
	if (ref && short) return `${ref}@${short}`;
	if (short) return short;
	return id || 'unknown';
}

function stripCliRepairHint(target) {
	if (!target?.notes) return '';
	if (target.kind === 'development' && target.direction === 'behind') {
		return String(target.notes)
			.replace(/\s*Use\s+repair\s+--source\s+instead\s+of\s+updating\.?/i, '')
			.trim();
	}
	return String(target.notes);
}

function buildTargetView(target) {
	if (!target || typeof target !== 'object') return null;
	const commit =
		typeof target.commit === 'string' && SHA_RE.test(target.commit) ? target.commit : null;
	const short = shortCommit(commit);
	const version = target.release || target.version || null;
	const ref = target.ref || null;
	return {
		kind: target.kind || null,
		version,
		release: target.release || null,
		ref,
		commit,
		shortCommit: short,
		url: target.url || null,
		compareUrl: target.compare_url || null,
		notes: stripCliRepairHint(target),
		direction: target.direction || null,
		comparison: target.comparison || null,
		heldBack: target.held_back || null,
		available: target.available ?? null,
		display: formatBuildDisplay({
			version: target.version,
			release: target.release,
			ref: target.kind === 'development' ? ref : null,
			commit,
			id: target.id || target.local_id
		})
	};
}

function buildOperationView(operation) {
	if (!operation) return null;
	const isActive = activeStates.includes(operation.status) && !operation.error;
	return {
		id: operation.id,
		revision: operation.revision ?? 1,
		checkId: operation.check_id ?? null,
		operation: operation.operation,
		status: operation.status,
		step: operation.step ?? '',
		drain: operation.drain ?? null,
		error: operation.error ?? null,
		errorCode: operation.error_code ?? null,
		warning: operation.warning ?? null,
		logs: operation.logs ?? null,
		pollUrl: isActive ? (operation.poll_url ?? null) : null,
		url: operation.url ?? null,
		startedAt: operation.started_at ?? null,
		completedAt: operation.completed_at ?? null,
		resetData: operation.reset_data === true,
		reconnectRequired: operation.reconnect_required === true,
		retainedPaths: operation.retained_paths ?? null,
		publication: operation.publication ?? null,
		readiness: operation.readiness ?? null,
		committedTarget: operation.committed_target ?? null
	};
}

export function readUpdateView(
	config = getInstallation(),
	{
		now = Date.now(),
		currentBuild = null,
		currentGeneration = null,
		assistantConnection = null,
		network = null,
		server = null,
		liveSetupActive: explicitLiveSetupActive = undefined
	} = {}
) {
	const pkg = installedPackage(config);
	const installedBuild = config?.build ?? currentBuild ?? null;
	const installedCommit = installedBuild?.commit ?? null;
	const installedVersion = config?.release ?? pkg?.version ?? currentBuild?.version ?? null;
	const installedId = installedBuild?.id ?? null;
	const trackingRef = config?.tracking_ref ?? (config?.release ? null : 'main');
	const installed = {
		version: installedVersion,
		id: installedId,
		commit: installedCommit,
		shortCommit: shortCommit(installedCommit),
		release: config?.release ?? null,
		trackingRef,
		dirty: installedBuild?.dirty ?? null,
		display: formatBuildDisplay({
			version: installedVersion,
			release: config?.release ?? null,
			commit: installedCommit,
			id: installedId
		})
	};

	let paths = null;
	let operation = null;
	let rawCheck = null;
	let journal = null;
	let journalExists = false;
	let checkLockActive = false;
	if (config?.descriptor_path) {
		paths = operationPaths(config);
		operation = operationStatus(config);
		rawCheck = installedCheck(config);
		journalExists = existsSync(paths.journal);
		if (journalExists) {
			try {
				journal = readJson(paths.journal);
			} catch {
				journal = { unreadable: true };
			}
		}
		checkLockActive = isDirectoryLockLive(join(paths.root, 'check.lock'));
	}

	let resolvedServer = server;
	if (!resolvedServer) {
		try {
			resolvedServer = serverSummary();
		} catch {
			resolvedServer = null;
		}
	}
	let resolvedNetwork = network;
	if (!resolvedNetwork) {
		try {
			resolvedNetwork = networkSummary();
		} catch {
			resolvedNetwork = null;
		}
	}
	const serverGeneration = currentGeneration ?? resolvedServer?.generation ?? null;
	const liveSetupActive =
		typeof explicitLiveSetupActive === 'boolean'
			? explicitLiveSetupActive
			: Boolean(activeLiveSetupPid(config, operation, journal));
	let persistentMaintenanceBlocked = false;
	if (config?.data_root) {
		try {
			const maintPath = join(config.data_root, 'server.state', 'maintenance.json');
			if (existsSync(maintPath)) {
				const maint = readJson(maintPath);
				if (maint?.persistent && !alive(maint.pid)) persistentMaintenanceBlocked = true;
			}
		} catch {
			// Ignore unreadable maintenance outside descriptor paths.
		}
	}

	const check = rawCheck && (!rawCheck.purpose || rawCheck.purpose === 'update') ? rawCheck : null;
	const checkTime = check?.checked_at ? Date.parse(check.checked_at) : 0;
	const checkExpired = Boolean(check?.checked_at && now - checkTime > CHECK_TTL_MS);
	const checkConsumed = Boolean(
		check?.consumed_at ||
		(check?.id &&
			operation &&
			operation.status === 'complete' &&
			(operation.consumed_check_id === check.id || operation.check_id === check.id))
	);
	const checkSuperseded = Boolean(
		check &&
		!check.error &&
		(check.installation_id !== config?.installation_id ||
			(check.installed?.commit && installedCommit && check.installed.commit !== installedCommit))
	);
	const checkView = check
		? {
				id: check.id ?? null,
				checkedAt: check.checked_at ?? null,
				expired: checkExpired,
				consumed: checkConsumed,
				superseded: checkSuperseded,
				localDirty: Boolean(check.local?.dirty),
				localUnknown: Boolean(check.local?.unknown)
			}
		: null;
	const opView = buildOperationView(operation);
	const base = {
		installed,
		target: null,
		operation: opView,
		check: checkView,
		serverGeneration,
		liveSetupActive,
		assistantWarning: null,
		outcome: null,
		blockedReason: null,
		tone: 'info',
		state: 'idle',
		phase: null,
		title: 'Not checked yet',
		reason: 'Check manually to see whether a newer compatible build is available.',
		step: null,
		action: { kind: 'check', label: 'Check for updates' }
	};

	// 1. Unresolved recovery takes precedence over everything.
	const interruptedCommitted =
		operation?.status === 'interrupted' &&
		!journalExists &&
		operation.publication?.outcome === 'committed';
	const interruptedNeedsRecovery =
		operation?.status === 'interrupted' &&
		!interruptedCommitted &&
		(journalExists ||
			operation.publication?.outcome === 'interrupted' ||
			operation.publication?.outcome !== 'unchanged' ||
			operation.operation !== 'update' ||
			persistentMaintenanceBlocked);
	if (journalExists || operation?.status === 'recovery_required' || interruptedNeedsRecovery) {
		if (liveSetupActive) {
			return {
				...base,
				state: 'recovery_required',
				tone: 'error',
				title: 'Repair waiting for storage setup',
				reason:
					'Live storage setup is still running. Wait for it to exit before running Repair so storage is not modified concurrently.',
				step: operation?.step ?? null,
				action: { kind: 'refresh', label: 'Check status again' }
			};
		}
		const detail =
			operation?.operation === 'uninstall'
				? 'The uninstall stopped partway. Some integrations or files may already have been removed. Run Repair to inspect or finish safely; it never resets records.'
				: operation?.reset_data
					? 'The branch move stopped partway. Installation data may already have been cleared. Keep your downloaded backup. Run Repair to finish preparing the selected branch; Repair will not restore the downloaded backup automatically.'
					: 'The operation stopped partway. Your data is retained, and recovery snapshots are kept. Run Repair to finish safely; it never resets records.';
		return {
			...base,
			state: 'recovery_required',
			tone: 'error',
			title: 'Repair needed',
			reason: detail,
			step: operation?.step ?? null,
			action: { kind: 'repair', label: 'Repair now' }
		};
	}

	// 2. Active work takes precedence over check results and previous terminal states.
	if (operation && activeStates.includes(operation.status) && !operation.error) {
		const isRestarting = operation.status === 'restarting';
		const title = isRestarting
			? 'Restarting and verifying Saturday'
			: operation.operation === 'repair'
				? 'Repairing installation'
				: operation.operation === 'uninstall'
					? 'Uninstalling Saturday'
					: 'Updating Saturday';
		return {
			...base,
			state: isRestarting ? 'restarting' : 'updating',
			phase: operation.status,
			tone: 'info',
			title,
			reason: operation.step || title,
			step: operation.step || title,
			target: buildTargetView(operation.target_build || operation.target),
			action: { kind: 'none' }
		};
	}

	// 3. Live check currently running.
	if (checkLockActive) {
		return {
			...base,
			state: 'checking',
			tone: 'info',
			title: 'Checking for updates',
			reason: 'Checking GitHub for a verified, compatible Saturday build.',
			action: { kind: 'none' }
		};
	}

	// 4. Compare recent terminal/restart_failed/unchanged-interrupted operation vs newer unconsumed check.
	const opTime = operation?.completed_at
		? Date.parse(operation.completed_at)
		: operation?.started_at
			? Date.parse(operation.started_at)
			: 0;
	const hasNewerCheck = Boolean(check && !checkConsumed && checkTime > opTime);

	if (operation && !hasNewerCheck) {
		// Committed publication whose restart/readiness verification failed or was interrupted.
		if (
			(operation.status === 'restart_failed' || interruptedCommitted) &&
			operation.publication?.outcome === 'committed'
		) {
			const installedTarget = buildTargetView(operation.committed_target || operation.target_build);
			const builtName = installedTarget?.display || installed.display;
			const runningElsewhere = Boolean(
				resolvedServer?.managed &&
				resolvedServer.status === 'running' &&
				operation.original_endpoint?.port &&
				resolvedServer.port &&
				resolvedServer.port !== operation.original_endpoint.port
			);
			const reason = runningElsewhere
				? `Saturday installed ${builtName}, and is currently running on ${resolvedServer.url} (port ${resolvedServer.port}) instead of the original port ${operation.original_endpoint.port}. Stop Saturday before using Retry start on port ${operation.original_endpoint.port}, or keep using this address and check for updates.`
				: `Saturday installed ${builtName}, but could not verify its restart on the original address. ${operation.error || operation.readiness?.error || 'The previous restart stopped before verification finished. Inspect server logs before retrying.'} Connected managed assistants remain usable on the installed build while Retry start restores the web interface.`;
			return {
				...base,
				state: 'restart_failed',
				tone: 'error',
				title: 'Restart failed',
				reason,
				step: operation.step ?? null,
				target: installedTarget,
				action: {
					kind: 'retry_start',
					label: 'Retry start',
					operationId: operation.id
				}
			};
		}
		// Update worker interrupted before publication (proven unchanged, no journal).
		if (
			operation.status === 'interrupted' &&
			!journalExists &&
			operation.operation === 'update' &&
			operation.publication?.outcome === 'unchanged'
		) {
			return {
				...base,
				state: 'failed',
				tone: 'error',
				title: 'Update interrupted before changes',
				reason:
					'The update worker stopped before changing Saturday. Your installed build and data are unchanged.',
				step: operation.step ?? null,
				action: { kind: 'check', label: 'Check again' }
			};
		}
		if (operation.status === 'complete') {
			if (operation.operation === 'uninstall') {
				return {
					...base,
					state: 'ready',
					tone: 'info',
					title: 'Saturday uninstalled',
					reason: operation.retained_paths?.length
						? 'The UI is stopped. Your data and backups are retained for reinstall.'
						: 'The UI is stopped. The confirmed owned data was removed.',
					step: operation.step ?? null,
					action: { kind: 'none' }
				};
			}
			const readyBuild = buildTargetView(operation.committed_target || operation.target_build);
			const readyDisplay = installed.display || readyBuild?.display || '';
			return {
				...base,
				state: 'ready',
				tone: 'info',
				title: operation.operation === 'repair' ? 'Repair complete' : 'Update ready',
				reason: `Saturday is ready on ${readyDisplay}. Managed assistant connections resume automatically on the new build; if your client uses a direct connection or disconnected, use Reconnect Saturday and verify with get_saturday_info.`,
				step: operation.step ?? null,
				target: readyBuild,
				action: { kind: 'check', label: 'Check for updates' }
			};
		}
		if (operation.status === 'failed') {
			const title =
				operation.error_code === 'DRAIN_TIMEOUT'
					? 'Active work did not finish in time'
					: operation.error_code === 'OLD_RUNTIME_CONNECTED'
						? 'Older assistant runtime connected'
						: operation.error_code === 'UNMANAGED_WEB_RUNTIME'
							? 'Unmanaged Saturday server running'
							: operation.error_code === 'UNVERIFIED_RUNTIME'
								? 'Assistant connection unverified'
								: operation.error_code === 'RETIRE_FAILED'
									? 'Assistant disconnect incomplete'
									: operation.error_code === 'LAN_ACCESS_REVOKED'
										? 'LAN access changed before update'
										: operation.error_code === 'MCP_CONNECTED'
											? operation.error?.startsWith('Could not verify')
												? 'Assistant connection unverified'
												: operation.error?.includes('role: web')
													? 'Saturday web server still running'
													: 'Assistant still connected'
											: operation.operation === 'update'
												? 'Update failed'
												: 'Installation operation failed';
			return {
				...base,
				state: 'failed',
				tone: 'error',
				title,
				reason: operation.error || operation.step || 'The operation failed.',
				step: operation.step ?? null,
				target: buildTargetView(operation.target_build || operation.target),
				action: { kind: 'check', label: 'Check again' }
			};
		}
	}

	// 7. Check-derived states.
	if (!check || checkConsumed) {
		return base;
	}
	if (check.error) {
		return {
			...base,
			state: 'failed',
			tone: 'error',
			title: 'Update check failed',
			reason: check.error,
			action: { kind: 'check', label: 'Check again' }
		};
	}

	const target = check.target;
	const targetView = buildTargetView(target);
	if (!target) return base;
	const trackedRef = target.ref || trackingRef || 'main';
	const installedCommitKnown = Boolean(
		typeof check.installed?.commit === 'string' && SHA_RE.test(check.installed.commit)
	);

	// Distinct non-available target outcomes.
	if (target.available === null) {
		return {
			...base,
			state: 'blocked',
			outcome: 'unknown',
			blockedReason: 'unknown_commit',
			tone: 'info',
			title: `Cannot compare this build with ${trackedRef}`,
			reason: installedCommitKnown
				? 'Saturday cannot find the installed commit on GitHub, or the two builds share no history. Use Advanced to move with a downloaded backup.'
				: 'The installed commit is unknown. Repair its build identity or use Advanced to move with a downloaded backup.',
			target: targetView,
			action: { kind: 'check', label: 'Check for updates' }
		};
	}
	if (target.kind === 'development' && target.direction === 'behind') {
		return {
			...base,
			state: 'blocked',
			outcome: 'installed_ahead',
			blockedReason: 'installed_ahead',
			tone: 'info',
			title: `This build is ahead of ${trackedRef}`,
			reason: `This installation is ahead of ${trackedRef} and is not updated because that would move it backwards. Use Advanced to move with a downloaded backup.`,
			target: targetView,
			action: { kind: 'check', label: 'Check for updates' }
		};
	}
	if (target.kind === 'development' && target.direction === 'diverged') {
		return {
			...base,
			state: 'blocked',
			outcome: 'diverged',
			blockedReason: 'diverged',
			tone: 'info',
			title: `This build has diverged from ${trackedRef}`,
			reason: `This installation has diverged from ${trackedRef} and is not updated because Saturday will not guess which build is newer. Use Advanced to move with a downloaded backup.`,
			target: targetView,
			action: { kind: 'check', label: 'Check for updates' }
		};
	}
	if (target.held_back) {
		return {
			...base,
			state: 'blocked',
			outcome: 'held_release',
			blockedReason: 'held_release',
			tone: 'info',
			title: 'Staying on this build',
			reason: target.held_back,
			target: targetView,
			action: { kind: 'check', label: 'Check for updates' }
		};
	}

	if (target.available !== true) {
		return {
			...base,
			state: 'up_to_date',
			outcome: 'up_to_date',
			tone: 'info',
			title:
				target.kind === 'development' ? `You’re up to date on ${trackedRef}` : 'You’re up to date',
			reason: `Installed build ${installed.display} matches the latest checked build.`,
			target: targetView,
			action: { kind: 'check', label: 'Check for updates' }
		};
	}

	// Update is available: evaluate blockers before allowing Start.
	if (checkExpired) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'check_expired',
			tone: 'info',
			title: 'Check expired',
			reason: 'This check is more than 15 minutes old. Check again before updating.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (checkSuperseded) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'check_superseded',
			tone: 'info',
			title: 'Check superseded',
			reason: 'This installation changed after the last check. Check again before updating.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (check.local?.dirty) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'local_dirty',
			tone: 'info',
			title: 'Local changes retained',
			reason: 'Local source changes block updating. Commit or preserve them before checking again.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (target.requirements?.strict_port_api !== 1) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'strict_port_unsupported',
			tone: 'error',
			title: 'Update incompatible',
			reason:
				'This candidate does not support strict-port update restarts. Keep the current build or check again.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (
		config?.mode === 'managed' &&
		config?.mcp_launcher &&
		target.requirements?.mcp_launcher_api !== config.mcp_launcher.contract_version
	) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'launcher_unsupported',
			tone: 'error',
			title: 'Update incompatible',
			reason:
				'This candidate does not support the installed managed MCP launcher contract. Keep the current build or check again.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (resolvedNetwork?.restart_required === true) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'lan_restart_required',
			tone: 'info',
			title: 'Restart required before updating',
			reason:
				'Saved LAN access differs from the running server. Restart Saturday in Server settings before updating so network access does not change unexpectedly.',
			target: targetView,
			action: { kind: 'server_restart', label: 'Go to Server settings', href: '#server' }
		};
	}
	if (assistantConnection?.blockedKind === 'unmanaged_web') {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'web_unmanaged',
			tone: 'error',
			title: assistantConnection.notice?.title || 'Unmanaged Saturday server running',
			reason:
				assistantConnection.notice?.message ||
				'An unmanaged or extra Saturday web server is running. Stop it before updating.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (assistantConnection?.blockedKind === 'old_runtime') {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'assistant_old_runtime',
			tone: 'error',
			title: assistantConnection.notice?.title || 'Older assistant runtime connected',
			reason:
				assistantConnection.notice?.message ||
				'An older Saturday assistant runtime is connected without cooperative update support. Quit the assistant app or disconnect Saturday, then check again.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}
	if (
		assistantConnection?.blockedKind === 'unverified' ||
		(assistantConnection?.connected && !assistantConnection.verified)
	) {
		return {
			...base,
			state: 'blocked',
			blockedReason: 'assistant_unverified',
			tone: 'error',
			title: assistantConnection.notice?.title || 'Assistant connection unverified',
			reason:
				assistantConnection.notice?.message ||
				'Could not verify whether an assistant is connected. Resolve the process lease before updating.',
			target: targetView,
			action: { kind: 'check', label: 'Check again' }
		};
	}

	// Actionable available update.
	const equalVersionBranchAhead = Boolean(
		target.kind === 'development' &&
		target.direction === 'ahead' &&
		installedVersion &&
		targetView?.version &&
		installedVersion === targetView.version
	);
	const title =
		target.kind === 'release'
			? `Release ${target.release} available`
			: equalVersionBranchAhead
				? `Newer ${trackedRef} build available`
				: `Update available on ${trackedRef}`;
	const reason = equalVersionBranchAhead
		? `A newer ${trackedRef} build (${targetView?.display}) is available for ${installed.display}.`
		: `Update from ${installed.display} to ${targetView?.display}.`;
	const assistantWarning =
		assistantConnection?.connected && assistantConnection.verified
			? {
					title: assistantConnection.notice?.title || 'Assistant connected',
					message:
						assistantConnection.notice?.message ||
						'An assistant is connected to Saturday. Saturday will wait for active assistant work to finish before updating. Managed launcher connections stay open and resume automatically on the new build; direct connections disconnect and may need Reconnect Saturday afterward.'
				}
			: null;
	return {
		...base,
		state: 'available',
		outcome: equalVersionBranchAhead ? 'same_version_ahead' : 'available',
		tone: 'info',
		title,
		reason,
		target: targetView,
		assistantWarning,
		action: {
			kind: 'update',
			label: 'Update Saturday',
			checkId: check.id
		}
	};
}
