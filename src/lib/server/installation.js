export const installationApiVersion = 1;
export const BRANCH_REFS = Object.freeze(['main', 'dev']);

// Installation identity and paths shared by scripts, web, CLI and MCP. No store initialization on read.
import { existsSync, readFileSync, lstatSync, statSync, readdirSync } from 'node:fs';
import {
	resolve,
	dirname,
	join,
	relative,
	sep,
	basename,
	win32,
	posix,
	isAbsolute
} from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const HOMEBREW_CELLAR_BIN_RE = /^(.*)[\\/]Cellar[\\/]node(?:@\d+)?[\\/][^\\/]+[\\/]bin$/;

function isInsideRoot(root, candidate) {
	const rel = relative(resolve(root), resolve(candidate));
	return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function npmCliCandidates(runtime) {
	const nodePath = runtime?.node_path;
	if (typeof nodePath !== 'string' || !nodePath)
		throw new Error('Runtime node_path is required to locate npm.');
	const dir = dirname(nodePath);
	const candidates = [
		join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
		join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
	];
	if (runtime.runtime_owned === true) {
		const runtimeRoot = typeof runtime.runtime_root === 'string' ? runtime.runtime_root : '';
		if (!runtimeRoot) return [];
		return [...new Set(candidates.filter((candidate) => isInsideRoot(runtimeRoot, candidate)))];
	}
	const homebrew = HOMEBREW_CELLAR_BIN_RE.exec(dir);
	if (homebrew) {
		const prefix = homebrew[1] || sep;
		candidates.push(
			join(dir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
			join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
		);
	}
	return [...new Set(candidates)];
}

export function resolveNpmCli(runtime, { exists = existsSync } = {}) {
	const nodePath = runtime?.node_path;
	const candidates = npmCliCandidates(runtime);
	const found = candidates.find((candidate) => exists(candidate));
	if (found) return found;
	throw new Error(
		`The installed runtime has no npm toolchain for ${nodePath}. Tried: ${candidates.join(', ')}. Repair or reinstall this Node runtime (npm is missing).`
	);
}

export function defaultInstallationRoot(
	platform = process.platform,
	env = process.env,
	home = homedir(),
	exists = existsSync
) {
	if (platform === 'win32') {
		if (!env.USERPROFILE || !win32.isAbsolute(env.USERPROFILE))
			throw new Error('USERPROFILE must identify an absolute per-user directory.');
		const root = win32.join(env.USERPROFILE, 'Saturday');
		const occupied = (dir) =>
			['installation.json', 'data', 'app', 'install-publication.json'].some((name) =>
				exists(win32.join(dir, name))
			);
		// Keep an existing workspace in place; new installs avoid virtualized LocalAppData.
		if (occupied(root)) return root;
		if (env.LOCALAPPDATA && win32.isAbsolute(env.LOCALAPPDATA)) {
			const previous = win32.join(env.LOCALAPPDATA, 'Saturday');
			if (occupied(previous)) return previous;
		}
		return root;
	}
	if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Saturday');
	if (platform === 'linux')
		return posix.join(
			env.XDG_DATA_HOME && posix.isAbsolute(env.XDG_DATA_HOME)
				? env.XDG_DATA_HOME
				: posix.join(home, '.local', 'share'),
			'saturday'
		);
	throw new Error('Saturday installation supports macOS, Windows and Linux.');
}
export function sourceProjectRoot() {
	if (process.env.SATURDAY_PROJECT_ROOT) return resolve(process.env.SATURDAY_PROJECT_ROOT);
	const entry = process.argv[1] ? resolve(process.argv[1]) : '';
	if (entry.endsWith(`${sep}build${sep}mcp${sep}index.js`)) return resolve(dirname(entry), '../..');
	if (entry.endsWith(`${sep}build${sep}index.js`)) return resolve(dirname(entry), '..');
	return resolve(fileURLToPath(new URL('../../../', import.meta.url)));
}
export function descriptorPath() {
	if (process.env.SATURDAY_INSTALLATION_PATH)
		return resolve(process.env.SATURDAY_INSTALLATION_PATH);
	if (process.env.SATURDAY_SETUP_STAGING === '1') return null;
	const root = sourceProjectRoot();
	if (
		!process.env.SATURDAY_DB_PATH &&
		basename(root) === 'app' &&
		existsSync(join(dirname(root), 'installation.json'))
	)
		return join(dirname(root), 'installation.json');
	const data = process.env.SATURDAY_DB_PATH
		? dirname(resolve(root, process.env.SATURDAY_DB_PATH))
		: join(root, 'data');
	const path = join(data, 'installation.json');
	return existsSync(path) ? path : null;
}
export function sourceInstallation() {
	const code = sourceProjectRoot(),
		database = resolve(code, process.env.SATURDAY_DB_PATH || 'data/saturday.db');
	const files = resolve(code, process.env.SATURDAY_FILES_PATH || 'data/files');
	const state = resolve(
		process.env.SATURDAY_EXTENSION_STATE_PATH || join(dirname(database), 'extensions')
	);
	return {
		format: 'saturday.installation',
		version: 1,
		installation_id: `source.${createHash('sha256')
			.update(JSON.stringify([code, database, files, state]))
			.digest('hex')
			.slice(0, 24)}`,
		mode: 'source',
		code_root: code,
		node_path: process.execPath,
		runtime_root: dirname(process.execPath),
		runtime_owned: false,
		code_owned: false,
		data_root: dirname(database),
		database,
		files,
		files_state: `${files}.state`,
		database_backups: join(dirname(database), 'backups', 'database'),
		database_restore: `${database}.restore`,
		file_backups: join(dirname(files), 'backups', 'files'),
		extension_state: state,
		extension_code: resolve(process.env.SATURDAY_EXTENSIONS_PATH || join(code, 'extensions')),
		extension_backups: `${state}.backups`,
		logs: join(dirname(database), 'logs'),
		port: 3000,
		initialized: { database: false, files: false },
		setup: {}
	};
}
const pathKeys = [
	'code_root',
	'node_path',
	'runtime_root',
	'data_root',
	'database',
	'files',
	'files_state',
	'database_backups',
	'database_restore',
	'file_backups',
	'extension_state',
	'extension_code',
	'extension_backups',
	'logs'
];
// Every recorded path is either a directory that setup creates, or a file/externally owned path.
export const recordedDirectoryKeys = [
	'data_root',
	'files',
	'files_state',
	'database_backups',
	'database_restore',
	'file_backups',
	'extension_state',
	'extension_code',
	'extension_backups',
	'logs'
];
// Optional directories: recorded only for some installations. Never created eagerly, because a
// failure to prepare the renderer must not fail the whole installation; the PDF step owns them.
export const optionalDirectoryKeys = ['pdf_cache'];
export const recordedNonDirectoryKeys = ['code_root', 'node_path', 'runtime_root', 'database'];
/** Recorded path keys that are in neither list, so a new path cannot be forgotten. */
export const unclassifiedPathKeys = () =>
	pathKeys.filter(
		(key) =>
			!recordedDirectoryKeys.includes(key) &&
			!optionalDirectoryKeys.includes(key) &&
			!recordedNonDirectoryKeys.includes(key)
	);
/** Creates missing recorded directories (owner-only); existing ones and their contents are kept. */
export async function ensureRecordedDirectories(value) {
	// Required directories only. Optional ones such as pdf_cache are created by the step that needs
	// them, so an unavailable renderer cannot abort setup or repair.
	for (const key of recordedDirectoryKeys) {
		const path = value[key];
		const existing = await fs.stat(path).catch(() => null);
		if (existing?.isDirectory()) continue;
		if (existing || (await fs.lstat(path).catch(() => null)))
			throw new Error(
				`Installation ${key} (${path}) exists but is not a directory. Move it aside and repair; no data was changed.`
			);
		try {
			await fs.mkdir(path, { recursive: true, mode: 0o700 });
		} catch (e) {
			throw new Error(
				`Installation ${key} (${path}) could not be created (${e.code || e.message}). Check permissions and repair.`
			);
		}
	}
}
/** Returns problems for recorded directories that are missing or not directories. */
export function checkRecordedDirectories(value) {
	const problems = unclassifiedPathKeys().map((key) => `${key} is not classified`);
	// Optional directories are reported only when present; their absence is legitimate when PDF
	// preparation was skipped or failed, and must not fail the installation.
	for (const key of recordedDirectoryKeys) {
		try {
			if (!statSync(value[key]).isDirectory()) problems.push(`${key} is not a directory`);
		} catch (e) {
			problems.push(
				e.code === 'ENOENT' || e.code === 'ENOTDIR'
					? `${key} is missing`
					: `${key} could not be inspected (${e.code || e.message})`
			);
		}
	}
	return problems;
}
export function validateInstallation(value) {
	if (
		value?.format !== 'saturday.installation' ||
		value.version !== 1 ||
		!['source', 'managed'].includes(value.mode) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			value.installation_id ?? ''
		) ||
		!Number.isInteger(value.port) ||
		value.port < 1 ||
		value.port > 65535 ||
		!value.initialized ||
		typeof value.initialized.database !== 'boolean' ||
		typeof value.initialized.files !== 'boolean' ||
		!value.setup ||
		typeof value.setup !== 'object' ||
		Array.isArray(value.setup)
	)
		throw new Error(
			'Unsupported or invalid installation descriptor. Repair setup without resetting data.'
		);
	for (const key of pathKeys)
		if (
			typeof value[key] !== 'string' ||
			!isAbsolute(value[key]) ||
			resolve(value[key]) !== value[key]
		)
			throw new Error(`Installation ${key} must be an absolute resolved path.`);
	if (
		value.pdf_cache !== undefined &&
		(typeof value.pdf_cache !== 'string' ||
			!isAbsolute(value.pdf_cache) ||
			resolve(value.pdf_cache) !== value.pdf_cache)
	)
		throw new Error('PDF cache must be an absolute resolved path.');
	if (
		value.tracking_ref !== undefined &&
		(typeof value.tracking_ref !== 'string' || !BRANCH_REFS.includes(value.tracking_ref))
	)
		throw Object.assign(new Error('Installation tracking_ref must be main or dev.'), {
			code: 'BRANCH_REF'
		});
	return value;
}
export function getInstallation() {
	const path = descriptorPath();
	if (!path) return sourceInstallation();
	const st = lstatSync(path);
	if (st.isSymbolicLink() || !st.isFile())
		throw new Error('Installation descriptor must be a regular file.');
	const value = validateInstallation(JSON.parse(readFileSync(path, 'utf8')));
	for (const [env, key] of [
		['SATURDAY_DB_PATH', 'database'],
		['SATURDAY_FILES_PATH', 'files'],
		['SATURDAY_EXTENSION_STATE_PATH', 'extension_state'],
		['SATURDAY_EXTENSIONS_PATH', 'extension_code'],
		['SATURDAY_PROJECT_ROOT', 'code_root']
	]) {
		if (process.env[env] && resolve(value.code_root, process.env[env]) !== value[key])
			throw new Error(
				`${env} conflicts with this installation. Use its descriptor or a separate workspace.`
			);
	}
	return { ...value, descriptor_path: path };
}
export function assertInstallationStorage({ allowFileRecovery = false } = {}) {
	const value = getInstallation();
	if (!value.descriptor_path) return;
	const maintenancePath = join(value.data_root, 'server.state', 'maintenance.json');
	let authorizedMaintenance = false;
	if (process.env.SATURDAY_MAINTENANCE_TOKEN && existsSync(maintenancePath)) {
		const flag = JSON.parse(readFileSync(maintenancePath, 'utf8'));
		authorizedMaintenance =
			flag.installation_id === value.installation_id &&
			flag.token === process.env.SATURDAY_MAINTENANCE_TOKEN;
	}
	if (value.uninstalled && !authorizedMaintenance)
		throw new Error('Saturday is uninstalled. Reinstall or repair it before using the workspace.');
	for (const [key, path] of [
		['database', value.database],
		['files', join(value.files, 'manifest.json')],
		['extensions', join(value.extension_state, 'catalog.json')]
	]) {
		if (value.initialized[key] && !(key === 'files' && allowFileRecovery)) {
			try {
				const stat = lstatSync(path);
				if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Not a regular file');
			} catch {
				throw new Error(
					`Expected ${key} storage is missing or inaccessible. Restore or repair it; Saturday will not create a replacement workspace.`
				);
			}
		}
	}
}
export function installationEnvironment(value = getInstallation()) {
	return {
		...process.env,
		SATURDAY_INSTALLATION_PATH: value.descriptor_path || '',
		SATURDAY_PROJECT_ROOT: value.code_root,
		SATURDAY_DB_PATH: value.database,
		SATURDAY_FILES_PATH: value.files,
		SATURDAY_EXTENSION_STATE_PATH: value.extension_state,
		SATURDAY_EXTENSIONS_PATH: value.extension_code,
		...(value.pdf_cache ? { PUPPETEER_CACHE_DIR: value.pdf_cache } : {})
	};
}

export async function syncDirectory(path) {
	let handle;
	try {
		handle = await fs.open(path, 'r');
		await handle.sync();
	} catch (e) {
		if (process.platform !== 'win32' || !['EINVAL', 'EPERM', 'EISDIR', 'ENOTSUP'].includes(e.code))
			throw e;
	} finally {
		await handle?.close();
	}
}
export async function atomicJson(path, value) {
	await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		const h = await fs.open(temp, 'wx', 0o600);
		try {
			await h.writeFile(JSON.stringify(value, null, 2));
			await h.sync();
		} finally {
			await h.close();
		}
		await fs.rename(temp, path);
		await syncDirectory(dirname(path));
	} catch (error) {
		await fs.rm(temp, { force: true });
		throw error;
	}
}

