import { accessCookieName, localBrowser, readAccessSettings } from '$lib/server/access-settings.js';
import { updateAccess } from '$lib/server/access-auth.js';
import { sanitizeLanUpdateView } from '$lib/server/settings-filter.js';
import { json } from '@sveltejs/kit';
import {
	operationStatus,
	inspectLiveSetup,
	readUpdateView,
	assistantConnectionNotice
} from '$lib/server/installation-operations.js';
import { validServerSession, serverSummary, networkSummary } from '$lib/server/server-lifecycle.js';
import { getInstallation } from '$lib/server/installation.js';
import { applicationVersion, buildInfo } from '$lib/server/compatibility.js';

async function loadCurrentUpdateView(url) {
	const installation = getInstallation();
	let assistantConnection = null;
	try {
		assistantConnection = await assistantConnectionNotice(installation);
	} catch {
		// Advisory only.
	}
	let server = null;
	let network = null;
	try {
		server = serverSummary();
		network = networkSummary(readAccessSettings(), Number(url.port || 80));
	} catch {
		// Fall back to readUpdateView defaults.
	}
	let liveSetupActive = false;
	try {
		liveSetupActive = (await inspectLiveSetup(installation)).active;
	} catch {
		liveSetupActive = false;
	}
	return readUpdateView(installation, {
		currentBuild: { ...buildInfo, version: applicationVersion },
		currentGeneration: process.env.SATURDAY_SERVER_GENERATION ?? server?.generation ?? null,
		assistantConnection,
		network,
		server,
		liveSetupActive
	});
}

export async function GET(event) {
	const { cookies, url } = event;
	const scope = url.searchParams.get('scope');
	if (scope === 'update') {
		const access = updateAccess(event, { write: false });
		if (!access.allowed) {
			if (access.authRequired) {
				return json(
					{
						type: 'failure',
						status: 401,
						auth_required: true,
						error: 'Session expired — sign in, then retry.'
					},
					{
						status: 401,
						headers: {
							'cache-control': 'no-store',
							'x-saturday-auth': 'required'
						}
					}
				);
			}
			return json(
				{ error: 'Update status is unavailable from this browser.' },
				{ status: 403, headers: { 'cache-control': 'no-store' } }
			);
		}
		const view = await loadCurrentUpdateView(url);
		return json(access.scope === 'lan' ? sanitizeLanUpdateView(view) : view, {
			headers: { 'cache-control': 'no-store' }
		});
	}
	if (!localBrowser(event) || !validServerSession(cookies.get(accessCookieName('control'))))
		return json(
			{ error: 'Use the local installation session.' },
			{ status: 403, headers: { 'cache-control': 'no-store' } }
		);
	if (url.searchParams.get('view') === '1') {
		const view = await loadCurrentUpdateView(url);
		return json(view, { headers: { 'cache-control': 'no-store' } });
	}
	return json(operationStatus(), { headers: { 'cache-control': 'no-store' } });
}
