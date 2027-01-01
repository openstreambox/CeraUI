<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## HOTSPOT QR SURFACE — ONE QR, AND IT IS ESCAPED [EXISTS]

`HotspotDialog` renders exactly ONE QR: the WiFi-join code carrying the live
hotspot credentials (`generateWifiQr`, gated on `isActive`). **Do not add a second
one.**

The connect-your-phone section (#67 Phase-0) that used to sit beneath it — a
device-access QR encoding `http://<gatewayIp>/` so a joined phone could open
CeraUI — is REMOVED by explicit product decision after live board QA: two QR codes
in one dialog read as noise, and the operator has to join the hotspot before the
second one is reachable anyway. The removal took its whole stack with it, all of
which had exactly one consumer: `ConnectPhoneSection.svelte` + its test, the
`connect-phone.visual.spec.ts` e2e, the `wifi.hotspotInfo` RPC (procedure, router
registration, `client.ts` binding, `HotspotInfoOutput`/`HotspotInfo` schema,
`modules/wifi/wifi-hotspot-info.ts`, and its backend test), and the five
`network.hotspot.connectPhone*` / `deviceAccessQrLabel` / `navigateManuallyNote` /
`hotspotOffPrompt` i18n keys across all 10 locales.

`generateDeviceAccessQr` is deliberately UNTOUCHED — it is a shared helper with
three other live consumers (`NetworkIngestSection`, `SourceSection`,
`CloudRemoteDialog`) and nothing to do with the hotspot.

**`generateWifiQr` escapes the four WIFI-QR reserved characters.** The payload is
`WIFI:T:<enc>;S:<ssid>;P:<password>;;`, and the de-facto standard ZXing (and every
phone camera that follows it) parses `\`, `;`, `,` and `:` as field structure — so
a hotspot name or password containing one of them must carry a backslash before it
or the scanner reads a field boundary mid-credential and joins the wrong network,
or none at all. Nothing validates the hotspot name/password against those
characters, so this is reachable by any operator who picks one. `escapeWifiQrField`
does it in ONE pass over a character class, and that is load-bearing: escaping the
four in sequence would re-escape the backslashes the earlier steps just inserted.
Coverage: `NetworkHelper.test.ts` asserts the EXACT payload string handed to the QR
encoder — including a plain-alphanumeric regression guard proving today's board
credentials are byte-unchanged.

**A WPA3 hotspot's code is `WIFI:T:WPA;R:1;…`, never `T:SAE`.** The WPA3
specification keeps `T:WPA` for every network with a password; `R:1` marks it as
WPA3 only, which matches the box's SAE-only mode. `T:SAE` is not in the
specification, and a phone that does not know it refuses the whole code
([KDE bug 514026](https://bugs.kde.org/show_bug.cgi?id=514026)). Parsers must
ignore fields they don't know, so an older phone reads plain `T:WPA` and still
needs WPA3 support of its own to join. WPA2 and an unset mode keep their
payload byte for byte. `hotspotQrSecurity` is the one place that decides this.

**The QR is hidden until asked for (D16 S step).** Both Wi-Fi join surfaces, the
hotspot dialog and the phone Home's join step, render it through
`$main/network/WifiCode.svelte`: an empty same-size frame plus **Show code**
(`aria-expanded`/`aria-controls`), the off-camera line while shown, and a self-hide
after `WIFI_CODE_SHOW_MS` (2 min), on window blur or a hidden page, on a password
change and on a join. Screens that should carry no QR (`showPhoneQr` false: phone
widths, the kiosk) pass `qr={false}` and get the join line and New Wi-Fi password
only. The card is still the ONE hotspot QR.

**Join notice, no new notification type.** `$lib/stores/hotspot-joins.svelte.ts`
diffs the `hotspot.clients.stations` roster each wifi snapshot carries
(`$main/network/hotspot-joins.ts`: first reading is a baseline, an address counts
once per page) and calls the existing `svelte-sonner` toast, unless a `WifiCode`
card for that same hotspot is mounted, which shows "A new device joined · just
now · Not mine?" in place. Every join carries its access point (wifi device key
and radio `incarnation`); each card is bound to one hotspot through its `owner`
prop and shows, registers for and renews only that hotspot. With two hotspots up,
a join on A never appears on B's card and never offers B's renewal; with no card
for A on screen, the toast says it.
The backend makes it prompt and honest: `wifi-hotspot-station-events.ts` runs
`iw event` (spawn site `wifi.iwStationEvents`) only while a hotspot is up and turns
nl80211 `new station`/`del station` lines on an AP interface into roster reads (now,
+1 s, +3 s), and `parseIwStationDump` skips `authorized: no` stations, so a phone
with a wrong password is never counted as joined.

**New Wi-Fi password** (`$main/network/hotspot-new-password.ts`) re-sends the live
name, channel and security with a fresh `generateHotspotPassword()` through
`wifi.hotspotConfigure` under the Save key; NetworkManager restarts the profile, so
every client drops. The card asks first and names that cost, plus
`network.hotspot.newPasswordStreaming` (traffic through the box from those devices
stops until they join again) when `mayCarryStream` says a stream may be going
through the box. The power dialog keeps its own `live.phone.powerOffCost`. In the hotspot dialog a completed renewal also replaces the editable
password, so a later Save cannot restore the revoked one. The dialog keeps a
reactive renewal record bound to its form binding (radio, link, dialog session),
the config key and the op attempt (`getOperationAttempt`). Only that attempt can
write the field: as soon as its `hotspot.config` confirmation arrives, or live
credentials on the bound radio already carry the new password, without waiting
for the dispatch ack (the confirmation re-enables Save, so waiting would leave a
gap in which Save re-sends the revoked password). A timeout writes the field
too, so a later Save completes the renewal instead of undoing it. The ack only
drops a refused dispatch. An operator edit of the password field wins; close,
rebind, failure or a replacing dispatch drops the record.

