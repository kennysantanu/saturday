import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectExtension } from '../src/lib/server/extensions.js';

const checkout = resolve('.');
const sample = resolve('examples/extensions/interview-practice');

test(
	'update work directory build resolves host imports from an extension outside app',
	{ timeout: 180000 },
	async () => {
		const page = await fs.readFile(join(sample, 'page.svelte'), 'utf8');
		const server = await fs.readFile(join(sample, 'server.js'), 'utf8');
		assert.match(page, /@lucide\/svelte\/icons\/plus/);
		assert.match(server, /from 'zod'/);
		const scratch = await fs.mkdtemp(join(tmpdir(), 'saturday-extension-host-'));
		const work = join(scratch, 'work-op');
		const app = join(work, 'app');
		const workspace = join(work, 'workspace');
		const extensionCode = join(workspace, 'extensions');
		const extensionState = join(workspace, 'data', 'extensions');
		const extensionDir = join(extensionCode, 'interview-practice');
		try {
			await fs.mkdir(work);
			await fs.cp(checkout, app, {
				recursive: true,
				filter: (path) => {
					const name = path.slice(checkout.length + 1).split('/')[0];
					return !['node_modules', '.git', 'data', 'build', '.svelte-kit', 'extensions'].includes(
						name
					);
				}
			});
			await fs.symlink(join(checkout, 'node_modules'), join(app, 'node_modules'), 'dir');
			await fs.cp(sample, extensionDir, { recursive: true });
			const info = await inspectExtension(extensionDir);
			await fs.mkdir(extensionState, { recursive: true });
			await fs.writeFile(
				join(extensionState, 'catalog.json'),
				JSON.stringify({
					version: 1,
					extensions_enabled: true,
					installed: [
						{
							id: info.manifest.id,
							manifest: info.manifest,
							fingerprint: info.fingerprint,
							enabled: true,
							installed_at: '2026-11-26T00:00:00.000Z',
							updated_at: '2026-11-26T00:00:00.000Z'
						}
					]
				})
			);
			const env = {
				...process.env,
				SATURDAY_INSTALLATION_PATH: '',
				SATURDAY_SETUP_STAGING: '1',
				SATURDAY_PROJECT_ROOT: app,
				SATURDAY_DB_PATH: join(workspace, 'data', 'saturday.db'),
				SATURDAY_FILES_PATH: join(workspace, 'data', 'files'),
				SATURDAY_EXTENSION_STATE_PATH: extensionState,
				SATURDAY_EXTENSIONS_PATH: extensionCode
			};
			await new Promise((resolvePromise, reject) => {
				const child = execFile(
					process.platform === 'win32' ? 'npm.cmd' : 'npm',
					['run', 'build'],
					{ cwd: app, env, maxBuffer: 32 * 1024 * 1024, timeout: 170000 },
					(error, stdout, stderr) => {
						if (!error) return resolvePromise();
						reject(
							new Error(`Build failed (${error.code ?? error.signal}).\n${stdout}\n${stderr}`)
						);
					}
				);
				child.stdin?.end();
			});
			const generated = await fs.readFile(
				join(app, 'src', 'lib', 'extensions.generated.js'),
				'utf8'
			);
			assert.match(generated, /workspace\/extensions\/interview-practice\/page\.svelte/);
			assert.equal(existsSync(join(app, 'build', 'index.js')), true);
			const bundled = await fs.readFile(join(app, 'build', 'mcp', 'extensions.js'), 'utf8');
			assert.match(bundled, /CREATE TABLE questions/);
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	}
);
