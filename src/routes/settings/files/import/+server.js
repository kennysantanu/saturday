import { json } from '@sveltejs/kit';
import { importBackupBundle, importFileBackup } from '$lib/server/application.js';
import { localBrowser } from '$lib/server/access-settings.js';
import { publicFileError } from '$lib/server/files/store.js';
export async function POST(event) {
	const { request, url } = event;
	if (request.headers.get('origin') !== url.origin)
		return json({ error: 'Cross-origin uploads are not allowed.' }, { status: 403 });
	try {
		const result = await (url.searchParams.get('bundle') === 'true'
			? await importBackupBundle(request.body)
			: await importFileBackup(request.body));
		return json(result);
	} catch (e) {
		const message = localBrowser(event)
			? e?.code
				? e.message
				: 'Archive import failed. Check the archive and available disk space.'
			: publicFileError(e).message;
		return json({ error: message }, { status: 400 });
	}
}
