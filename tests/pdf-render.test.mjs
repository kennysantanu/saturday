import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer';

const root = await mkdtemp(join(tmpdir(), 'saturday-pdf-render-'));
process.env.SATURDAY_FILES_PATH = join(root, 'files');
process.env.SATURDAY_DB_PATH = join(root, 'jobs.sqlite');
const documents = await import('../src/lib/server/files/documents.js');
const pdf = await import('../src/lib/server/files/pdf.js');

test.after(async () => rm(root, { recursive: true, force: true }));

function renderer() {
	return {
		newPage: async () => ({
			setJavaScriptEnabled: async () => {},
			setRequestInterception: async () => {},
			on() {},
			setContent: async () => {},
			evaluate: async () => true,
			pdf: async () => Buffer.from('%PDF-1.7\n')
		}),
		close: async () => {}
	};
}

test('two concurrent PDF renders launch one browser and the other is busy', async () => {
	puppeteer.executablePath = async () => process.execPath;
	const html = await documents.createDocument({
		filename: 'resume.html',
		content: '<p>Career history.</p>'
	});
	const input = { id: html.id, token: html.token };
	let launches = 0;
	const gates = [];
	const releaseGates = () => {
		for (const release of gates.splice(0)) release();
	};
	puppeteer.launch = async () => {
		launches += 1;
		await new Promise((resolve) => gates.push(resolve));
		return renderer();
	};
	const first = pdf.generateDocumentPdf(input);
	const second = pdf.generateDocumentPdf(input);
	try {
		const secondOutcome = await Promise.race([
			second.then(
				() => ({ code: 'FULFILLED' }),
				(error) => ({ code: error.code })
			),
			new Promise((resolve) => setTimeout(() => resolve({ code: 'STILL_RUNNING' }), 1000))
		]);
		const deadline = Date.now() + 1000;
		while (launches < 1 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 10));
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual({ launches, code: secondOutcome.code }, { launches: 1, code: 'BUSY' });
		releaseGates();
		assert.equal((await first).filename, 'resume.pdf');

		const beforeFailure = launches;
		puppeteer.launch = async () => {
			launches += 1;
			throw new Error('chrome failed to start');
		};
		await assert.rejects(pdf.generateDocumentPdf(input), { code: 'RENDERER' });
		puppeteer.launch = async () => {
			launches += 1;
			return renderer();
		};
		assert.match((await pdf.generateDocumentPdf(input)).filename, /\.pdf$/);
		assert.equal(launches - beforeFailure, 2);
	} finally {
		releaseGates();
		await first.catch(() => {});
	}
});