export function inspectDirectoryLock(lock, { now = Date.now(), staleEmptyMs = 30000 } = {}) {
	if (!lock || !existsSync(lock))
		return {
			present: false,
			clear: true,
			livePids: [],
			deadPids: [],
			unrecognized: false,
			freshEmpty: false
		};
	try {
		const stat = lstatSync(lock);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			return {
				present: true,
				clear: false,
				livePids: [],
				deadPids: [],
				unrecognized: true,
				freshEmpty: false
			};
		}
		const names = readdirSync(lock);
		const livePids = [];
		const deadPids = [];
		let unrecognized = false;
		for (const name of names) {
			const match = /^(\d+)-[a-f0-9-]+\.owner$/.exec(name);
			if (!match) {
				unrecognized = true;
				continue;
			}
			const pid = Number(match[1]);
			if (!Number.isSafeInteger(pid) || pid < 1) {
				unrecognized = true;
				continue;
			}
			try {
				process.kill(pid, 0);
				livePids.push(pid);
			} catch (e) {
				if (e.code === 'ESRCH') deadPids.push(pid);
				else livePids.push(pid);
			}
		}
		const freshEmpty = names.length === 0 && now - stat.mtimeMs <= staleEmptyMs;
		const clear = !unrecognized && livePids.length === 0 && !freshEmpty;
		return { present: true, clear, livePids, deadPids, unrecognized, freshEmpty };
	} catch (e) {
		if (e.code === 'ENOENT')
			return {
				present: false,
				clear: true,
				livePids: [],
				deadPids: [],
				unrecognized: false,
				freshEmpty: false
			};
		return {
			present: true,
			clear: false,
			livePids: [],
			deadPids: [],
			unrecognized: true,
			freshEmpty: false
		};
	}
}

