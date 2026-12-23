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
import { createReminder, listReminders } from '../src/lib/server/local/reminders.js';

const day = (offset) => {
	const d = new Date();
	d.setDate(d.getDate() + offset);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('Dashboard groups attention by urgency, caps the list, dismisses with Undo and works without scripts', async (t) => {
	if (!existsSync(await puppeteer.executablePath())) return t.skip('Managed Chrome is required.');
	const root = await mkdtemp(join(tmpdir(), 'saturday-attention-'));
	Object.assign(process.env, {
		SATURDAY_DB_PATH: join(root, 'db.sqlite'),
		SATURDAY_FILES_PATH: join(root, 'files'),
		SATURDAY_INSTALLATION_PATH: '',
		SATURDAY_EXTENSION_STATE_PATH: join(root, 'extensions'),
		SATURDAY_EXTENSIONS_PATH: join(root, 'code')
	});
	const jobs = Array.from({ length: 7 }, (_, i) =>
		createJob({ job_title: `Attention role ${i}`, company_name: 'Acme' })
	);
	// Two overdue, one today, four upcoming: seven in total, so two sit behind "Show 2 more".
	const offsets = [-3, -1, 0, 1, 2, 3, 4];
	const reminders = jobs.map((job, i) =>
		createReminder({ job_id: job.id, scheduled_at: `${day(offsets[i])}T23:00`, note: `Note ${i}` })
	);
	// 23:00 today is not overdue before then; make the second one clearly overdue by yesterday.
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
		browser = await puppeteer.launch({ headless: true, protocolTimeout: 15000 });
		const page = await browser.newPage(),
			errors = [];
		page.on('pageerror', (e) => errors.push(e.message));
		await page.setViewport({ width: 1100, height: 900 });
		await page.goto(base, { waitUntil: 'networkidle0' });
		const text = (selector) =>
			page.$eval(selector, (e) => e.textContent.replace(/\s+/g, ' ').trim());
		// Grouped by urgency, with a cap of five rows and the rest inside the same card behind a continuous expander.
		const headings = await page.$$eval('#needs-attention h4', (h) =>
			h.map((x) => x.textContent.replace(/\s+/g, ' ').trim())
		);
		assert.deepEqual(headings, ['Overdue (2)', 'Today (1)', 'Upcoming (4)']);
		assert.equal(await page.$$eval('#needs-attention [data-slot="card"]', (c) => c.length), 1);
		const collapsed = await page.$eval('#needs-attention', (section) => {
			const card = section.querySelector('[data-slot="card"]');
			const details = section.querySelector('#more-needs-attention');
			const summary = details.querySelector(':scope > summary');
			const rows = [...card.querySelectorAll('.attention-row')];
			const visibleRows = rows.filter((el) => el.checkVisibility());
			const lastVisible = visibleRows.at(-1).getBoundingClientRect();
			const summaryRect = summary.getBoundingClientRect();
			return {
				open: details.open,
				visibleCount: visibleRows.length,
				summaryText: summary.innerText.replace(/\s+/g, ' ').trim(),
				expandVisible: summary.querySelector('.expand-label').checkVisibility(),
				collapseVisible: summary.querySelector('.collapse-label').checkVisibility(),
				summaryHeight: summaryRect.height,
				summaryAfterInitial: summaryRect.top >= lastVisible.bottom - 1
			};
		});
		assert.equal(collapsed.open, false);
		assert.equal(collapsed.visibleCount, 5);
		assert.equal(collapsed.summaryText, 'Show 2 more');
		assert.equal(collapsed.expandVisible, true);
		assert.equal(collapsed.collapseVisible, false);
		assert(collapsed.summaryHeight >= 44);
		assert(collapsed.summaryAfterInitial);
		assert.match(await text('.attention-summary'), /2 overdue/);
		assert.match(await text('#needs-attention .attention-when'), /3 days overdue/);

		// Expanding keeps all rows in the same card continuously, with "Show less" at the end and no "· N more" heading.
		await page.click('#more-needs-attention > summary');
		const expanded = await page.$eval('#needs-attention', (section) => {
			const cards = section.querySelectorAll('[data-slot="card"]');
			const card = cards[0];
			const details = section.querySelector('#more-needs-attention');
			const summary = details.querySelector(':scope > summary');
			const rows = [...card.querySelectorAll('.attention-row')];
			const visibleRows = rows.filter((el) => el.checkVisibility());
			const initialRows = [...card.querySelectorAll(':scope > .attention-row')];
			const revealedRows = [...details.querySelectorAll('.attention-row')];
			const rect = (el) => {
				const r = el.getBoundingClientRect();
				return { top: r.top, bottom: r.bottom, height: r.height };
			};
			const normalGap = rect(initialRows[1]).top - rect(initialRows[0]).bottom;
			const seamGap = rect(revealedRows[0]).top - rect(initialRows.at(-1)).bottom;
			const summaryRect = rect(summary);
			const lastRevealedRect = rect(revealedRows.at(-1));
			return {
				cardCount: cards.length,
				open: details.open,
				visibleCount: visibleRows.length,
				headings: [...section.querySelectorAll('h4')].map((h) =>
					h.textContent.replace(/\s+/g, ' ').trim()
				),
				summaryText: summary.innerText.replace(/\s+/g, ' ').trim(),
				expandVisible: summary.querySelector('.expand-label').checkVisibility(),
				collapseVisible: summary.querySelector('.collapse-label').checkVisibility(),
				summaryHeight: summaryRect.height,
				revealedAfterInitial: rect(revealedRows[0]).top >= rect(initialRows.at(-1)).bottom - 1,
				summaryAfterRevealed: summaryRect.top >= lastRevealedRect.bottom - 1,
				normalGap,
				seamGap,
				summaryBorderTop: getComputedStyle(summary).borderTopWidth
			};
		});
		assert.equal(expanded.cardCount, 1);
		assert.equal(expanded.open, true);
		assert.equal(expanded.visibleCount, 7);
		assert.deepEqual(expanded.headings, ['Overdue (2)', 'Today (1)', 'Upcoming (4)']);
		assert.equal(expanded.summaryText, 'Show less');
		assert.equal(expanded.expandVisible, false);
		assert.equal(expanded.collapseVisible, true);
		assert(expanded.summaryHeight >= 44);
		assert(expanded.revealedAfterInitial);
		assert(expanded.summaryAfterRevealed);
		assert(Math.abs(expanded.seamGap - expanded.normalGap) <= 2);
		assert.equal(expanded.summaryBorderTop, '1px');

		// Mobile check while expanded: no horizontal overflow and summary remains at the end.
		await page.setViewport({ width: 320, height: 900 });
		const mobileExpanded = await page.evaluate(() => {
			const details = document.querySelector('#more-needs-attention');
			const summary = details.querySelector(':scope > summary');
			const lastRevealed = [...details.querySelectorAll('.attention-row')].at(-1);
			return {
				noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
				summaryAfterRevealed:
					summary.getBoundingClientRect().top >= lastRevealed.getBoundingClientRect().bottom - 1,
				summaryHeight: summary.getBoundingClientRect().height
			};
		});
		assert.equal(mobileExpanded.noOverflow, true);
		assert.equal(mobileExpanded.summaryAfterRevealed, true);
		assert(mobileExpanded.summaryHeight >= 44);
		await page.setViewport({ width: 1100, height: 900 });

		// Closing restores the 5-row view and "Show 2 more" label.
		await page.click('#more-needs-attention > summary');
		const recollapsed = await page.$eval('#needs-attention', (section) => {
			const details = section.querySelector('#more-needs-attention');
			const summary = details.querySelector(':scope > summary');
			return {
				open: details.open,
				visibleCount: [...section.querySelectorAll('.attention-row')].filter((el) =>
					el.checkVisibility()
				).length,
				summaryText: summary.innerText.replace(/\s+/g, ' ').trim()
			};
		});
		assert.equal(recollapsed.open, false);
		assert.equal(recollapsed.visibleCount, 5);
		assert.equal(recollapsed.summaryText, 'Show 2 more');

		// Dismiss the first reminder: it leaves the list and the toast offers Undo.
		await page.click('#needs-attention .attention-action button');
		await page.waitForFunction(() => document.body.innerText.includes('Reminder dismissed.'));
		await page.waitForNetworkIdle({ idleTime: 300 });
		assert.equal(
			listReminders({ job_id: jobs[0].id, view: 'all' }).reminders.find(
				(r) => r.id === reminders[0].id
			).is_active,
			false
		);
		assert.match(await text('.attention-summary'), /1 overdue/);
		await page.click('.toast button::-p-text(Undo)');
		await page.waitForFunction(() => document.body.innerText.includes('Reminder restored.'));
		await page.waitForNetworkIdle({ idleTime: 300 });
		assert.equal(
			listReminders({ job_id: jobs[0].id, view: 'all' }).reminders.find(
				(r) => r.id === reminders[0].id
			).is_active,
			true
		);
		assert.match(await text('.attention-summary'), /2 overdue/);
		// Without scripts the expander toggles natively inside the card, and the form posts and redirects back.
		const plain = await browser.newPage();
		await plain.setJavaScriptEnabled(false);
		await plain.setViewport({ width: 1100, height: 900 });
		await plain.goto(base, { waitUntil: 'networkidle0' });
		await plain.click('#more-needs-attention > summary');
		const plainExpanded = await plain.$eval('#needs-attention', (section) => {
			const details = section.querySelector('#more-needs-attention');
			const summary = details.querySelector(':scope > summary');
			const lastRevealed = [...details.querySelectorAll('.attention-row')].at(-1);
			return {
				cardCount: section.querySelectorAll('[data-slot="card"]').length,
				open: details.open,
				visibleCount: [...section.querySelectorAll('.attention-row')].filter((el) =>
					el.checkVisibility()
				).length,
				summaryText: summary.innerText.replace(/\s+/g, ' ').trim(),
				summaryAfterRevealed:
					summary.getBoundingClientRect().top >= lastRevealed.getBoundingClientRect().bottom - 1
			};
		});
		assert.equal(plainExpanded.cardCount, 1);
		assert.equal(plainExpanded.open, true);
		assert.equal(plainExpanded.visibleCount, 7);
		assert.equal(plainExpanded.summaryText, 'Show less');
		assert.equal(plainExpanded.summaryAfterRevealed, true);
		await Promise.all([
			plain.waitForNavigation({ waitUntil: 'networkidle0' }),
			plain.click('#needs-attention .attention-action button')
		]);
		assert.equal(new URL(plain.url()).pathname, '/');
		assert.equal(
			listReminders({ job_id: jobs[0].id, view: 'all' }).reminders.find(
				(r) => r.id === reminders[0].id
			).is_active,
			false
		);
		await plain.close();
		assert.deepEqual(errors, []);
	} finally {
		await browser?.close();
		child.kill();
		await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
		await rm(root, { recursive: true, force: true });
	}
});
