import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/index.js';
import { ensureAuthenticated, evidencePath, navigateTo } from './helpers/index.js';

// Restart is never a dead end on a phone-only box. While a device sends through
// it, Restart opens the power dialog, which asks for a hold (or the plain
// alternative) and then for a confirmation that names what stops.
const SIZES = [
	{ width: 390, height: 900 },
	{ width: 1280, height: 900 },
	{ width: 1024, height: 600 },
] as const;
const HINT = 'Hold the button for a second, or use Restart without holding.';

type Rpc = { call: (path: string[], input?: unknown) => Promise<unknown> };

async function openHome(page: Page, pageRpc: Rpc, carrying: { state: string; startup: boolean }) {
	await page.goto('/');
	await ensureAuthenticated(page);
	await pageRpc.call(['system', 'setPhoneWay'], 'srt');
	await page.reload();
	await ensureAuthenticated(page);
	await pageRpc.call(['dev', 'emit'], {
		type: 'status',
		payload: { phone_box: true, carrying, box_health: [{ part: 'cellular', since: Date.now() }] },
	});
	return page.getByTestId('phone-home');
}

const powerDialog = (page: Page) => page.getByRole('dialog', { name: 'Reboot / Power' });
// By place, not by name: the label reads "Keep holding…" during a hold.
const holdButton = (page: Page) => powerDialog(page).locator('[data-restart-hold] button');
const costDialog = (page: Page) => page.getByRole('dialog', { name: 'Restart the box now?' });
const fitsWidth = (page: Page) =>
	page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const { width, height } of SIZES) {
	test(`restart while carrying @visual asks for a hold and names what stops at ${width}px`, {
		tag: '@desktop-only', // The size is set below, so one project is enough.
	}, async ({ page, pageRpc }) => {
		await page.setViewportSize({ width, height });
		const home = await openHome(page, pageRpc, { state: 'streaming', startup: false });
		await expect(home.getByRole('heading', { name: 'Upload seen through the box' })).toBeVisible();
		const restart = home.getByRole('button', { name: 'Restart the box', exact: true });
		await expect(restart).toBeEnabled();
		await expect(home).toContainText('You can still restart. The box asks first and says what stops.');
		const health = home
			.locator('section')
			.filter({ has: page.getByRole('heading', { name: 'Box health', exact: true }) });
		await expect(health).toContainText('If IRL Pro or another SRT app is sending to the box');
		await health.evaluate((el) => el.scrollIntoView({ block: 'center' }));
		await health.screenshot({ path: evidencePath(`phone-restart-health-${width}.png`) });

		await restart.click();
		const power = powerDialog(page);
		const hold = holdButton(page);
		await expect(hold).toHaveAccessibleName('Hold to restart');
		await expect(power.getByRole('button', { name: 'Restart without holding' })).toBeVisible();
		await expect(power).toContainText('If IRL Pro or another SRT app is sending to the box');
		await expect(power.getByRole('button', { name: 'Power Off', exact: true })).toBeDisabled();
		expect(await fitsWidth(page)).toBe(true);
		await page.screenshot({ path: evidencePath(`phone-restart-dialog-${width}.png`) });

		// A short tap only explains the hold.
		await hold.click();
		await expect(power).toContainText(HINT);
		await expect(costDialog(page)).toHaveCount(0);

		const box = await hold.boundingBox();
		if (!box) throw new Error('hold button has no box');
		const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

		// Sliding off the button lets go of it.
		await page.mouse.move(middle.x, middle.y);
		await page.mouse.down();
		await page.mouse.move(middle.x, box.y + box.height + 20, { steps: 4 });
		await expect(hold).toHaveAttribute('data-holding', 'false');
		await page.waitForTimeout(1200);
		await page.mouse.up();
		await expect(costDialog(page)).toHaveCount(0);

		// A real one-second hold opens the confirmation, and the release keeps it.
		// The explanation from the tap is still there: pressing must not move the
		// button, or a finger that trembles a little would be off it.
		await expect(power).toContainText(HINT);
		await page.mouse.move(middle.x, middle.y);
		await page.mouse.down();
		await page.mouse.move(middle.x + 2, middle.y + 2);
		expect(await hold.boundingBox()).toEqual(box);
		await page.waitForTimeout(1200);
		await page.mouse.up();
		const confirm = costDialog(page);
		await expect(confirm.getByRole('button', { name: 'Restart anyway' })).toBeEnabled();
		await expect(confirm).toContainText('that stream is cut until the box is back and the app reconnects');
		expect(await fitsWidth(page)).toBe(true);
		await page.screenshot({ path: evidencePath(`phone-restart-confirm-${width}.png`) });
		await confirm.getByRole('button', { name: 'Cancel' }).click();
		await expect(confirm).toHaveCount(0);
		await expect(power).toBeVisible();
	});
}

// Real browsers press a focused button on every auto-repeat of Enter, and on the
// release of Space. The confirmation takes the focus while the key is still down.
for (const key of ['Enter', 'Space'] as const) {
	test(`a held ${key} @visual opens the confirmation and presses nothing in it`, async ({
		page,
		pageRpc,
	}) => {
		const home = await openHome(page, pageRpc, { state: 'streaming', startup: false });
		await home.getByRole('button', { name: 'Restart the box', exact: true }).click();
		await holdButton(page).focus();
		await page.keyboard.down(key);
		const confirm = costDialog(page);
		await expect(confirm).toBeVisible();
		for (let i = 0; i < 10; i++) {
			await page.keyboard.down(key);
			await page.waitForTimeout(30);
		}
		await page.keyboard.up(key);
		await page.waitForTimeout(300);
		await expect(confirm.getByRole('button', { name: 'Restart anyway' })).toBeEnabled();

		// The key works there again after it was let go.
		await confirm.getByRole('button', { name: 'Cancel' }).focus();
		await page.keyboard.press(key);
		await expect(confirm).toHaveCount(0);
		await expect(powerDialog(page)).toBeVisible();
	});
}

test('an open restart question @visual closes when a device starts sending', async ({
	page,
	pageRpc,
}) => {
	const home = await openHome(page, pageRpc, { state: 'idle', startup: false });
	await home.getByRole('button', { name: 'Restart the box', exact: true }).click();
	const power = powerDialog(page);
	await power.getByRole('button', { name: 'Reboot', exact: true }).click();
	const question = page.getByRole('dialog', { name: 'Are you sure?' });
	await expect(question).toBeVisible();
	await pageRpc.call(['dev', 'emit'], {
		type: 'status',
		payload: { phone_box: true, carrying: { state: 'streaming', startup: false } },
	});
	await expect(question).toHaveCount(0);
	await expect(power.getByRole('button', { name: 'Hold to restart' })).toBeVisible();
});

test('the startup check @visual holds restart on Home and in Settings alike', async ({
	page,
	pageRpc,
}) => {
	const home = await openHome(page, pageRpc, { state: 'unknown', startup: true });
	const checking = 'You can restart once the box knows whether a device is sending through it.';
	await expect(home.getByRole('button', { name: 'Restart the box', exact: true })).toBeDisabled();
	await expect(home).toContainText(checking);
	await navigateTo(page, 'settings');
	await expect(page.getByText(checking)).toBeVisible();
	await expect(page.getByRole('button', { name: 'Restart the box', exact: true })).toBeDisabled();
});