// Unique owner filenames prevent two stale-lock reclaimers from deleting a new owner.
export async function acquireDirectoryLock(lock, { attempts = 100 } = {}) {
	const owner = `${process.pid}-${randomUUID()}.owner`;
	for (let attempt = 0; ; attempt++) {
		try {
			await fs.mkdir(lock);
			await fs.writeFile(join(lock, owner), '', { flag: 'wx' });
			return async () => {
				await fs.unlink(join(lock, owner));
				await fs.rmdir(lock);
			};
		} catch (e) {
			if (e.code === 'ENOENT') continue;
			if (e.code !== 'EEXIST') throw e;
			let names;
			try {
				names = await fs.readdir(lock);
			} catch (e) {
				if (e.code === 'ENOENT') continue;
				throw e;
			}
			let reclaimed = false;
			for (const name of names) {
				const match = /^(\d+)-[a-f0-9-]+\.owner$/.exec(name);
				if (!match) continue;
				try {
					process.kill(Number(match[1]), 0);
				} catch (e) {
					if (e.code !== 'ESRCH') continue;
					try {
						await fs.unlink(join(lock, name));
						await fs.rmdir(lock);
						reclaimed = true;
					} catch (e) {
						if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
					}
				}
			}
			// A process can die between mkdir and publishing its owner file.
			if (!names.length) {
				try {
					if (Date.now() - (await fs.stat(lock)).mtimeMs > 30000) {
						await fs.rmdir(lock);
						reclaimed = true;
					}
				} catch (e) {
					if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
				}
			}
			if (reclaimed) continue;
			if (attempt >= attempts) {
				if (!attempts) return null;
				throw Object.assign(
					new Error('Storage is busy. Try again after the current operation completes.'),
					{ code: 'BUSY' }
				);
			}
			await new Promise((r) => setTimeout(r, 50));
		}
	}
}

/** What people see: the shortcut is named Saturday; the longer name is its tooltip and comment. */
const SHORTCUT_NAME = 'Saturday';
const SHORTCUT_DESCRIPTION = 'Saturday Career Dashboard';
// Platform launchers use fixed operations and a descriptor, never caller-provided shell code.
const shellQuote = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
const xml = (s) =>
	String(s)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');
