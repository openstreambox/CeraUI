<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## EVERY WIFI MUTATION SHARES ONE ADAPTER LOCK [EXISTS]

`modules/wifi/wifi-adapter-lock.ts` owns the ONLY per-adapter lock-key
derivation in the codebase, and both layers import it: the oRPC procedures
(`runGuarded` and `runGuardedDetached` in `rpc/procedures/wifi.procedure.ts`) and the hotspot
start/stop/reconfigure transactions (`wifi-hotspot-activation.ts`,
`wifi-hotspot-config.ts`).

The lock serializes; it does not say whether Wi-Fi work is still running after
the lock is released (a recorded choice, a pending AP confirmation). That is
[wifi-work-in-flight-holds-a-mutation-token.md](wifi-work-in-flight-holds-a-mutation-token.md).

**The two layers used to derive their own, and they disagreed.** The RPC layer
keyed on the adapter's registry MAC; `startHotspotForInterface` /
`stopHotspotForInterface` / `wifiHotspotConfig` /
`reconfigureHotspotForRegdomain` keyed on `wifiInterface.ifname`. Those are two
different strings for one radio, so `withDeviceLock` handed both callers the
lock simultaneously and the guard that exists to serialize an NM activation
against a station mutation serialized nothing. `wifiConnectNewProcedure`
compounded it by taking no lock at all — the one mutating procedure that skipped
`runGuarded` entirely.

- **The key is the logical owner.** A verified radio normally uses its normalized
  permanent address. Observed profile ownership resolves limited registry
  aliases and composite persisted owners to the same serialization authority.
  The existing D12 sole-radio exception supplies an owner only when no observed
  ownership resolves it. An admitted operation retains its owner while intent
  changes, so Stop, policy retry and identity transfer cannot use different
  keys for the same operation. Interface names never become lock authorities.
- Profile policy rechecks current row aliases after its awaited profile read.
  `withWifiAdapterPolicyLocks` retains those aliases through owner binding,
  deactivation and checked writes using the existing adapter lock primitive.
  A conflicting admitted operation defers the pass without NM effects or
  degradation; unrelated rows remain independent. The already-held logical
  owner is not reacquired.
- **It is the normalized owner string, no prefix.** It shares the process-wide
  `withDeviceLock` registry, so prefixing would silently stop matching a key an
  existing caller already holds.
- **An unresolvable adapter runs UNGUARDED, deliberately.** Both guards run
  `op` when the device id / connection uuid names no known radio: there is no
  adapter to contend for, and refusing would be dishonest in the other
  direction.
- **Connect, connectNew and forget hold the lock while their NetworkManager
  work runs** (`runGuardedDetached`). `handleWifi` returns a promise that
  resolves when the radio no longer needs the lock: after the nmcli join or
  activation, a timed-out activation's settlement, and for a successful join
  the new profile's MAC binding and the saved-list refresh the recorded choice
  reads (a slow profile sweep therefore keeps the radio busy a little longer
  after a successful join; when the refresh does not commit a complete list,
  the join is still reported but its choice is not recorded against a stale
  one); or after Forget's deletes, whose target set is read in the same tick
  the locks were taken. The reply is sent as soon as the lock is
  taken; awaiting the work first would hold it past the client's 30 s call
  timeout, since a saved Connect's nmcli runs up to the process deadline. The
  scan and saved-list refresh, the terminal `wifi` frame and recording the
  operator's network choice run from `afterWifiAdapterLockRelease`, which
  starts them the moment the outermost lock is released, outside the owner's
  context and before any later request can take the radio. The choice is
  recorded first and synchronously there, so its sequence follows lock order
  and an older operation whose refresh stalls cannot outrank a newer choice.
  The diversity writer then takes the radio's lock for its own short profile
  write, as it always did, so a request arriving in that moment can still see
  DEVICE_BUSY.
  Every Connect and join path ends in one terminal frame, sent after release,
  including an unexpected throw; Forget sends none, its refreshed saved list is
  the result.
  Releasing the lock at dispatch, as before, let a hotspot start or a mode
  restore take the radio while NetworkManager was still activating the
  station; NetworkManager applies whichever activation came last, so the
  operator saw "connected" and then an access point, with no refusal.
- **Which radios are locked.** A saved Connect locks and activates (`ifname`)
  the one radio `wifiConnectRadio` names: the adapter the request names as
  `device`, if it lists the profile. A request that names none gets the radio
  the profile is active on, else the first that lists it and does not run the
  hotspot. An unbound profile is listed on every radio, so the lock and the
  activation must not resolve it separately. A Connect whose `device` cannot
  take the profile is refused. Forget locks
  every radio that lists, in `saved` or `savedAll`, or has active, a profile it
  deletes, same-SSID siblings included (`wifiForgetRadios`,
  `withWifiAdapterLocks`). Disconnect takes the lock
  inside `wifiDisconnect`; scan still holds it across dispatch only.
