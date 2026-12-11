import { compareVersions, validateRelease } from '../../distribution.js';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { getInstallation, atomicJson, acquireDirectoryLock } from '../installation.js';
import {
	repository,
	api,
	validateBranchRef,
	operationPaths,
	readJson,
	github,
	candidateMetadata,
	command,
	localCodeState,
	hashFile
} from './shared.js';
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
function installedPackage(config) {
	try {
		const path = config.code_root && join(config.code_root, 'package.json');
		return path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
	} catch {
		return null;
	}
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
			const candidate = await candidateMetadata(target.commit, request || github, target);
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
