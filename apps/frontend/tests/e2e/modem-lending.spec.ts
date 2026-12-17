/**
 * Lend modems: functional spec against the dev backend's mock service.
 *
 * The mock answers from the settings it was given, and the password picks the
 * story (apps/backend/src/modules/moblink/lending-mock.ts). One test walks the
 * stories in order, because each save starts from what the last one stored.
 * DOM and ARIA assertions only; no screenshots (PLAYBOOK.md).
 */
import { expect, type Page } from '@playwright/test';

import { test } from './fixtures/index.js';
import { openDialog } from './helpers/aria.js';
import { SettingsPage } from './pages/settings.js';

const DIALOG = 'Lend modems';
const ENTRY = 'settings-entry-modemLending';

const dialog = (page: Page) => page.getByRole('dialog', { name: DIALOG });

async function openLending(page: Page): Promise<void> {
	await new SettingsPage(page).open();
	await openDialog(page, page.getByTestId(ENTRY), DIALOG);
	await expect(dialog(page).getByTestId('lending-switch')).toBeVisible();
}

async function save(page: Page): Promise<void> {
	await dialog(page).getByRole('button', { name: 'Save', exact: true }).click();
}

async function expectState(page: Page, state: string, label: string): Promise<void> {
	await expect(dialog(page).getByTestId('lending-status')).toHaveAttribute('data-state', state);
	await expect(dialog(page).getByTestId('lending-state')).toHaveText(label);
}

test.describe('Lend modems', () => {
	test('an image without the service has no entry', async ({ page, authedPage }) => {
		// The answer itself, so the missing row can't be a row that is still coming.
		const answered: string[] = [];
		page.on('websocket', (socket) =>
			socket.on('framereceived', ({ payload }) => {
				if (String(payload).includes('"installed":false')) answered.push(String(payload));
			}),
		);
		await authedPage.reload();
		await new SettingsPage(authedPage).open();
		await expect(authedPage.getByTestId('settings-entry-networkIngest')).toBeVisible();
		await expect.poll(() => answered.length).toBeGreaterThan(0);
		await expect(authedPage.getByTestId(ENTRY)).toHaveCount(0);
	});

	test.describe(() => {
		test.use({ modemLending: true });

		test('on, refused, silent, blocked, a modem gone, lending, off', async ({ authedPage: page }) => {
			await openLending(page);
			const d = dialog(page);
			const password = d.getByLabel('Moblink password');
			const rows = d.getByTestId('lending-modem');
			const hint = d.getByTestId('lending-hint');
			const saveButton = d.getByRole('button', { name: 'Save', exact: true });

			// Off until someone turns it on, and not without a password.
			await expectState(page, 'off', 'Off');
			await expect(password).toHaveCount(0);
			await expect(saveButton).toBeDisabled();
			await d.getByTestId('lending-switch').click();
			await expect(d.getByTestId('lending-note')).toHaveText('Enter the password first.');
			await expect(saveButton).toBeDisabled();

			// A wrong password is named together with the stream that refused it.
			await expect(password).toHaveAttribute('type', 'password');
			await password.fill('wrong-example');
			await d.getByRole('radio', { name: 'Enter addresses' }).click();
			await d.getByTestId('lending-addresses').fill('desk.example');
			await expect(d.getByTestId('lending-addresses-hint')).toContainText("desk.example can't be used.");
			await expect(saveButton).toBeDisabled();
			await d.getByTestId('lending-addresses').fill('192.0.2.20');
			await save(page);
			await expectState(page, 'wrong-password', 'Password refused');
			await expect(hint).toContainText('The stream at 192.0.2.20 refused the password.');

			// The password left the page with the request; only "Saved" is shown.
			await expect(password).toHaveValue('');
			await expect(password).toHaveAttribute('placeholder', 'Saved');
			expect(await page.content()).not.toContain('wrong-example');

			// Logged in isn't lending: after a minute without data the cause is named.
			await password.fill('silent-example');
			await save(page);
			await expectState(page, 'connected', 'Connected, no data');
			await expect(rows.first()).toContainText('Connected, but no data for 2 min');
			await expect(hint).toHaveAttribute('data-hint', 'silent');
			await expect(hint).toContainText('UDP between the two is probably blocked');

			await password.fill('blocked-example');
			await save(page);
			// Whatever part of the stream's login cycle the mock is in, one state.
			await expectState(page, 'no-reply', 'No data coming back');
			await expect(hint).toHaveAttribute('data-hint', 'no-reply');

			// One modem unplugged: the other still lends, and the gap is visible.
			await password.fill('unplugged-example');
			await save(page);
			await expectState(page, 'lending', 'Lending now');
			await expect(rows).toHaveCount(2);
			await expect(rows.nth(0)).toContainText('Up 4.2 Mbps, down 90 kbps');
			await expect(rows.nth(1)).toHaveAttribute('data-state', 'absent');
			await expect(rows.nth(1)).toContainText('Not plugged in');
			await expect(hint).toHaveCount(0);

			// A phone is plugged in as well: not lent with "all", and not preselected.
			await password.fill('phone-example');
			await save(page);
			await expect(d.getByTestId('lending-left-out')).toContainText("Android phone isn't included");
			await expect(rows).toHaveCount(2);
			await d.getByRole('radio', { name: 'Only some' }).click();
			await expect(d.getByTestId('lending-choose-3-1.3@04e8:6863')).toHaveAttribute('aria-checked', 'false');
			await d.getByRole('radio', { name: 'All modems' }).click();

			// Only one modem, with the stored password.
			await password.fill('good-example');
			await save(page);
			await expect(rows.nth(1)).toHaveAttribute('data-state', 'standby');
			await d.getByRole('radio', { name: 'Only some' }).click();
			await d.getByTestId('lending-choose-3-1.2').click();
			await expect(d.getByTestId('lending-note')).toContainText('Saving interrupts lending for a few seconds.');
			await save(page);
			await expect(rows).toHaveCount(1);
			await expect(rows.first()).toHaveAttribute('data-name', '3-1.1');
			await expectState(page, 'lending', 'Lending now');
			// Saved from the bottom of the form, the result is back in sight.
			await expect(d.getByTestId('lending-state')).toBeInViewport({ ratio: 1 });

			// Nothing is cut off sideways at this width.
			expect(await d.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);

			// A reload shows what the device stored, and the row shows its state.
			await page.reload();
			await new SettingsPage(page).open();
			await expect(page.getByTestId(ENTRY)).toContainText('Lending now');
			await openLending(page);
			await expect(d.getByTestId('lending-addresses')).toHaveValue('192.0.2.20');
			await expect(d.getByTestId('lending-choose-3-1.1')).toHaveAttribute('aria-checked', 'true');
			await expect(d.getByTestId('lending-choose-3-1.2')).toHaveAttribute('aria-checked', 'false');

			// Off keeps the rest for next time.
			await d.getByTestId('lending-switch').click();
			await save(page);
			await expectState(page, 'off', 'Off');
			await d.getByTestId('lending-switch').click();
			await expect(password).toHaveAttribute('placeholder', 'Saved');
			await expect(d.getByTestId('lending-addresses')).toHaveValue('192.0.2.20');
		});
	});
});
