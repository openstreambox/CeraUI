<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## STREAMING ENGINE SEAM [EXISTS]

`stream-session-orchestrator.ts` is the sole owner of public start/stop state.
UI, autostart, remote control, and set-profile restarts enter the same synchronous
admission boundary; only one launch can move `idle → starting`, and stop during
start cancels that generation before a later launch can be admitted. The legacy
`is_streaming` flag changes only after the awaited engine start confirms success.
The cancellable generation exists before the awaited D8 check. A Stop during
admission fences the later answer before OTA marking or launch; cancellation,
refusal and throws release the lifecycle lease. Every Stop caller reports its
intent before joining or parking cleanup. Operator intent requests marker disarm
and immediately revokes pending commitment and delayed arming authority;
engine-loss/reconfigure intent retains it. Cancellation settlement waits for the
parked Stop, rather than racing the engine mutex. Current subscription events
remain eligible to release the latch until the deferred Stop runs. Successful
marker removal prevents restoration across a fresh factory; marker I/O/corruption
is a separate recovery limitation. Joining operator cause is preserved
for cancelled launches and parked release. Restoration reads its marker after the
awaited runtime observation, not from a pre-await intent snapshot.
`operator-stop-intent.ts` provides a process-local monotonic intent token, not
engine evidence. Every operator Stop invalidates it even when joining cleanup.
Default restoration preparation checks it after imports, validation and IP
preparation; stale settlement publishes no recovered/failed outcome. Internal
Start checks the token after recovery/reconciliation waits, at commitment, and
through the final predicate given to both delayed bookkeeping/arming hooks.
Intent is cancellation authority, not evidence that the physical stream stopped.
The profile reconnect flight captures that intent before its machine Stop await
and checks it before submitting replacement Start; a joining operator cancels
the restart, not just the old session's marker.
The OTA sentinel follows physical liveness: retain through parked,
failed or unknown stops and clear only on confirmed idle/cleanup. Reconciliation
sets/clears that sentinel on authoritative streaming/idle and retains it on unknown.
Host regression coverage does not qualify image activation on either board.
The Start at boot (autostart) is asked once, and a refusal is not retried, so it
waits where another origin is refused. A stream restoration run that is in flight when
autostart begins (the boot's run) goes first: autostart waits for it for at most
30 s, the time the run records as its target, so a stream the run brings back is
not started again and the run's launch is not refused as busy. A run that an
engine reconnect starts later is not waited for. At admission this origin also
waits for a read of the engine that holds the session at `reconciling`, for at
most `RECONCILE_WAIT_MS` (10 s). The wait lasts through the stop of the box's
own sender that such a read may lead to. When a wait ends, at its limit or
before, the Start is judged on the state it finds then: an idle session goes on
to the checks every Start passes, and a session still unconfirmed or a stream
the read adopted refuses it as busy. A
wait that ends at its limit logs a warning, and an operator Stop during either
cancels the Start. Any other origin that meets a read under way is refused as
busy, as before (`tests/autostart-boot-restoration.test.ts`). A refusal that
leaves the box without a stream is told to the operator: see
`stream-lifecycle-events.md`.

The sender reads its links from a list file. A launch writes that file before
it spawns the sender, a session's follower rewrites it while the session is
open, and the SRT forwarder writes it when it starts its own sender. After a
boot none of them has run, so the file does not exist. The launch of a Start at
boot therefore takes the steps of the Start button's launch (`start` in
`streamloop/session.ts`): once the receiver is resolved it checks that it still
owns the launch, writes the list for that receiver (`prepareSrtlaIpAddresses`),
checks again, and then follows network changes for its session with the sender
adoption check, so a link that becomes eligible later joins the bond.

A launch that ends without a stream stops following and closes the adapter
holders, unless a Stop has retired the session by then. A publication that
throws fails the Start in phase `params` (`tests/autostart-link-list.test.ts`).
The Start button, Start at boot and restoration all refuse a publication
that did not land the IP list, even if an old list is still readable. They
report `ip_list_write_failed` and show the usual failure notice. A launch
cannot use the receipt of a submission that replaced its own. Before spawning,
the backend checks that the current list belongs to that receiver and that
no outstanding or unrepaired IP rename can leave unknown contents on disk.
When the IP list landed and is known, the sender can still launch with its
legacy list if the bind map is unavailable.

