<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## THE STREAMING-ADMISSION ↔ MODEM-LIFECYCLE INTERLOCK [PARTIAL]

`modules/streaming/lifecycle-admission.ts` is a process-wide, fail-fast lease with
exactly two mutually-exclusive holders — `"streaming"` and `"modem-transition"`.
Acquisition never waits. The Start orchestrator waits within a single budget
for a dead-bearer link teardown and for active per-device mutation leases to
release before asking for admission. A Start on a live stream is a duplicate and
does not wait.
A USB-composition switch re-enumerates a modem and tears its bond link down
mid-flight, so it must never overlap a stream, in EITHER order.

**`getIsStreaming()` cannot express the dangerous half of that.** It is false for
the whole ADMISSION window — from the moment a start is admitted until the engine
confirms PLAYING — which is exactly the window a transition must not land in: by
then `startStream` has already spawned `srtla_send` against a link list a
re-enumeration is about to invalidate. The interlock covers that window; the live
guard covers the rest. Nothing else changes: `modems.setUsbMode`'s existing
`getIsStreaming()` gate is untouched.

- **The acquisition point is load-bearing.** It sits in
  `stream-session-orchestrator.ts` `start()` AFTER the `state !== "idle"`
  duplicate-start rejection — so a genuine duplicate keeps its own `busy` →
  `START_IN_PROGRESS` instead of decaying into a generic lease-busy answer — and
  BEFORE the attempt goes in-flight (`generation`/`active`/`starting`). It is at
  the ORCHESTRATOR rather than in `streaming.procedure.ts` because all five
  launch origins (ui / autostart / remote-control / set-profile / restoration)
  enter through that one mutex.
- **Refused as a typed, non-retriable `failed` StartResult** carrying
  `code: MODEM_TRANSITION_ACTIVE`, which `startResponse` surfaces as the wire
  `error`. `leaseRefusal()` is the ONE table both directions read, so the
  streaming side and the modem side can never disagree about what happened; the
  modem side's token is deliberately the SAME `streaming_active` the procedure
  already answers for a LIVE stream.
- **Released in a `finally`, and idempotently.** Release is keyed on a per-grant
  TOKEN, not on the holder, so a double-release and a stale `finally` are no-ops
  rather than a way to free whoever holds it now. Note the coverage subtlety a
  mutation exposed: a throwing LAUNCH is caught by the retry runner and returned
  as a typed `failed`, so it exercises the ordinary return path — the `finally`
  needs its own fixture (a dep that throws mid-admission).
- **`admitLifecycle` is an OPTIONAL orchestrator dep, wired only at the
  production singleton.** The lease is process-wide. The pinned Bun 1.4.5 `--parallel`
  runs files in isolated worker processes, but tests within each file still
  share module state: a pending start can strand later admissions in that file.
  Keep explicit lease cleanup and use a per-file `mkdtemp` root for persisted
  fixtures; worker isolation does not isolate shared filesystem paths.

**USB-composition changes take the per-device mutation lease** through
`modems.setUsbMode`. Other holders of the same lease include modem registration
work, operator mutations, remote reconfiguration and disruptive helper jobs.
Every Start waits for their release within the Start budget. The device begins
some of this work itself, for example setting up the profile of a SIM that became
readable late, and a refused Start of a connection restart or a live profile
switch would leave the stream it had just stopped down. Journal-only keys
exclude other writers of the same device without holding Start, unless upgraded
to a full mutation lease. Remote self-fencing takes the global `"modem-transition"`
holder and retains immediate refusal.

A published `armed` or `executing` row with a matching live mutation lease is
part of that wait. The journaled mutation holds the lease through the block
refresh, so the Start observes the resulting publication before admission.
An unresolved row without that live lease still refuses Start as
`mutation_blocked`. A change that is still running when the budget ends refuses it
as `modem_transition_active`.

**The dead-bearer reconnect takes it across its `down`** (`tryAcquireLinkTeardown`,
called from `modules/modems/dead-bearer-recovery.ts`). The reconnect's own
background lease (`withBackgroundModemLease`) is a journal-only key, which this
interlock does not count, and its owner reads await; without the hold, a Start
admitted during those reads launched onto a link that went down a moment later.

- **Before the `down`**, with no await in between, the reconnect checks that the
  stream state and the count of started streams (`startedStreamCount`) are
  still what its reads began with, takes the interlock and marks the link pending
  in `network/link-teardown-pending.ts`, which `isBondCandidate` refuses (a CLAT
  TUN through its modem). A changed stream or a held interlock skips this poll.
- **Until it settles.** The hold lasts until NetworkManager shows the device has
  let go of the connection (disconnected, or carrying another one), at most
  `LINK_TEARDOWN_MAX_HOLD_MS` (6 s), and releases itself at that bound whatever is
  still awaited. A device still activated with this connection counts as "the
  `down` did not take" only at the bound, because an `nmcli` that gave up
  (exit 3) can leave NetworkManager about to deactivate. Settled or not taken:
  the pending mark is lifted. Not settled (an `nmcli` timeout, a device stuck
  deactivating, an unreadable device): the link is re-marked at the outcome, no
  `up` follows, and a status poll lifts the mark only once it reads the device no
  longer deactivating. Status polls are not serialized, so a poll skips links
  whose teardown is still in flight, and keeps watching an unsettled teardown's
  link on every poll, re-marking it while the device reads deactivating. A
  failed device lookup or state read keeps the mark (`findModemNmDeviceForConnection`
  tells "no device" from "unreadable"). A poll lifts marks no profiled modem owns
  (re-enumerated without a profile, or gone) and marks whose profile
  NetworkManager says no device carries. Accepted residual: a profile-less modem
  that re-enumerates on the same interface name loses the mark. At startup, right after modem discovery, a scan marks
  any modem link NetworkManager still shows deactivating, so a backend that
  restarted mid-teardown does not offer it to the bond either. Accepted residual:
  a Start in the seconds before that scan finishes at boot.
