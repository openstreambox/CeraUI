<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## RAW `active_encode` BRIDGE — SESSION vs CONNECTION LIFETIME [EXISTS]

`modules/streaming/active-passthrough.ts` holds its OWN persistent control-socket
connection, separate from the streaming session's, purely to read the raw
`active_encode` fields the in-repo `@ceraui/cerastream` client Zod-strips
(`passthrough`, `frames_emitted`, `pipeline_playing`). Both caches it keeps
describe the SESSION — what the engine is encoding — not that socket.

**Those are different lifetimes, and conflating them made health lie.** The
bridge's `close`/`error` fire on any transient reconnect (engine restart, socket
hiccup, a read that outlived its window) — none of which says anything about
whether video is flowing. Clearing `cachedLiveness` there erased a REAL,
correctly-stalled frame counter, and `collectRealLiveness()` (`health.ts`) read
the resulting `undefined` as the genuine COLD-START case and fell back to
`processAlive` — which only reports that the supervised OS process has not
crashed. Confirmed live during a Wave H HDMI mid-stream unplug drill: health
reported the frozen counter as `degraded` for several seconds, then flipped to
`state: "healthy"`, `frames: {advancing: true, count: null}` the instant the
bridge reconnected — while a local SRT receiver had already errored out
(`Error during demuxing: Input/output error`) and the kernel reported
`power_present: 0`. The wipe also BYPASSED `FRAMES_FRESHNESS_MS`, the mechanism
that exists precisely to age a stale reading into `advancing: false`.

The caches are cleared at session boundaries and process teardown:

| Seam | Why it is a boundary |
|------|----------------------|
| `readStreamingFalse(msg)` in `onLine` | an engine-AUTHORED status event saying the session ended — ground truth, clears immediately |
| `startStream()` and the engine Start RPC | preflight retires the previous session's counter. Dispatch opens the frame observation window and holds only status tagged with its attempt ID. |
| `stopActivePassthroughBridge()` | process teardown — nothing left to describe |

A dropped socket is NOT one of them. The retained reading ages out on its own:
`lastStatusAtMs` stops advancing and `health.ts`'s freshness window turns it into
`advancing: false` (degraded) — the honest verdict, and the one the wipe was
preventing from ever running. `cachedPassthrough` follows the same rule for the
same reason (a blip used to drop the "Passthrough active" state mid-session);
it is overlaid onto `active_encode` only when the engine telemetry already
carries one, so a retained value can never outlive a stopped session on the wire.

Once the launch settles, the raw bridge subscribes on a fresh socket. Its
subscription can observe new status without draining queued messages from
the previous launch. Matching pending frame evidence carries across this
handoff with its receipt time if the scoped Start succeeds and still owns the
session. Pending evidence is discarded on a failed or superseded Start.
On scoped Starts, a status tagged with a different attempt is ignored.
A spontaneous reconnect during a live session keeps the last reading and
its original freshness time.

A schema older than 0.7.0 predates the counter and keeps the process
fallback. On a Start with counter support or an unrecognized schema, frame
health stays unknown until a positive output count, for at most five
seconds from the engine Start RPC. At expiry a Start with no positive count
is reported as degraded.

Once telemetry exists, a new session gets one `FRAMES_FRESHNESS_MS` window from
its first liveness status. The Live edge and the first periodic status can see
the same first buffer, even when both say `pipeline_playing: true`. A flat
counter at startup is unknown rather than no video until the deadline or until
the cumulative count shows more than one buffer. Without a counter,
`pipeline_playing` still supplies the production signal. Once frame flow has
been observed, the grace cannot re-arm within that session. If the initial
counter stays flat through the deadline, or stalls after frame flow, the next
health evaluation reports no video.

Coverage: `tests/liveness-bridge-reconnect.test.ts` (the blip drives the real
`close`/`error` handlers over an injected socket; the engine-authored stop, the
fresh-start reset, and both cold-start cases are the controls).

