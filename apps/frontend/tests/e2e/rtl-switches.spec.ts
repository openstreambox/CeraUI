import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer | undefined;
let cacheDir: string | undefined;
let fixtureUrl: string;

test.beforeAll(async () => {
	const root = resolve(import.meta.dirname, '../..');
	cacheDir = await mkdtemp(join(tmpdir(), 'ceraui-switches-'));
	server = await createServer({
		root,
		configFile: resolve(root, 'vite.config.ts'),
		cacheDir,
		server: { host: '127.0.0.1', port: 0, hmr: false },
	});
	await server.listen();
	const address = server.httpServer?.address();
	if (!address || typeof address === 'string') throw new Error('Component HTTP listener missing');
	fixtureUrl = `http://127.0.0.1:${address.port}/tests/e2e/fixtures/rtl-switches.html`;
});

test.afterAll(async () => {
	try {
		await server?.close();
	} finally {
		if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
	}
});

test('checked RTL thumbs stay inside both switch sizes', async ({ page }) => {
	await page.goto(fixtureUrl);
	await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
	await expect(page.getByRole('switch')).toHaveCount(5, { timeout: 15_000 });
	const switches = [
		['Switch default', 'default'],
		['Switch sm', 'sm'],
		['LabeledSwitch default', 'default'],
		['LabeledSwitch sm', 'sm'],
		['AsyncSwitch', 'default'],
	] as const;
	for (const [name, size] of switches) {
		const track = page.getByRole('switch', { name, exact: true });
		await expect(track).toBeChecked();
		await expect(track).toHaveAttribute('data-size', size);
		const geometry = await track.evaluate((element) => {
			const track = element.getBoundingClientRect();
			const thumb = element.querySelector('[data-slot="switch-thumb"]')?.getBoundingClientRect();
			if (!thumb || thumb.width === 0 || thumb.height === 0) throw new Error('Switch thumb missing');
			return {
				leftInset: thumb.left - track.left,
				rightInset: track.right - thumb.right,
				topInset: thumb.top - track.top,
				bottomInset: track.bottom - thumb.bottom,
			};
		});
		expect.soft(Math.min(...Object.values(geometry)), `${name} ${JSON.stringify(geometry)}`).toBeGreaterThanOrEqual(-0.5);
		expect.soft(geometry.leftInset, name).toBeLessThan(geometry.rightInset);
	}
});