- **A request nmcli gave up on is settled before the lock is released, best
  effort.** An nmcli `-w` deadline (exit 3) or the process deadline does not
  cancel the daemon's activation. While the lock is still held, the radio's
  current activation of the requested network (the requested uuid, or for an
  SSID-only join a station-mode profile of that SSID) is read. When still
  pending, it is taken down by that exact active path with
  `nmDisconnectActivation(..., { pendingOnly: true })`, whose D-Bus step reads
  the state again right before `DeactivateConnection` and refuses an
  activation that has completed by then; a refusal is observed again (same
  uuid, path and daemon run) and a completed activation reported. Deactivating also blocks that profile's
  autoconnect until it is activated again. One that completed is reported as
  joined only when the request named its uuid; an SSID-only match is left as
  it is and the join still reports its failure. A request that reached
  NetworkManager ended any activation already pending on the device, so a
  pending match is this request's; the residual case is a request nmcli never
  delivered within the process deadline while an older activation of the same
  network was pending. When the radio cannot be read, the path changed between
  reads, or the teardown is refused, the activation is left and a warning is
  logged.

`tests/wifi-station-lock-span.test.ts` holds each station handler's nmcli
step open and proves the radio stays locked (a hotspot start answers
DEVICE_BUSY) until it answers and free while the refresh runs, checks that no
station result frame leaves while its radio is held, covers the radio choice
for a profile two radios list, Forget's multi-radio lock (also a sibling only
in `savedAll`), the choice order behind a stalled refresh, the terminal frame
after an unexpected throw, and the timed-out connect and join settlement
(completed, pending, completing at teardown, successor path, another network,
a same-name AP, an SSID-only completed match).

Coverage: `tests/wifi-adapter-lock.test.ts` — the two layers' derivations
compared for string equality AND both CALL SITES proven to refuse under one
externally-held key, plus the `connectNew`-versus-hotspot-start race asserting
the refused op dispatched ZERO nmcli and the admitted one observed the first
op's terminal state. Rule-E proof captured in both directions: reverting the
activation key to `ifname` reddens the first test, and un-guarding
`wifiConnectNewProcedure` reddens the second.

### …AND A HOTSPOT TOGGLE NEVER CLAIMS MORE THAN NM HAS CONFIRMED [EXISTS]

`withDeviceLock` is **NOT re-entrant**, and sharing ONE key between the RPC layer
and the transactions is exactly what exposed that. The hotspot procedures
dispatched INSIDE `runGuarded`, so the outer lock was still held when the
transaction reached `withDeviceLock` — and a `void` does not help, because an
async body runs SYNCHRONOUSLY up to its first `await` and the busy check is
before any await. On a real device **every** hotspot start/stop/configure refused
ITSELF with `DEVICE_BUSY` while the procedure ignored the result and answered a
fabricated `{ success: true }`. Nothing caught it: no test asserted the
dispatched outcome.

| Procedure | Lock posture |
|---|---|
| connect / connectNew / forget | `runGuardedDetached`: reply once the lock is taken, lock held until the handler's nmcli work and terminal frame are done |
| disconnect | locks inside `wifiDisconnect` around the path-checked down |
| scan | `runGuarded` across dispatch |
| `hotspotStart` / `hotspotStop` | NO `runGuarded`: an `adapterBusy()` admission PROBE (acquire+release), then AWAIT the transaction and return its typed outcome |
| `hotspotConfigure` | NO `runGuarded`: same probe, then AWAIT the shared configuration transaction before returning its existing acknowledgement shape; terminal-frame handling remains attached |

**The probe is required, not decorative: two id→MAC resolutions exist and they
disagree.** `getMacAddressForWifiInterface` reads `getWifiIdToMacAddress()`;
`wifiAdapterLockKeyForDeviceId` scans the registry by `.id`. A caller that
resolves a lock key but not a MAC would be answered `no-device` where
`DEVICE_BUSY` is owed.

**`modules/wifi/wifi-hotspot-outcome.ts` is the ONE builder of a
`wifi` → `hotspot.start` / `hotspot.stop` frame**, and it BROADCASTS: the path
that most needs a terminal (the bounded NM confirmation) settles from a monitor
event or a backoff poll with no requesting socket in hand. **Exactly ONE
publisher per exit path** — refusals from `wifiHotspotStart`, the already-active
short-circuit from `startHotspotLocked` (nothing was dispatched, so no
confirmation will ever settle), confirmed/never-confirmed from
`registerPendingConfirmation`, every stop outcome from `wifiHotspotStop`, and an
unexpected throw from the `.catch` arms in `handleWifi`. `wifiHotspotStart`
deliberately does NOT publish on success — that would resolve the operator's op
before NetworkManager has answered.

