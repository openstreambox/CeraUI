import type { Page } from '@playwright/test';

import { expect, test } from './fixtures/index.js';
import { closeDialog } from './helpers/aria.js';
import { isBackendSocket } from './helpers/backend-socket.js';
import { ensureAuthenticated, navigateTo } from './helpers/index.js';

const OPT_IN = 'Wi-Fi sign-in (experimental)';

// The card lists only Wi-Fi stations whose uplink reads captive. Uplink health is
// real-device only, so a mock worker never publishes it: mark the mock's connected
// stations captive at the socket boundary and keep every other frame real.
async function markStationsCaptive(page: Page) {
 await page.routeWebSocket(isBackendSocket, (ws) => {
  const server = ws.connectToServer();
  ws.onMessage((message) => server.send(message));
  server.onMessage((message) => {
   ws.send(message);
   if (typeof message !== 'string') return;
   const wifi = (JSON.parse(message) as {wifi?: Record<string, {ifname?: string; mode?: string; conn?: unknown}>}).wifi;
   if (!wifi) return;
   const now = Date.now();
   const uplinks = Object.values(wifi).filter((r) => r.mode === 'station' && r.conn && r.ifname).map((r) => ({
    iface: r.ifname, kind: 'wifi', state: 'degraded', reason: 'captive_portal', weight: 0,
    lastTransition: now, staleAt: now + 3_600_000, probes: {successes: 0, failures: 1}, signals: {activeAt: now},
   }));
   ws.send(JSON.stringify({uplinks}));
  });
 });
}

// The opt-in is one Settings row that opens its own dialog; the row reads the saved state.
async function setOptIn(page: Page, want: boolean) {
 await navigateTo(page, 'settings');
 const entry = page.getByTestId('settings-entry-wifiSignIn');
 await expect(page.getByRole('switch', {name: OPT_IN})).toHaveCount(0);
 await entry.click();
 const dialog = page.getByRole('dialog', {name: OPT_IN});
 const gate = dialog.getByRole('switch', {name: OPT_IN});
 if (await gate.getAttribute('aria-checked') !== String(want)) await gate.click();
 await expect(gate).toHaveAttribute('aria-checked', String(want));
 await closeDialog(page, OPT_IN);
 await expect(entry).toContainText(want ? 'On' : 'Off');
}

for (const width of [390, 1280]) {
 test(`sign-in window explains local admission at ${width}px`, async ({ page }) => {
  await markStationsCaptive(page);
  await page.setViewportSize({width, height: 900});
  await page.goto('/');
  await ensureAuthenticated(page);
  await setOptIn(page, false);
  await navigateTo(page, 'network');
  await expect(page.getByRole('region', {name: 'Sign the box in'})).toHaveCount(0);
  await setOptIn(page, true);
  await navigateTo(page, 'network');
  const card = page.getByRole('region', {name: 'Sign the box in'});
  await expect(card.getByRole('heading', {name: 'Sign the box in'})).toBeVisible();
  await expect(card.getByText(/temporarily pause VPN/)).toHaveCount(0);
  const choice = card.getByRole('combobox');
  const values = await choice.locator('option').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value).filter(Boolean));
  expect(values.length).toBeGreaterThan(0);
  await choice.selectOption(values[0]);
  await card.getByRole('button', {name: "Open the hotel's page"}).click();
  // Mock mode refuses host routing rather than pretending to sign a radio in.
  await expect(card.getByRole('status')).toContainText("Join the box's own Wi-Fi");
  await expect(card).toContainText('The sign-in window closes after ten minutes');
 });
}
