import type { Page } from '@playwright/test';

import { expect, test } from './fixtures/index.js';
import { isBackendSocket } from './helpers/backend-socket.js';
import { ensureAuthenticated, navigateTo } from './helpers/index.js';

// A Wi-Fi row says so only while its uplink reads captive. A mock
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

for (const width of [390, 1280]) {
 test(`a Wi-Fi with a sign-in page says so in its own row at ${width}px`, async ({ page }) => {
  await markStationsCaptive(page);
  await page.setViewportSize({width, height: 900});
  await page.goto('/');
  await ensureAuthenticated(page);
  await navigateTo(page, 'network');
  const row = page.getByTestId(/^wifi-sign-in-\d+$/).first();
  await expect(row).toContainText("doesn't count for the box");
  await row.getByRole('button', {name: 'Sign the box in'}).click();
  // Mock mode refuses host routing rather than pretending to sign a radio in.
  await expect(row.getByRole('status')).toContainText("Join the box's own Wi-Fi");
  // It is no device on another link of the box either, so no proxy is offered.
  await expect(row.getByRole('button', {name: 'Use a proxy'})).toHaveCount(0);
 });
}