At boot and after an engine reconnect, `reconcileRuntimeState()` subscribes to the
engine's actual status. Production reconciliation retains a streaming session only
with three pieces of evidence from this backend process: it still retains a launch
attempt it began, the engine client that acknowledged this process's Start is
unchanged, and a live, unreaped sender child handle with the configured executable
runs. They are not bound to one generation number; together they rule out a
predecessor's session, not a stale attempt of this same process. A
replacement/adopted engine connection cannot prove that identity. An engine-held
session alone is not data-path proof: without sender ownership, lifecycle stays
`reconciling`, liveness stays `unknown`, and shutdown protection is retained.
Operator Stop is the explicit recovery path; no automatic replacement sender is
started. One exception follows a control-connection loss: when fresh runtime
evidence shows the generation this same process launched and retired at the loss
still streaming, the sender it ended carries nothing, so the process Stops that
session as its own (stop cause `engine_loss`, so an armed marker survives and
restoration relaunches). Only an admitted Start, an explicit Stop or a confirmed
idle engine ends that record; a lost observation-only connection never creates
one, and a restarted process has none. While liveness is `unknown` the session
publishes that state to the interlocks that otherwise read only `is_streaming` (USB modem mode and its offer,
FCC unlock, modem transition disruption, exclusive hotspot start and Wi-Fi mode
switch/restore), so they refuse as for a live stream; `is_streaming` itself stays
false and the UI never shows the session as live. Only concordant
`streaming` or `idle` status is authoritative. A successful subscription that sees
no event for 2.5 seconds remains UNKNOWN. The recovery socket requests a
snapshot only when its own capability read advertises `status-snapshot`.
Without it, an idle engine may remain silent. Query failure (including status
mode conflict), transitional state and contradictory fields also remain
`reconciling`. An explicit
operator Stop uses a fresh connection even without a locally owned session; only
its acknowledged idle reply clears protection. Reconciliation never Stops an
unknown engine automatically. Late events from a completed probe are fenced;
an adopted subscription instead follows current client/session identity and keeps
receiving subsequent status even when its original probe epoch expires. The additive
`status.stream_lifecycle` field exposes `idle | starting | streaming | stopping |
stop_failed | reconciling`; `is_streaming` remains backward compatible.
State-only composition seeds that projection from the owner before hydration:
retained protection is `reconciling`; absent/unprotected boot is `idle`. It does
not broadcast or wait for an engine query before server bind. The first safe
transition still broadcasts, including a same-state reconciliation.

The launch transaction owns rollback and phase deadlines. Rollback completion is
not idle proof: internal failure liveness is confirmed only before Start dispatch
or after the matching rollback Stop acknowledges idle. A timely Start refusal
known to precede `Starting` releases attempt-owned resources without sending
Stop: `already_streaming`, `audio.device_not_found`, and `params.invalid` only
when the request proves a dispatch rejection or a layout/rectangle shape
rejection on the audited engine schema. Typed
codes take precedence over the numeric fallback; neither bare `params.invalid`
nor video `device.not_found` proves the engine never claimed the request.
The original failure class/code is preserved. The owner invokes the same
bounded read-only reconciliation as at engine reconnect, with a fresh
subscription after launch rollback. Current concordant live is adopted and
current concordant idle clears protection. Silence, stale evidence and
inconsistent status cannot clear it or admit a replacement Start. An operator
Stop supersedes the observer. With `attempt-scoped-start` advertised on the
non-reconnecting launch socket, the transaction prepares one ID and submits it
on that same socket. The phase and outer launch deadlines share that
transaction's rollback. Ambiguous outcomes use `cancel-start` on a separate
handshaked socket, never global Stop. A Cancel receipt, `not_owner`, and
`start_cancelled` do not establish device-wide Idle; settle from the same
fenced read-only observation. Capacity refusal is typed and not retried.
An older schema known to predate scoped Start, or a successful capabilities
reply without the token, uses legacy Start. A failed or malformed reply
refuses Start rather than guessing. Before Start dispatch, the deadline can
only roll back launch-local resources; it cannot send device-wide Stop.
After a legacy Start has actually been dispatched, an ambiguous reply or
deadline retains the legacy global Stop fallback. Scoped Start instead
cancels only its attempt, including on the outer deadline; `not_owner` does
not authorize another cleanup. Neither fallback is used to retire a lost
session control connection.
Boot recovery cannot displace a current runtime observer. Once that observer
loses its owner or operator-intent fence, a newer observation may proceed.
Connect/subscribe acquisitions and Start submission recheck launch
ownership. The retry runner starts the next connect attempt only after confirmed
rollback, caps attempts and elapsed
time, and exposes a cancellable timer to the same generation. Reporting suppresses
transient toasts only during existing update/restart/boot windows; terminal
failures are never suppressed and carry keyed 10-locale copy plus journal guidance.

