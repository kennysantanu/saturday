import test from 'node:test';
import assert from 'node:assert/strict';
import {
	realpathSync,
	symlinkSync,
	unlinkSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	renameSync,
	rmSync,
	existsSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { storageCompatibility } from '../src/lib/server/compatibility.js';
import {
	assistantConfiguration,
	configureAssistantJson,
	defaultInstallationRoot,
	getInstallation,
	sourceProjectRoot
} from '../src/lib/server/installation.js';
import { readBuildInfo } from '../scripts/build-info.mjs';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'saturday-installation-')));
test.after(() => rmSync(root, { recursive: true, force: true }));
const env = {
	...process.env,
	SATURDAY_PROJECT_ROOT: resolve('.'),
	SATURDAY_DB_PATH: join(root, 'source data ü', 'career.db'),
	SATURDAY_FILES_PATH: join(root, 'source data ü', 'files'),
	SATURDAY_EXTENSION_STATE_PATH: join(root, 'extension data'),
	SATURDAY_EXTENSIONS_PATH: join(root, 'extension code'),
	SATURDAY_INSTALLATION_PATH: ''
};
const setup = () =>
	spawnSync(
		process.execPath,
		['scripts/setup.mjs', '--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
		{ env, encoding: 'utf8' }
	);
test('default roots are explicit for all OS families without filesystem changes', () => {
	assert.equal(sourceProjectRoot(), resolve('.'));
	assert.equal(
		defaultInstallationRoot('darwin', {}, '/Users/example'),
		'/Users/example/Library/Application Support/Saturday'
	);
	assert.equal(
		defaultInstallationRoot('win32', { USERPROFILE: 'C:\\Users\\Example' }),
		'C:\\Users\\Example\\Saturday'
	);
	assert.equal(
		defaultInstallationRoot('linux', { XDG_DATA_HOME: '/custom/data' }, '/home/example'),
		'/custom/data/saturday'
	);
	assert.equal(
		defaultInstallationRoot('linux', { XDG_DATA_HOME: 'relative' }, '/home/example'),
		'/home/example/.local/share/saturday'
	);
});
test('source setup persists identity and shared paths, repeated setup preserves populated stores', () => {
	let result = setup();
	assert.equal(result.status, 0, result.stderr + result.stdout);
	const receipt = JSON.parse(result.stdout),
		descriptor = JSON.parse(readFileSync(receipt.descriptor_path));
	assert.equal(descriptor.database, env.SATURDAY_DB_PATH);
	assert.equal(descriptor.files, env.SATURDAY_FILES_PATH);
	assert.equal(descriptor.extension_state, env.SATURDAY_EXTENSION_STATE_PATH);
	const db = new DatabaseSync(descriptor.database, { readOnly: true });
	try {
		assert.equal(storageCompatibility.database.currentVersion, 1);
		assert.equal(storageCompatibility.manifest.version, 1);
		const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
		assert.deepEqual(pkg.saturday.storage.database, storageCompatibility.database);
		assert.deepEqual(pkg.saturday.storage.manifest, storageCompatibility.manifest);
		assert.deepEqual(
			db
				.prepare('SELECT version,name FROM schema_migrations')
				.all()
				.map((r) => ({ ...r })),
			[{ version: 1, name: 'create_initial_schema' }]
		);
		assert.deepEqual(
			db
				.prepare('SELECT name,is_closed FROM workflow_stages ORDER BY sort_order,id')
				.all()
				.map((r) => [r.name, r.is_closed]),
			[
				['New', 0],
				['Applied', 0],
				['Screening', 0],
				['Interview', 0],
				['Offer', 0],
				['Accepted', 1],
				['Rejected', 1],
				['Dismissed', 1]
			]
		);
		const tables = db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
			)
			.all()
			.map((r) => r.name);
		const emptyTables = [
			'job_networks',
			'job_tag_assignments',
			'job_tags',
			'job_updates',
			'jobs',
			'network_tag_assignments',
			'network_tags',
			'network_updates',
			'networks',
			'recent_job_views',
			'recent_network_views',
			'reminders'
		];
		assert.deepEqual(
			tables,
			[
				...emptyTables,
				'app_metadata',
				'navigation_settings',
				'schema_migrations',
				'workflow_stages'
			].sort()
		);
		for (const table of emptyTables)
			assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0, table);
		const metadata = db.prepare('SELECT * FROM app_metadata').all();
		assert.equal(metadata.length, 1);
		assert.equal(metadata[0].format, 'saturday.database');
		const manifest = JSON.parse(readFileSync(join(descriptor.files, 'manifest.json')));
		assert.equal(manifest.format, 'saturday.files');
		assert.equal(manifest.format_version, 1);
		assert.equal(manifest.dataset_id, metadata[0].dataset_id);
		assert.deepEqual(manifest.documents, []);
		assert.deepEqual(manifest.designations, {});
	} finally {
		db.close();
	}

	const child = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import {createJob} from './src/lib/server/local/jobs.js';
			import {createNetwork} from './src/lib/server/local/people.js';
			import {renameWorkflowStage,reorderWorkflowStage,archiveWorkflowStage,setWorkflowStageClosed,addWorkflowStage} from './src/lib/server/local/workflow.js';
			const job = createJob({job_title:'Keep',company_name:'Example'});
			const person = createNetwork({name:'Keep person'});
			renameWorkflowStage(1,'Inbox');
			reorderWorkflowStage(3,'up');
			archiveWorkflowStage(8);
			setWorkflowStageClosed(5,true);
			addWorkflowStage({name:'Review'});
			console.log(JSON.stringify({job,person}));`
		],
		{ env, encoding: 'utf8' }
	);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(JSON.parse(child.stdout).job.id, 1);
	assert.equal(JSON.parse(child.stdout).person.id, 1);
	const before = readFileSync(descriptor.database),
		manifest = readFileSync(join(descriptor.files, 'manifest.json'));
	result = setup();
	assert.equal(result.status, 0, result.stderr + result.stdout);
	assert.equal(JSON.parse(result.stdout).installation_id, receipt.installation_id);
	assert.deepEqual(readFileSync(descriptor.database), before);
	assert.deepEqual(readFileSync(join(descriptor.files, 'manifest.json')), manifest);
	assert.ok(existsSync(join(descriptor.logs, 'setup.log')));
	assert.ok(existsSync(join(descriptor.extension_state, 'catalog.json')));
	const renamed = descriptor.database + '.saved';
	renameSync(descriptor.database, renamed);
	result = setup();
	assert.equal(result.status, 1);
	assert.match(JSON.parse(result.stdout).error.message, /missing or inaccessible/);
	assert.equal(existsSync(descriptor.database), false);
	renameSync(renamed, descriptor.database);
});
test('descriptor path overrides cannot switch an installation to another workspace', () => {
	const result = setup(),
		path = JSON.parse(result.stdout).descriptor_path;
	const child = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			"import {getInstallation} from './src/lib/server/installation.js';getInstallation();"
		],
		{
			env: { ...env, SATURDAY_INSTALLATION_PATH: path, SATURDAY_DB_PATH: join(root, 'wrong.db') },
			encoding: 'utf8'
		}
	);
	assert.equal(child.status, 1);
	assert.match(child.stderr, /conflicts/);
	assert.equal(existsSync(join(root, 'wrong.db')), false);
});
test('pinned archive builds retain their commit identity without Git', () => {
	const old = process.env.SATURDAY_BUILD_COMMIT;
	try {
		process.env.SATURDAY_BUILD_COMMIT = 'a'.repeat(40);
		assert.equal(readBuildInfo(root).commit, 'a'.repeat(40));
		process.env.SATURDAY_BUILD_COMMIT = 'invalid';
		assert.throws(() => readBuildInfo(root), /full commit SHA/);
	} finally {
		if (old === undefined) delete process.env.SATURDAY_BUILD_COMMIT;
		else process.env.SATURDAY_BUILD_COMMIT = old;
	}
});

test('status rejects an unrelated successful server response', async () => {
	const server = createServer((request, response) => {
		response.setHeader('content-type', 'application/json');
		response.end(
			JSON.stringify({
				app: 'saturday',
				status: 'ready',
				installation_id: 'another-installation',
				build: { id: 'example' }
			})
		);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		const port = server.address().port;
		const { spawn } = await import('node:child_process');
		const result = await new Promise((resolve, reject) => {
			const child = spawn(process.execPath, ['scripts/status.mjs', '--json'], {
				env: { ...env, PORT: String(port) },
				stdio: ['ignore', 'pipe', 'pipe']
			});
			let stdout = '';
			child.stdout.on('data', (data) => (stdout += data));
			child.once('error', reject);
			child.once('close', (status) => resolve({ status, stdout }));
		});
		assert.equal(result.status, 1);
		assert.equal(JSON.parse(result.stdout).error.code, 'NOT_READY');
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test('managed layout is separate from source data and descriptor works without legacy env paths', () => {
	const target = join(root, 'managed ü');
	const clean = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: '',
		SATURDAY_FILES_PATH: '',
		SATURDAY_EXTENSION_STATE_PATH: '',
		SATURDAY_EXTENSIONS_PATH: '',
		SATURDAY_INSTALLATION_PATH: ''
	};
	const result = spawnSync(
		process.execPath,
		[
			'scripts/setup.mjs',
			'--managed',
			'--root',
			target,
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		],
		{ env: clean, encoding: 'utf8' }
	);
	assert.equal(result.status, 0, result.stderr + result.stdout);
	const receipt = JSON.parse(result.stdout),
		descriptor = JSON.parse(readFileSync(receipt.descriptor_path));
	assert.equal(descriptor.database, join(target, 'data', 'saturday.db'));
	assert.equal(descriptor.runtime_owned, false);
	assert.equal(descriptor.code_owned, false);
	const probe = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			"import {getDatabasePath} from './src/lib/server/database.js';import {filePaths} from './src/lib/server/files/store.js';import {extensionPaths} from './src/lib/server/extensions.js';console.log(JSON.stringify({database:getDatabasePath(),files:filePaths().root,extensions:extensionPaths().state}));"
		],
		{ env: { ...clean, SATURDAY_INSTALLATION_PATH: receipt.descriptor_path }, encoding: 'utf8' }
	);
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(JSON.parse(probe.stdout), {
		database: descriptor.database,
		files: descriptor.files,
		extensions: descriptor.extension_state
	});
});

test('platform launchers preserve literal paths and use one-shot login startup', async () => {
	const { launcherArtifacts } = await import('../src/lib/server/installation.js');
	const value = {
		installation_id: '12345678-1234-1234-1234-123456789012',
		code_root: '/tmp/code with ü $cash',
		node_path: '/tmp/private runtime/bin/node',
		descriptor_path: "/tmp/user's data/installation.json",
		logs: '/tmp/logs'
	};
	const mac = launcherArtifacts(value, { platform: 'darwin', home: '/tmp/home', env: {} });
	assert.match(mac.shell, /user'\\''s data/);
	assert.match(mac.loginContent, /<key>KeepAlive<\/key><false\/>/);
	assert.match(mac.loginContent, /<key>AbandonProcessGroup<\/key><true\/>/);
	assert.ok(mac.loginContent.includes('--background'));
	assert.ok(!mac.loginContent.includes('<string>open</string>'));
	const linux = launcherArtifacts(value, {
		platform: 'linux',
		home: '/tmp/home',
		env: { XDG_CONFIG_HOME: '/tmp/config' },
		desktop: '/tmp/redirected desktop'
	});
	assert.match(linux.desktop, /redirected desktop/);
	assert.match(linux.login, /^\/tmp\/config\/autostart/);
	assert.ok(linux.desktopContent.includes('\\\\$cash'));
	const win = launcherArtifacts(
		{
			...value,
			code_root: 'C:\\Users\\Example\\Saturday\\app',
			node_path: 'C:\\runtime\\node.exe',
			descriptor_path: 'C:\\user data\\installation.json',
			logs: 'C:\\logs'
		},
		{ platform: 'win32', home: 'C:\\Users\\Example', env: {} }
	);
	assert.equal(win.args('open')[0], 'C:\\Users\\Example\\Saturday\\app\\scripts\\start.mjs');
	assert.equal(win.login, 'Saturday.lnk');
	assert.deepEqual(win.desktopNames, ['Saturday.lnk', 'Saturday (2).lnk', 'Saturday 12345678.lnk']);
	assert.deepEqual(win.legacyDesktopNames, ['Open Saturday 12345678.lnk']);
	assert.deepEqual(win.loginNames, ['Saturday.lnk', 'Saturday 12345678.lnk']);
	assert.equal(win.icon, 'C:\\Users\\Example\\Saturday\\app\\static\\icons\\saturday.ico');
	assert.equal(win.description, 'Saturday Career Dashboard');
	assert.equal(mac.desktopNames[0], 'Saturday.app');
	assert.match(mac.icon, /static\/icons\/saturday\.icns$/);
	assert.equal(linux.desktopNames[0], 'Saturday.desktop');
	assert.match(linux.desktopContent, /\nName=Saturday\nComment=Saturday Career Dashboard\n/);
	assert.match(linux.desktopContent, /\nIcon=.*static\/icons\/saturday\.png\n/);
	// The Linux login registration is named Saturday too; what earlier versions wrote is still
	// recognized as ours so existing registrations migrate on the next update.
	assert.match(linux.loginContent, /\nName=Saturday\nComment=Saturday Career Dashboard\n/);
	assert.match(linux.loginContent, /\nIcon=.*static\/icons\/saturday\.png\n/);
	assert.equal(
		linux.legacyLoginContent,
		`[Desktop Entry]\n# ${linux.marker}\nType=Application\nName=Open Saturday\nComment=Open your local career dashboard\nExec="/tmp/private runtime/bin/node" "/tmp/code with ü \\\\$cash/scripts/start.mjs" "--background" "--installation" "/tmp/user's data/installation.json"\nTerminal=false\nCategories=Office;\n`
	);
	assert.notEqual(linux.loginContent, linux.legacyLoginContent);
	assert.equal(mac.legacyLoginContent, mac.loginContent);
});

