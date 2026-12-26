// Resumable source setup; bootstrap wrappers call this same engine.
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import {
	sourceInstallation,
	defaultInstallationRoot,
	getInstallation,
	descriptorPath,
	validateInstallation,
	installationEnvironment,
	assertInstallationStorage,
	atomicJson,
	acquireDirectoryLock,
	ensureRecordedDirectories,
	checkRecordedDirectories,
	prepareManagedMcpLauncher,
	resolveNpmCli
} from '../src/lib/server/installation.js';
import { initializeAccessSettings } from '../src/lib/server/access-settings.js';
import { startProcessIdentityListener } from '../src/lib/server/process-leases.js';
import { storageCompatibility } from '../src/lib/server/compatibility.js';
import { readBuildInfo } from './build-info.mjs';
import { removeIncompleteChrome } from './pdf-cache.mjs';
let json = process.argv.includes('--json'),
	config,
	path,
	release,
	liveSetupIdentity,
	liveSetupIdentityPath = process.env.SATURDAY_LIVE_SETUP_IDENTITY_PATH
		? resolve(process.env.SATURDAY_LIVE_SETUP_IDENTITY_PATH)
		: null,
	log = '';
const say = (value) => {
	process.stderr.write(value + '\n');
	log = (log + value + '\n').slice(-1024 * 1024);
};
try {
	const { values } = parseArgs({
		options: {
			json: { type: 'boolean' },
			managed: { type: 'boolean' },
			root: { type: 'string' },
			'skip-dependencies': { type: 'boolean' },
			'skip-build': { type: 'boolean' },
			'skip-pdf': { type: 'boolean' }
		}
	});
	if (values.root && !values.managed)
		throw new Error(
			'--root is only for a new managed installation. Existing source data is not relocated.'
		);
	const source = sourceInstallation();
	path = process.env.SATURDAY_INSTALLATION_PATH
		? resolve(process.env.SATURDAY_INSTALLATION_PATH)
		: values.managed
			? join(values.root ? resolve(values.root) : defaultInstallationRoot(), 'installation.json')
			: descriptorPath() || join(source.data_root, 'installation.json');
	if (process.env.SATURDAY_INSTALLATION_PATH && !existsSync(path))
		throw new Error(
			'The configured installation descriptor is missing. Restore or repair it; existing data has not been changed.'
		);
	await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
	release = await acquireDirectoryLock(`${path}.lock`, { attempts: 0 });
	if (!release) throw new Error('Another setup is running for this installation.');
	if (liveSetupIdentityPath && process.env.SATURDAY_SETUP_STAGING !== '1') {
		liveSetupIdentity = await startProcessIdentityListener();
		await atomicJson(liveSetupIdentityPath, {
			pid: liveSetupIdentity.pid,
			instance_id: liveSetupIdentity.instance_id,
			identity_port: liveSetupIdentity.identity_port,
			secret: liveSetupIdentity.secret,
			operation_id: process.env.SATURDAY_LIVE_SETUP_OPERATION_ID || null,
			started_at: new Date().toISOString()
		});
	}
	if (existsSync(path)) {
		process.env.SATURDAY_INSTALLATION_PATH = path;
		config = getInstallation();
		if (values.managed && config.mode !== 'managed')
			throw new Error('An existing source installation will not be relocated by setup.');
		if (
			config.mode === 'managed' &&
			process.env.SATURDAY_SETUP_STAGING !== '1' &&
			config.runtime_owned !== true &&
			!existsSync(config.node_path) &&
			existsSync(source.node_path)
		) {
			const priorHistory = Array.isArray(config.runtime_history) ? config.runtime_history : [];
			const alreadyRecorded = priorHistory.some(
				(entry) => entry && entry.node_path === config.node_path && entry.owned === false
			);
			config.runtime_history = alreadyRecorded
				? priorHistory
				: [
						...priorHistory,
						{ root: config.runtime_root, node_path: config.node_path, owned: false }
					];
			config.node_path = source.node_path;
			config.runtime_root = source.runtime_root;
			await atomicJson(path, config);
		}
	} else {
		if (
			values.managed &&
			process.env.SATURDAY_SETUP_STAGING !== '1' &&
			existsSync(join(dirname(path), 'data'))
		)
			throw new Error(
				'Managed storage exists without its installation descriptor. Recover the descriptor before setup; no replacement workspace was created.'
			);
		config = { ...source, installation_id: randomUUID(), build: readBuildInfo(source.code_root) };
		if (values.managed) {
			const root = dirname(path),
				data = join(root, 'data');
			config = {
				...config,
				mode: 'managed',
				data_root: data,
				database: join(data, 'saturday.db'),
				files: join(data, 'files'),
				files_state: join(data, 'files.state'),
				database_backups: join(data, 'backups', 'database'),
				database_restore: join(data, 'saturday.db.restore'),
				file_backups: join(data, 'backups', 'files'),
				extension_state: join(data, 'extensions'),
				extension_code: join(root, 'extensions'),
				extension_backups: join(data, 'extensions.backups'),
				runtime_root: source.runtime_root,
				logs: join(root, 'logs')
			};
		}
		config.initialized = {
			database: existsSync(config.database),
			files: existsSync(join(config.files, 'manifest.json')),
			extensions: existsSync(join(config.extension_state, 'catalog.json'))
		};
		validateInstallation(config);
		await atomicJson(path, config);
		process.env.SATURDAY_INSTALLATION_PATH = path;
	}
	Object.assign(process.env, installationEnvironment({ ...config, descriptor_path: path }));
	assertInstallationStorage();
	await ensureRecordedDirectories(config);
	const persist = () => atomicJson(path, config);
	const command = (args) =>
		new Promise((res, rej) => {
			const child = spawn(config.node_path, args, {
				cwd: config.code_root,
				env: {
					...installationEnvironment({ ...config, descriptor_path: path }),
					...(args[1] === 'ci' ? { PUPPETEER_SKIP_DOWNLOAD: 'true' } : {})
				},
				stdio: ['ignore', 'pipe', 'pipe']
			});
			for (const stream of [child.stdout, child.stderr])
				stream.on('data', (data) => say(String(data).trimEnd()));
			child.on('error', rej);
			child.on('close', (code) =>
				code === 0
					? res()
					: rej(
							new Error(
								`Setup command failed (exit ${code}). See ${join(config.logs, 'setup.log')}.`
							)
						)
			);
		});
	let npm = null;
	let npmError = null;
	try {
		npm = resolveNpmCli(config);
	} catch (e) {
		if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
			npm = process.env.npm_execpath;
		} else {
			npmError = e;
		}
	}
	if (!npm && (!values['skip-dependencies'] || !values['skip-build'] || !values['skip-pdf']))
		throw (
			npmError ||
			new Error(
				'This Node runtime has no matching npm. Use the supported Node distribution or retry with a complete runtime.'
			)
		);
	async function step(name, skip, work, optional = false) {
		if (skip) {
			config.setup[name] ??= { status: 'skipped' };
			await persist();
			return;
		}
		config.setup[name] = { status: 'running' };
		await persist();
		say(`Preparing ${name}…`);
		try {
			await work();
			config.setup[name] = { status: 'complete', completed_at: new Date().toISOString() };
			await persist();
		} catch (e) {
			config.setup[name] = { status: 'failed', message: e.message };
			await persist();
			if (!optional) throw e;
			say('PDF export is unavailable; setup will continue. Retry with npm run setup:pdf.');
		}
	}
	await initializeAccessSettings({
		installation: { ...config, descriptor_path: path },
		locked: true
	});
	config.initialized.access = true;
	await step('dependencies', values['skip-dependencies'], () => command([npm, 'ci']));
	const { withFileLock, validateWholeStore } = await import('../src/lib/server/files/store.js');
	const { migrateDatabase } = await import('../src/lib/server/database.js');
	const { extensionCatalog, withExtensionLock, extensionPaths } =
		await import('../src/lib/server/extensions.js');
	await step(
		'pdf',
		values['skip-pdf'],
		async () => {
			// An interrupted download leaves an empty version folder that Puppeteer refuses to reuse.
			// During staging the descriptor has no pdf_cache yet, so fall back to the cache Puppeteer
			// itself was pointed at through the environment.
			// Only touch a cache we can attribute to this installation. Puppeteer may also read a
			// configured cache directory we cannot see, so guessing would clean an unrelated one.
			const cache = config.pdf_cache || process.env.PUPPETEER_CACHE_DIR;
			const quarantined = await removeIncompleteChrome(cache);
			for (const dir of quarantined)
				say(`Moved incomplete Chrome download aside: ${dir} (delete it when convenient)`);
			try {
				await command([npm, 'run', 'setup:pdf']);
			} catch (e) {
				throw new Error(
					`Chrome could not be downloaded. Check network access and permissions for the PDF cache, then retry. ${e.message}`
				);
			}
			const { default: puppeteer } = await import('puppeteer');
			const browser = await puppeteer.launch({ headless: true });
			try {
				const page = await browser.newPage();
				await page.setContent('<p>Saturday setup check</p>');
				await page.pdf();
			} finally {
				await browser.close();
			}
		},
		true
	);
	await step('build', values['skip-build'], async () => {
		await command([npm, 'run', 'build']);
		config.build = readBuildInfo(config.code_root);
	});
	await step('database', false, async () => {
		migrateDatabase();
		config.initialized.database = true;
		await persist();
	});
	await step('files', false, async () => {
		await withFileLock(validateWholeStore);
		config.initialized.files = true;
		await persist();
	});
	await step('extensions', false, async () => {
		await withExtensionLock(async () => {
			const catalog = await extensionCatalog();
			if (!existsSync(extensionPaths().catalog))
				await atomicJson(extensionPaths().catalog, catalog);
		});
		config.initialized.extensions = true;
		await persist();
	});
	const inconsistent = checkRecordedDirectories(config);
	if (inconsistent.length)
		throw new Error(`Installation paths are inconsistent: ${inconsistent.join('; ')}.`);
	let launcherConflictWarning = null;
	let launcherRepinned = false;
	if (config.mode === 'managed' && process.env.SATURDAY_SETUP_STAGING !== '1') {
		try {
			const prepared = await prepareManagedMcpLauncher({ ...config, descriptor_path: path });
			if (prepared?.metadata) {
				config.mcp_launcher = prepared.metadata;
				config.setup.mcp_launcher = {
					status: 'complete',
					completed_at: new Date().toISOString(),
					...(prepared.repinned
						? { repinned: true, previous_node_path: prepared.previous_node_path }
						: {})
				};
				if (prepared.repinned) {
					launcherRepinned = true;
					say(
						`Pinned MCP launcher Node changed from ${prepared.previous_node_path} to ${prepared.metadata.node_path}. Refresh your assistant configuration (--replace --confirm for JSON clients, or copy fresh config from Settings).`
					);
				}
			}
		} catch (launcherError) {
			if (
				launcherError?.code === 'MCP_LAUNCHER_CONFLICT' &&
				process.env.SATURDAY_ALLOW_LAUNCHER_CONFLICT === '1'
			) {
				launcherConflictWarning = launcherError.message;
				config.setup.mcp_launcher = { status: 'conflict', message: launcherError.message };
				say(`Warning: ${launcherError.message}`);
			} else {
				throw launcherError;
			}
		}
	}
	config.requirements = {
		node: JSON.parse(await fs.readFile(join(config.code_root, 'package.json'), 'utf8')).engines
			.node,
		storage: storageCompatibility
	};
	await persist();
	const result = {
		ok: true,
		installation_id: config.installation_id,
		descriptor_path: path,
		data_path: config.data_root,
		logs_path: config.logs,
		build: config.build,
		steps: config.setup,
		...(launcherConflictWarning ? { warning: launcherConflictWarning } : {}),
		...(launcherRepinned ? { configuration_changed: true } : {}),
		app_ready: existsSync(join(config.code_root, 'build', 'index.js')),
		mcp_ready: existsSync(join(config.code_root, 'build', 'mcp', 'index.js'))
	};
	if (json) console.log(JSON.stringify(result));
	else {
		say('Saturday workspace is ready.');
		say(`Data: ${config.data_root}`);
		say('Open the UI with npm run open; reconnect your assistant if its configuration changed.');
	}
} catch (e) {
	if (json)
		console.log(
			JSON.stringify({
				ok: false,
				error: { code: 'SETUP_FAILED', message: e.message },
				descriptor_path: path
			})
		);
	else say(`Setup failed: ${e.message}`);
	process.exitCode = 1;
} finally {
	try {
		if (config && existsSync(config.logs))
			await fs.writeFile(join(config.logs, 'setup.log'), log, { mode: 0o600 });
	} catch {
		process.stderr.write('Setup log could not be written. Check disk space and permissions.\n');
	} finally {
		if (liveSetupIdentity) {
			await liveSetupIdentity.close();
		}
		if (liveSetupIdentityPath) {
			await fs.rm(liveSetupIdentityPath, { force: true }).catch(() => {});
		}
		await release?.();
	}
}
