import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import puppeteer from 'puppeteer';
import { createJob } from '../src/lib/server/local/jobs.js';
import { withDatabase } from '../src/lib/server/database.js';
import * as networks from '../src/lib/server/local/people.js';

function extractNativeConfirmForm(html, pageUrl) {
	const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
	const match = forms.find(([, , body]) => /name="confirm_note_loss"\s+value="1"/i.test(body));
	assert(match, 'Expected native confirm form with confirm_note_loss=1 in 409 HTML');
	const [, attrs, body] = match;
	const actionMatch = attrs.match(/\baction="([^"]+)"/i);
	assert(actionMatch, 'Expected action attribute on native confirm form');
	const actionUrl = new URL(actionMatch[1].replaceAll('&amp;', '&'), pageUrl);
	const values = {};
	for (const [, tag] of body.matchAll(/<input\b([^>]*?)>/gi)) {
		const name = tag.match(/\bname="([^"]+)"/i)?.[1];
		const value = tag.match(/\bvalue="([^"]*)"/i)?.[1];
		if (name !== undefined && value !== undefined) values[name] = value;
	}
	assert.equal(values.confirm_note_loss, '1');
	return { path: actionUrl.pathname + actionUrl.search, values };
}

test('unlinking a job-person link confirms when a relationship note would be lost, skips confirmation without a note, and enforces 409 server-side', async (t) => {
	if (!existsSync(await puppeteer.executablePath())) return t.skip('Managed Chrome is required.');
	const root = await mkdtemp(join(tmpdir(), 'saturday-unlink-confirm-'));
	Object.assign(process.env, {
		SATURDAY_INSTALLATION_PATH: '',
		SATURDAY_DB_PATH: join(root, 'db.sqlite'),
		SATURDAY_FILES_PATH: join(root, 'files'),
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'code')
	});

	const jobA = createJob({ job_title: 'Platform Engineer', company_name: 'Acme' });
	const jobB = createJob({ job_title: 'Staff Architect', company_name: 'Beta' });
	const jobNoNote = createJob({ job_title: 'Systems Analyst', company_name: 'Gamma' });
	const jobWhitespaceNote = createJob({ job_title: 'Release Engineer', company_name: 'Delta' });
	const jobNoJs = createJob({ job_title: 'Frontend Lead', company_name: 'Epsilon' });
	const jobForeignOnly = createJob({ job_title: 'Security Engineer', company_name: 'Zeta' });
	const jobLongNote = createJob({ job_title: 'Principal Designer', company_name: 'Theta' });
	const personWithNote = networks.createNetwork({ name: 'Dana Referrer' });
	const personWithoutNote = networks.createNetwork({ name: 'Morgan Plain' });
	const personNoJs = networks.createNetwork({ name: 'Riley Native' });
	const personOther = networks.createNetwork({ name: 'Casey Other' });
	const personLongNote = networks.createNetwork({ name: 'Jordan Longnote' });
	const longNoteTail = 'LONG_NOTE_END_MARKER_42';
	const longRelationshipNote =
		'Line 1: Met Jordan after the distributed systems talk.\n' +
		'Line 2: Discussed hiring manager expectations, team roadmap, and platform ownership.\n' +
		'Line 3: Jordan offered to share context with the recruiter once the portfolio is ready.\n' +
		'Line 4: Follow-up notes and extra context repeated to exercise dialog scrolling on narrow phones. '.repeat(
			14
		) +
		`\nFinal detail: ${longNoteTail}`;

	networks.linkJobNetwork({
		job_id: jobA.id,
		network_id: personWithNote.id,
		notes: 'Met at PMI chapter, referred by Dana'
	});
	networks.linkJobNetwork({
		job_id: jobB.id,
		network_id: personWithNote.id,
		notes: 'Second job note'
	});
	networks.linkJobNetwork({
		job_id: jobA.id,
		network_id: personWithoutNote.id
	});
	networks.linkJobNetwork({
		job_id: jobNoNote.id,
		network_id: personWithNote.id
	});
	networks.linkJobNetwork({
		job_id: jobWhitespaceNote.id,
		network_id: personWithNote.id
	});
	withDatabase((db) => {
		db.prepare('UPDATE job_networks SET notes=? WHERE job_id=? AND network_id=?').run(
			'   \t\n  ',
			jobWhitespaceNote.id,
			personWithNote.id
		);
	});
	// Dedicated links for no-JS confirm completion on both routes.
	networks.linkJobNetwork({
		job_id: jobA.id,
		network_id: personNoJs.id,
		notes: 'No-JS job-side note'
	});
	networks.linkJobNetwork({
		job_id: jobNoJs.id,
		network_id: personNoJs.id,
		notes: 'No-JS person-side note'
	});
	// Unrelated links for forged route-owned ID tests.
	networks.linkJobNetwork({
		job_id: jobB.id,
		network_id: personOther.id,
		notes: 'Other person note on shared job'
	});
	networks.linkJobNetwork({
		job_id: jobForeignOnly.id,
		network_id: personOther.id,
		notes: 'Foreign-only link note'
	});
	// Long relationship note for expandable preview checks on both routes.
	networks.linkJobNetwork({
		job_id: jobLongNote.id,
		network_id: personLongNote.id,
		notes: longRelationshipNote
	});

	const socket = createServer();
	await new Promise((r) => socket.listen(0, '127.0.0.1', r));
	const port = socket.address().port;
	await new Promise((r) => socket.close(r));
	const base = `http://127.0.0.1:${port}`;
	const child = spawn(process.execPath, ['scripts/start.mjs'], {
		cwd: resolve('.'),
		env: { ...process.env, PORT: String(port) },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	let logs = '',
		browser;
	child.stdout.on('data', (c) => (logs += c));
	child.stderr.on('data', (c) => (logs += c));

	try {
		let ready = false;
		for (let i = 0; i < 150; i++) {
			try {
				if ((await fetch(base)).ok) {
					ready = true;
					break;
				}
			} catch {}
			await new Promise((r) => setTimeout(r, 100));
		}
		assert(ready, logs);

		const rawPost = (path, values) =>
			fetch(base + path, {
				method: 'POST',
				headers: {
					origin: base,
					accept: 'text/html',
					'content-type': 'application/x-www-form-urlencoded'
				},
				body: new URLSearchParams(values),
				redirect: 'manual'
			});

		// Server-side authority: raw POST without confirm_note_loss returns 409 and keeps the link + note.
		const refusedJobSide = await rawPost(`/jobs/${jobA.id}?/networkUnlink`, {
			network_id: String(personWithNote.id)
		});
		assert.equal(refusedJobSide.status, 409);
		const refusedJobHtml = await refusedJobSide.text();
		assert.match(refusedJobHtml, /Unlink and lose the note\?/);
		assert(
			refusedJobHtml.includes(
				`Unlink Dana Referrer (#${personWithNote.id})? The note saved on this link will be deleted with it.`
			),
			'Expected disambiguated person warning and note-loss sentence in job-side 409 HTML'
		);
		assert(
			refusedJobHtml.includes('Met at PMI chapter, referred by Dana'),
			'Expected clamped note text in job-side 409 HTML'
		);
		assert.match(refusedJobHtml, /name="confirm_note_loss" value="1"/);
		// Refusal Notice renders at the top of the page (above History/Network), visible without scrolling.
		assert(
			refusedJobHtml.indexOf('Unlink and lose the note?') <
				refusedJobHtml.indexOf('id="job-history"'),
			'Expected job-side 409 Notice to render near the top of the page above History'
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobA.id, network_id: personWithNote.id }).note,
			'Met at PMI chapter, referred by Dana'
		);

		const refusedPersonSide = await rawPost(`/networks/${personWithNote.id}?/unlink`, {
			job_id: String(jobB.id)
		});
		assert.equal(refusedPersonSide.status, 409);
		const refusedPersonHtml = await refusedPersonSide.text();
		assert.match(refusedPersonHtml, /Unlink and lose the note\?/);
		assert(
			refusedPersonHtml.includes(
				`Unlink Staff Architect at Beta (#${jobB.id})? The note saved on this link will be deleted with it.`
			),
			'Expected disambiguated job warning and note-loss sentence in person-side 409 HTML'
		);
		assert(
			refusedPersonHtml.includes('Second job note'),
			'Expected clamped note text in person-side 409 HTML'
		);
		assert.match(refusedPersonHtml, /name="confirm_note_loss" value="1"/);
		// Refusal Notice renders at the top of the page (above Details/Reminders/Linked jobs), visible without scrolling.
		assert(
			refusedPersonHtml.indexOf('Unlink and lose the note?') <
				refusedPersonHtml.indexOf('Linked jobs'),
			'Expected person-side 409 Notice to render near the top of the page above Linked jobs'
		);
		assert(
			refusedPersonHtml.indexOf('Unlink and lose the note?') <
				refusedPersonHtml.indexOf('Reminders'),
			'Expected person-side 409 Notice to render near the top of the page above Reminders'
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personWithNote.id }).note,
			'Second job note'
		);

		// Long relationship notes render an ExpandableText disclosure in the 409 notice on both routes.
		const refusedLongJobSide = await rawPost(`/jobs/${jobLongNote.id}?/networkUnlink`, {
			network_id: String(personLongNote.id)
		});
		assert.equal(refusedLongJobSide.status, 409);
		const refusedLongJobHtml = await refusedLongJobSide.text();
		assert.match(refusedLongJobHtml, /<details class="expandable-text">/);
		assert(refusedLongJobHtml.includes('Show more'));
		assert(refusedLongJobHtml.includes('Show less'));
		assert(refusedLongJobHtml.includes(longNoteTail));

		const refusedLongPersonSide = await rawPost(`/networks/${personLongNote.id}?/unlink`, {
			job_id: String(jobLongNote.id)
		});
		assert.equal(refusedLongPersonSide.status, 409);
		const refusedLongPersonHtml = await refusedLongPersonSide.text();
		assert.match(refusedLongPersonHtml, /<details class="expandable-text">/);
		assert(refusedLongPersonHtml.includes('Show more'));
		assert(refusedLongPersonHtml.includes('Show less'));
		assert(refusedLongPersonHtml.includes(longNoteTail));

		// No-JS confirm completion: extract the native 409 confirm form and POST it on both routes,
		// preserving return_to and page params while dropping the action key.
		const jobReturnTo = '/jobs?view=all';
		const noJsJobQuery = `return_to=${encodeURIComponent(jobReturnTo)}&network_page=1`;
		const noJsJobPage = await fetch(`${base}/jobs/${jobA.id}?${noJsJobQuery}`);
		assert.equal(noJsJobPage.status, 200);
		const noJsJobRefused = await rawPost(`/jobs/${jobA.id}?/networkUnlink&${noJsJobQuery}`, {
			network_id: String(personNoJs.id)
		});
		assert.equal(noJsJobRefused.status, 409);
		const noJsJobRefusedHtml = await noJsJobRefused.text();
		assert(
			noJsJobRefusedHtml.includes(
				`Unlink Riley Native (#${personNoJs.id})? The note saved on this link will be deleted with it.`
			)
		);
		const jobConfirmForm = extractNativeConfirmForm(
			noJsJobRefusedHtml,
			`${base}/jobs/${jobA.id}?${noJsJobQuery}`
		);
		assert.equal(jobConfirmForm.values.network_id, String(personNoJs.id));
		const noJsJobConfirmed = await rawPost(jobConfirmForm.path, jobConfirmForm.values);
		assert.equal(noJsJobConfirmed.status, 303);
		const jobRedirectLocation = new URL(noJsJobConfirmed.headers.get('location') ?? '', base);
		assert.equal(jobRedirectLocation.pathname, `/jobs/${jobA.id}`);
		assert.equal(jobRedirectLocation.searchParams.get('return_to'), jobReturnTo);
		assert.equal(jobRedirectLocation.searchParams.get('network_page'), '1');
		assert.equal(jobRedirectLocation.searchParams.get('saved'), 'network-unlinked');
		assert.equal(
			[...jobRedirectLocation.searchParams.keys()].some((k) => k.startsWith('/')),
			false,
			'Expected job-side confirmed redirect to drop the action key'
		);
		assert.equal(networks.jobLinkNote({ job_id: jobA.id, network_id: personNoJs.id }).note, null);
		assert.equal(networks.networkLinkIds({ job_id: jobA.id }).includes(personNoJs.id), false);

		const personReturnTo = '/networks?sort=name';
		const noJsPersonQuery = `return_to=${encodeURIComponent(personReturnTo)}&jobs_page=1`;
		const noJsPersonPage = await fetch(`${base}/networks/${personNoJs.id}?${noJsPersonQuery}`);
		assert.equal(noJsPersonPage.status, 200);
		const noJsPersonRefused = await rawPost(
			`/networks/${personNoJs.id}?/unlink&${noJsPersonQuery}`,
			{
				job_id: String(jobNoJs.id)
			}
		);
		assert.equal(noJsPersonRefused.status, 409);
		const noJsPersonRefusedHtml = await noJsPersonRefused.text();
		assert(
			noJsPersonRefusedHtml.includes(
				`Unlink Frontend Lead at Epsilon (#${jobNoJs.id})? The note saved on this link will be deleted with it.`
			)
		);
		const personConfirmForm = extractNativeConfirmForm(
			noJsPersonRefusedHtml,
			`${base}/networks/${personNoJs.id}?${noJsPersonQuery}`
		);
		assert.equal(personConfirmForm.values.job_id, String(jobNoJs.id));
		const noJsPersonConfirmed = await rawPost(personConfirmForm.path, personConfirmForm.values);
		assert.equal(noJsPersonConfirmed.status, 303);
		const personRedirectLocation = new URL(noJsPersonConfirmed.headers.get('location') ?? '', base);
		assert.equal(personRedirectLocation.pathname, `/networks/${personNoJs.id}`);
		assert.equal(personRedirectLocation.searchParams.get('return_to'), personReturnTo);
		assert.equal(personRedirectLocation.searchParams.get('jobs_page'), '1');
		assert.equal(personRedirectLocation.searchParams.get('saved'), 'network-unlinked');
		assert.equal(
			[...personRedirectLocation.searchParams.keys()].some((k) => k.startsWith('/')),
			false,
			'Expected person-side confirmed redirect to drop the action key'
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobNoJs.id, network_id: personNoJs.id }).note,
			null
		);
		assert.equal(
			networks.networkLinkIds({ network_id: personNoJs.id }).includes(jobNoJs.id),
			false
		);

		// Forged route-owned ID: person route ignores forged network_id and protects unrelated links.
		const forgedPersonShared = await rawPost(`/networks/${personWithNote.id}?/unlink`, {
			job_id: String(jobB.id),
			network_id: String(personOther.id)
		});
		assert(
			forgedPersonShared.status === 409 || forgedPersonShared.status === 404,
			`Expected 409 or 404, got ${forgedPersonShared.status}`
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personOther.id }).note,
			'Other person note on shared job'
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personWithNote.id }).note,
			'Second job note'
		);
		// Even with confirm_note_loss=1 and a job_id belonging only to personOther, personOther's link survives.
		await rawPost(`/networks/${personWithNote.id}?/unlink`, {
			job_id: String(jobForeignOnly.id),
			network_id: String(personOther.id),
			confirm_note_loss: '1'
		});
		assert.equal(
			networks.jobLinkNote({ job_id: jobForeignOnly.id, network_id: personOther.id }).note,
			'Foreign-only link note'
		);

		// Forged route-owned ID: job route ignores forged job_id and protects unrelated links.
		const forgedJobShared = await rawPost(`/jobs/${jobA.id}?/networkUnlink`, {
			network_id: String(personWithNote.id),
			job_id: String(jobB.id)
		});
		assert(
			forgedJobShared.status === 409 || forgedJobShared.status === 404,
			`Expected 409 or 404, got ${forgedJobShared.status}`
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personWithNote.id }).note,
			'Second job note'
		);
		assert.equal(
			networks.jobLinkNote({ job_id: jobA.id, network_id: personWithNote.id }).note,
			'Met at PMI chapter, referred by Dana'
		);
		// Even with confirm_note_loss=1 and a foreign network_id belonging only to jobB, jobB's link survives.
		await rawPost(`/jobs/${jobA.id}?/networkUnlink`, {
			network_id: String(personOther.id),
			job_id: String(jobB.id),
			confirm_note_loss: '1'
		});
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personOther.id }).note,
			'Other person note on shared job'
		);

		browser = await puppeteer.launch({ headless: true, protocolTimeout: 15000 });
		const page = await browser.newPage();
		const pageErrors = [];
		page.on('pageerror', (e) => pageErrors.push(e.message));
		await page.setViewport({ width: 1280, height: 900 });
		const settle = () => page.waitForNetworkIdle({ idleTime: 300 });
		const openLinkedMenu = async (target, title) => {
			const clicked = await target.evaluate((title) => {
				const item = [...document.querySelectorAll('[data-linked-item]')].find((el) =>
					el.textContent?.includes(title)
				);
				const trigger = item?.querySelector('button[aria-label^="More actions for"]');
				if (!(trigger instanceof HTMLElement)) return false;
				trigger.click();
				return true;
			}, title);
			assert(clicked, `Expected linked item menu for ${title}`);
			await target.waitForSelector('[role="menuitem"]');
		};
		const unlinkViaMenu = async (target, title) => {
			await openLinkedMenu(target, title);
			await target.locator('[role="menuitem"]::-p-text(Unlink)').click();
		};

		// 1. Job detail page: unlink person WITH note -> dialog appears, Escape and Cancel restore focus and preserve link/note.
		await page.goto(`${base}/jobs/${jobA.id}`, { waitUntil: 'networkidle0' });
		await unlinkViaMenu(page, 'Dana Referrer');
		await page.waitForSelector('[role="dialog"]');
		const jobDialogText = await page.$eval('[role="dialog"]', (el) => el.textContent ?? '');
		assert.match(jobDialogText, /Unlink and lose the note\?/);
		assert(
			jobDialogText.includes(
				`Unlink Dana Referrer (#${personWithNote.id})? The note saved on this link will be deleted with it.`
			)
		);
		assert(jobDialogText.includes('Met at PMI chapter, referred by Dana'));
		assert.doesNotMatch(jobDialogText, /Staff Architect/);

		await page.keyboard.press('Escape');
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null),
			'More actions for Dana Referrer'
		);

		await unlinkViaMenu(page, 'Dana Referrer');
		await page.waitForSelector('[role="dialog"]');
		await page.locator('[role="dialog"] button::-p-text(Cancel)').click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null),
			'More actions for Dana Referrer'
		);
		await page.reload({ waitUntil: 'networkidle0' });
		assert.equal(
			networks.jobLinkNote({ job_id: jobA.id, network_id: personWithNote.id }).note,
			'Met at PMI chapter, referred by Dana'
		);
		assert.match(await page.content(), /Met at PMI chapter, referred by Dana/);

		// 2. Job detail page: confirm unlink -> link and note are removed, no Undo offered.
		await unlinkViaMenu(page, 'Dana Referrer');
		await page.waitForSelector('[role="dialog"]');
		await page.locator('[role="dialog"] button[type="submit"]').click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		await settle();
		assert.equal(
			networks.jobLinkNote({ job_id: jobA.id, network_id: personWithNote.id }).note,
			null
		);
		assert.equal(networks.networkLinkIds({ job_id: jobA.id }).includes(personWithNote.id), false);
		assert.equal(
			await page.$$eval('button', (buttons) =>
				buttons.some((b) => /\bundo\b/i.test(b.textContent ?? ''))
			),
			false
		);

		// 3. Job detail page: unlink person WITHOUT note -> no dialog, unlinks in one step.
		let dialogOpened = false;
		await page.exposeFunction('__markDialog', () => {
			dialogOpened = true;
		});
		await page.evaluate(() => {
			new MutationObserver(() => {
				if (document.querySelector('[role="dialog"]')) window.__markDialog();
			}).observe(document.body, { childList: true, subtree: true });
		});
		await unlinkViaMenu(page, 'Morgan Plain');
		await page.waitForFunction(
			() =>
				![...document.querySelectorAll('[data-linked-item]')].some((el) =>
					el.textContent?.includes('Morgan Plain')
				)
		);
		await settle();
		assert.equal(dialogOpened, false);
		assert.equal(
			networks.networkLinkIds({ job_id: jobA.id }).includes(personWithoutNote.id),
			false
		);

		// 4. Person detail page: unlink job WITH note -> Escape and Cancel restore focus and keep it, Confirm removes it.
		await page.goto(`${base}/networks/${personWithNote.id}`, { waitUntil: 'networkidle0' });
		await unlinkViaMenu(page, 'Staff Architect');
		await page.waitForSelector('[role="dialog"]');
		const personDialogText = await page.$eval('[role="dialog"]', (el) => el.textContent ?? '');
		assert.match(personDialogText, /Unlink and lose the note\?/);
		assert(
			personDialogText.includes(
				`Unlink Staff Architect at Beta (#${jobB.id})? The note saved on this link will be deleted with it.`
			)
		);
		assert(personDialogText.includes('Second job note'));
		await page.keyboard.press('Escape');
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null),
			'More actions for Staff Architect'
		);
		await unlinkViaMenu(page, 'Staff Architect');
		await page.waitForSelector('[role="dialog"]');
		await page.locator('[role="dialog"] button::-p-text(Cancel)').click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null),
			'More actions for Staff Architect'
		);
		await page.reload({ waitUntil: 'networkidle0' });
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personWithNote.id }).note,
			'Second job note'
		);

		await unlinkViaMenu(page, 'Staff Architect');
		await page.waitForSelector('[role="dialog"]');
		await page.locator('[role="dialog"] button[type="submit"]').click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		await settle();
		assert.equal(
			networks.jobLinkNote({ job_id: jobB.id, network_id: personWithNote.id }).note,
			null
		);
		assert.equal(
			networks.networkLinkIds({ network_id: personWithNote.id }).includes(jobB.id),
			false
		);

		// 5. Person detail page: unlink job WITHOUT note and job with WHITESPACE-ONLY note -> no dialog, one step.
		dialogOpened = false;
		await page.evaluate(() => {
			new MutationObserver(() => {
				if (document.querySelector('[role="dialog"]')) window.__markDialog();
			}).observe(document.body, { childList: true, subtree: true });
		});
		await unlinkViaMenu(page, 'Systems Analyst');
		await page.waitForFunction(
			() =>
				![...document.querySelectorAll('[data-linked-item]')].some((el) =>
					el.textContent?.includes('Systems Analyst')
				)
		);
		await settle();
		assert.equal(dialogOpened, false);
		assert.equal(
			networks.networkLinkIds({ network_id: personWithNote.id }).includes(jobNoNote.id),
			false
		);

		await unlinkViaMenu(page, 'Release Engineer');
		await page.waitForFunction(
			() =>
				![...document.querySelectorAll('[data-linked-item]')].some((el) =>
					el.textContent?.includes('Release Engineer')
				)
		);
		await settle();
		assert.equal(dialogOpened, false);
		assert.equal(
			networks.networkLinkIds({ network_id: personWithNote.id }).includes(jobWhitespaceNote.id),
			false
		);
		assert.equal(networks.networkLinkIds({ network_id: personWithNote.id }).length, 0);

		// 6. Long relationship note: ConfirmDialog renders ExpandableText on both routes, expanding
		// reveals the full note inline without dismissing the dialog, and mobile stays scrollable.
		const assertLongNoteDialog = async (url, unlinkTitle) => {
			await page.setViewport({ width: 1280, height: 900 });
			await page.goto(url, { waitUntil: 'networkidle0' });
			await unlinkViaMenu(page, unlinkTitle);
			await page.waitForSelector('[role="dialog"]');
			const collapsed = await page.$eval('[role="dialog"]', (dialog) => {
				const details = dialog.querySelector('details.expandable-text');
				const summary = details.querySelector(':scope > summary');
				const full = details.querySelector(':scope > p');
				return {
					open: details.open,
					previewVisible: details.querySelector('.expandable-preview').checkVisibility(),
					expandVisible: summary.querySelector('.expand-label').checkVisibility(),
					collapseVisible: summary.querySelector('.collapse-label').checkVisibility(),
					fullVisible: full.checkVisibility()
				};
			});
			assert.equal(collapsed.open, false);
			assert.equal(collapsed.previewVisible, true);
			assert.equal(collapsed.expandVisible, true);
			assert.equal(collapsed.collapseVisible, false);
			assert.equal(collapsed.fullVisible, false);

			await page.click('[role="dialog"] details.expandable-text > summary');
			const expanded = await page.$eval('[role="dialog"]', (dialog) => {
				const details = dialog.querySelector('details.expandable-text');
				const summary = details.querySelector(':scope > summary');
				const full = details.querySelector(':scope > p');
				return {
					dialogPresent: dialog.checkVisibility(),
					open: details.open,
					fullVisible: full.checkVisibility(),
					fullText: full.innerText,
					summaryText: summary.innerText.replace(/\s+/g, ' ').trim(),
					summaryAfterFull:
						summary.getBoundingClientRect().top >= full.getBoundingClientRect().bottom - 1
				};
			});
			assert.equal(expanded.dialogPresent, true);
			assert.equal(expanded.open, true);
			assert.equal(expanded.fullVisible, true);
			assert(expanded.fullText.includes(longNoteTail));
			assert.equal(expanded.summaryText, 'Show less');
			assert.equal(expanded.summaryAfterFull, true);

			// Mobile 320px viewport: no horizontal overflow, dialog scrolls vertically, and buttons stay reachable.
			await page.locator('[role="dialog"] button::-p-text(Cancel)').click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.setViewport({ width: 320, height: 568 });
			await page.goto(url, { waitUntil: 'networkidle0' });
			await unlinkViaMenu(page, unlinkTitle);
			await page.waitForSelector('[role="dialog"]');
			await page.click('[role="dialog"] details.expandable-text > summary');
			const mobile = await page.$eval('[role="dialog"]', (dialog) => {
				const cancel = [...dialog.querySelectorAll('button')].find(
					(b) => b.textContent?.trim() === 'Cancel'
				);
				const confirm = dialog.querySelector('button[type="submit"]');
				dialog.scrollTop = dialog.scrollHeight;
				const dialogRect = dialog.getBoundingClientRect();
				const cancelRect = cancel.getBoundingClientRect();
				const confirmRect = confirm.getBoundingClientRect();
				return {
					pageNoOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
					dialogNoHorizontalOverflow: dialog.scrollWidth <= dialog.clientWidth + 1,
					dialogBounded: dialogRect.height <= window.innerHeight,
					scrollable: dialog.scrollHeight > dialog.clientHeight,
					cancelVisible:
						cancelRect.bottom <= dialogRect.bottom + 2 && cancelRect.top >= dialogRect.top - 2,
					confirmVisible:
						confirmRect.bottom <= dialogRect.bottom + 2 && confirmRect.top >= dialogRect.top - 2
				};
			});
			assert.equal(mobile.pageNoOverflow, true, JSON.stringify(mobile));
			assert.equal(mobile.dialogNoHorizontalOverflow, true, JSON.stringify(mobile));
			assert.equal(mobile.dialogBounded, true, JSON.stringify(mobile));
			assert.equal(mobile.scrollable, true, JSON.stringify(mobile));
			assert.equal(mobile.cancelVisible, true, JSON.stringify(mobile));
			assert.equal(mobile.confirmVisible, true, JSON.stringify(mobile));

			await page.locator('[role="dialog"] button::-p-text(Cancel)').click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
		};

		await assertLongNoteDialog(`${base}/jobs/${jobLongNote.id}`, 'Jordan Longnote');
		assert.equal(
			networks.jobLinkNote({ job_id: jobLongNote.id, network_id: personLongNote.id }).note,
			longRelationshipNote
		);
		await assertLongNoteDialog(`${base}/networks/${personLongNote.id}`, 'Principal Designer');
		assert.equal(
			networks.jobLinkNote({ job_id: jobLongNote.id, network_id: personLongNote.id }).note,
			longRelationshipNote
		);

		// 7. No-JS browser flow with a long relationship note: native form post lands on 409 notice,
		// and ExpandableText opens natively to reveal the full note before confirming.
		const plain = await browser.newPage();
		await plain.setJavaScriptEnabled(false);
		await plain.setViewport({ width: 390, height: 844 });
		await plain.goto(`${base}/jobs/${jobLongNote.id}`, { waitUntil: 'networkidle0' });
		await Promise.all([
			plain.waitForNavigation({ waitUntil: 'networkidle0' }),
			plain.click('button[aria-label="Unlink Jordan Longnote"]')
		]);
		const noJsNoticeCollapsed = await plain.$eval('[role="alert"]', (notice) => {
			const details = notice.querySelector('details.expandable-text');
			return {
				open: details.open,
				expandVisible: details.querySelector('.expand-label').checkVisibility(),
				fullVisible: details.querySelector(':scope > p').checkVisibility()
			};
		});
		assert.equal(noJsNoticeCollapsed.open, false);
		assert.equal(noJsNoticeCollapsed.expandVisible, true);
		assert.equal(noJsNoticeCollapsed.fullVisible, false);

		await plain.click('[role="alert"] details.expandable-text > summary');
		const noJsNoticeExpanded = await plain.$eval('[role="alert"]', (notice) => {
			const details = notice.querySelector('details.expandable-text');
			const summary = details.querySelector(':scope > summary');
			const full = details.querySelector(':scope > p');
			return {
				open: details.open,
				fullVisible: full.checkVisibility(),
				fullText: full.innerText,
				summaryText: summary.innerText.replace(/\s+/g, ' ').trim(),
				summaryAfterFull:
					summary.getBoundingClientRect().top >= full.getBoundingClientRect().bottom - 1,
				noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1
			};
		});
		assert.equal(noJsNoticeExpanded.open, true);
		assert.equal(noJsNoticeExpanded.fullVisible, true);
		assert(noJsNoticeExpanded.fullText.includes(longNoteTail));
		assert.equal(noJsNoticeExpanded.summaryText, 'Show less');
		assert.equal(noJsNoticeExpanded.summaryAfterFull, true);
		assert.equal(noJsNoticeExpanded.noOverflow, true);
		await plain.close();

		assert.deepEqual(pageErrors, []);
	} finally {
		await browser?.close();
		child.kill('SIGTERM');
		await new Promise((r) => child.once('exit', r));
		await rm(root, { recursive: true, force: true });
	}
});