test('GitHub snapshots are verified against exact Git blobs before setup', async () => {
	const { verifySource } = await import('../scripts/install.mjs');
	const { createHash } = await import('node:crypto');
	const path = join(root, 'verified-source');
	const { mkdir, writeFile } = await import('node:fs/promises');
	await mkdir(path);
	await writeFile(join(path, 'README.md'), 'source');
	const tree = {
		tree: [
			{
				path: 'README.md',
				type: 'blob',
				mode: '100644',
				sha: createHash('sha1').update('blob 6\0source').digest('hex')
			}
		]
	};
	await verifySource(path, tree);
	await writeFile(join(path, 'README.md'), 'changed');
	await assert.rejects(verifySource(path, tree), /integrity/);
	await assert.rejects(verifySource(path, { ...tree, truncated: true }), /Incomplete/);
});

test('interrupted first-install publication recovers its descriptor without resetting stores', async () => {
	const { recoverPublication } = await import('../scripts/install.mjs');
	const { mkdir, cp, writeFile } = await import('node:fs/promises');
	const { sourceInstallation } = await import('../src/lib/server/installation.js');
	const base = join(root, 'publication'),
		stage = join(base, 'install-stage-fixture'),
		candidate = join(stage, 'app'),
		app = join(base, 'app');
	await mkdir(join(candidate, 'src/lib/server'), { recursive: true });
	await cp('src/lib/server/installation.js', join(candidate, 'src/lib/server/installation.js'));
	await writeFile(join(candidate, 'package.json'), '{"type":"module"}');
	const config = {
		...sourceInstallation(),
		mode: 'managed',
		installation_id: '12345678-1234-1234-1234-123456789012',
		code_root: app,
		data_root: join(base, 'data'),
		database: join(base, 'data', 'saturday.db'),
		files: join(base, 'data', 'files'),
		files_state: join(base, 'data', 'files.state'),
		database_backups: join(base, 'data', 'backups', 'database'),
		database_restore: join(base, 'data', 'saturday.db.restore'),
		file_backups: join(base, 'data', 'backups', 'files'),
		extension_state: join(base, 'data', 'extensions'),
		extension_code: join(base, 'extensions'),
		extension_backups: join(base, 'data', 'extensions.backups'),
		logs: join(base, 'logs'),
		pdf_cache: join(base, 'runtime', 'chrome')
	};
	await writeFile(
		join(base, 'install-publication.json'),
		JSON.stringify({ format: 'saturday.install-publication', version: 1, app, candidate, config })
	);
	await recoverPublication(base);
	assert.ok(existsSync(join(base, 'installation.json')));
	assert.ok(!existsSync(stage));
	const descriptor = readFileSync(join(base, 'installation.json'));
	await recoverPublication(base);
	assert.deepEqual(readFileSync(join(base, 'installation.json')), descriptor);
});

