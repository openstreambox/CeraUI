import type { Page } from '@playwright/test';

import { expect, test } from './fixtures/index.js';
import { closeDialog } from './helpers/aria.js';
import { isBackendSocket } from './helpers/backend-socket.js';
import { ensureAuthenticated, navigateTo } from './helpers/index.js';

const OPT_IN = 'Wi-Fi sign-in (experimental)';

// The card lists only connected Wi-Fi stations whose uplink reads captive. A mock
// worker publishes neither: its radio rows carry no mode and uplink health is
// real-device only (its login snapshot holds an empty uplinks list). At the socket
// boundary the backend's own uplinks frames are dropped, connected rows become
// stations, and their uplinks read captive; every other frame stays real.
async function markStationsCaptive(page: Page) {
 type Radio = {ifname?: string; mode?: string; conn?: unknown};
 type Frame = {uplinks?: unknown; status?: {wifi?: Record<string, Radio>}};
 await page.routeWebSocket(isBackendSocket, (ws) => {
  const server = ws.connectToServer();
  ws.onMessage((message) => server.send(message));
  server.onMessage((message) => {
   const frame = typeof message === 'string' ? (JSON.parse(message) as Frame) : undefined;
   if (!frame) {
    ws.send(message);
    return;
   }
   if ('uplinks' in frame) {
    delete frame.uplinks;
    if (Object.keys(frame).length > 0) ws.send(JSON.stringify(frame));
    return;
   }
   const wifi = frame.status?.wifi;
   if (!wifi) {
    ws.send(message);
    return;
   }
   for (const radio of Object.values(wifi)) if (radio.conn && radio.mode === undefined) radio.mode = 'station';
   ws.send(JSON.stringify(frame));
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
  await expect(card).toContainText('The box keeps the sign-in window open for up to ten minutes');
 });
}