const windowsArg = (s) =>
	'"' +
	String(s)
		.replace(/(\\*)"/g, '$1$1\\"')
		.replace(/(\\+)$/g, '$1$1') +
	'"';
const desktopArg = (s) =>
	'"' +
	String(s)
		.replaceAll('\\', '\\\\')
		.replaceAll('"', '\\"')
		.replaceAll('`', '\\`')
		.replaceAll('$', '\\$')
		.replaceAll('%', '%%') +
	'"';
export function launcherArtifacts(
	value,
	{ platform = process.platform, home = homedir(), env = process.env, desktop } = {}
) {
	if (!value.descriptor_path)
		throw new Error('Run setup first to prepare an installation descriptor.');
	for (const path of [value.node_path, value.code_root, value.descriptor_path, home, desktop || ''])
		if (/[\r\n\0]/.test(path)) throw new Error('Launcher paths cannot contain line breaks.');
	const platformPath = platform === 'win32' ? win32 : posix;
	const id = value.installation_id,
		short = id.slice(0, 8),
		label = `app.saturday.${id}`;
	const script = platformPath.join(value.code_root, 'scripts', 'start.mjs');
	const args = (operation) => [
		script,
		...(operation === 'open' ? ['open'] : ['--background']),
		'--installation',
		value.descriptor_path
	];
	const marker = `Saturday installation ${id}`;
	const configHome =
		env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
			? env.XDG_CONFIG_HOME
			: platformPath.join(home, '.config');
	const desktopRoot = desktop || platformPath.join(home, 'Desktop');
	const shell = `#!/bin/sh\n# ${marker}\nexec ${shellQuote(value.node_path)} ${args('open').map(shellQuote).join(' ')}\n`;
	const loginArgs = [value.node_path, ...args('login')];
	const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${loginArgs.map((a) => `<string>${xml(a)}</string>`).join('')}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><false/><key>AbandonProcessGroup</key><true/><key>StandardOutPath</key><string>${xml(platformPath.join(value.logs, 'login.log'))}</string><key>StandardErrorPath</key><string>${xml(platformPath.join(value.logs, 'login.log'))}</string></dict></plist>\n`;
	// Exec line shared by the desktop entry and the login registration.
	const execLine = (operation) =>
		`Exec=${[value.node_path, ...args(operation)].map(desktopArg).join(' ').replaceAll('\\', '\\\\')}`;
	// What earlier versions wrote for the Linux login registration; still recognized as ours and
	// rewritten with the new name the next time the installation updates.
	const legacyLoginDesktopFile = `[Desktop Entry]\n# ${marker}\nType=Application\nName=Open Saturday\nComment=Open your local career dashboard\n${execLine('login')}\nTerminal=false\nCategories=Office;\n`;
	const icon = platformPath.join(
		value.code_root,
		'static',
		'icons',
		platform === 'darwin' ? 'saturday.icns' : platform === 'win32' ? 'saturday.ico' : 'saturday.png'
	);
	const entry = (operation) =>
		`[Desktop Entry]\n# ${marker}\nType=Application\nName=${SHORTCUT_NAME}\nComment=${SHORTCUT_DESCRIPTION}\n${execLine(operation)}\nIcon=${icon}\nTerminal=false\nCategories=Office;\n`;
	const extension = platform === 'darwin' ? '.app' : platform === 'win32' ? '.lnk' : '.desktop';
	// The first free (or already ours) name wins: "Saturday", then "Saturday (2)", then with an id.
	const desktopNames = [
		`${SHORTCUT_NAME}${extension}`,
		`${SHORTCUT_NAME} (2)${extension}`,
		`${SHORTCUT_NAME} ${short}${extension}`
	];
	// Names earlier versions created, replaced when the shortcut is next created or removed.
	const legacyDesktopNames =
		platform === 'darwin'
			? [`Open Saturday ${short}.app`]
			: platform === 'win32'
				? [`Open Saturday ${short}.lnk`]
				: [`saturday-${id}.desktop`];
	const loginNames = [`${SHORTCUT_NAME}.lnk`, `${SHORTCUT_NAME} ${short}.lnk`];
	return {
		marker,
		label,
		args,
		shell,
		icon,
		description: SHORTCUT_DESCRIPTION,
		desktopRoot,
		desktopNames,
		legacyDesktopNames,
		loginNames,
		legacyLoginNames: [`Saturday ${id}.lnk`],
		// The preferred name; Windows shortcuts are named, not placed, because the helper resolves the folder.
		desktop:
			platform === 'win32' ? desktopNames[0] : platformPath.join(desktopRoot, desktopNames[0]),
		login:
			platform === 'darwin'
				? platformPath.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
				: platform === 'win32'
					? loginNames[0]
					: platformPath.join(configHome, 'autostart', `saturday-${id}.desktop`),
		loginContent: platform === 'darwin' ? plist : entry('login'),
		legacyLoginContent: platform === 'darwin' ? plist : legacyLoginDesktopFile,
		desktopContent: entry('open')
	};
}
async function native(command, args, encoding = 'utf8') {
	const { execFile } = await import('node:child_process');
	return new Promise((res, rej) =>
		execFile(command, args, { encoding, windowsHide: true, timeout: 15000 }, (e, stdout) =>
			e
				? rej(
						new Error(
							`OS integration failed (${command}). Check permissions/policy; use the CLI fallback.`
						)
					)
				: res(stdout.trim())
		)
	);
}
async function ownedText(path, content, marker, mode = 0o600) {
	await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
	if (existsSync(path)) {
		const stat = await fs.lstat(path);
		if (
			!stat.isFile() ||
			stat.isSymbolicLink() ||
			!(await fs.readFile(path, 'utf8')).includes(marker)
		)
			throw new Error('A launcher path is occupied by an unowned file. It was preserved.');
	}
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(
			temp,
			path.endsWith('.js')
				? content.replace(
						/[^\x00-\x7F]/g,
						(c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
					)
				: content,
			{ flag: 'wx', mode }
		);
		await fs.rename(temp, path);
	} finally {
		await fs.rm(temp, { force: true });
	}
}
async function linuxDesktop(home) {
	try {
		const path = await native('xdg-user-dir', ['DESKTOP']);
		if (isAbsolute(path) && path !== home) return path;
	} catch {}
	throw new Error('Desktop folder could not be resolved with xdg-user-dir. Use the CLI fallback.');
}
async function windowsShortcut(value, artifact, action, folder) {
	const state = join(value.data_root, 'server.state');
	await fs.mkdir(state, { recursive: true, mode: 0o700 });
	const release = await acquireDirectoryLock(join(state, 'shortcut.lock'));
	const response = join(state, `shortcut-result-${randomUUID()}.txt`);
	try {
		const launcher = join(state, folder === 'Desktop' ? 'open-saturday.js' : 'login-saturday.js');
		const command = [value.node_path, ...artifact.args(folder === 'Desktop' ? 'open' : 'login')]
			.map(windowsArg)
			.join(' ');
		await ownedText(
			launcher,
			`// ${artifact.marker}\nvar shell = new ActiveXObject("WScript.Shell");\nvar code = shell.Run(${JSON.stringify(command)}, 0, true);\nif (code !== 0) WScript.Echo("Saturday could not start. Check the server log or reopen from Command Prompt.");\n`,
			artifact.marker
		);
		const helper = join(state, 'shortcut-helper.js');
		// Arguments: action, folder, names (|), earlier names (|), result file, tooltip, icon or "none".
		// A shortcut is ours when it runs this installation's launcher through wscript.exe, so the
		// visible Description can be a friendly tooltip. The first name that is already ours, or else
		// the first free one, is used; earlier-version names that are ours are replaced or removed.
		const helperContent = `// ${artifact.marker}
var a=WScript.Arguments, s=new ActiveXObject("WScript.Shell"), f=new ActiveXObject("Scripting.FileSystemObject");
function reply(value){var r=f.CreateTextFile(a(4),false,true);r.Write(value);r.Close();}
var dir=s.SpecialFolders(a(1)), target=s.ExpandEnvironmentStrings("%SystemRoot%\\\\System32\\\\wscript.exe"), args=${JSON.stringify(windowsArg(launcher))};
function ours(p){var l=s.CreateShortcut(p);return l.TargetPath.toLowerCase()===target.toLowerCase()&&l.Arguments===args;}
var names=a(2).split("|"), old=a(3).split("|"), mine=[], oldMine=[], free="", i, p;
for(i=0;i<names.length;i++){p=dir+"\\\\"+names[i];if(f.FileExists(p)){if(ours(p))mine.push(p);}else if(!free)free=p;}
for(i=0;i<old.length;i++){p=dir+"\\\\"+old[i];if(f.FileExists(p)&&ours(p))oldMine.push(p);}
if(a(0)==="read"){reply(mine.length||oldMine.length?"enabled":"disabled");}
else if(a(0)==="remove"){for(i=0;i<mine.length;i++)f.DeleteFile(mine[i]);for(i=0;i<oldMine.length;i++)f.DeleteFile(oldMine[i]);reply("disabled");}
else{p=mine.length?mine[0]:free;if(!p){reply("foreign");WScript.Quit(0);}
var l=s.CreateShortcut(p);l.TargetPath=target;l.Arguments=args;l.Description=a(5);l.WorkingDirectory=${JSON.stringify(value.code_root)};if(a(6)!=="none")l.IconLocation=a(6)+",0";l.Save();
for(i=0;i<oldMine.length;i++)f.DeleteFile(oldMine[i]);reply(p);}
`;
		await ownedText(helper, helperContent, artifact.marker);
		const names = folder === 'Desktop' ? artifact.desktopNames : artifact.loginNames;
		await native(
			'cscript.exe',
			[
				'//Nologo',
				'//U',
				helper,
				action,
				folder,
				names.join('|'),
				(folder === 'Desktop' ? artifact.legacyDesktopNames : artifact.legacyLoginNames).join('|'),
				response,
				artifact.description,
				existsSync(join(value.code_root, 'static', 'icons', 'saturday.ico'))
					? artifact.icon
					: 'none'
			],
			'utf16le'
		);
		// Keep helper results independent of stdout so an empty capture cannot erase the saved path.
		const result = (await fs.readFile(response, 'utf16le')).trim();
		if (!result) throw new Error('Windows shortcut helper returned no result.');
		if (result === 'foreign')
			throw Object.assign(new Error('An unrelated shortcut occupies the path and was preserved.'), {
				code: 'FOREIGN'
			});
		if (action === 'create') {
			if (!win32.isAbsolute(result) || !names.includes(win32.basename(result)))
				throw new Error('Windows shortcut helper returned an invalid path.');
			return win32.normalize(result);
		}
		if (!['enabled', 'disabled'].includes(result))
			throw new Error('Windows shortcut helper returned an invalid status.');
		return result;
	} finally {
		try {
			await fs.rm(response, { force: true });
		} finally {
			await release();
		}
	}
}
// Whether a macOS application bundle or Linux desktop entry was created by this installation.
async function ownsDesktopItem(path, artifact) {
	const bundle = process.platform === 'darwin';
	try {
		const stat = await fs.lstat(path);
		// A macOS application is a directory with our launcher inside; a Linux entry is a file.
		if (stat.isSymbolicLink() || stat.isFile() === bundle) return false;
		const owned = bundle ? join(path, 'Contents', 'MacOS', 'open-saturday') : path;
		return (await fs.readFile(owned, 'utf8')).includes(artifact.marker);
	} catch {
		return false;
	}
}
/** The name to use: one that is already ours, else the first free one, never an unrelated item. */
async function chooseDesktopPath(artifact) {
	const candidates = artifact.desktopNames.map((name) => join(artifact.desktopRoot, name));
	for (const path of candidates)
		if (existsSync(path) && (await ownsDesktopItem(path, artifact))) return path;
	for (const path of candidates) if (!existsSync(path)) return path;
	throw new Error(
		'Every Saturday shortcut name on the desktop is used by other items. They were preserved.'
	);
}
export async function createDesktopShortcut({ desktop } = {}) {
	const value = getInstallation();
	const artifact = launcherArtifacts(value, {
		...(desktop || value.desktop_shortcut
			? { desktop: desktop ? resolve(desktop) : dirname(value.desktop_shortcut) }
			: process.platform === 'linux'
				? { desktop: await linuxDesktop(homedir()) }
				: {})
	});
	let shortcut = artifact.desktop;
	if (process.platform === 'darwin') {
		shortcut = await chooseDesktopPath(artifact);
		for (const path of [
			shortcut,
			join(shortcut, 'Contents'),
			join(shortcut, 'Contents', 'MacOS')
		]) {
			if (
				existsSync(path) &&
				((await fs.lstat(path)).isSymbolicLink() || !(await fs.lstat(path)).isDirectory())
			)
				throw new Error('Unsafe desktop application path. Existing files were preserved.');
		}
		await ownedText(
			join(shortcut, 'Contents', 'MacOS', 'open-saturday'),
			artifact.shell,
			artifact.marker,
			0o700
		);
		const resources = join(shortcut, 'Contents', 'Resources');
		const hasIcon = existsSync(artifact.icon);
		if (hasIcon) {
			if (
				existsSync(resources) &&
				((await fs.lstat(resources)).isSymbolicLink() || !(await fs.lstat(resources)).isDirectory())
			)
				throw new Error('Unsafe desktop application path. Existing files were preserved.');
			await fs.mkdir(resources, { recursive: true, mode: 0o700 });
			await fs.copyFile(artifact.icon, join(resources, 'saturday.icns'));
		}
		const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${artifact.label}</string><key>CFBundleName</key><string>Saturday</string><key>CFBundleDisplayName</key><string>Saturday</string>${hasIcon ? '<key>CFBundleIconFile</key><string>saturday</string>' : ''}<key>CFBundleExecutable</key><string>open-saturday</string><key>CFBundlePackageType</key><string>APPL</string><key>SaturdayOwner</key><string>${artifact.marker}</string></dict></plist>`;
		await ownedText(join(shortcut, 'Contents', 'Info.plist'), plist, artifact.marker);
	} else if (process.platform === 'win32')
		shortcut = await windowsShortcut(value, artifact, 'create', 'Desktop');
	else if (process.platform === 'linux') {
		shortcut = await chooseDesktopPath(artifact);
		await ownedText(shortcut, artifact.desktopContent, artifact.marker, 0o700);
	} else throw new Error('Desktop integration is unavailable on this OS.');
	if (process.platform !== 'win32')
		// Replace what earlier versions created (Windows does this inside its helper).
		for (const name of artifact.legacyDesktopNames) {
			const old = join(artifact.desktopRoot, name);
			if (old !== shortcut && existsSync(old) && (await ownsDesktopItem(old, artifact)))
				await fs.rm(old, { recursive: true });
		}
	await atomicJson(value.descriptor_path, { ...value, desktop_shortcut: shortcut });
	return shortcut;
}
export async function loginStartupStatus() {
	const value = getInstallation();
	if (!value.descriptor_path)
		return {
			available: false,
			enabled: false,
			error: 'Run npm run setup before enabling login startup.'
		};
	const artifact = launcherArtifacts(value);
	if (!['darwin', 'win32', 'linux'].includes(process.platform))
		return { available: false, enabled: false, error: 'Login startup is unavailable on this OS.' };
	try {
		if (process.platform === 'win32')
			return {
				available: true,
				enabled: (await windowsShortcut(value, artifact, 'read', 'Startup')) === 'enabled'
			};
		if (!existsSync(artifact.login)) return { available: true, enabled: false };
		const stat = await fs.lstat(artifact.login);
		if (
			!stat.isFile() ||
			stat.isSymbolicLink() ||
			![artifact.loginContent, artifact.legacyLoginContent].includes(
				await fs.readFile(artifact.login, 'utf8')
			)
		)
			throw new Error(
				'Login registration differs from this installation. Repair it before changing startup.'
			);
		if (process.platform === 'darwin') {
			const disabled = await native('launchctl', ['print-disabled', `gui/${process.getuid()}`]);
			if (disabled.includes(`\"${artifact.label}\" => true`))
				throw new Error(
					'This login registration is disabled by macOS. Review its launchctl override before changing startup.'
				);
		}
		return { available: true, enabled: true };
	} catch (e) {
		return { available: false, enabled: false, error: e.message };
	}
}
export async function setLoginStartup(enabled) {
	if (typeof enabled !== 'boolean') throw new Error('Choose whether to start at login.');
	const { withServerActivity } = await import('./server-lifecycle.js');
	return withServerActivity(async () => {
		const value = getInstallation(),
			artifact = launcherArtifacts(value);
		const release = await acquireDirectoryLock(`${value.descriptor_path}.lock`, { attempts: 0 });
		if (!release) throw new Error('Setup is running. Retry after it finishes.');
		try {
			const before = await loginStartupStatus();
			if (!before.available) throw new Error(before.error);
			if (before.enabled === enabled) return before;
			if (process.platform === 'win32')
				await windowsShortcut(value, artifact, enabled ? 'create' : 'remove', 'Startup');
			else if (enabled) {
				await fs.mkdir(value.logs, { recursive: true, mode: 0o700 });
				await ownedText(
					artifact.login,
					artifact.loginContent,
					process.platform === 'darwin' ? artifact.label : artifact.marker
				);
				// RunAtLoad only; KeepAlive is false. The short launch command exits and never respawns after Stop.
				if (process.platform === 'darwin') {
					try {
						await native('launchctl', ['bootstrap', `gui/${process.getuid()}`, artifact.login]);
					} catch (e) {
						await fs.rm(artifact.login, { force: true });
						throw e;
					}
				}
			} else {
				if (process.platform === 'darwin') {
					try {
						await native('launchctl', ['bootout', `gui/${process.getuid()}/${artifact.label}`]);
					} catch {
						/* An unloaded registration can still be removed for next login. */
					}
				}
				await fs.rm(artifact.login);
			}
			return loginStartupStatus();
		} finally {
			await release();
		}
	});
}

