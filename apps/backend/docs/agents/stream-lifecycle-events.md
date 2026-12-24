# Stream lifecycle events [EXISTS]

The stream event producers call the typed event emitter at existing lifecycle
decisions. They do not probe the engine, schedule work or change notifications.
Each new emit is contained even if an injected emitter violates its never-throw
contract. Only the emission is guarded: state publication, marker bookkeeping,
runtime operations, notifications and later hooks still run. The four session
composition emits share one local helper; other modules guard their calls
inline. Containment adds no warnings and no shared exported safety abstraction.

`stream-session-production.ts` observes the published lifecycle before updating
it. Only `starting -> streaming` records `stream_started`; reconciliation that
adopts a running engine does not. The start timestamp measures seconds until
the existing stop-cause callback. An adopted session has no observed start and
reports zero seconds. `stream_stopped` records stop intent, including its cause,
before the runtime stop completes; `stream_stop_failed` separately records entry
into that failed lifecycle. Leaving `reconfiguring` records its settled state
(`streaming`, `idle` or `reconciling`), without inventing an engine outcome.

`stream_config_change_ended` records a live settings change that failed and
ended the stream. It needs the change's own engine verdict, `rollback_failed`
(a local deadline or a lost reply does not count), and the engine's end record
for that same stream on the same instance, with outcome `released` and cause
`engine`. The Stop or release observation that settles next reads that record
from its authority frames (`StopFacts.end`). A person's Stop, a profile switch
or this app's own Stop that reaches the engine first is recorded as the cause,
so it produces no row unless the engine had already ended the stream itself.
A reverted or applied change, or a quarantined end, produces none either. The
association lives in memory (`failed-apply-end.ts`): a fresh process cannot
attribute an end it never watched. The row is keyed by stream
(`emitEventOnce`), so replays store it once. If the append fails, the next
engine status retries it until a newer change supersedes it.

An end this row claims gets no `stream_stopped` row, so the timeline does not
also say the engine was lost while it is alive. The settling read marks the
Stop's facts (`StopFacts.endClaimed`) before `reportStopRelease` runs. Parked
Stops and release observations start only after the verdict. A Stop that cut
into the change and settles before its verdict arrives is not claimed in time,
and keeps its own row beside this one.

The existing retry and terminal reporters publish only class, phase, attempt,
maximum attempts and the optional typed capture cause. Notification suppression
does not hide a retry from history. Raw errors, destination URLs, keys and stream
identifiers never enter these event params.