Start retains the optional UUID from its dispatch and echoes it on the
terminal frame, including deferred monitor settlement. No UUID is added for
older callers or to Stop. When Start detects a replacement after a saved
profile's Up, it compares the captured profile and active path before Down
under the owner lock. A failed or unverified cleanup reports `radio-changed`
with `deactivation-failed` so the dialog cannot claim the AP is off.

Once Start has returned acceptance and released its lock, Stop treats
activating as a teardown target even before observed AP success. It retires
confirmation before downing the selected UUID and waits for the down result.
NM refusal remains deactivation-failed, not Stop success. While create/up is
still holding the lock, Stop remains DEVICE_BUSY without NM or intent effects.
Stop captures its selected UUID before the awaited autoconnect write and passes
it through teardown. Observer expiry and failed down may clear the UI transition,
so inactive shortcut success requires a fresh NM uuid,active inventory proving
the captured UUID inactive or absent. Active/activating or unknown activity takes
normal down. A committed down with lost reply can complete its retry from that
inactivity proof; a failed down must be attempted again. No separate obligation
registry is involved.

**A state broadcast is not a terminal outcome.** `giveUp()` already called
`broadcastState()`, which says "still a station"; it does not say the START
failed, so the keyed op could only expire on its TTL. Hence `not-confirmed`,
which is deliberately NOT `activation-failed` — NM accepted the activation and
never reported the AP up, which is a different thing to tell someone.

`accepted: true` on the reply means "a terminal frame follows", never "the access
point is up". Wire contract: `hotspotToggleErrorSchema` (six members, none
collapsible) + `hotspotToggleOutputSchema` in `@ceraui/rpc`.

Discovery retains published device IDs while it awaits NetworkManager reads.
A completed pass normally prunes IDs whose mappings it did not refresh, which
includes observed degraded rows. During a roster swap it also retains mappings
whose keys were observed. When NM confirms an AP before its network-interface
snapshot arrives, the steering wait binds the first
observed incarnation of that AP and still rechecks the exact NM activation
before reporting readiness. A change after that first incarnation cancels the
wait.

Transition ownership begins before awaited NM activation. The shared
`beginHotspotTransition` cancels and removes previous confirmation observers
and sets the new flag in one synchronous operation under the adapter lock.
Registration after NM acceptance adds proof observation without reacquiring
ownership. An older observer cannot retire a newer unregistered transition;
an unsuperseded observer still retires its own abandoned target.

Start keeps the adapter lifetime proof separately from the one-shot request
record. Before acting on a confirmed lifetime mismatch, the observer takes
the original owner's adapter lock and verifies that the same pending entry
still owns the exact profile and active instance. Down names its captured
active path (`nmcli connection down apath`), so a delayed observer cannot stop
a successor activation of the same profile. Failed Start
rollback merges only its own projection against the current cache.

Bound credential publication parks the old keyfile and publishes with a
no-replace link. It rechecks the staged inode and submitted bytes after the
final radio permit and after load readback. Before load, a refusal restores
only into a vacant pathname; on conflict the backup is retained and logged.
Start rollback never sends UUID Down without a captured activation path.
Deleting a first profile also requires fresh evidence of inactivity, even
after acknowledged Down. Hybrid Start, its confirmation observer and
Configure use the original AP leg in `wifiOperationGuard`, not a newer
roster entry. Deferred failure calls `releaseHybridLeg` under the owner
lock with the allocator receipt, even when Down was not acknowledged.
Busy or unreadable legs retain a bounded reconciliation obligation. An idle,
still-owned leg regains its prior autoconnect; a successor's selection is
untouched. The protocol contract lists the residual windows. A Start
attempt UUID only correlates terminal output and grants
no authority to mutate or release a radio. It is a recorded deviation from
plan todo 24; see the [protocol contract](../../../../docs/WIFI-INCARNATION-PROTOCOL.md).

The adapter-mode wrapper places a bounded terminal watchdog around that promise.
If the delegated publisher is lost entirely, the mode operation settles once as
typed `not-confirmed`; a late publisher is fenced and cannot emit a second mode
terminal. This does not change admission or re-enter the per-adapter lock.

**`runWifiNew`'s `ok:true, uuid:undefined` is AMBIGUOUS, not failed.** It emits
`{new:{error:"ambiguous"}}` and retains uncertain profiles. Failed replies also
do not establish exclusive profile ownership; neither outcome deletes profiles.