export async function removeDesktopShortcut() {
	const value = getInstallation();
	const artifact = launcherArtifacts(value, {
		...(value.desktop_shortcut
			? { desktop: dirname(value.desktop_shortcut) }
			: process.platform === 'linux'
				? { desktop: await linuxDesktop(homedir()) }
				: {})
	});
	if (process.platform === 'win32') return windowsShortcut(value, artifact, 'remove', 'Desktop');
	// Remove every item of ours (the current name and earlier ones); anything else stays.
	for (const name of [...artifact.desktopNames, ...artifact.legacyDesktopNames]) {
		const path = join(artifact.desktopRoot, name);
		if (existsSync(path) && (await ownsDesktopItem(path, artifact)))
			await fs.rm(path, { recursive: true });
	}
}

export async function refreshLoginStartup(previous, next, enabled) {
	if (!enabled) return;
	const before = launcherArtifacts(previous),
		after = launcherArtifacts(next);
	if (process.platform === 'win32') {
		await windowsShortcut(next, after, 'create', 'Startup');
		return;
	}
	if (!existsSync(before.login))
		throw new Error('Login registration changed during update. Review startup before repair.');
	const content = await fs.readFile(before.login, 'utf8');
	if (content === after.loginContent) return;
	if (![before.loginContent, before.legacyLoginContent].includes(content))
		throw new Error('An unrecognized login registration was retained.');
	await ownedText(
		after.login,
		after.loginContent,
		process.platform === 'darwin' ? after.label : after.marker
	);
	// The updated file is loaded at the next sign-in. Do not run a login job now or revive a stopped UI.
}