The restoration publisher records recovered and failed attempts, including the
existing failure reason. Adoption and blocked restoration are silent, and so is
a launch refused as busy by a stream another Start runs or is starting.
Autostart records `stream_autostart_failed` at every ending without a stream,
with the reason: exhausted link checks (`network_links_unavailable`), invalid
configuration (`start_invalid`), a refusal as busy (`session_busy`) and a start
that failed (the failure's class). With automatic reconnect on, missing links
and a failure whose cause is not on the box are no ending yet: the reconnect
window takes them over (`afterBootStartFailed` in `stream-reconnect.ts`) and
retries for its two minutes. When the gateway confirms an empty network
input and automatic reconnect is disabled at the end of the read, the boot
ending is `network_input_empty`. The notice names the input and asks the
operator to start the camera or encoder and press Start Stream. A failed start
keeps its ordinary terminal start event, recorded first. The boot request uses
`quietTerminalFailure` to suppress the session's start notice. The event has a subject of its own
(`stream:autostart`): it follows the start failure it names at once, and in the
stream's 30 second window one would take the other's place, or a Start pressed
right after would take its. Its registry entry says that it `follows` the
stream's subject, so a start failure that the window still holds back after a
retry is stored first and is not lost to a Start that comes next. Autostart
knows the failure before it knows the ending: it first reads whether a camera
is on its way. It stores what the stream's window holds before that read
(`storeEventsBefore`), so a Start that commits during the read does not take
the failure's place. Each of the four endings raises the persistent
notice `stream_autostart_failed`. It is kept until a stream runs or it is
dismissed: the session's `setStreamingStatus` takes it away at every commit to
streaming, a start of any origin and a stream a read of the engine adopted
alike (`clearAutostartFailureNotice` in `streamloop/autostart-failed-notice.ts`,
called in the same turn so that it cannot take a later ending's notice). An ending that is known only after
another Start brought the stream up (the camera check reads the journal first)
records its event and raises no notice. One stands at a time, a later ending
replaces an earlier one's; it is held in memory, so a backend restart drops it
and the event stays. A page that stayed open across that restart still shows the
earlier process's notice, and the replay at sign-in only adds. So every client
that signs in is told to drop the notice, typed and by bare name, unless this
process holds it (`autostartFailureNoticeAtSignIn`, sent from
`sendInitialStatusToClient` after the replay). That also drops it on a page
that was away while a stream took it, and before this boot's own Start has
run; a Start at boot that fails in this process raises it again. The failed ending and invalid configuration send the key
`notifications.streamAutostartFailed` with the failure's class and capture
cause, which the page turns into words, and the failure's code only where the
page has a sentence for it (`srt_encryption_unavailable`): any other code is
whatever the failing step gave and stays in the log. A refusal as busy is told
only when it leaves the box without a stream: the session is still reading the
engine, stopping, or held by a failed stop. Nothing is recorded when a stream
runs or is starting (a read adopted one, the stream restoration launched its
own, a running one is being changed), when an operator Stop came first, or
while the reconnect window waits for the network input after a failed start
(`start-without-input.ts`), for a link, or for the receiver. That wait takes no
start notice back: the Start at
boot raised none, and a Start from the page had its own held. When the window
the Start at boot opened runs out without a stream, that is this Start's
ending and is told once, like the others (`tellAutostartWaitEnded`): the
`stream_autostart_failed` notice with the window's "Keep trying", in place of
`connection_restart_failed`, and one event with the reason
`wait_ended_no_input`, `wait_ended_no_link` or `wait_ended_start_failed`. The
notice sends `wait` with what was missing, the input's name and whether the
camera's return still starts the stream; when that stops being true the notice
is replaced with the corrected text and no second event is recorded. The same
holds when the camera's return opens the wait again and it runs out a second
time: the notice comes back with what was missing then, and the device log
keeps the one event of that Start (`toldBefore` on the window's ending). "Keep
trying", or a Start a person presses, makes the window theirs: the notice goes,
and a later end is the window's own. A window still reconnecting a stream that
ran is never the Start at boot's, also when that Start joins it: the page says
"Reconnecting", and the window ends with `connection_restart_failed` and no
`stream_autostart_failed`. Coverage:
`tests/autostart-boot-restoration.test.ts`, `tests/events-stream-emits.test.ts`,
`tests/events-emit.test.ts`, `tests/start-without-input.test.ts`,
`tests/stream-reconnect-first-start.test.ts`,
`tests/autostart-camera-wait-stop.test.ts`, `tests/autostart-late-link.test.ts`.

The engine indicator records loss and recovery edges while streaming. The
reconnect loop records idle boot unavailability once and recovery when its heal
broadcast completes. Before that broadcast, it captures reachability and the
streaming flag once. Both the live indicator and idle observer use that same
snapshot after reconciliation, so adopting a session cannot lose recovery and
confirming idle cannot duplicate it. Both publish through `reportEngineRecovery`.
A failed broadcast publishes no recovery. It does not record a healthy boot as
a recovery, or record each failed reconnect attempt. Stopping clears a lingering
indicator silently.

`src/tests/events-stream-emits.test.ts` exercises the production dependency bag,
real orchestrator and public reporting paths, replacing the event output at its
module seam. Existing streaming tests retain their expectations.
`events-engine-recovery-owner.test.ts` drives the default heal broadcast and real
session owner across adoption, confirmed idle, unchanged liveness, failed heals,
repeated ticks and the real emitter's trailing stored record.
`events-stream-containment.test.ts` compares real control paths, states and
notifications with working and throwing recording emitters at every hook. Its
failure-edge case observes the first `stop_failed` event before repeating the
publication, then verifies silent exit, single reentry and repeated-entry
deduplication. It also checks duration cleanup before a later adopted session.

The emitter's default coalescing scheduler imports timers from `node:timers`.
This keeps its unreferenced one-shot timer independent of global timer
instrumentation in callers. `events-emitter-native-timers.test.ts` verifies
global timer isolation, trailing publication and reset cancellation. The existing
emitter timer test observes that same native module; its timer-count, unref and
cancellation assertions remain intact, with an explicit 30-second delay check.
Physical board latency, CPU cost and journal volume remain unmeasured.