After B3 integration, disruptive consumers must use `streamLiveness()` from the leaf `stream-liveness.ts`, not the
legacy `getIsStreaming()` boolean, for disruptive/update admission. It returns
`streaming | idle | unknown`; failed sentinel writes are unconfirmed, never latched
as protection, and retry on the next current streaming status as well as protection calls. Production initializes UNKNOWN
when the `/run` sentinel is present or unreadable. A fresh boot with positively absent
sentinel and no surviving/adopted session admits Start and does not block package/OTA
admission. This empty baseline is not a claim that a silent engine reported idle.
An in-flight probe temporarily gates admission; its silent completion cannot create
standing protection on that empty baseline. Confirmed cleanup restores the same
baseline at any generation: engine-death restoration can relaunch after a silent
reconnect rather than wait for an idle heartbeat the pinned engine never sends.
Once a launch, adoption or uncertain
rollback requires protection, only positive current idle evidence releases it.
The remover reports clearance to the owner. Failed clearance retains UNKNOWN and
retries on the next acknowledged operator Stop or current idle status; leaf idle
also requires current sentinel absence. No Start may bypass that leaf veto.
Operator-cancelled admitted starts carry settled launch liveness and the cancelling
Stop's acknowledgement/cause. A settled pre-dispatch/acknowledged-rollback launch
plus acknowledged cancellation needs no blind second Stop. Uncertain settlement
retains protection; only an explicit operator cause permits unknown-engine Stop.
Read-only probes have a separate token and advance client epoch only on adoption,
so an unused probe cannot make a launched session deaf to later idle status. The
temporary subscription does not route lifecycle status: settlement uses the
newest accepted frame, not the first frame that wakes the probe. Confirmed
Idle retires ended-stream telemetry without routing a temporary status event.
Cached runtime evidence has the producing subscription's client/epoch predicate;
it is separate from display telemetry and invalidated at new Start, acquisition
and Start acknowledgement. Old-session idle and pre-Start replay cannot release
new-session protection. Missing current evidence stays UNKNOWN.
Queued bitrate/reload failures retain their submitting client identity; an old
connection rejection cannot retire a newly adopted subscription.
The orchestrator binds its live reader after initialization; the leaf imports no
runtime orchestrator dependency, so system/update consumers cannot create a cycle.
The existing update-refusal catalogs describe an active or unconfirmed stream and
the Stop confirmation path. Reboot removes the `/run` tmpfs sentinel; it does not
make a later silent IPC subscription an affirmative idle snapshot.
A Start a person presses (`ui`, `remote-control`) while an unsettled run holds the
box and the engine is not answering is refused with class `engine_unavailable`,
code `engine_unreachable`, stage `connect`: no other Start is in progress, and the
refusal says so. The evidence cannot tell a restarting engine from a crashed one,
so both share it. Internal origins, and a held box whose engine does answer, keep
`busy`/`START_IN_PROGRESS`.
A Stop that loses the engine, or finds it already down when it connects, keeps its
hold and marks the run `stopLostEngine`. The reconnect reconciles that run like a
crash during the Stop; the hold is released only by a committed answer from the
engine, and no operator Stop is needed. Production-path host tests cover these
transitions; cross-connection Stop versus in-flight Start and real media remain
unqualified.

