import { accessCookieName, localBrowser, readAccessSettings } from '$lib/server/access-settings.js';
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
export async function GET(event) {
	const { cookies, url } = event;
	if (!localBrowser(event) || !validServerSession(cookies.get(accessCookieName('control'))))
		return json({ error: 'Use the local installation session.' }, { status: 403 });
	if (url.searchParams.get('view') === '1') {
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
		const view = readUpdateView(installation, {
			currentBuild: { ...buildInfo, version: applicationVersion },
			currentGeneration: process.env.SATURDAY_SERVER_GENERATION ?? server?.generation ?? null,
			assistantConnection,
			network,
			server,
			liveSetupActive
		});
		return json(view, { headers: { 'cache-control': 'no-store' } });
	}
	return json(operationStatus(), { headers: { 'cache-control': 'no-store' } });
}
