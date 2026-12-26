import test from 'node:test';
import assert from 'node:assert/strict';
import {
	pollInstallationProgress,
	shouldAcceptProgressUpdate,
	createProgressGuard,
	restartingStep,
	uninstallStoppedStep,
	timeoutError,
	signinUpdateReturnUrl,
	statusUnavailableMessage,
	lanAccessUnavailableMessage
} from '../src/lib/installation-progress.js';

const json = (body, status = 200) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body
});
const active = (extra = {}) => ({ id: 'op', operation: 'update', status: 'staging', ...extra });

/**
 * Drives the poller with scripted responses. Each script entry answers one request in order:
 * an object response, an Error (network failure), or a function of the path.
 */
async function drive({ initial, passwordLogin, script, maxSteps = 50 }) {
	const requests = [],
		reports = [],
		navigations = [];
	let step = 0,
		clock = 0;
	await pollInstallationProgress({
		initial,
		passwordLogin,
		request: async (path) => {
			requests.push(path);
			const next = script.shift();
			if (next === undefined) throw new Error(`Unscripted request: ${path}`);
			const answer = typeof next === 'function' ? next(path) : next;
			if (answer instanceof Error) throw answer;
			return answer;
		},
		navigate: (url) => navigations.push(url),
		report: (operation) => reports.push(operation),
		wait: async () => {
			clock += 1000;
		},
		now: () => clock,
		cancelled: () => ++step > maxSteps,
		timeoutMs: 20_000
	});
	return { requests, reports, navigations };
}

test('password login: a slow status response during a build never reloads the page', async () => {
	const { navigations, requests, reports } = await drive({
		initial: active(),
		passwordLogin: true,
		script: [
			json({ status: 'ready', server_generation: 'old' }),
			new Error('timeout'),
			json({ status: 'ready', server_generation: 'old' }),
			json(active({ step: 'Building' })),
			json(active({ status: 'complete', step: 'Done' }))
		]
	});
	assert.deepEqual(navigations, [], 'complete without url stays on the page');
	assert.deepEqual(requests, [
		'/health',
		'/settings/installation',
		'/health',
		'/settings/installation',
		'/settings/installation'
	]);
	assert.ok(!reports.some((r) => r.step === restartingStep));
	assert.equal(reports.at(-1).status, 'complete');
});

test('password login: reloads only when a new server generation answers after the UI stops', async () => {
	const { navigations, reports } = await drive({
		initial: active(),
		passwordLogin: true,
		script: [
			json({ status: 'ready', server_generation: 'old' }),
			new Error('stopped'),
			new Error('no health'),
			new Error('still down'),
			json({ status: 'unavailable' }, 503),
			json({ status: 'ready', server_generation: 'new' })
		]
	});
	assert.equal(reports.at(-1).step, restartingStep);
	assert.deepEqual(navigations, ['/settings#updates']);
});

test('password login: an expired session reloads to sign in instead of assuming a restart', async () => {
	const { navigations, reports } = await drive({
		initial: active(),
		passwordLogin: true,
		script: [
			json({ status: 'ready', server_generation: 'old' }),
			json({ auth_required: true }, 401)
		]
	});
	assert.deepEqual(navigations, ['/settings#updates']);
	assert.ok(!reports.some((r) => r.step === restartingStep));
});

test('password login: uninstall stops polling with a final message once the UI stops', async () => {
	const { navigations, reports, requests } = await drive({
		initial: active({ operation: 'uninstall', status: 'removing' }),
		passwordLogin: true,
		script: [
			json({ status: 'ready', server_generation: 'old' }),
			new Error('stopped'),
			new Error('no health')
		]
	});
	assert.equal(reports.at(-1).step, uninstallStoppedStep);
	assert.deepEqual(navigations, []);
	assert.equal(requests.length, 3, 'no further polling after uninstall stops the UI');
});