### Lifecycle-authority Stop [PARTIAL]

When the engine advertises `lifecycle-authority` (bindings `2026.12.0`, schema
`0.30.0`), `authority-stop.ts` settles Stop. Start binds the stream identity; Stop
sends one targeted Stop with its cause, and a person's press joining a profile or
loss Stop upgrades it with one `operator` write. Authority is sticky for the
admitted flight: a reconnect to a peer without the feature never falls back to
bare-Idle rules. That first failure (`authority_lost`, after the local sweep) keeps
protection, drops the binding and reconciles, so the next press uses the
replacement peer's own Stop. The backend remembers whether its peer speaks the
feature (Start, every runtime probe, a refused legacy Stop; forgotten on
control-socket loss). A Stop's facts are fixed at its press, before any await:
its cause (a person's press upgrades every admitted Stop at once, even one still
waiting on loss retirement), whether its peer spoke the feature, and the bound
stream it may target. Park decisions, the backstop, restart grants and the
caller's wait read that record, never the latest capability or binding, and a
parked Stop is released on it, never re-admitted. A Stop admitted with no target
only observes: another live stream is adopted through reconcile, and only a
fresh press may stop it. No untargeted Stop goes out without the carrying
socket's own negotiation: an engine whose hello has no instance id (0.26) gets
exactly today's hello and Stop; any other answers capabilities first, and one
that speaks the feature gets no write (`authority_negotiated`), keeps protection
and is learned through reconcile. A runtime probe never adopts over
a Stop that is settling. The target's own Idle is not release proof. Vacancy needs the
engine's admission read with a real launch fence; the local sweep runs after it,
and admission is read again before Idle commits. While the same target stays live
(a profile Stop behind camera recovery) the wait is the engine's worst-case
transition bound; once it ends, a separate 25 s bound covers release and sweep,
and a sweep past it publishes nothing late. A Stop answered while its sweep still
runs (a lost peer, another stream, a deadline) keeps protection: reconcile, the
passive observer, an Idle frame and Start wait until that sweep ends, so learning
a replacement engine never clears protection while the old sender may hold its
port. Right after a CeraUI restart, before startup reconcile binds a live stream
on such an engine, a press has no target and writes nothing; a second press after
adoption stops it (an old engine still stops on the first). Another stream
confirmed live is adopted through `stopping -> reconciling`. Adopting a different
native stream retires the previous run's clock, capture transition and parked
requests before the new subscription publishes status. A legacy Apply display
that loses its owner sends `config-change` with the matching attempt and phase
`retired`; this withdraws progress without claiming a transaction result.
An upgrade socket may
send Stop only while its own flight is current. Engine-ended streams and failed Applies
get one passive observer; a parked Stop is released first, and an Apply terminal
is never release proof. `streaming.stop` answers within `STOP_DEADLINE_MS`; a
release still running answers `stopping`. A person's Stop is never parked behind
a camera recovery (the engine cuts it in); a parked machine Stop shares its
answer, never a restart. A person's or profile Stop naming the stream also cuts
into an apply-now change; that change goes out on its own connection naming
`stream_id` and `attempt_id`, with the change deadline as its request bound,
and rechecks the attempt before it writes. Until that change is committed or
abandoned, a Start waits and a save of its fields is refused. A lost socket's local retirement holds a Stop back at
most `LOSS_HANDOFF_BOUND_MS`. Status carries `stop_authority: true` beside the
lifecycle (a lifecycle frame without it means none); a browser Stop that saw it
never resends by itself for its whole life, even after a rollback clears it. An
older open tab keeps its one automatic resend: an accepted limit (owner,
2026-12-07). Peers without the feature keep the
untargeted Stop and the browser watchdog unchanged. CeraUI uses `@ceraui/cerastream` (schema `0.32.0`). Coverage is
limited to host tests against a fake engine; hardware remains unqualified.

### Wedged engine after a timed-out Stop [EXISTS]

