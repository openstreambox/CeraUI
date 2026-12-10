import type { Page } from '@playwright/test';

import { OS_STAGED_WAIT_MS } from '@ceraui/rpc/schemas';

import { expect, test } from '../fixtures/index.js';
import { ensureAuthenticated, evidencePath, navigateTo, setTheme, type ThemeMode } from '../helpers/index.js';
import { CAPABLE_CAPABILITIES, capableDetails, installUpdateWire, orchestratorState } from '../helpers/update-wire.js';

/**
 * Evidence captures of the take-back of a staged system image, @visual.
 * The PNGs land in the gitignored `test-results/`; they are not a baseline.
 */

const UPDATES_DIALOG = 'Software Updates';
const STAGED_VERSION = '2026.10.1';

function stagedDetails(selected?: false) {
	return capableDetails({
		os: {
			bootedVersion: '2026.9.3',
			// Staged two days ago, so the deadline lies five days ahead.
			staged: { version: STAGED_VERSION, stagedAt: Date.now() - 2 * 86_400_000, selected },
			candidate: null,
		},
		pendingCellular: null,
	});
}

async function settle(page: Page): Promise<void> {
	await page.evaluate(async () => {
		await Promise.all(
			document
				.getAnimations()
				.filter((a) => a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
				.map((a) => a.finished.catch(() => undefined)),
		);
	});
}

for (const theme of ['light', 'dark'] as const satisfies readonly ThemeMode[]) {
	test(`take back a waiting system image, ${theme} @visual`, { tag: '@visual' }, async ({ page }, testInfo) => {
		test.skip(testInfo.project.name.endsWith('-dev'), 'preview projects only');
		const shot = (name: string) => evidencePath(`take-back-${name}-${theme}-${testInfo.project.name}.png`);
		const wire = await installUpdateWire(page, {
			orchestrator: orchestratorState('os-staged'),
			fakes: {
				'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
				'system.getUpdateDetails': stagedDetails(false),
				'system.takeBackSystemUpdate': { success: false, error: 'activation_selected' },
			},
		});
		await page.goto('/');
		await ensureAuthenticated(page);
		await setTheme(page, theme);
		await page.reload();
		await ensureAuthenticated(page);
		await navigateTo(page, 'settings');
		await page.getByTestId('settings-entry-updates').click();

		const dialog = page.getByRole('dialog', { name: UPDATES_DIALOG });
		const system = dialog.getByTestId('updates-system');
		const trigger = dialog.getByTestId('update-system-take-back');
		const deadline = dialog.getByTestId('update-system-take-back-deadline');
		await expect(trigger).toBeVisible();
		await expect(deadline).toBeVisible();
		await system.scrollIntoViewIfNeeded();
		await settle(page);
		await expect(trigger).toBeInViewport({ ratio: 1 });
		await expect(deadline).toBeInViewport({ ratio: 1 });
		await page.screenshot({ path: shot('section') });

		// The confirmation names the version and what happens to it.
		await trigger.click();
		const confirm = page.getByRole('alertdialog');
		await expect(confirm).toContainText(`Take back system version ${STAGED_VERSION}?`);
		await settle(page);
		await page.screenshot({ path: shot('confirm') });

		// A device that has already selected the image refuses, and the band says why.
		await confirm.getByRole('button', { name: 'Take back', exact: true }).click();
		const outcomes = dialog.getByTestId('update-action-outcomes');
		await expect(outcomes).toContainText('already selected this version');
		expect(wire.calls('system.takeBackSystemUpdate')).toHaveLength(1);
		await outcomes.scrollIntoViewIfNeeded();
		await settle(page);
		await page.screenshot({ path: shot('refused') });

		// The deadline is the staged time plus the wait bound.
		expect(OS_STAGED_WAIT_MS).toBe(7 * 86_400_000);
	});

	test(`unknown system activation, ${theme} @visual`, { tag: '@visual' }, async ({ page }, testInfo) => {
		test.skip(testInfo.project.name.endsWith('-dev'), 'preview projects only');
		await installUpdateWire(page, {
			orchestrator: orchestratorState('os-activation-armed'),
			fakes: {
				'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
				'system.getUpdateDetails': stagedDetails(),
			},
		});
		await page.goto('/');
		await ensureAuthenticated(page);
		await setTheme(page, theme);
		await page.reload();
		await ensureAuthenticated(page);
		await navigateTo(page, 'settings');
		await page.getByTestId('settings-entry-updates').click();
		const system = page.getByRole('dialog', { name: UPDATES_DIALOG }).getByTestId('updates-system');
		await expect(system).toContainText(STAGED_VERSION);
		await system.scrollIntoViewIfNeeded();
		await settle(page);
		await page.screenshot({ path: evidencePath(`unknown-activation-${theme}-${testInfo.project.name}.png`) });
		await expect(system.getByTestId('update-system-take-back')).toHaveCount(0);
		await expect(system.getByTestId('update-system-take-back-deadline')).toHaveCount(0);
	});

	test(`a system image taken back after its wait, ${theme} @visual`, { tag: '@visual' }, async ({ page }, testInfo) => {
		test.skip(testInfo.project.name.endsWith('-dev'), 'preview projects only');
		const wire = await installUpdateWire(page, {
			fakes: { 'system.getUpdateCapabilities': CAPABLE_CAPABILITIES },
		});
		await page.goto('/');
		await ensureAuthenticated(page);
		await setTheme(page, theme);
		await page.reload();
		await ensureAuthenticated(page);
		wire.pushNotification({
			name: `update:os-taken-back:${STAGED_VERSION}`,
			type: 'info',
			msg: 'notifications.updateSystemTakenBack',
			key: 'notifications.updateSystemTakenBack',
			params: { version: STAGED_VERSION },
			is_dismissable: true,
			is_persistent: true,
			duration: 0,
		});
		await expect(page.getByText(`System version ${STAGED_VERSION} waited 7 days`)).toBeVisible();
		await settle(page);
		await page.screenshot({
			path: evidencePath(`take-back-notice-${theme}-${testInfo.project.name}.png`),
		});
	});
}