test('gateway polling reloads from the restarted server after completion or a failure', async () => {
	for (const settled of [
		{ status: 'complete', url: 'http://127.0.0.1:4100' },
		{ status: 'failed', error: 'Stopped waiting', url: 'http://127.0.0.1:4100' }
	]) {
		const { navigations, requests } = await drive({
			initial: active({ poll_url: 'http://127.0.0.1:9/status?id=op' }),
			passwordLogin: false,
			script: [new Error('gateway starting'), json(active({ ...settled }))]
		});
		assert.deepEqual(requests, [
			'http://127.0.0.1:9/status?id=op',
			'http://127.0.0.1:9/status?id=op'
		]);
		assert.deepEqual(navigations, ['http://127.0.0.1:4100/settings#updates']);
	}
	const failedBeforeStop = await drive({
		initial: active(),
		passwordLogin: false,
		script: [json(active({ status: 'failed', error: 'Build failed' }))]
	});
	assert.deepEqual(failedBeforeStop.navigations, [], 'no restart, no reload');
});

test('progress reports a timeout without repeating the operation', async () => {
	const script = Array.from({ length: 40 }, () => json(active()));
	const { reports, navigations } = await drive({
		initial: active(),
		passwordLogin: false,
		script
	});
	assert.equal(reports.at(-1).error, timeoutError);
	assert.deepEqual(navigations, []);
});

test('shouldAcceptProgressUpdate and createProgressGuard discard stale responses by operation ID, revision and request sequence', () => {
	const op1Rev2 = active({
		id: 'op-1',
		revision: 2,
		started_at: '2026-12-26T00:00:00.000Z',
		step: 'Staging'
	});
	const op1Rev1 = active({
		id: 'op-1',
		revision: 1,
		started_at: '2026-12-26T00:00:00.000Z',
		step: 'Queued'
	});
	const op1Rev3Done = active({
		id: 'op-1',
		revision: 3,
		status: 'complete',
		started_at: '2026-12-26T00:00:00.000Z',
		step: 'Ready'
	});
	const op2Rev1 = active({
		id: 'op-2',
		revision: 1,
		started_at: '2026-12-26T00:05:00.000Z',
		step: 'Second op'
	});
	const op0Rev5 = active({
		id: 'op-0',
		revision: 5,
		started_at: '2026-12-25T23:55:00.000Z',
		step: 'Earlier op'
	});

	assert.equal(
		shouldAcceptProgressUpdate(op1Rev2, op1Rev1, { requestSeq: 3, lastAcceptedSeq: 2 }),
		false
	);
	assert.equal(
		shouldAcceptProgressUpdate(op1Rev2, op1Rev3Done, { requestSeq: 1, lastAcceptedSeq: 2 }),
		false
	);
	assert.equal(
		shouldAcceptProgressUpdate(op1Rev2, op1Rev3Done, { requestSeq: 3, lastAcceptedSeq: 2 }),
		true
	);
	assert.equal(
		shouldAcceptProgressUpdate(
			op1Rev3Done,
			active({ id: 'op-1', revision: 3, status: 'staging' }),
			{ requestSeq: 4, lastAcceptedSeq: 3 }
		),
		false
	);
	assert.equal(
		shouldAcceptProgressUpdate(op1Rev2, op0Rev5, { requestSeq: 4, lastAcceptedSeq: 2 }),
		false
	);
	assert.equal(
		shouldAcceptProgressUpdate(op1Rev2, op2Rev1, { requestSeq: 4, lastAcceptedSeq: 2 }),
		true
	);

	const guard = createProgressGuard(op1Rev2);
	const seqA = guard.begin();
	const seqB = guard.begin();
	assert.equal(guard.accept(op1Rev3Done, seqB), true);
	assert.equal(guard.accept(op1Rev1, seqA), false, 'out-of-order older response discarded');
	assert.equal(guard.current().revision, 3);
});