export const MANAGED_MCP_ENTRY_FILENAME = 'mcp-entry.mjs';
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 25000;

export function managedMcpEntryMarker(installationId) {
	return `Saturday managed MCP entry — installation ${installationId}`;
}

export function managedMcpEntryPath(value) {
	if (value?.mode !== 'managed' || !value?.descriptor_path) return null;
	return join(dirname(value.descriptor_path), MANAGED_MCP_ENTRY_FILENAME);
}

// One-shot managed MCP launcher beside installation.json: waits independently of app/ during
// maintenance or rename, takes startup admission, rereads build identity, and loads the current
// bundle in-process. Exported `launchManagedMcp` allows a later persistent launcher to wrap it.
export function managedMcpEntrySource(installationId) {
	const marker = managedMcpEntryMarker(installationId);
	return `#!/usr/bin/env node
// ${marker}
// One-shot managed MCP entry: waits independently of app/ during maintenance or rename,
// takes startup admission, rereads build identity, and runs the current bundle in-process.
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_TIMEOUT_MS = ${DEFAULT_MCP_STARTUP_TIMEOUT_MS};
const EXPECTED_INSTALLATION_ID = ${JSON.stringify(installationId)};
const POLL_MS = 100;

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

function resolveStartupBudgetMs(explicitTimeoutMs) {
	if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) return explicitTimeoutMs;
	const envRaw = process.env.SATURDAY_MCP_STARTUP_TIMEOUT_MS;
	if (envRaw !== undefined && envRaw !== '') {
		const parsed = Number(envRaw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_TIMEOUT_MS;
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
		throw new Error(\`Unsafe state file: \${path}\`);
	}
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
}

function tryCleanupDeadNonPersistentMaintenance(stateRoot, expectedToken) {
	const lockDir = join(stateRoot, 'maintenance.lock');
	const maintPath = join(stateRoot, 'maintenance.json');
	let ownerFile = null;
	try {
		mkdirSync(lockDir, { mode: 0o700 });
		ownerFile = join(lockDir, \`\${process.pid}-\${randomUUID()}.owner\`);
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
			if (
				typeof current.operation_id === 'string' &&
				/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(current.operation_id)
			) {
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

function inspectMaintenanceState(dataRoot) {
	const stateRoot = join(dataRoot, 'server.state');
	const maintPath = join(stateRoot, 'maintenance.json');
	const record = readRegularJson(maintPath);
	if (!record) return { state: 'clear' };
	if (isAlive(record.pid)) return { state: 'active', record };
	if (record.persistent) return { state: 'interrupted_persistent', record };
	tryCleanupDeadNonPersistentMaintenance(stateRoot, record.token);
	const after = readRegularJson(maintPath);
	if (!after) return { state: 'clear' };
	if (isAlive(after.pid)) return { state: 'active', record: after };
	if (after.persistent) return { state: 'interrupted_persistent', record: after };
	return { state: 'clear' };
}

function readDescriptor(descriptorPath) {
	const parsed = readRegularJson(descriptorPath);
	if (!parsed) return null;
	if (
		parsed.format !== 'saturday.installation' ||
		parsed.version !== 1 ||
		typeof parsed.code_root !== 'string' ||
		typeof parsed.data_root !== 'string'
	) {
		throw new Error('Installation descriptor is invalid. Run Repair in Saturday Settings.');
	}
	if (EXPECTED_INSTALLATION_ID && parsed.installation_id !== EXPECTED_INSTALLATION_ID) {
		throw new Error('Installation descriptor does not match this managed MCP entry.');
	}
	return parsed;
}

function acquireStartupAdmission(dataRoot) {
	const stateRoot = join(dataRoot, 'server.state');
	const activitiesDir = join(stateRoot, 'activities');
	mkdirSync(activitiesDir, { recursive: true, mode: 0o700 });
	const markerPath = join(activitiesDir, \`\${process.pid}-\${randomUUID()}.json\`);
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

function applyInstallationEnv(config, descriptorPath) {
	process.env.SATURDAY_INSTALLATION_PATH = descriptorPath;
	process.env.SATURDAY_PROJECT_ROOT = config.code_root;
	process.env.SATURDAY_DB_PATH = config.database;
	process.env.SATURDAY_FILES_PATH = config.files;
	process.env.SATURDAY_EXTENSION_STATE_PATH = config.extension_state;
	process.env.SATURDAY_EXTENSIONS_PATH = config.extension_code;
	if (config.pdf_cache) process.env.PUPPETEER_CACHE_DIR = config.pdf_cache;
}

export async function launchManagedMcp(options = {}) {
	const startedAt = Date.now();
	const timeoutMs = resolveStartupBudgetMs(options.timeoutMs);
	const deadline = Number.isFinite(options.deadline) ? options.deadline : startedAt + timeoutMs;
	const entryDir = dirname(fileURLToPath(import.meta.url));
	const descriptorPath = resolve(
		options.descriptorPath ||
			process.env.SATURDAY_INSTALLATION_PATH ||
			join(entryDir, 'installation.json')
	);
	const writeStderr = options.writeStderr || ((msg) => process.stderr.write(msg));

	let attempt = 0;
	let loadedMod = null;
	let loadedStamp = null;

	const failWith = (message, code) => {
		writeStderr(message.endsWith('\\n') ? message : message + '\\n');
		const err = new Error(message);
		err.code = code;
		err.reported = true;
		throw err;
	};

	const withBudget = (promise, onLateResolve = null) => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			if (onLateResolve) Promise.resolve(promise).then(onLateResolve, () => {});
			else Promise.resolve(promise).catch(() => {});
			const err = new Error('Startup budget exceeded.');
			err.code = 'STARTUP_TIMEOUT';
			return Promise.reject(err);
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
					const err = new Error('Startup budget exceeded.');
					err.code = 'STARTUP_TIMEOUT';
					reject(err);
				}, remaining);
				timer.unref?.();
			})
		]).finally(() => clearTimeout(timer));
	};

	const isTransientReadError = (err) =>
		err instanceof SyntaxError ||
		err?.code === 'ENOENT' ||
		err?.code === 'EBUSY' ||
		err?.code === 'EPERM';

	const sleepBounded = async () => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return false;
		await delay(Math.min(POLL_MS, remaining));
		return Date.now() < deadline;
	};

	while (Date.now() < deadline) {
		attempt += 1;
		let config;
		try {
			config = readDescriptor(descriptorPath);
		} catch {
			if (Date.now() >= deadline) break;
			if (!(await sleepBounded())) break;
			continue;
		}
		if (!config) {
			if (!(await sleepBounded())) break;
			continue;
		}
		if (config.uninstalled === true) {
			failWith(
				'Saturday is uninstalled. Reinstall or repair Saturday before reconnecting your assistant.',
				'UNINSTALLED'
			);
		}

		// 1. Wait while maintenance fence is active (without opening storage or registering a lease).
		let maint;
		try {
			maint = inspectMaintenanceState(config.data_root);
		} catch (err) {
			if (isTransientReadError(err) && Date.now() < deadline) {
				if (!(await sleepBounded())) break;
				continue;
			}
			throw err;
		}
		if (maint.state === 'interrupted_persistent') {
			failWith(
				'Saturday update or maintenance was interrupted and requires repair. Open Saturday Settings or run the host repair command, then use Reconnect Saturday.',
				'INTERRUPTED_MAINTENANCE'
			);
		}
		if (maint.state === 'active') {
			if (!(await sleepBounded())) break;
			continue;
		}

		const bundlePath = join(config.code_root, 'build', 'mcp', 'index.js');
		if (!existsSync(bundlePath)) {
			if (!(await sleepBounded())) break;
			continue;
		}

		// 2. Take startup admission BEFORE loading the bundle, then recheck fence and reread identity.
		let admission = null;
		try {
			admission = acquireStartupAdmission(config.data_root);
			const recheckMaint = inspectMaintenanceState(config.data_root);
			if (recheckMaint.state === 'interrupted_persistent') {
				admission.release();
				admission = null;
				failWith(
					'Saturday update or maintenance was interrupted and requires repair. Open Saturday Settings or run the host repair command, then use Reconnect Saturday.',
					'INTERRUPTED_MAINTENANCE'
				);
			}
			if (recheckMaint.state === 'active') {
				admission.release();
				admission = null;
				if (!(await sleepBounded())) break;
				continue;
			}

			const freshConfig = readDescriptor(descriptorPath);
			if (!freshConfig) {
				admission.release();
				admission = null;
				if (!(await sleepBounded())) break;
				continue;
			}
			if (freshConfig.uninstalled === true) {
				admission.release();
				admission = null;
				failWith(
					'Saturday is uninstalled. Reinstall or repair Saturday before reconnecting your assistant.',
					'UNINSTALLED'
				);
			}
			const freshBundlePath = join(freshConfig.code_root, 'build', 'mcp', 'index.js');
			let bundleStat;
			try {
				bundleStat = statSync(freshBundlePath);
			} catch {
				admission.release();
				admission = null;
				if (!(await sleepBounded())) break;
				continue;
			}

			applyInstallationEnv(freshConfig, descriptorPath);
			const stamp = \`\${freshBundlePath}:\${bundleStat.ino}:\${bundleStat.mtimeMs}:\${freshConfig.build?.id ?? ''}\`;
			if (!loadedMod || loadedStamp !== stamp) {
				const href = pathToFileURL(freshBundlePath).href;
				const importUrl = loadedMod ? \`\${href}?reload=\${attempt}-\${Date.now()}\` : href;
				loadedMod = await withBudget(import(importUrl));
				loadedStamp = stamp;
			}
			if (typeof loadedMod?.startMcpServer !== 'function') {
				admission.release();
				admission = null;
				failWith(
					'Installed Saturday MCP bundle does not export startMcpServer(). Run Repair installation, then use Reconnect Saturday.',
					'UNSUPPORTED_BUNDLE'
				);
			}

			if (Date.now() >= deadline) {
				admission.release();
				admission = null;
				break;
			}

			// Hand off startup admission to startMcpServer; it releases admission only after
			// lease registration succeeds or throws a retryable error on a registration race.
			const handedOff = admission;
			admission = null;
			try {
				return await withBudget(
					loadedMod.startMcpServer({
						startupAdmission: handedOff,
						startupDeadline: deadline,
						expectedBuild: freshConfig.build ?? null,
						...(options.stdin ? { stdin: options.stdin } : {}),
						...(options.stdout ? { stdout: options.stdout } : {}),
						...(options.exitProcess !== undefined ? { exitProcess: options.exitProcess } : {})
					}),
					(late) => late?.close?.().catch(() => {})
				);
			} catch (err) {
				handedOff.release();
				if (err?.code === 'INTERRUPTED_MAINTENANCE') {
					failWith(err.message, 'INTERRUPTED_MAINTENANCE');
				}
				if (err?.code === 'STARTUP_TIMEOUT') {
					break;
				}
				if (
					err?.code === 'BUSY' ||
					err?.code === 'MAINTENANCE_ACTIVE' ||
					err?.code === 'STALE_BUILD'
				) {
					if (err?.code === 'STALE_BUILD') loadedStamp = null;
					if (!(await sleepBounded())) break;
					continue;
				}
				throw err;
			}
		} catch (err) {
			admission?.release();
			if (err?.code === 'STARTUP_TIMEOUT') {
				break;
			}
			if (
				err?.code === 'INTERRUPTED_MAINTENANCE' ||
				err?.code === 'UNINSTALLED' ||
				err?.code === 'UNSUPPORTED_BUNDLE'
			) {
				throw err;
			}
			if (isTransientReadError(err) && Date.now() < deadline) {
				if (!(await sleepBounded())) break;
				continue;
			}
			throw err;
		}
	}

	const seconds = Math.max(1, Math.round(timeoutMs / 1000));
	failWith(
		\`Saturday is still updating or starting up (timed out after \${seconds} seconds). Check completion in Saturday Settings, then use Reconnect Saturday in your assistant client.\`,
		'STARTUP_TIMEOUT'
	);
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
	launchManagedMcp().catch((err) => {
		if (!err?.reported) {
			process.stderr.write(
				\`Saturday MCP startup failed: \${err instanceof Error ? err.message : String(err)}\\n\`
			);
		}
		process.exitCode = 1;
		if (err?.code === 'STARTUP_TIMEOUT') {
			const forceExit = setTimeout(() => process.exit(1), 100);
			forceExit.unref?.();
		}
	});
}
`;
}