A legacy engine can deadlock in teardown when a Stop arrives just after an input
reattach. When an operator Stop of a stream this backend launched, or the Stop of the
automatic connection restart, ends in `stop_timeout`, the orchestrator asks
`engine-wedge-recovery.ts` whether the engine is wedged. It is only when a fresh
connection reports the session still held, or gets no answer within 2 s, and systemd
shows the same process (by invocation) that ran when the Stop was admitted. An empty
session snapshot counts as a release only after a no-target Stop on that connection is
answered too.

Then the backend ends that one process, starts the unit and settles the session idle,
once a different invocation runs and no sender is left. The connection restart goes on
to its own Start. An operator Stop reports `stopped` and nothing starts the stream
again: the press has already dropped the restoration marker. The session stays
`stop_failed` while this runs (`reconciling` when the Stop was pressed during a
reconcile), so a Start is refused, and a second press waits for the
same answer. A caller that waited 12 s gets `stopping` and sees Idle in the status.
Stream restoration does not run for this case. If the engine proves idle after all and
no sender is left, the session settles without an engine restart. With a sender left
it stays a failed Stop, and the engine is not restarted.

Limits:

- A tap restart, a Stop that cuts a Start, a stream adopted after a backend restart, an
  engine that something else already replaced, and an authority peer get no engine
  restart. The automatic connection restart's Stop does cover an adopted stream.
- An operator Stop that arrives during the connection restart's Stop, or during its
  probe, hold-off or engine restart, takes that recovery over: still one engine restart
  with one place in the budget, the press is answered after it, and the connection
  restart ends without a Start. Joining a tap restart's Stop asks for the recovery too.
- One engine restart per Stop. If it fails, the Stop stays failed, and a further press
  only reads whether the session was released.
- Both kinds of Stop share one hold-off and budget. The second restart waits until
  20 s after the first, later ones until 60 s after the last. At most five count
  within 10 minutes; a wedge past that stays a failed Stop.
- A background release check that is still running when the hold-off ends comes first.
  The recovery waits for its answer (at most the 12 s Stop deadline) and then up to 10 s
  for an engine call the check left open, and looks for a release before it probes. If
  the check proves the release, also during the hold-off, the engine is not restarted:
  an operator Stop ends `stopped`, and the connection restart goes on to its Start.
- A restart called off because the engine proved idle first does not count, also when
  a leftover sender keeps the Stop failed.
- Once the backend is shutting down it ends no engine, also when a hold-off runs out
  during the shutdown. A connection restart or a profile switch then starts nothing
  either, and the stream keeps its restoration marker.
- Restart times are kept in memory, so a backend restart starts a new budget.
- If another stream's Idle hands the device back while the Stop is held, that only
  reopens the device for a new Start. It restarts no engine, starts nothing, and the
  displaced stream gives up its restoration marker.

### Engine status snapshot [EXISTS]

Cerastream bindings `2026.11.4` (schema `0.26.0`) expose opt-in hydration.
The first status subscription fixes the socket mode, so reconciliation uses
a fresh socket and handles the latest delivered status, including a live
transition following the snapshot in the same read. Legacy producers use the
same observer without an opt-in flag. No status still means unknown.
If boot reconciliation sees a transition before CeraUI adopts a session,
the periodic control check retries reconciliation even without a session-loss
record. Reachability alone does not settle it; the same ownership-fenced
observer must obtain a decisive snapshot from the current engine.

The `StreamingBackend` interface (`modules/streaming/streaming-backend.ts`) has
**one** implementation behind the seam (the legacy ceracoder engine is fully
retired):

- `CerastreamBackend` (`cerastream-backend.ts`, Task 32) — the Rust `cerastream`:
  every op is a structured JSON-RPC call over the control socket via the
  `@ceraui/cerastream` workspace client. Config
  is the unified config serialized by the binding + pushed over IPC (no INI);
  errors arrive as **structured** Tier-2 events mapped onto Task-7's code table by
  `cerastream-error-mapping.ts` (zero stderr regex on this path); telemetry /
  device / status events are bridged into the existing `status` broadcast, and the
  engine telemetry snapshot is surfaced through the optional `getTelemetry()`
  hook. cerastream is systemd-owned (ADR-0005) — CeraUI connects, never spawns, so
  `start`/`stop` drive the pipeline over IPC. Additive cerastream-only RPC
  passthroughs (`switchInput`, `listDevices`) live on the concrete class, off the
  frozen seam. All effectful collaborators are injected (`CerastreamBackendDeps`)
  so the contract suite drives a real backend against an in-memory fake client.

