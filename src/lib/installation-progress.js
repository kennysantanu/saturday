// Browser-side progress for installation operations (update, repair, uninstall).
// Pure apart from the injected request/navigation functions so it can be unit tested.

export const activeInstallationStates = [
	'queued',
	'staging',
	'waiting_for_disconnect',
	'backing_up',
	'publishing',
	'migrating',
	'restarting',
	'removing'
];

export const restartingStep =
	'Saturday is restarting to finish this operation. This page reloads when Saturday is ready; sign in to see the result.';
export const uninstallStoppedStep =
	'Saturday has stopped to finish uninstalling. This page will not reload. Your data and backups are kept unless you chose to delete them.';
export const timeoutError =
	'Progress timed out. Inspect the installation log or run the installation status command; do not repeat an uncertain operation.';

const isActive = (operation) =>
	activeInstallationStates.includes(operation?.status) && !operation?.error;

/**
 * Discards stale or out-of-order status responses using operation ID, revision, and request sequence.
 *
 * @param {any} current
 * @param {any} incoming
 * @param {{ requestSeq?: number, lastAcceptedSeq?: number }} [meta]
 */
export function shouldAcceptProgressUpdate(
	current,
	incoming,
	{ requestSeq = 0, lastAcceptedSeq = 0 } = {}
) {
	if (!incoming || typeof incoming !== 'object') return false;
	if (requestSeq < lastAcceptedSeq) return false;
	if (!current || typeof current !== 'object') return true;
	const currentId = current.id ?? current.operation?.id ?? null;
	const incomingId = incoming.id ?? incoming.operation?.id ?? null;
	if (currentId && incomingId) {
		if (incomingId === currentId) {
			const currentRev = current.revision ?? current.operation?.revision;
			const incomingRev = incoming.revision ?? incoming.operation?.revision;
			if (Number.isSafeInteger(currentRev) && Number.isSafeInteger(incomingRev)) {
				if (incomingRev < currentRev) return false;
				if (incomingRev === currentRev && !isActive(current) && isActive(incoming)) return false;
			} else if (!isActive(current) && isActive(incoming)) {
				return false;
			}
			return true;
		}
		// Different operation IDs: reject if incoming started earlier than current.
		const currentStarted = Date.parse(current.started_at ?? current.operation?.startedAt ?? '');
		const incomingStarted = Date.parse(incoming.started_at ?? incoming.operation?.startedAt ?? '');
		if (
			Number.isFinite(currentStarted) &&
			Number.isFinite(incomingStarted) &&
			incomingStarted < currentStarted
		)
			return false;
		return true;
	}
	return true;
}

/**
 * Stateful monotonic guard for concurrent/interleaved status fetches.
 */
export function createProgressGuard(initial = null) {
	let current = initial;
	let nextSeq = 0;
	let lastAcceptedSeq = 0;
	return {
		begin() {
			return ++nextSeq;
		},
		accept(incoming, requestSeq) {
			if (!shouldAcceptProgressUpdate(current, incoming, { requestSeq, lastAcceptedSeq }))
				return false;
			lastAcceptedSeq = requestSeq;
			current = incoming;
			return true;
		},
		current() {
			return current;
		},
		reset(next = null) {
			current = next;
			lastAcceptedSeq = ++nextSeq;
		}
	};
}

/** Reads the running server's generation from loopback /health, or null when unavailable. */
async function healthGeneration(request) {
	try {
		const response = await request('/health');
		if (!response.ok) return null;
		const health = await response.json();
		return health.status === 'ready' ? (health.server_generation ?? null) : null;
	} catch {
		return null;
	}
}

