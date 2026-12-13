# Streaming-first uplink shaping

Status: **[PARTIAL]** — backend controller and kernel-netns proof exist; the image-owned
`ceralive-share.service` teardown backstop and physical saturation drill remain separate
deployment/hardware work.

## Contract

`apps/backend/src/modules/network/uplink-shaper/` consumes the uplink set produced by
`uplink-steering`; it never discovers or expands that set independently. It has two
edge-driven states:

- **idle** — a reserved root `fq_codel` supplies fair queuing and no rate ceiling;
- **streaming** — a two-band `prio` root maps ordinary locally-originated traffic to
  the first tc band (the design's zero-indexed band 0) and a `fw` filter maps only
  `CLIENT_FLOW`-marked traffic to the second tc band. The first band has an
  `fq_codel` child and no rate, ceil, police, or bandwidth token. The client child is
  CAKE with a bandwidth cap when `sch_cake` accepts the generated child qdisc, else
  HTB `rate == ceil` with an `fq_codel` leaf.

The runtime publishes `uplink-shaper`. An available state states `mode` and the
realized `algorithm` (`cake` or `htb-fq_codel`). A failed inventory/apply publishes
`shaper_unavailable` with `priorityDegraded: true`; hotspot/shared-LAN forwarding
continues, honestly unshaped. This failure path never disables todo 9's steering/NAT.

## Transitions

The kernel refuses `tc qdisc replace` when the new qdisc kind differs from the one
already at that handle ("Invalid qdisc name: must match existing qdisc"). The idle
root (`fq_codel`) and the streaming root (`prio`) share `ca00:`, and the CAKE and HTB
client children share `ca20:`, so a plain replace cannot move between them. On every
apply the applier reads each interface's live tree once and compares its structure
with the plan: the kind, handle and parent of the root and of every qdisc below
`ca00:`, and, while streaming, the fwmark filters at `ca00:` (priority, mark/mask,
flowid). Rates and other parameters are not part of the comparison.

- Live structure matches and the applier installed this variant (a cap change, or
  an unchanged tick): only the tc commands that differ from the installed plan run.
  An unchanged tick issues no tc mutation.
- Live structure matches but the applier has no record of installing it (backend
  restart): the full plan runs as replaces, without deleting the root first.
- Live structure differs (idle ↔ streaming, CAKE ↔ HTB, a changed client mark, a
  child or filter removed from outside): it runs
  `tc qdisc del dev <if> root handle ca00:` first, then the full plan. Deleting the
  root frees its classes, children and filters, so no stale filter survives a mark
  change. nft marks belong to steering and are untouched.
- If a command fails after the old root was removed, the root is read again and an
  owned `ca00:` is deleted, so the interface falls back to the kernel default rather
  than a half-built hierarchy, and the next attempt starts from that clean state.
- Each interface is applied on its own. A failure on one interface is reported
  after the others have been brought to the requested state.

When CAKE is refused and HTB succeeds, HTB stays in use for the rest of that stream
instead of rebuilding the tree on every tick; the next stream probes CAKE again.

## Failure reporting

`tickUplinkShaper` runs every 5 s, so a persistent failure must not log every tick.
`UplinkShaperFailureReporter` (`SHAPER_FAILURE_POLICY`) warns once when a failure
starts or its reason/message changes, then at most every 5 minutes with the failure
and suppressed-tick counts. Rates in the message (`…bit`) are ignored when deciding
whether the failure changed, so an adaptive cap that moves every tick does not
produce a new warning each time. After 3 identical failures it backs off retries
exponentially (10 s doubling to 5 minutes). A change of intent (stream edge or shared
uplink set) retries at once. Recovery logs `uplink shaper available again` once and
publishes the available state again, even when the failing step was outside tc.

The per-tick reads are one `tc qdisc show dev <if>` per interface, plus one
`tc filter show dev <if> parent ca00:` while streaming when the qdiscs match, plus
the client-child backlog read. They skip the per-call debug trace because they run
on every tick.

## Adaptive cap

All policy constants live in `SHAPER_CONFIG`. A stream edge starts every shared
uplink at the conservative bootstrap cap before considering a sample. At each 5 s
tick, fresh clean telemetry raises the cap additively; RTT inflation, NAK growth, or
sustained client-qdisc backlog reduces it by 0.7. The result is clamped between the
floor and ceiling. Stale telemetry holds the last cap. The stream-stop edge applies
idle/no-ceiling state even though link telemetry disappears at that same boundary.

RTT counts as inflated only when it is at least 1.35 times the baseline and also at
least 10 ms above it. On a 3.4 ms LAN path the ratio alone is 1.2 ms of jitter: the
cap was cut every few ticks and replaced on nearly every tick in between, and each
replace is a logged tc command. With the absolute floor such a path climbs to the
ceiling once and then issues no tc command. From a 29 ms baseline upwards the ratio
is the larger margin, so cellular paths behave as before.

`bitrate_bps` remains an observation of current throughput and is deliberately not
treated as a capacity estimate.

## Ownership and recovery

Before the first mutation, every target root is inventoried, and this check repeats
on every apply. The controller may take over only kernel defaults (`mq`, `fq_codel`,
`noqueue`, `pfifo_fast`) or its own reserved `ca00:` handle. A foreign custom qdisc
yields `foreign_qdisc` for that interface with zero tc mutations on it, also when
it replaced a tree the controller installed earlier. The prior default is recorded
per interface; removing an interface from the steering-owned set or stopping the
module releases it. Release deletes the root only while the live root is still the
owned `ca00:`, then reads the root again. It puts the recorded kind back with
`tc qdisc add ... root handle ca0f:` only when the kernel's unnamed `0:` default of
another recognized kind is in place, or when no root is listed (a device that was
down when its root was deleted holds the noop qdisc, which tc omits). The kernel
refuses that add over any named root, so a foreign root installed between the read
and the add is kept. A failed read is retried once; if it still fails, nothing is
restored and the record is kept. Only an empty listing, or one with nothing but an
ingress or clsact qdisc, counts as no root; a cut-off or unrecognized listing is a
failed read. While `ca00:` is still the root after the delete, the release fails
and keeps the record. The record is kept until the restore succeeds, so
a refused or skipped restore is retried on the next release. A root that is no
longer owned is left alone and only the record is dropped. The first recorded root
is kept for the life of the record: a rollback that leaves `pfifo_fast`, or a
default seen again during the HTB fallback inventory, does not replace it. When the
CAKE attempt fails and the controller falls back to HTB, every interface is
inventoried again first, so one whose first read failed is recorded before HTB
changes it. Backend restart recovery recognizes `ca00:` as already owned and keeps it
when its structure matches the plan (see Transitions). The recorded default is
persisted at `/run/ceralive/uplink-shaper-roots.json`, so backend restart and the
future systemd ExecStop backstop share one restoration input rather than relying
on process memory.

Ownership JSON is read through the shared bounded anchored/nonblocking strict
boundary. Duplicate members, malformed records and non-regular files refuse before
tc effects. A failed read is not cached as a loaded inventory: a later apply or
teardown must re-read it rather than use an empty/default ownership map. This is
host effect-port proof; the image's independent ExecStop parser is not qualified
or changed by these backend tests.

The image's `ceralive-share.service` ExecStop script is the systemd-owned crash/power
backstop and is intentionally not authored in this repository.

## Verification

- Pure golden snapshots cover CAKE, HTB fallback, streaming, and idle command plans.
- Table tests cover AIMD clamps, congestion inputs, starvation resistance, and stale hold.
- `uplink-shaper-low-rtt.test.ts` drives an hour of ticks with 3 to 6 ms RTT on a
  3.4 ms path through the coordinator, applier and fake kernel: no cut, one climb to
  the ceiling, 36 tc commands in the hour (522 before the absolute floor).
- Ownership tests cover all recognized defaults, module-owned restart recovery,
  foreign-root refusal, fallback, and restoration order.
- `uplink-shaper-transitions.test.ts` runs the applier against a fake tc kernel that
  enforces the kind-change refusal and pins the exact command list for
  idle → streaming → idle, cap changes, a filter refused halfway (rollback), CAKE
  refusal with HTB fallback, restart over a stale owned root, a changed client
  mark, an externally removed child, a foreign root that replaced an owned tree,
  a refusal on one of two interfaces, an interface first read by the HTB fallback,
a foreign root that appears during release, a refused restore that is retried, a
failed read during release (record kept, nothing restored), a read retried once, a
cut-off listing during release, a misread that leaves `ca00:` installed, a device
that lists no root, a foreign root that appears just before the restore, the
recorded root kept through a CAKE refusal and a failed apply, and teardown of
recorded and inherited roots.
- `uplink-shaper-failure-report.test.ts` pins the warn rate over an hour of failing
  ticks, the retry backoff, immediate retry on a new intent, recovery logging, and
  one warning for a failure whose rate changes every tick.
- `uplink-shaper-transitions-netns.test.ts` drives the applier against a real veth
  under `unshare -rn` through idle → streaming → idle → streaming, a restarted
  applier, a mark change, an externally deleted child, and teardown that puts the
  recorded root back. A second case installs a foreign root right before the
  restore and shows the kernel refuses the restore and the foreign root stays.
- `uplink-shaper-netns.test.ts` issues the generated nft/tc commands under
  `unshare -rn`; forwarded marked traffic increments the capped client leaf while
  unmarked local traffic increments the uncapped local leaf.
- Same `CERALIVE_NETNS_ISOLATED` gate as `uplink-steering-netns.test.ts` (see
  `docs/UPLINK_STEERING.md` → Verification) — it skips inside the bundled `Unit
  tests (bun)` step and runs in the shared dedicated `netns-semantics` CI step
  instead.

The outstanding hardware gate is a shaped-vs-unshaped live-stream saturation run on
a real shared uplink. Automated netns evidence is not hardware evidence.