**Engine selection** is the `engine` flag in `setup.json` (`"cerastream"` only,
schema in `helpers/config-schemas.ts`; a persisted legacy value is coerced to
`"cerastream"` at parse time with one warning — boot never crashes on it). Every
streaming call site still routes through `getStreamingBackend()`
(`streaming-engine.ts`) so a future engine can slot in behind the same seam.

The client lives in `packages/cerastream` and builds without a sibling checkout.
`tests/cerastream-bindings-skew.test.ts` guards the exact imported surface against
drift on a version bump.

Contract coverage: `tests/streaming-backend-contract.test.ts` runs the
structural contract over the production singleton + the cerastream behavioural
contract, error-mapping, status-bridge, passthroughs, engine-crash, and engine
selection.

### Sender lifetime limits

Startup never kills a sender by process name. A read-only process census is a
conservative presence interlock for Start and confirmed cleanup, not identity or
media proof. It subtracts a `srtla_send` process only when one of this backend's
supervised handles, stream session or SRT forwarding, has that exact PID, is
still unreaped, and the kernel names this process as its parent. A stale handle,
a reused PID or an unreadable row still counts. An unowned sender, or unreadable
census, blocks a replacement even when the engine reports idle. The Start
refusal (`start_invalid`, `sender_ownership_unproven`) is checked after the
lifecycle interlock and changes neither lifecycle nor protection. Operator Stop
can stop the engine but does not signal an unowned sender or claim cleanup while
one remains. External sender recovery therefore requires its actual owner to
retire it before Start is safe.

When the engine ends a session itself (an idle status, an idle reconcile, or a
`rollback_failed` that went idle) while children of this backend's own session
still run, the session stays `reconciling`/`unknown` and protected, retires those
children through the normal session cleanup (their handles, never a name), and
only then settles idle. A Start meanwhile answers busy. If that cleanup fails,
protection remains and operator Stop is the recovery. SRT forwarding children are
never retired by this path.

The census reads `CERALIVE_SENDER_CENSUS_PROC_ROOT` when set, else `/proc`. The
backend test preload points it at an empty private directory, so ordinary unit
tests never observe host processes; the restart service regression sets `/proc`
explicitly inside its own transient unit.

This does not provide continuity across backend service restarts. The sender is
still a backend child. Independent lifetime requires a sender host/unit contract,
boot/invocation/cgroup and session/destination identity, current owner leases and
source witnesses, durable publication generation and applied-map proof, and
reattached telemetry/control. Sender existence and engine streaming status do not
prove media delivery or an uninterrupted receiver connection.

### HDMI refresh after a source return [EXISTS]

`capture-return-refresh.ts` re-sends the running pipeline once the capture source
has returned and the capture events have settled, because the engine's audio leg
stays silent until its graph is rebuilt. It is not a second session owner: the
change goes through the same reconfigure path, and any Start through the same
admission.

When the change fails, the refresh may start the stream again, but only from the
release of the stream that it changed. It follows the session from right before
the change goes out, and the first of these ends the wait for good: the engine
released that stream (Idle), the same stream runs again, another Start took the
session, a Stop handed the session to its own successor, or an operator Stop. Only
the release leads to a Start. A stream that runs again and is lost later belongs
to the recovery for that later loss, not to the refresh.

Limits on the same boot:

- The wait, the refresh budget and the last check of the saved settings are kept
  in memory. After a backend restart nothing resumes them, and stream restoration
  decides alone, from its marker.
- The refresh does not disarm that marker when its change fails and no Start
  follows. A backend restart on the same boot can then bring back the stream that
  ran. Only an operator Stop, or a restart or reconnect attempt that the saved
  settings check ended, gives the restoration up. A reboot drops the marker.