/**
 * Follows an operation until it settles.
 *
 * Without password login, status comes from the controller's progress gateway (`poll_url`),
 * which keeps working while the UI is stopped.
 *
 * With password login there is no unauthenticated gateway. Status is read from the signed-in
 * `/settings/installation` while the UI runs. The UI only counts as stopped after a network
 * failure *and* a failed /health probe, so a slow response during a build never reloads the
 * page. After a stop, the page reloads only once /health reports a different server generation.
 *
 * @param {object} options
 * @param {any} options.initial operation status from the server
 * @param {boolean} options.passwordLogin
 * @param {(path: string) => Promise<{ok: boolean, status: number, json: () => Promise<any>}>} options.request
 *   fetch-like; must reject on network errors and time out on its own
 * @param {(url: string) => void} options.navigate
 * @param {(operation: any) => void} options.report shows progress to the user
 * @param {() => boolean} [options.cancelled]
 * @param {(ms: number) => Promise<void>} [options.wait]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.intervalMs]
 * @param {number} [options.connectionLossThreshold]
 */
export async function pollInstallationProgress({
	initial,
	passwordLogin,
	request,
	navigate,
	report,
	cancelled = () => false,
	wait = (ms) => new Promise((r) => setTimeout(r, ms)),
	now = Date.now,
	timeoutMs = 30 * 60 * 1000,
	intervalMs = 750,
	connectionLossThreshold = 2
}) {
	const guard = createProgressGuard(initial);
	let operation = initial,
		uiStopped = false,
		lastConfirmedStep = initial?.step || '',
		consecutiveFailures = 0;
	const generation = passwordLogin ? await healthGeneration(request) : null;
	const deadline = now() + timeoutMs;
	const applyIncoming = (incoming, seq) => {
		if (!guard.accept(incoming, seq)) return false;
		operation = incoming;
		if (operation.step) lastConfirmedStep = operation.step;
		consecutiveFailures = 0;
		return true;
	};
	while (!cancelled() && now() < deadline) {
		if (!uiStopped) {
			report(
				consecutiveFailures >= connectionLossThreshold
					? {
							...operation,
							step: lastConfirmedStep || operation.step,
							lastConfirmedStep,
							connectionLost: true
						}
					: { ...operation, lastConfirmedStep, connectionLost: false }
			);
		}
		if (!isActive(operation)) {
			// A restarted server issues a new control session; reload from it after completion
			// or after a failure that restarted the previous app. Never reload away from restart_failed.
			if (
				operation.url &&
				operation.operation !== 'uninstall' &&
				operation.status !== 'restart_failed' &&
				(operation.status === 'complete' || operation.error)
			)
				navigate(`${operation.url}/settings#updates`);
			return;
		}
		await wait(intervalMs);
		if (cancelled()) return;
		if (!passwordLogin) {
			const seq = guard.begin();
			try {
				const response = await request(operation.poll_url || '/settings/installation');
				if (response.ok) {
					const incoming = await response.json();
					applyIncoming(incoming, seq);
				} else {
					consecutiveFailures += 1;
				}
			} catch {
				/* The retained controller continues across UI shutdown. Keep last confirmed step. */
				consecutiveFailures += 1;
			}
			continue;
		}
		if (uiStopped) {
			const current = await healthGeneration(request);
			if (current && current !== generation) {
				navigate('/settings#updates');
				return;
			}
			continue;
		}
		let response = null;
		const seq = guard.begin();
		try {
			response = await request('/settings/installation');
		} catch {
			/* Network failure: confirm below whether the UI stopped. */
		}
		if (response?.ok) {
			const incoming = await response.json();
			applyIncoming(incoming, seq);
			continue;
		}
		if (response?.status === 401) {
			// The session expired while the UI still runs. Signing in again resumes progress.
			navigate('/settings#updates');
			return;
		}
		if (response && response.status < 500) continue;
		// Same server still answering: the failure was transient.
		const current = await healthGeneration(request);
		if (current && current === generation) {
			consecutiveFailures += 1;
			continue;
		}
		uiStopped = true;
		if (operation.operation === 'uninstall') {
			report({
				...operation,
				update_view: null,
				step: uninstallStoppedStep,
				lastConfirmedStep,
				connectionLost: false
			});
			return;
		}
		report({
			...operation,
			update_view: null,
			status: 'restarting',
			step: restartingStep,
			lastConfirmedStep,
			connectionLost: false
		});
	}
	if (!cancelled())
		report({
			...operation,
			update_view: null,
			status: 'failed',
			error: timeoutError,
			lastConfirmedStep,
			connectionLost: false
		});
}