test('assistant config uses explicit workspace paths and preserves client settings with confirmed merge/removal', async () => {
	const value = {
		installation_id: 'test',
		code_root: join(root, 'code ü'),
		node_path: process.execPath,
		database: join(root, 'db'),
		files: join(root, 'files'),
		extension_state: join(root, 'state'),
		extension_code: join(root, 'extensions'),
		descriptor_path: join(root, 'installation.json')
	};
	const config = assistantConfiguration(value);
	assert.equal(
		JSON.parse(config.json).mcpServers.saturday.env.SATURDAY_INSTALLATION_PATH,
		value.descriptor_path
	);
	assert.ok(config.toml.includes(JSON.stringify(value.database)));
	assert.ok(!Object.hasOwn(config.entry.env, 'PATH'));
	const path = join(root, 'client.json');
	const original = '{"theme":"dark","mcpServers":{"other":{"command":"preserve"}}}';
	writeFileSync(path, original);
	await assert.rejects(configureAssistantJson(path, { value }), /confirm/);
	const prepared = await configureAssistantJson(path, { confirm: true, value });
	assert.equal(prepared.verified, false);
	assert.equal(readFileSync(prepared.backup, 'utf8'), original);
	assert.equal(JSON.parse(readFileSync(path)).mcpServers.other.command, 'preserve');
	assert.equal((await configureAssistantJson(path, { confirm: true, value })).status, 'unchanged');
	const modified = JSON.parse(readFileSync(path));
	modified.mcpServers.saturday.env.EXTRA = 'keep';
	writeFileSync(path, JSON.stringify(modified));
	await assert.rejects(configureAssistantJson(path, { confirm: true, value }), /different/);
	await assert.rejects(
		configureAssistantJson(path, { remove: true, confirm: true, value }),
		/changed/
	);
	await configureAssistantJson(path, { replace: true, confirm: true, value });
	await configureAssistantJson(path, { remove: true, confirm: true, value });
	assert.deepEqual(JSON.parse(readFileSync(path)), JSON.parse(original));
	writeFileSync(path, '{bad json');
	await assert.rejects(configureAssistantJson(path, { confirm: true, value }));
	assert.equal(readFileSync(path, 'utf8'), '{bad json');
	const linked = join(root, 'linked-client.json');
	symlinkSync(path, linked);
	await assert.rejects(configureAssistantJson(linked, { confirm: true, value }), /Linked/);
	unlinkSync(linked);
	writeFileSync(`${path}.saturday.lock`, 'occupied');
	await assert.rejects(configureAssistantJson(path, { confirm: true, value }), /EEXIST/);
	unlinkSync(`${path}.saturday.lock`);
	assert.equal(readFileSync(path, 'utf8'), '{bad json');
});