test('gateway polling discards lower revisions, keeps last confirmed step on connection loss, and stops on restart_failed without reloading', async () => {
	const { reports, navigations } = await drive({
		initial: active({
			id: 'op-loss',
			revision: 2,
			step: 'Backing up workspace',
			poll_url: 'http://127.0.0.1:9/status?id=op-loss'
		}),
		passwordLogin: false,
		script: [
			json(active({ id: 'op-loss', revision: 1, step: 'Stale earlier step' })),
			new Error('socket reset 1'),
			new Error('socket reset 2'),
			json(
				active({
					id: 'op-loss',
					revision: 4,
					status: 'restart_failed',
					step: 'Port 3000 occupied',
					error: 'Port 3000 occupied',
					url: null
				})
			)
		]
	});
	assert.equal(
		reports.some((r) => r.step === 'Stale earlier step'),
		false,
		'lower revision discarded'
	);
	const lostReport = reports.find((r) => r.connectionLost === true);
	assert.ok(lostReport, 'connection loss flagged after consecutive failures');
	assert.equal(lostReport.step, 'Backing up workspace', 'last confirmed step preserved');
	assert.equal(lostReport.lastConfirmedStep, 'Backing up workspace');
	assert.equal(reports.at(-1).status, 'restart_failed');
	assert.deepEqual(navigations, [], 'restart_failed must not reload away');
});

test('password-login restart keeps restarting text clear of connectionLost, and timeout clears stale update_view', async () => {
	// Password-login restart reports restartingStep with connectionLost: false and update_view: null.
	const pwRestart = await drive({
		initial: active({
			id: 'op-pw',
			step: 'Backing up workspace',
			update_view: { state: 'updating', tone: 'info', title: 'Updating Saturday' }
		}),
		passwordLogin: true,
		script: [
			json({ status: 'ready', server_generation: 'old' }),
			new Error('stopped'),
			new Error('no health'),
			json({ status: 'ready', server_generation: 'new' })
		]
	});
	const restartReport = pwRestart.reports.at(-1);
	assert.equal(restartReport.step, restartingStep);
	assert.equal(restartReport.status, 'restarting');
	assert.equal(restartReport.connectionLost, false);
	assert.equal(restartReport.update_view, null);
	assert.deepEqual(pwRestart.navigations, ['/settings#updates']);

	// 30-minute timeout on passwordless install clears stale update_view so the timeout error is visible.
	const staleView = {
		state: 'updating',
		tone: 'info',
		title: 'Updating Saturday',
		step: 'Building'
	};
	const timeoutRun = await drive({
		initial: active({ id: 'op-to', step: 'Building', update_view: staleView }),
		passwordLogin: false,
		script: Array.from({ length: 40 }, () =>
			json(active({ id: 'op-to', step: 'Building', update_view: staleView }))
		)
	});
	const timeoutReport = timeoutRun.reports.at(-1);
	assert.equal(timeoutReport.error, timeoutError);
	assert.equal(timeoutReport.status, 'failed');
	assert.equal(timeoutReport.update_view, null);
	assert.equal(timeoutReport.connectionLost, false);
});

test('LAN scope polls /settings/installation?scope=update with bounded backoff, preserves last step during downtime, and navigates to sign-in on 401', async () => {
	const requests = [];
	const reports = [];
	const navigations = [];
	const waits = [];
	let clock = 0;
	const script = [
		json({
			scope: 'lan',
			state: 'updating',
			phase: 'backing_up',
			title: 'Updating Saturday',
			reason: 'Capturing verified database, files and extension recovery',
			step: 'Capturing verified database, files and extension recovery',
			operation: {
				id: 'op-lan',
				revision: 2,
				operation: 'update',
				status: 'backing_up',
				step: 'Capturing verified database, files and extension recovery'
			},
			action: { kind: 'none' }
		}),
		new Error('socket closed 1'),
		new Error('socket closed 2'),
		new Error('socket closed 3'),
		new Error('socket closed 4'),
		json({ auth_required: true }, 401)
	];
	await pollInstallationProgress({
		initial: active({ id: 'op-lan', revision: 1, step: 'Downloading and building' }),
		passwordLogin: true,
		scope: 'lan',
		intervalMs: 1000,
		maxBackoffMs: 5000,
		downtimeUnavailableMs: 60_000,
		request: async (path) => {
			requests.push(path);
			const next = script.shift();
			if (next instanceof Error) throw next;
			return next;
		},
		navigate: (url) => navigations.push(url),
		report: (op) => reports.push(op),
		wait: async (ms) => {
			waits.push(ms);
			clock += ms;
		},
		now: () => clock,
		timeoutMs: 120_000
	});
	assert.ok(
		requests.every((r) => r === '/settings/installation?scope=update'),
		'LAN polling never touches /health or poll_url'
	);
	assert.deepEqual(waits, [1000, 1000, 2000, 4000, 5000, 5000], 'bounded exponential backoff');
	const downReports = reports.filter((r) => r.connectionLost === true);
	assert.ok(downReports.length >= 3);
	for (const r of downReports) {
		assert.equal(r.step, 'Capturing verified database, files and extension recovery');
		assert.equal(r.lastConfirmedStep, 'Capturing verified database, files and extension recovery');
		assert.equal(r.statusUnavailable, false);
	}
	assert.deepEqual(navigations, [signinUpdateReturnUrl]);
});

