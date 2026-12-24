<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## NETWORK-INGEST GATEWAY (LAN RTMP/SRT) [EXISTS]

Two image-baked LAN ingest gateways (image-building-pipeline `feat/network-ingest-gateway`
branch, Todos 14–15) let a phone or OBS on the same LAN publish directly into cerastream
without going through the cloud relay. CeraUI is the runtime-verification + UI layer; the
gateways themselves are baked into the device image. See image-building-pipeline
`docs/DEFERRED.md` item 7 for the LAN-scoped-in-v1 posture and the on-device QA checklist.

**Baked units (image-building-pipeline, NOT this repo):**
- `ceralive-rtmp-gateway.service` — pinned MediaMTX (`moq: false`), config
  `/etc/mediamtx.yml`, binary `/usr/local/bin/mediamtx`. The publish path is HARDCODED
  (`rtmp://<device>:1935/publish/live`, matches cerastream's `InputKind::RtmpLocalhost`).
- SRT has **two topologies during the B2 fleet transition** (Task 16 makes CeraUI tolerate
  both): **OLD** — a standalone `ceralive-srt-gateway.service` (srt-live-transmit) on :4001;
  **NEW** — the SAME MediaMTX unit terminating SRT too (Task 14), proved by `/etc/mediamtx.yml`
  top-level keys `srt: yes` + `srtAddress: :4001`. The published SRT URL is
  `srt://<lan>:4001?streamid=publish:publish/live` in BOTH: MediaMTX refuses a sender without
  that stream ID, srt-live-transmit ignores it. **No SRT passphrase in v1** — see the DEFERRED.md
  item 7 follow-up.

**Backend status surface** (`apps/backend/src/modules/network/network-ingest.ts`):
- `getNetworkIngestInfo(): NetworkIngest` — sync read of a cached snapshot combining the
  systemd probe results (`systemctl is-active`, gated on `isRealDevice()`), a LAN IP,
  and the board's capability source kinds. `resolvePrimaryLanIp` skips every name
  the image's ingest firewall drops (`usb*`, `enx*`, `ww*`, `ppp*`; USB modems
  also come up as `enx<mac>`). It prefers wired Ethernet, then an active device
  hotspot or a marked Hybrid leg with a registered active binding, then other
  eligible LAN links. The hotspot radio's
  registry row and the Hybrid binding count only while the netdev holding the
  name is still the incarnation they were stamped with. Wi-Fi stations are
  excluded regardless of name. The refresh resolves the address after the
  asynchronous service probes, so a retired or replaced interface cannot
  contribute a URL.
- **FAIL-CLOSED dual-topology SRT probe (Task 16, B2):** SRT is available iff (OLD)
  `ceralive-srt-gateway.service` is active, OR (NEW) `ceralive-rtmp-gateway.service` is
  active AND `parseMediamtxSrtEnabled(/etc/mediamtx.yml)` proves top-level `srt: yes` +
  `srtAddress: :4001` (a targeted line-parse; only column-0 keys count). "rtmp active"
  alone NEVER implies SRT — an old image whose srt unit died must not false-positive; a
  parse failure/absent config → NOT srt-capable. The merge is the pure `resolveSrtTopology`;
  the serving topology is recorded on the additive `srt.gateway: 'mediamtx' |
  'srt-live-transmit'` field.
- Rides the EXISTING `status` broadcast as additive-optional `network_ingest` (NOT a new
  endpoint): `{ rtmp: {service_active, url} | null, srt: {service_active, url, gateway?} | null }`.
  Per-protocol `null` when the board's capabilities exclude that source; `gateway` is set only
  on SRT, only when available. Shape is additive-only — legacy consumers still parse.
- `buildGatewayProbe()` wires the real `GatewayProbe` into
  `apps/backend/src/modules/streaming/gateway-availability.ts` (`setGatewayProbe`) — the
  seam that gates an rtmp/srt stream start, keyed off the merged fail-closed `service_active`.

**Streaming-start gate** (`gateway-availability.ts` + `streaming.procedure.ts`): an rtmp/srt
pipeline carries `requires_gateway: 'rtmp' | 'srt'` on `pipelineSchema` (additive-optional,
present only on those two entries). `streamingStartProcedure` blocks the start and returns
`{success:false, error: GATEWAY_INACTIVE_ERROR}` when `isGatewayActive(kind)` is false. The
default probe is FAIL-SAFE (`isActive: () => false`) until `setGatewayProbe()` runs at boot —
rtmp/srt starts are blocked-by-default, never silently pass the gate. rtmp/srt stay VISIBLE
in the pipeline registry at all times (disabled-with-reason house rule) — never filtered out.