export async function installManagedMcpEntry(value = getInstallation()) {
	const entryPath = managedMcpEntryPath(value);
	if (!entryPath) return null;
	const marker = managedMcpEntryMarker(value.installation_id);
	const content = managedMcpEntrySource(value.installation_id);
	await ownedText(entryPath, content, marker, 0o700);
	return entryPath;
}

export async function removeManagedMcpEntry(value = getInstallation()) {
	const entryPath = managedMcpEntryPath(value);
	if (!entryPath || !existsSync(entryPath)) return { removed: false, path: entryPath };
	const stat = await fs.lstat(entryPath);
	const marker = managedMcpEntryMarker(value.installation_id);
	if (
		!stat.isFile() ||
		stat.isSymbolicLink() ||
		!(await fs.readFile(entryPath, 'utf8')).includes(marker)
	) {
		throw new Error('The managed MCP entry path is occupied by an unowned file. It was preserved.');
	}
	await fs.rm(entryPath, { force: true });
	return { removed: true, path: entryPath };
}

// Only resolved installation values are exposed; never inherit unrelated process secrets.
export function assistantConfiguration(value = getInstallation()) {
	const env = {
		...(value.descriptor_path ? { SATURDAY_INSTALLATION_PATH: value.descriptor_path } : {}),
		SATURDAY_PROJECT_ROOT: value.code_root,
		SATURDAY_DB_PATH: value.database,
		SATURDAY_FILES_PATH: value.files,
		SATURDAY_EXTENSION_STATE_PATH: value.extension_state,
		SATURDAY_EXTENSIONS_PATH: value.extension_code,
		...(value.pdf_cache ? { PUPPETEER_CACHE_DIR: value.pdf_cache } : {})
	};
	const managedEntry = managedMcpEntryPath(value);
	const entry = {
		command: value.node_path,
		args: [managedEntry || join(value.code_root, 'build', 'mcp', 'index.js')],
		env
	};
	const toml = [
		'[mcp_servers.saturday]',
		`command = ${JSON.stringify(entry.command)}`,
		`args = ${JSON.stringify(entry.args)}`,
		'',
		'[mcp_servers.saturday.env]',
		...Object.entries(env).map(([key, val]) => `${key} = ${JSON.stringify(val)}`)
	].join('\n');
	return { entry, json: JSON.stringify({ mcpServers: { saturday: entry } }, null, 2), toml };
}