test('LAN scope reports Status unavailable when listener stays down and recovers when normal service returns', async () => {
	const reports = [];
	const navigations = [];
	let clock = 0;
	const script = [
		new Error('down 1'),
		new Error('down 2'),
		new Error('down 3'),
		json({
			scope: 'lan',
			state: 'ready',
			phase: null,
			title: 'Update ready',
			reason: 'Saturday is ready on 0.1.9.',
			step: null,
			operation: {
				id: 'op-lan-rec',
				revision: 6,
				operation: 'update',
				status: 'complete',
				step: 'Update ready'
			},
			action: { kind: 'check', label: 'Check for updates' }
		})
	];
	await pollInstallationProgress({
		initial: active({
			id: 'op-lan-rec',
			revision: 3,
			step: 'Publishing verified code with retained previous build'
		}),
		passwordLogin: true,
		scope: 'lan',
		intervalMs: 1000,
		maxBackoffMs: 4000,
		downtimeUnavailableMs: 2500,
		request: async () => {
			const next = script.shift();
			if (next instanceof Error) throw next;
			return next;
		},
		navigate: (url) => navigations.push(url),
		report: (op) => reports.push(op),
		wait: async (ms) => {
			clock += ms;
		},
		now: () => clock,
		timeoutMs: 60_000
	});
	const unavailable = reports.find((r) => r.statusUnavailable === true);
	assert.ok(unavailable, 'reports statusUnavailable once downtime threshold passes');
	assert.equal(unavailable.connectionLost, true);
	assert.equal(Boolean(unavailable.accessDenied), false);
	assert.equal(
		unavailable.lastConfirmedStep,
		'Publishing verified code with retained previous build'
	);
	const final = reports.at(-1);
	assert.equal(final.status, 'complete');
	assert.equal(final.statusUnavailable, false);
	assert.equal(final.connectionLost, false);
	assert.equal(final.update_view?.state, 'ready');
	assert.deepEqual(navigations, []);
});

test('LAN scope stops cleanly with accessDenied statusUnavailable on 403', async () => {
	const reports = [];
	const navigations = [];
	let clock = 0;
	await pollInstallationProgress({
		initial: active({ id: 'op-lan-403', revision: 1, step: 'Preparing update' }),
		passwordLogin: true,
		scope: 'lan',
		request: async () => json({ error: 'Forbidden' }, 403),
		navigate: (url) => navigations.push(url),
		report: (op) => reports.push(op),
		wait: async (ms) => {
			clock += ms;
		},
		now: () => clock
	});
	const final = reports.at(-1);
	assert.equal(final.statusUnavailable, true);
	assert.equal(final.accessDenied, true);
	assert.equal(final.connectionLost, false);
	assert.equal(final.statusUnavailableMessage, lanAccessUnavailableMessage);
	assert.notEqual(final.statusUnavailableMessage, statusUnavailableMessage);
	assert.equal(final.lastConfirmedStep, 'Preparing update');
	assert.deepEqual(navigations, []);
});
