## WI-FI WORK IN FLIGHT HOLDS A MUTATION TOKEN [EXISTS]

`modules/wifi/wifi-mutation-tokens.ts` records Wi-Fi changes that are under
way. Code that must not act on a radio while a person or another part of
CeraUI is changing Wi-Fi reads `wifiMutationSnapshot()`: the open tokens with
their source and start time, a `generation` that advances on every token
taken (so a reader sees work that began and ended since it last looked), and
`lastReleaseMs` on the monotonic `getms()` clock. Tokens never refuse, delay
or serialize anything; the adapter lock
([every-wifi-mutation-shares-one-adapter-lock.md](every-wifi-mutation-shares-one-adapter-lock.md))
still does that.

**Who takes one, and when it ends.**

- **Every Wi-Fi command procedure**, through `wifiMutation(source)`
  (`rpc/middleware/wifi-mutation.middleware.ts`), which must be the first
  `.use` of the chain: before `wifiRequestAdmission` and any handler await. It
  is released when the handler returns. Read-only procedures (status, scan,
  adapter modes) take none. A source test fails when a procedure is added
  without it.
- **Work that outlives the reply holds a second, overlapping token**, taken
  in the same step that starts the work, released when the work settles:
  `runGuardedDetached` (Connect, joins, Forget) until the handler's lock-held
  work ends; `beginOperatorChange` in `wifi.ts` until the operator's choice is
  recorded, which happens after the lock is released; hotspot reconfiguration
  until its transaction ends; a hotspot start's profile prune; switching
  Wi-Fi roaming off (`roaming-off`) until its locks are off the radios, or it
  has given up on them. That includes a sweep of what an earlier start left,
  also one that the start itself began. The roaming code leaves that source out of its own snapshot
  (`wifiMutationSnapshot("roaming-off")`), or its sweep would wait for itself.
- **A hotspot activation awaiting confirmation** (`registerPendingConfirmation`)
  holds `hotspot-activation` until it is confirmed, given up (including a
  borrowed AP leg's hand-back), superseded by a new transition or replaced.
  This covers starts from the procedure, the mode change and the boot restore.
- **Automated actors take one only at the step that changes something**: the
  diversity check's move, restore and priority marks (also a choice written
  late because the radio was busy), the reconciler's profile actions and
  pending teardowns, the automated hybrid AP stop after a station roam, the
  boot restore's dispatched start, and the limited restore from its first
  change (creating the AP interface, or its Up). A pass that only reads, or a
  restore that waits (setup marker, streaming) or is refused before its Up,
  takes none: a token on every discovery pass would make Wi-Fi look busy all
  the time. The reconciler's writes and Downs open their token from the
  `onDispatch` hook of `nmConnSetFields` and `nmDisconnect`, which runs once
  the last permit, receipt and state check has passed, right before nmcli or
  the D-Bus `DeactivateConnection` call, and holds it until that call returns.
  A refused permit, a missing receipt or a Down that is already done counts
  nothing, so retries of a step that cannot act do not keep Wi-Fi busy.
- **When nmcli gives up, NetworkManager does not.** A diversity activation or
  a limited restore Up that nmcli abandoned keeps a token until
  `waitForWifiDeviceSettled` (`wifi-device-settled.ts`) reads a state that
  ends an activation (unmanaged, unavailable, disconnected, activated or
  failed), at most 60 s on the monotonic clock. An unreadable or "unknown"
  state keeps waiting.

**Rules.** Take the token synchronously before the first await of the work it
covers. Release it from a `finally` or a settlement callback, never on a
reply. A release is idempotent. When adding a Wi-Fi mutation path, add its
token and a test that fails without it (`tests/wifi-mutation-tokens.test.ts`).

## Recovery scan assist

Set `wifi_recovery_scan_assist` to `true` in the backend runtime config before
starting the backend to opt in. The assist requires an observed NetworkManager
link-loss transition after the last usable infrastructure link and a compatible
saved autoconnect profile previously observed in use. It waits five seconds from
the loss, allows one scan attempt per 30 seconds across the box and expires
after ten minutes. NetworkManager chooses and activates the profile.

The assist reads the mutation generation before dispatch and yields to existing
adapter locks, scans and reservations. It does not acquire a lock or hold a
mutation token. Manual Wi-Fi work can proceed while an accepted scan finishes
in NetworkManager. A scan reply is distinct from a later `LastScan` advance.
The assist pauses for activation. When an infrastructure link returns, the
episode keeps its slots for the radios that are still down until each is
usable, the original ten-minute limit passes or none stays eligible. A radio
that returns leaves the episode. Its next loss starts a new episode only once
no link is left.

A final kernel PHY read follows the fresh NetworkManager device read. The
supplicant scan check follows that read and the budget reservation, so a scan
that starts during either step can defer the slot. The budget records the
cooldown at dispatch. If the backend restarts with a reservation whose dispatch
time is unknown, it waits a full interval and still checks for a scan in flight.
The outstanding scan and cooldown live in the private runtime directory.

A new loss starts a new five-second wait, even if the brief return fell between
reads. Editing a saved profile retires the proof from its current activation.
NetworkManager also reports a profile as updated when only its secrets were
read, so the assist compares the saved settings before it retires a proof.
An idle observer listens to NetworkManager signals and schedules periodic
observations only during an outage or to recover an unavailable transport.
