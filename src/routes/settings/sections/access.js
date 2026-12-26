import {
	accessForm,
	localBrowser,
	sameOrigin,
	readAccessSettings,
	updateAccessSettings,
	parseIdleHours,
	AccessError
} from '$lib/server/access-settings.js';
import {
	authState,
	loginCookie,
	logout,
	checkPassword,
	passwordHash
} from '$lib/server/access-auth.js';
import { withAccessChange } from '$lib/server/access-admin.js';
import { networkSummary } from '$lib/server/server-lifecycle.js';
import { sanitizeLanAccess, sanitizeLanNetwork } from '$lib/server/settings-filter.js';
import { fail, redirect } from '@sveltejs/kit';
export function loadAccess(event) {
	const access = event.locals.access;
	const network = networkSummary(readAccessSettings(), Number(event.url.port || 80));
	if (!access?.local) {
		return {
			access: sanitizeLanAccess(access),
			network: sanitizeLanNetwork(network)
		};
	}
	return { access, network };
}
export const accessActions = {
	lan: async (event) => {
		if (!localBrowser(event) || !sameOrigin(event))
			return fail(403, {
				lanError: 'Change LAN access from the Saturday shortcut on the server computer.'
			});
		try {
			const values = await accessForm(event.request);
			const enable = values.get('operation') === 'enable';
			if (!['enable', 'disable'].includes(String(values.get('operation'))))
				throw new AccessError('Choose Allow LAN access or Disable LAN access.');
			if (enable && values.get('confirm') !== 'true')
				throw new AccessError('Confirm allowing reachable network devices.');
			await withAccessChange(() =>
				updateAccessSettings((current) => ({ ...current, allow_lan: enable }))
			);
			return { lanSaved: true };
		} catch (e) {
			return fail(e.status ?? 503, {
				lanError: e.status
					? e.message
					: 'LAN access could not be saved. Check local settings and try again.'
			});
		}
	},
	password: async (event) => {
		if (!sameOrigin(event) || !localBrowser(event))
			return fail(403, {
				accessError: 'Change sign-in settings from the computer’s local browser.'
			});
		try {
			const values = await accessForm(event.request);
			await withAccessChange(async () => {
				const before = readAccessSettings(),
					operation = values.get('operation');
				if (!['enable', 'change', 'disable', 'timeout'].includes(String(operation)))
					throw new AccessError('Choose a valid sign-in setting.');
				if ((operation === 'enable') === Boolean(before.password))
					throw new AccessError(
						'The sign-in setting changed. Refresh Settings and try again.',
						409
					);
				if (
					['change', 'disable'].includes(String(operation)) &&
					!(await checkPassword(values.get('current_password'), event.getClientAddress(), before))
				)
					throw new AccessError('Incorrect current password.');
				if (operation === 'disable' && values.get('confirm') !== 'true')
					throw new AccessError('Confirm disabling password login.');
				let verifier = before.password;
				if (operation === 'enable' || operation === 'change') {
					if (values.get('password') !== values.get('confirm_password'))
						throw new AccessError('The new passwords do not match.');
					verifier = await passwordHash(values.get('password'));
				} else if (operation === 'disable') verifier = null;
				const next = await updateAccessSettings((current) => {
					if (JSON.stringify(current) !== JSON.stringify(before))
						throw new AccessError('The sign-in setting changed. Refresh and try again.', 409);
					return {
						...current,
						password: verifier,
						idle_timeout_seconds:
							operation === 'timeout'
								? parseIdleHours(values.get('hours'), values.get('no_expiration') === 'on')
								: current.idle_timeout_seconds
					};
				});
				authState(next);
				if (operation === 'enable' || operation === 'change') loginCookie(event, next);
				if (operation === 'disable') logout(event, true);
			});
		} catch (e) {
			return fail(e.status ?? 503, {
				accessError: e.status ? e.message : 'Sign-in settings could not be saved.'
			});
		}
		redirect(303, '/settings?saved=access#password');
	},
	logout: async (event) => {
		if (!sameOrigin(event)) return fail(403, { accessError: 'Log out from this Saturday page.' });
		const values = await accessForm(event.request);
		const all = values.get('all') === 'true';
		if (all && values.get('confirm') !== 'true')
			return fail(400, { accessError: 'Confirm logging out all devices.' });
		logout(event, all);
		redirect(303, '/signin');
	}
};