// Explicit caller-selected JSON clients only. TOML stays client-managed to preserve its syntax.
export async function configureAssistantJson(
	path,
	{ remove = false, replace = false, confirm = false, value = getInstallation() } = {}
) {
	if (!confirm) throw new Error('Review the client file and authorize this change with --confirm.');
	if (!isAbsolute(path)) throw new Error('Choose an absolute client configuration path.');
	// Reject linked parents as well as a linked target; never redirect a config write.
	for (let current = path; ; current = dirname(current)) {
		try {
			if (lstatSync(current).isSymbolicLink())
				throw new Error('Linked client configuration paths are not supported.');
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
		if (dirname(current) === current) break;
	}
	await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const lock = await fs.open(`${path}.saturday.lock`, 'wx', 0o600);
	try {
		const original = existsSync(path) ? await fs.readFile(path, 'utf8') : null;
		const config = original === null ? {} : JSON.parse(original);
		const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
		if (!object(config) || (config.mcpServers !== undefined && !object(config.mcpServers)))
			throw new Error('Expected a JSON object with an optional mcpServers object.');
		const entry = assistantConfiguration(value).entry;
		const directEntry = {
			command: value.node_path,
			args: [join(value.code_root, 'build', 'mcp', 'index.js')],
			env: entry.env
		};
		const existing = config.mcpServers?.saturday;
		const canonical = (v) =>
			Array.isArray(v)
				? v.map(canonical)
				: object(v)
					? Object.fromEntries(
							Object.keys(v)
								.sort()
								.map((key) => [key, canonical(v[key])])
						)
					: v;
		const same =
			existing && JSON.stringify(canonical(existing)) === JSON.stringify(canonical(entry));
		const sameOwnedDirect =
			existing &&
			value.mode === 'managed' &&
			JSON.stringify(canonical(existing)) === JSON.stringify(canonical(directEntry));
		if (remove && existing && !same && !sameOwnedDirect)
			throw new Error(
				'The Saturday entry belongs to another installation or has changed. Review it manually.'
			);
		if (!remove && existing && !same && !replace)
			throw new Error(
				'A different Saturday entry exists. Review it before using --replace --confirm.'
			);
		if ((remove && !existing) || (!remove && same)) return { status: 'unchanged', verified: false };
		if (remove) delete config.mcpServers.saturday;
		else {
			config.mcpServers ??= {};
			config.mcpServers.saturday = entry;
		}
		const backup = original === null ? null : `${path}.saturday-${randomUUID()}.bak`;
		if (backup) await fs.writeFile(backup, original, { flag: 'wx', mode: 0o600 });
		// Detect an external editor before publication; recovery copy retains original bytes.
		const latest = existsSync(path) ? await fs.readFile(path, 'utf8') : null;
		if (latest !== original)
			throw new Error(
				'Client configuration changed during preparation. Retry after closing the editor.'
			);
		await atomicJson(path, config);
		return {
			status: remove ? 'removed' : 'prepared',
			path,
			backup,
			verified: false,
			next: 'Reconnect the client and call get_saturday_info; compare installation and dataset identities in Settings.'
		};
	} finally {
		await lock.close();
		await fs.unlink(`${path}.saturday.lock`);
	}
}
