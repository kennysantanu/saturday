import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export async function connectMcp({
	entry = 'build/mcp/index.js',
	args = [],
	env = process.env,
	cwd = process.cwd(),
	node = process.execPath,
	skipInitialize = false,
	requestTimeoutMs = 15000
} = {}) {
	const child = spawn(node, [entry, ...args], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
	const pending = new Map();
	const notifications = [];
	const notificationWaiters = [];
	let next = 1,
		stderr = '';
	const lines = createInterface({ input: child.stdout });
	child.stderr.on('data', (chunk) => {
		stderr += chunk;
	});
	child.stdin.on('error', () => {});
	const fail = (error) => {
		for (const task of pending.values()) {
			clearTimeout(task.timer);
			task.reject(error);
		}
		pending.clear();
		for (const waiter of notificationWaiters.splice(0)) {
			clearTimeout(waiter.timer);
			waiter.reject(error);
		}
	};
	child.on('error', fail);
	const exited = new Promise((resolve) => {
		child.once('exit', (code, signal) => resolve({ code, signal }));
	});
	child.on('exit', () => fail(new Error(`MCP exited: ${stderr}`)));
	lines.on('line', (line) => {
		if (!line.trim()) return;
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return fail(new Error(`Invalid MCP output: ${line.slice(0, 200)}`));
		}
		if (message && typeof message.method === 'string' && message.id === undefined) {
			let delivered = false;
			for (let i = notificationWaiters.length - 1; i >= 0; i--) {
				const waiter = notificationWaiters[i];
				if (!waiter.method || waiter.method === message.method) {
					notificationWaiters.splice(i, 1);
					clearTimeout(waiter.timer);
					waiter.resolve(message);
					delivered = true;
				}
			}
			if (!delivered) {
				notifications.push(message);
			}
			return;
		}
		const task = pending.get(message.id);
		if (!task) return;
		pending.delete(message.id);
		clearTimeout(task.timer);
		if (task.rawEnvelope) {
			task.resolve(message);
		} else if (message.error) {
			task.reject(new Error(JSON.stringify(message.error)));
		} else {
			task.resolve(message.result);
		}
	});
	const sendRaw = (chunk) => child.stdin.write(chunk);
	const notify = (method, params) =>
		child.stdin.write(
			JSON.stringify({
				jsonrpc: '2.0',
				method,
				...(params !== undefined ? { params } : {})
			}) + '\n'
		);
	const requestRaw = (method, params = {}, { id = next++, timeoutMs = requestTimeoutMs } = {}) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`MCP timeout: ${stderr}`));
			}, timeoutMs);
			pending.set(id, { resolve, reject, timer, rawEnvelope: true });
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
		});
	const request = (method, params = {}, { id = next++, timeoutMs = requestTimeoutMs } = {}) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`MCP timeout: ${stderr}`));
			}, timeoutMs);
			pending.set(id, { resolve, reject, timer, rawEnvelope: false });
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
		});
	const waitForNotification = (method = null, timeoutMs = requestTimeoutMs) => {
		const idx = notifications.findIndex((n) => !method || n.method === method);
		if (idx !== -1) {
			return Promise.resolve(notifications.splice(idx, 1)[0]);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const pos = notificationWaiters.indexOf(waiter);
				if (pos !== -1) notificationWaiters.splice(pos, 1);
				reject(new Error(`Timed out waiting for notification ${method || '*'}: ${stderr}`));
			}, timeoutMs);
			const waiter = { method, resolve, reject, timer };
			notificationWaiters.push(waiter);
		});
	};
	const endStdin = () => {
		if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
	};
	const close = async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			await new Promise((resolve) => child.once('exit', resolve));
		}
		lines.close();
	};
	try {
		let initialized = null;
		if (!skipInitialize) {
			initialized = await request('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'saturday-test', version: '1' }
			});
			notify('notifications/initialized');
		}
		return {
			child,
			exited,
			request,
			requestRaw,
			notify,
			sendRaw,
			endStdin,
			notifications,
			waitForNotification,
			getStderr: () => stderr,
			initialized,
			close,
			raw: (name, args = {}, opts) => request('tools/call', { name, arguments: args }, opts),
			call: async (name, args = {}, opts) => {
				const result = await request('tools/call', { name, arguments: args }, opts);
				if (result.isError) throw new Error(result.content[0].text);
				return JSON.parse(result.content[0].text);
			}
		};
	} catch (error) {
		await close();
		throw error;
	}
}
