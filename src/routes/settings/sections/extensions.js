import { localPlatform } from '$lib/server/platform.js';
import { extensionError } from '$lib/server/extensions.js';
import { fail } from '@sveltejs/kit';
import { settled } from '$lib/server/settled.js';
const { setExtensionsEnabled } = localPlatform;
export async function loadExtensionSettings() {
	let extensionsEnabled = false,
		extensionsError = null;
	try {
		extensionsEnabled = (await localPlatform.extensionCatalog()).extensions_enabled;
	} catch (e) {
		extensionsError = extensionError(e).message;
	}
	return { extensionsEnabled, extensionsError };
}
export const extensionActions = {
	extensions: async (event) => {
		try {
			const v = await event.request.formData();
			await setExtensionsEnabled(v.get('enabled') === 'on');
		} catch (e) {
			return fail(400, { extensionError: extensionError(e).message });
		}
		return settled(event, { extensionsSaved: true }, '/settings?saved=extension#extensions');
	}
};