test('assistant CLI prepares both formats without modifying client files or data', () => {
	const config = spawnSync(
		process.execPath,
		['scripts/assistant.mjs', 'config', '--format', 'json'],
		{ env, encoding: 'utf8' }
	);
	assert.equal(config.status, 0, config.stderr);
	assert.equal(
		JSON.parse(config.stdout).mcpServers.saturday.env.SATURDAY_DB_PATH,
		env.SATURDAY_DB_PATH
	);
	const toml = spawnSync(
		process.execPath,
		['scripts/assistant.mjs', 'config', '--format', 'toml'],
		{ env, encoding: 'utf8' }
	);
	assert.equal(toml.status, 0, toml.stderr);
	assert.match(toml.stdout, /\[mcp_servers\.saturday\.env\]/);
	const refused = spawnSync(
		process.execPath,
		['scripts/assistant.mjs', 'connect', '--config', join(root, 'not-authorized.json')],
		{ env, encoding: 'utf8' }
	);
	assert.equal(refused.status, 1);
	assert.equal(existsSync(join(root, 'not-authorized.json')), false);
});

test('managed launcher ownership: live vs staging/source setup, idempotence, one-shot upgrade, interrupted recovery, foreign/linked conflict, and pinned private vs external runtime', async () => {
	const {
		prepareManagedMcpLauncher,
		managedMcpEntrySource,
		legacyOneShotMcpEntrySource,
		managedMcpEntryPath,
		verifyManagedMcpEntryOwnership
	} = await import('../src/lib/server/installation.js');
	const { mkdirSync, statSync } = await import('node:fs');

	// 1. Source setup does NOT install mcp-entry.mjs.
	assert.equal(existsSync(join(root, 'source data ü', 'mcp-entry.mjs')), false);

	// 2. Candidate staging (SATURDAY_SETUP_STAGING=1) skips installing mcp-entry.mjs.
	const stagedTarget = join(root, 'staged managed ü');
	const cleanBase = {
		...process.env,
		SATURDAY_PROJECT_ROOT: resolve('.'),
		SATURDAY_DB_PATH: '',
		SATURDAY_FILES_PATH: '',
		SATURDAY_EXTENSION_STATE_PATH: '',
		SATURDAY_EXTENSIONS_PATH: '',
		SATURDAY_INSTALLATION_PATH: ''
	};
	const stagedRes = spawnSync(
		process.execPath,
		[
			'scripts/setup.mjs',
			'--managed',
			'--root',
			stagedTarget,
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		],
		{ env: { ...cleanBase, SATURDAY_SETUP_STAGING: '1' }, encoding: 'utf8' }
	);
	assert.equal(stagedRes.status, 0, stagedRes.stderr + stagedRes.stdout);
	assert.equal(existsSync(join(stagedTarget, 'mcp-entry.mjs')), false);

	// 3. Live managed setup installs mcp-entry.mjs with Unicode + spaces, records mcp_launcher, and preserves bytes on repeat.
	const liveTarget = join(root, 'live launcher ü');
	const liveRes = spawnSync(
		process.execPath,
		[
			'scripts/setup.mjs',
			'--managed',
			'--root',
			liveTarget,
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		],
		{ env: cleanBase, encoding: 'utf8' }
	);
	assert.equal(liveRes.status, 0, liveRes.stderr + liveRes.stdout);
	const descPath = JSON.parse(liveRes.stdout).descriptor_path;
	const desc1 = JSON.parse(readFileSync(descPath, 'utf8'));
	const entryPath = managedMcpEntryPath({ ...desc1, descriptor_path: descPath });
	assert.equal(existsSync(entryPath), true);
	assert.equal(desc1.mcp_launcher.contract_version, 1);
	assert.equal(desc1.mcp_launcher.node_path, process.execPath);
	assert.match(desc1.mcp_launcher.entry_sha256, /^[a-f0-9]{64}$/);
	const statBefore = statSync(entryPath);

	// Repeated setup preserves exact matching bytes (same inode and mtime).
	const repeat = await prepareManagedMcpLauncher({ ...desc1, descriptor_path: descPath });
	assert.equal(repeat.changed, false);
	const statAfter = statSync(entryPath);
	assert.equal(statAfter.ino, statBefore.ino);
	assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);

	// 4. Interrupted entry + descriptor publication recovers when exact expected template is on disk without mcp_launcher.
	const descWithoutMeta = { ...desc1, descriptor_path: descPath };
	delete descWithoutMeta.mcp_launcher;
	const recovered = await prepareManagedMcpLauncher(descWithoutMeta);
	assert.equal(recovered.changed, false);
	assert.equal(recovered.metadata.entry_sha256, desc1.mcp_launcher.entry_sha256);

	// 5. Recognizes and upgrades the exact earlier one-shot managed entry in place.
	writeFileSync(entryPath, legacyOneShotMcpEntrySource(desc1.installation_id), { mode: 0o700 });
	const upgraded = await prepareManagedMcpLauncher(descWithoutMeta);
	assert.equal(upgraded.changed, true);
	assert.equal(readFileSync(entryPath, 'utf8'), managedMcpEntrySource(desc1.installation_id));

	// 6. Foreign/edited file and symlink are preserved and rejected with MCP_LAUNCHER_CONFLICT.
	writeFileSync(entryPath, '// user edited launcher\n');
	await assert.rejects(prepareManagedMcpLauncher({ ...desc1, descriptor_path: descPath }), {
		code: 'MCP_LAUNCHER_CONFLICT'
	});
	assert.equal(readFileSync(entryPath, 'utf8'), '// user edited launcher\n');
	unlinkSync(entryPath);
	const outsideFile = join(root, 'outside-target.mjs');
	writeFileSync(outsideFile, '// outside\n');
	symlinkSync(outsideFile, entryPath);
	await assert.rejects(prepareManagedMcpLauncher({ ...desc1, descriptor_path: descPath }), {
		code: 'MCP_LAUNCHER_CONFLICT'
	});
	assert.throws(() => verifyManagedMcpEntryOwnership({ ...desc1, descriptor_path: descPath }), {
		code: 'MCP_LAUNCHER_CONFLICT'
	});
	unlinkSync(entryPath);

	// 7. Pinned private runtime ownership & retention vs newer descriptor node_path.
	const osTag = process.platform === 'win32' ? 'win' : process.platform;
	const rt1Root = join(liveTarget, 'runtime', `node-v24.0.0-${osTag}-${process.arch}`);
	const rt2Root = join(liveTarget, 'runtime', `node-v24.1.0-${osTag}-${process.arch}`);
	const rt1Node = join(rt1Root, process.platform === 'win32' ? 'node.exe' : 'bin/node');
	const rt2Node = join(rt2Root, process.platform === 'win32' ? 'node.exe' : 'bin/node');
	mkdirSync(join(rt1Root, 'bin'), { recursive: true });
	mkdirSync(join(rt2Root, 'bin'), { recursive: true });
	writeFileSync(rt1Node, '#!/bin/sh\n', { mode: 0o700 });
	writeFileSync(rt2Node, '#!/bin/sh\n', { mode: 0o700 });
	const privateConfig = {
		...desc1,
		descriptor_path: descPath,
		runtime_owned: true,
		runtime_root: rt2Root,
		node_path: rt2Node,
		runtime_history: [{ root: rt1Root, node_path: rt1Node, owned: true }],
		mcp_launcher: {
			contract_version: 1,
			node_path: rt1Node,
			entry_sha256: desc1.mcp_launcher.entry_sha256
		}
	};
	const preparedPrivate = await prepareManagedMcpLauncher(privateConfig);
	assert.equal(preparedPrivate.metadata.node_path, rt1Node, 'keeps initially pinned private Node');
	const cfgOut = assistantConfiguration(privateConfig);
	assert.equal(cfgOut.entry.command, rt1Node, 'assistantConfiguration emits pinned Node');
	assert.deepEqual(cfgOut.entry.args, [entryPath]);
	assert.equal(cfgOut.entry.env, undefined);
	assert.ok(!cfgOut.toml.includes('[mcp_servers.saturday.env]'));

	// 8. Tampered external pin on a private-only install (no external runtime_history) is rejected.
	const tamperedPrivate = {
		...privateConfig,
		runtime_history: [],
		mcp_launcher: {
			contract_version: 1,
			node_path: process.execPath,
			entry_sha256: desc1.mcp_launcher.entry_sha256
		}
	};
	await assert.rejects(
		prepareManagedMcpLauncher(tamperedPrivate),
		/does not match this installation’s owned runtime set/i
	);

	// 9. External-to-private runtime transition through real live scripts/setup.mjs accepts
	// the still-valid external pin recorded in runtime_history.
	const extToPrivTarget = join(root, 'ext-to-private');
	const extInitRes = spawnSync(
		process.execPath,
		[
			'scripts/setup.mjs',
			'--managed',
			'--root',
			extToPrivTarget,
			'--skip-dependencies',
			'--skip-build',
			'--skip-pdf',
			'--json'
		],
		{ env: cleanBase, encoding: 'utf8' }
	);
	assert.equal(extInitRes.status, 0, extInitRes.stderr + extInitRes.stdout);
	const extDescPath = JSON.parse(extInitRes.stdout).descriptor_path;
	const extDesc = JSON.parse(readFileSync(extDescPath, 'utf8'));
	assert.equal(extDesc.runtime_owned, false);
	assert.equal(extDesc.mcp_launcher.node_path, process.execPath);

	const privRtRoot = join(extToPrivTarget, 'runtime', `node-v24.2.0-${osTag}-${process.arch}`);
	const privRtNode = join(privRtRoot, process.platform === 'win32' ? 'node.exe' : 'bin/node');
	mkdirSync(dirname(privRtNode), { recursive: true });
	writeFileSync(privRtNode, '#!/bin/sh\n', { mode: 0o700 });
	const transitionedDesc = {
		...extDesc,
		runtime_owned: true,
		runtime_root: privRtRoot,
		node_path: privRtNode,
		runtime_history: [{ root: extDesc.runtime_root, node_path: extDesc.node_path, owned: false }]
	};
	writeFileSync(extDescPath, JSON.stringify(transitionedDesc, null, 2));
	const liveTransitionRes = spawnSync(
		process.execPath,
		['scripts/setup.mjs', '--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
		{ env: { ...cleanBase, SATURDAY_INSTALLATION_PATH: extDescPath }, encoding: 'utf8' }
	);
	assert.equal(liveTransitionRes.status, 0, liveTransitionRes.stderr + liveTransitionRes.stdout);
	const afterTransitionDesc = JSON.parse(readFileSync(extDescPath, 'utf8'));
	assert.equal(afterTransitionDesc.runtime_owned, true);
	assert.equal(afterTransitionDesc.node_path, privRtNode);
	assert.equal(
		afterTransitionDesc.mcp_launcher.node_path,
		process.execPath,
		'external-to-private live setup preserves still-valid external pin'
	);
	assert.equal(
		assistantConfiguration({ ...afterTransitionDesc, descriptor_path: extDescPath }).entry.command,
		process.execPath
	);

	// 10. Missing external Node recovery:
	// (a) Dead external pin with valid current private Node -> assistantConfiguration emits live Node,
	// and live setup re-pins mcp_launcher.node_path and reports configuration_changed: true.
	const missingExternalNode = join(root, 'removed-external-node', 'bin', 'node');
	const missingPinDesc = {
		...afterTransitionDesc,
		runtime_history: [
			{ root: join(root, 'removed-external-node'), node_path: missingExternalNode, owned: false }
		],
		mcp_launcher: {
			...afterTransitionDesc.mcp_launcher,
			node_path: missingExternalNode
		}
	};
	writeFileSync(extDescPath, JSON.stringify(missingPinDesc, null, 2));
	assert.equal(
		assistantConfiguration({ ...missingPinDesc, descriptor_path: extDescPath }).entry.command,
		privRtNode,
		'assistantConfiguration falls back to validated current Node when external pin is missing'
	);
	const repinPrivateRes = spawnSync(
		process.execPath,
		['scripts/setup.mjs', '--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
		{ env: { ...cleanBase, SATURDAY_INSTALLATION_PATH: extDescPath }, encoding: 'utf8' }
	);
	assert.equal(repinPrivateRes.status, 0, repinPrivateRes.stderr + repinPrivateRes.stdout);
	const repinPrivateJson = JSON.parse(repinPrivateRes.stdout);
	assert.equal(repinPrivateJson.configuration_changed, true);
	assert.equal(repinPrivateJson.steps.mcp_launcher.repinned, true);
	const afterRepinPrivate = JSON.parse(readFileSync(extDescPath, 'utf8'));
	assert.equal(afterRepinPrivate.mcp_launcher.node_path, privRtNode);

	// (b) External install where both node_path and mcp_launcher.node_path disappeared ->
	// rerunning live setup with a valid Node recovers both and records old path in runtime_history.
	const missingBothDesc = {
		...extDesc,
		runtime_owned: false,
		runtime_root: join(root, 'removed-external-node'),
		node_path: missingExternalNode,
		runtime_history: [],
		mcp_launcher: {
			...extDesc.mcp_launcher,
			node_path: missingExternalNode
		}
	};
	writeFileSync(extDescPath, JSON.stringify(missingBothDesc, null, 2));
	const recoverExtRes = spawnSync(
		process.execPath,
		['scripts/setup.mjs', '--skip-dependencies', '--skip-build', '--skip-pdf', '--json'],
		{ env: { ...cleanBase, SATURDAY_INSTALLATION_PATH: extDescPath }, encoding: 'utf8' }
	);
	assert.equal(recoverExtRes.status, 0, recoverExtRes.stderr + recoverExtRes.stdout);
	const recoverExtJson = JSON.parse(recoverExtRes.stdout);
	assert.equal(recoverExtJson.configuration_changed, true);
	const afterRecoverExt = JSON.parse(readFileSync(extDescPath, 'utf8'));
	assert.equal(afterRecoverExt.node_path, process.execPath);
	assert.equal(afterRecoverExt.mcp_launcher.node_path, process.execPath);
	assert.ok(
		afterRecoverExt.runtime_history.some(
			(r) => r.node_path === missingExternalNode && r.owned === false
		),
		'records removed external Node in runtime_history for client config cleanup'
	);
	assert.equal(
		assistantConfiguration({ ...afterRecoverExt, descriptor_path: extDescPath }).entry.command,
		process.execPath
	);
});
