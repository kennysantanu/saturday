import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve, relative, sep, isAbsolute } from 'node:path';
import { validateInstallation } from '../installation.js';
import { branchError, assertManagedMode } from './shared.js';
export function ownedRemovalTargets(config, deleteData = false) {
	const root = dirname(config.descriptor_path);
	const runtimeTargets = [];
	for (const entry of [
		{ root: config.runtime_root, node_path: config.node_path, owned: config.runtime_owned },
		...(config.runtime_history || [])
	])
		if (entry.owned) {
			if (
				!entry.root.startsWith(join(root, 'runtime') + sep) ||
				!entry.node_path.startsWith(entry.root + sep) ||
				!/^node-v\d+\.\d+\.\d+-(darwin|linux|win)-(arm64|x64)$/.test(entry.root.split(sep).at(-1))
			)
				throw new Error('Runtime ownership is invalid.');
			runtimeTargets.push(entry.root);
		}
	if (config.mode !== 'managed') {
		if (deleteData)
			throw new Error(
				'Source/custom storage ownership is uncertain. Data deletion is unavailable; retain it and use reviewed manual cleanup.'
			);
		return runtimeTargets;
	}
	if (
		config.code_root !== join(root, 'app') ||
		config.data_root !== join(root, 'data') ||
		config.extension_code !== join(root, 'extensions')
	)
		throw new Error('Custom installation paths must be retained for manual cleanup.');
	const expected = {
		database: join(root, 'data', 'saturday.db'),
		files: join(root, 'data', 'files'),
		files_state: join(root, 'data', 'files.state'),
		database_backups: join(root, 'data', 'backups', 'database'),
		database_restore: join(root, 'data', 'saturday.db.restore'),
		file_backups: join(root, 'data', 'backups', 'files'),
		extension_state: join(root, 'data', 'extensions'),
		extension_backups: join(root, 'data', 'extensions.backups')
	};
	if (deleteData && Object.entries(expected).some(([k, v]) => config[k] !== v))
		throw new Error(
			'External/shared storage is retained; deletion requires reviewed manual cleanup.'
		);
	const targets = [...runtimeTargets];
	if (config.code_owned === true) targets.push(config.code_root);
	if (config.runtime_owned === true) {
		if (
			!config.runtime_root.startsWith(join(root, 'runtime') + sep) ||
			!config.node_path.startsWith(config.runtime_root + sep)
		)
			throw new Error('Runtime ownership is invalid.');
		targets.push(config.runtime_root);
	}
	if (config.pdf_cache === join(root, 'runtime', 'chrome')) targets.push(config.pdf_cache);
	if (deleteData)
		targets.push(
			config.data_root,
			config.extension_code,
			...(config.logs === join(root, 'logs') ? [config.logs] : []),
			...(config.pdf_cache === join(root, 'runtime', 'chrome') ? [config.pdf_cache] : [])
		);
	return [...new Set(targets)];
}
export async function assertSafeRemoval(paths) {
	for (const path of paths) {
		let parent = path;
		while (parent !== dirname(parent)) {
			if (existsSync(parent) && (await fs.lstat(parent)).isSymbolicLink())
				throw new Error('Deletion cannot follow linked parent directories.');
			parent = dirname(parent);
		}
		// fs.rm removes child links themselves without traversing their targets. Never delete a linked root.
		if (existsSync(path) && (await fs.lstat(path)).isSymbolicLink())
			throw new Error('Deletion root is a symlink/junction. Preserve it for manual cleanup.');
	}
}
function isInsideDirectory(dir, candidate) {
	const rel = relative(dir, candidate);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
function validateResetOwnership(config) {
	assertManagedMode(config);
	try {
		validateInstallation(config);
		if (
			typeof config.descriptor_path !== 'string' ||
			!isAbsolute(config.descriptor_path) ||
			resolve(config.descriptor_path) !== config.descriptor_path
		)
			throw new Error('Installation descriptor path must be an absolute resolved path.');
		if (
			isInsideDirectory(config.data_root, config.descriptor_path) ||
			isInsideDirectory(config.extension_code, config.descriptor_path)
		)
			throw new Error(
				'Installation descriptor must remain outside data and extension directories.'
			);
		if (config.code_owned !== true)
			throw new Error('Application ownership is uncertain; data reset is unavailable.');
		// Validate canonical managed ownership layout; never use its full return list for reset.
		ownedRemovalTargets(config, true);
	} catch (e) {
		if (e.code === 'BRANCH_MODE') throw e;
		throw branchError('RESET_OWNERSHIP', e.message);
	}
}
export async function resetLiveData(config, { onRemoveRoot, onAfterDataRootRemoved } = {}) {
	validateResetOwnership(config);
	const targets = [config.data_root, config.extension_code];
	try {
		await assertSafeRemoval(targets);
	} catch (e) {
		throw branchError('RESET_UNSAFE', e.message);
	}
	for (let index = 0; index < targets.length; index++) {
		const target = targets[index];
		try {
			await assertSafeRemoval([target]);
		} catch (e) {
			throw branchError('RESET_UNSAFE', e.message);
		}
		if (onRemoveRoot) await onRemoveRoot(target, index);
		try {
			await fs.rm(target, { recursive: true, force: true });
		} catch {
			throw branchError(
				'RESET_FAILED',
				'Branch data reset failed. Keep your downloaded backup and run Repair to finish.'
			);
		}
		if (index === 0) {
			try {
				await fs.mkdir(config.data_root, { recursive: true, mode: 0o700 });
			} catch {
				throw branchError(
					'RESET_FAILED',
					'Branch data reset failed. Keep your downloaded backup and run Repair to finish.'
				);
			}
			if (onAfterDataRootRemoved) await onAfterDataRootRemoved();
		}
	}
	return { reset: true, removed: targets };
}

export { validateResetOwnership };