- **The `up`** follows only onto a free device (disconnected, no active
  connection), checked right before; another profile that activated after the
  `down` is left alone, as is a device that is not yet free. The `up` itself is
  not held: it is an ordinary background dial. Accepted residual: an NM
  autoconnect between that check and the `up`.
- **The outage hold** restarts after a skip caused by stream activity and
  whenever a stream started since the outage began, so a stream that came
  and went between two polls is not counted as quiet time. A Start that fails
  does not restart it, because nothing went out on any link: on a box whose only
  modem is up without data every try to bring the stream back fails, and those
  tries used to put off the reconnect they were waiting for. A skip because another
  modem change holds the interlock (`linkTeardownRefusal() === "transition"`)
  neither restarts nor counts. At most `DEAD_BEARER_MAX_HOLD_RESTARTS` (3) restarts
  per outage, counted afresh when the outage ends: a stream flapping at every
  eligible poll would otherwise keep a dead link dead. Past the cap only the
  checks before the `down` still apply.
- **No reconnect without a network.** ModemManager keeps a data session, and the
  modem state `connected`, while the 3GPP registration reads `searching`. A
  reconnect then can only fail, and it takes down the session that would have
  carried data again as soon as the network was back. So the reconnect also
  needs a registration other than `searching`, asked again under the lease, and
  the outage hold counts from the first look with a network. So does the 45 s
  hold before each step of the check that follows a network-type write or a
  module restart: its reconnect and its ModemManager restart. The row goes on
  saying that no data gets through.
- **A hand-entered APN after the stream.** Its network may answer no probe, so
  the data of a stream proves such a profile for that stream alone. A connection
  that had carried in it and went silent while it ran, or was lost with it, may
  still be reconnected afterwards. The same activation must be readable again
  under the lease. Sending the disconnect spends the attempt even if it fails.
  A carrier page, a Stop, a missing camera and a local restart failure do not
  establish silence. After a loss, another working uplink rules out this inference.
  On a sole modem whose network answers no probes, a receiver outage can still
  lead to one reconnect after the stream ends.
- **A waiting Start.** A Stream Start uses a bounded wait for this hold, and no
  new teardown begins while it waits. A release wakes Start to check the holds
  again. Operator Stop and a raised replay barrier also wake the waiter. The
  waiter removes its listeners on release, interruption or timeout. Engine-less
  forwarding is refused for the span and retried by the forwarding listener's
  backoff. A journal-only holder by itself never refuses a Start.

**The refusal has its OWN failure class and its own operator copy.**
`MODEM_TRANSITION_ACTIVE` used to ride the generic `start_invalid` class, which the
frontend renders as "The stream configuration or device is invalid. Check your
settings." — wrong advice for a modem that is merely re-enumerating, and the reason
the class split exists. `START_FAILURE_CLASSES` gained `modem_transition_active`
(non-retriable on every phase: the Start has already waited for the change, and
an automatic retry would race a mutation of the very links the start is bonding),
with copy in all 10 Paraglide catalogs
(`live.startFailure.class.modem_transition_active` +
`notifications.streamStartModemTransitionActiveFailed`).

Coverage: `tests/streaming-lifecycle-interlock.test.ts` — the primitive's refusal
table and both exclusion directions, race order A (a start during a transition is
refused and NEVER launches), race order B (a transition during an admitted start
is refused until it settles), the duplicate-start ordering lock, finally-release
under a throw, the idempotent/stale release, and the production `streaming.start`
wiring driven through the REAL procedure. The same suite pins that a Start during a
link teardown waits and is then admitted, that it asks again after every wake,
that no teardown begins while it waits, that a spent budget refuses it as
`modem_transition_active`, that a wall-clock step does not end the wait, that a hold
releases itself at its bound, that the test
reset wakes waiters, that a teardown is refused during an admission, and that an
operator Stop during the wait cancels the Start. It pins that a Start of every
origin waits for a running per-device mutation, that one on a live stream answers
`busy` at once, that a row which lost its lease still refuses, and that a change
which outlasts the budget is reported as running, not as failed.
`tests/connection-restart-claim.test.ts` pins that a connection restart during a
modem's registration brings the stream back.
`modules/modems/dead-bearer-recovery.test.ts` pins a Start admitted, a stream gone
live, ended, or admitted and ended during the owner reads, restoration during the
`down`, release after a throwing `down` or failed bookkeeping, the hold until the
device settles, the bond exclusion for an unsettled or unreadable device and after
a restart, the free-device check before the `up`, the capped hold restarts, and
a session left up while the modem searches for a network and for a whole hold
after that, with and without such a check, and one reconnect after the stream for
a hand-entered APN that went silent under it, including a refused disconnect
and a missing or replaced activation.
`modules/network/link-teardown-pending.test.ts` pins the bond refusal.