Both `publishOutcome` deps are OPTIONAL so the existing suites' exact dep objects
still typecheck; production wires them in the `default*Deps`. Coverage:
`tests/wifi-hotspot-terminal-outcomes.test.ts` (11 tests — every typed refusal,
both accepted-path settlements, both stop outcomes, the RPC caller's typed
reply, and the two station-join frames). Rule-E: all 11 fail on the pre-fix tree.


## Saved connection refresh ownership

`wifiUpdateSavedConns` assigns each invocation a unique token and builds saved/savedAll maps on private adapter shadows. It publishes synchronously only after all profile reads settle, while that token is still current and the complete adapter registry still contains the captured object identities. A newer refresh or replaced/removed/added adapter withholds publication. Previous complete maps remain visible during reads and list failures. Hotspot handling remains separate. Deferred-list and profile-read regressions live in `tests/wifi-saved-connection.test.ts`.

## Failed station joins retain uncertain profiles

Failed joins have no cleanup entry point or deletion dependencies. Timestamp zero,
a returned UUID and an activation failure do not prove exclusive ownership by a
failed attempt. Failed and ambiguous joins can leave profiles behind; explicit
Forget remains the deliberate deletion path. Production-handler regressions in
`tests/wifi-profile-retention.test.ts` hold two joins in flight and verify staged
and pending profiles survive both refusals, with available or unavailable
profile-list transport.

Failed and ambiguous join replies dispatch a best-effort saved-profile refresh and status broadcast after the terminal reply. This reconciles retained profiles into `saved`/`savedAll` for explicit Forget, including same-SSID siblings, without waiting for profile-list transport availability before reporting refusal. Refresh failures are logged and never turn the refusal into success.

Saved-profile refreshes stage a complete replacement before changing either cache. A missing or throwing detail read leaves the previous snapshot intact. A generation shared by every refresh caller prevents an older listing or detail read from committing over a newer request, and adapter-object checks reject a replaced roster. The post-refusal status broadcast runs only after a complete current snapshot commits. AP discovery remains independent of station snapshot publication, while replies from a superseded refresh cannot dispatch AP work. Deferred-list/detail and per-profile failure regressions cover these publication boundaries.

Station discovery uses `isSupportedWifiIfname`, not a numbering convention.
It retains the `wl*` fallback and admits kernel-confirmed radio candidates
with other names. The periodic interface parser must register their
MAC even while disconnected, before the running/IPv4 gate; otherwise a scanned
radio remains degraded and cannot resolve its numeric station join target.

A password retry reuses a saved UUID only when the requested security advertises
a WPA/WPA2 personal leg (including WPA2/WPA3 transition mode) and a fresh profile
read confirms `802-11-wireless-security.key-mgmt=wpa-psk`. Compatibility is
resolved before any secret write. The retry updates PSK and activates the same
profile on the requested interface; a failed update stops before activation.
An incompatible same-SSID SAE profile remains untouched. WEP, enterprise, open,
unknown security and unreadable profile security use the established
`device wifi connect` path without a direct PSK write into the saved UUID.
SAE-only requests keep their separate add/activate path. Authentication refusal
text is read from both output streams.

### Native automatic-fallback qualification

Keep the known-good profile eligible when measuring fallback from a bad join.
NetworkManager 1.52.1 marks the active profile blocked for `user-requested`
when `device disconnect` is used. Setting the device's `autoconnect` back to
`yes` clears the device block, but does not clear that profile block. A profile
can still appear in `AVAILABLE-CONNECTIONS` and have `connection.autoconnect=yes`
while blocked internally. Waiting for the retry timeout does not establish that
this separate user-request block has cleared.

For an explicit-join trial, first prove the good profile connected, then activate
the bad profile directly, without disconnecting the good one first. Its
deactivation should report `new-activation`, not `user-requested`. For an
automatic-priority control, create fresh eligible profiles with autoconnect
disabled, then enable the bad profile followed by the good one, without any
manual disconnect. Prove the good credentials separately and preserve both
UUIDs throughout the failed-join trial. Do not assume that toggling a profile's
autoconnect clears an internal block; verify native policy evidence.
Record native activation/failure timestamps and debug policy block reasons;
cached scan rows alone do not prove autoconnect eligibility.

Use an isolated NetworkManager, D-Bus, supplicant and simulated access points
for host controls. Simulated timing on another NetworkManager version does not
replace on-device qualification. Do not change retained-profile priority,
retry counts, secrets policy or deletion behavior to compensate for a
qualification setup that suppressed the fallback profile.