**Publisher watch and recovery** (`network/ingest-publisher.ts`,
`streaming/network-input-recovery.ts`): the gateway's own log is the publisher signal.
The image ships MediaMTX with `api: false`, and the engine holds the API's default
loopback port, so the watch reads the unit's journal (`journalctl -u
ceralive-rtmp-gateway.service -o json`, by cursor, 1.5 s timeout, 1 MiB cap) for
`[path publish/live] stream is available and online`, `[RTMP|SRT] [conn …] is publishing
to path 'publish/live'` and that connection's `closed` line; a gateway start or stop
ends the publisher it had, and a failed read forgets the answer and counts as lost lines
(below). Only the gateway's own
words count. MediaMTX repeats client text on its standard output (a refused SRT stream
id), and journald makes a record of every line of it, so a stream id with a line break
can put a record into the journal that looks like a gateway line. The watch therefore
reads gateway lines only from records journald marks `_TRANSPORT=stdout`, journald's
and systemd's own lines only from the others, and matches every gateway line whole
against the shapes MediaMTX writes; after a record that is not one of them it leaves
the records of the next second unread and counts them as lines lost. journald's rate
limit counts every record on its own, so the start of such a text can be among the
records it drops; its `Suppressed` notice always comes before the first record it lets
through again, so the second after that notice is left unread in the same way. It
limits each log level apart, and a line that starts with a level of its own (`<3>`) is
filed under that level, so the watch asks for `PRIORITY` too and treats a
standard-output record under any level but the unit's (info, `6`) as client text: the
gateway never writes one. A reader
served from the path (`is reading from path`) shows a publisher the lines read do not
date, and a reader turned away (`closed: no stream is available on path`) shows there
is none; until one of these was read the answer is unknown, and nothing acts on unknown.

The answer has three values on purpose. The engine's reader retries an empty path about
five times a second (60 to 90 times without the engine's pause between dials), other
readers as often as they like, and journald drops lines past the unit's rate limit. After journald's
`Suppressed N messages from ceralive-rtmp-gateway.service` notice, after more lines
in 30 s than the watch trusts, or after a journal read that failed, a publisher's arrival or departure may be among the lost
lines, so the watch answers unknown ("unsure") until a later line settles it: a turned
away reader after the doubt shows the path empty (also when the log had named a
publisher, whose close may be among the lost lines), a publish or a served reader shows
a publisher. "Later" is by the order the records were read in, not by their clock time.
While it is unsure the watch also says what the last line it did read showed (`last`).
That is enough to word an end state and never enough to act on.

The recovery reads the journal only while a stream has the network input on air, for a
minute after one that stalled, or while the reconnect window names an input. As soon as the
log is sure that the camera left, the stream's health is `degraded` with the reason `camera`
and the standing notice `network-camera-away` is up, which also goes to a remote. That only
says it, and nothing is stopped: a stall is judged by a new read of the log's tail, not by
what the watch knew from the healthy stream. Both go when the frames advance again, when
the stream ends, or after 5 s (`AWAY_SETTLE_MS`) of frames that prove the log wrong. A
camera that loses its power or network without closing the connection is in the log only
when the gateway gives it up; until then the stalled frames say "no video". With automatic
reconnect on:

- frames have stood still for 20 s (`GONE_CONFIRM_MS`), the leg on air is the network
  input (the engine's `active_encode`, not the saved pick) and the publisher is known
  gone: one supervised Stop into the reconnect window, once per stream session. Before
  that the engine is left to wait: its reader finds a camera that is back at its next dial,
  while a Stop and a new session cost the picture several seconds more, and the receiver
  keeps its connection. After it the window waits, because the engine cannot: a stalled
  pipeline stops answering its service watchdog, which ends it after 90 s;
- the window, while the input is empty or unsure, starts the engine only when the
  publisher returns and otherwise once every 30 s (one such probe costs one failed start
  of about 5 s), and its status names the input when the log is sure. A link that comes
  or goes meanwhile does not add a start, a return the window had queued is dropped when
  the input is empty or unsure again by the time it would run, and the last attempt
  before the window ends keeps the same 2 s spacing as every other;
- a window that runs out while the log is unsure ends naming the input when the last
  line read showed it empty (and then resumes on the publisher's return like any
  `no_input` end); when the last line showed a publisher it ends as a failed start;
- a publisher that is back under a stream that still stands still (it returned before
  the Stop) gets one supervised restart, at most once per publisher session and at least
  30 s after the previous supervised restart (`RESTART_FLOOR_MS`; the first one is not
  held back from the stream's start). It comes once the stall is confirmed (3 s) and 10 s
  after the return (`RETURN_GRACE_MS`): the engine reads RTMP and SRT cameras alike on the
  gateway's SRT side, connects again by itself, may wait for the next keyframe, and reports
  its frames every 2 s. Only an engine that reads RTMP with its RTMP reader (a gateway that
  does not serve SRT) always needs this restart;
- after a `no_input` end the publisher's return opens a new window, for up to 30 min;
- a Start with nothing publishing fails in the engine once and then waits in the same
  window (`streaming.start` answers `waiting_for_input`). A window that is already
  open, or ended, takes such a Start the same way: a full window from then, and the next
  timed try a probe later. From then on the window retries that Start's launch, also
  when it had been retrying a restoration's (the stream that ran before, with its
  receiver), and restoration is armed with the new one. One rule serves every Start
  (`streaming/start-without-input.ts`): the page's, the one at boot (autostart) and a
  remote one, whose receipt carries `applied: { waiting_for_input: "rtmp" | "srt" }`.
  No start-failure notice is sent for a Start that then waits: the page's Start asks the
  session to hold the terminal notice of an engine failure on `start-rpc` while automatic
  reconnect is on (`holdTerminalNotice`, `startMayWaitForNetworkInput`) and raises it
  itself when no wait opened, and the Start at boot raises none. That question is asked
  once per Start: when the answer was no, the notice went out and the rule is not asked,
  so a reconnect setting saved a moment later adds no wait to it. A held notice is not
  raised after a Stop, once a stream runs, or while a later Start is still starting. The failure is logged
  and recorded as `stream_start_failed` either way. A Stop while the rule reads the
  gateway's log opens no window. The rule tells the window who asked (`by`: the operator
  or the boot), and the window says on its status that it began with a Start
  (`first_start`).
  Every such Start hands the rule the operator's intent as it stood before the Start
  began (`captureOperatorStopIntent`; at boot the one taken before the control server
  binds). A Stop since then stands whichever way the Start ended: no window opens for it.

The stop and the restart bring the stream back with a Start from the saved settings.
When those were changed while the stream ran, so that a Start would launch another
input, format or receiver than the one on air, neither happens and the stream is left
to the engine as before this recovery (`savedLaunchesRunning`). A stream switched live
onto the network leg after a launch from a capture is not judged either.

Known limits. The audio choice is not among the compared settings: the launched audio
can differ from the saved one in an ordinary session (a successor id for a renamed
input, a live switch), so comparing it would hold the stop where nothing was changed.
A microphone or codec saved while live therefore comes with the Start after the
camera's return, as it does with a connection restart. A Start pressed while a window
waits and the log cannot say whether the input is empty is not taken by the window:
it fails with its own notice and the window goes on as it was. The remote status does
not carry the window; a remote caller learns from the Start receipt that the box
waits. A Start pressed in the few seconds in which one of the window's own attempts
is starting the engine gets the usual "start in progress" answer, and that attempt
finishes with the launch the window had; the window takes a Start over only between
attempts.

An attempt that a Stop, another Start or the engine itself cancels ends the window
and spends restoration's marker, as for every reconnect window. The window holds the
marker armed last: the one it opened with, or the one armed when a Start took the
window over, when "Keep trying" was pressed, or when the camera's return reopened it.

With automatic reconnect off nothing is stopped or restarted and no text promises a
return; the log is still read so the end state can name the input. Switching it off
after a window ended for the empty input ends the promised return and corrects the
text at once. A stream on another
input, a stream whose frames advance, the test pattern and a capture leg on air are
never touched. Stop ends the window at once, and a Start during it runs at once (with
the camera still away it ends as above, not as a failed start). The
publisher signal sits behind one small interface (`IngestPublisherWatch`), so the
gateway's API, a hook or its metrics can replace the journal later. A line shape
MediaMTX changes leaves the old behaviour, not a wrong stop or restart.

**Frontend card** (`apps/frontend/src/lib/components/custom/NetworkIngestSection.svelte`,
mounted in `LiveView.svelte` directly after `SourceSection`): shows each protocol's LAN
publish URL (copy button + QR via `generateDeviceAccessQr`), selects the matching pipeline
via `config.pipeline` through the standard field-sync lock, and disables-with-reason when
the service is inactive or the stream is already running. Renders nothing when
`status.network_ingest` is null/absent or both protocols are null.

**Single gateway-availability truth (Todo 19):**
`apps/frontend/src/lib/streaming/pipelineAvailability.ts` (pure, rune-free) is the ONE
shared rule every frontend surface routes through — `pipelineAvailability(pipeline,
networkIngest)` returns `{available:true}` or `{available:false, reason}` (i18n key
`live.education.reason.gatewayInactive`). Routed surfaces: `EncoderDialog.svelte` (source
list + Save gate), `lib/streaming/modePresets.ts` (`presetViews`), `ValidationAdapter.ts`
(re-export, single import surface), `StreamingConfigService.ts` (`buildStreamingConfig`
guard). FAIL-SAFE: a null/absent `network_ingest` (older backend, or the snapshot hasn't
arrived yet) blocks the pipeline — never silently permits it. Do NOT re-derive this rule
inline anywhere else.

