# Wi-Fi roaming

Two levels, both off by default. `observe` watches and changes nothing.
`steer` also moves radios between access points and locks them there
(`Level steer`, below).

Level `observe` watches the box's client radios and the SRTLA sender. It
records, every second, whether a roaming coordinator would act on a radio,
and why or why not. **It changes nothing**: no NetworkManager profile,
activation, setting or scan, no request to the Wi-Fi client, no bond change,
no sender control. It exists to show, on a real walk, when a fade happens,
what the radio does by itself, and what a coordinator would have done.

## Turning it on

Runtime config (`config.json`):

```json
{ "wifi_roaming": { "level": "observe", "exclude": ["02:00:00:00:00:0a"] } }
```

- `level`: `off` (the default, also when the key is absent), `observe` or
  `steer`. `off` and `observe` read one file at start
  (`/run/ceralive/wifi-roaming/owned.json`). Only if it says that an earlier
  backend on this box left locks of its own on a radio are those taken off.
  Without that file nothing is opened and nothing is sent. A change of level
  in the file needs a restart of the backend. The `network.turnOffWifiRoaming`
  command needs none: it saves `off` and ends `steer` in the running backend,
  taking its locks off.
  At any level, nothing is locked, moved or taken off before boot has asked
  the engine what the stream is.
  Switched off before then, what an earlier backend left is taken off once
  boot has asked, as at a start with level `off`.
- `steer_move_path`: only for `steer`. `auto` (the default): a planned move
  keeps its link in the bond where the sender's reports vouch for it, and takes
  it out first otherwise. `in-bond` never takes it out, `mark-first` always.
- `exclude`: permanent MACs of radios to leave out. There is no radio list:
  the client radios are the admitted radios that are not serving a hotspot.
- It does not start next to `two_radio_enabled`.

Output, mode 0600 in `/run/ceralive/wifi-roaming/` (0700; an existing
directory or journal gets these modes back):

- `status.json`: replaced when it changed, and every 10 s regardless. Level,
  state (`observing` or `stopped`), dropped journal lines, what the sender can
  do and how its links map (`reachable`, `arrivalReports`, `standby`,
  `mapping`), the access points more than one radio is on
  (`sharedAccessPoints`), and per radio: physical radio id, permanent MAC,
  interface, SSID, BSSID, the radios it shares its access point with, level,
  slope, condition, decision, blockers, stayers, counts of would-nudges and of
  the radio's own roams, `seenBssids` and `scanRule`, and `loss`
  (dead-link record, below). Radios left out are listed with the reason
  (`not-admitted`, `twin`, `excluded`, `changed-during-read`).
- `journal.jsonl`: one line per event (`radio-added`, `radio-gone`,
  `fade-start`, `fade-end`, `would-nudge`, `blocked` when the reasons change,
  `roamed` with the BSSIDs, `ap-shared` and `ap-split`, `seen-bssids` when the
  count changes, `ap-lost` per access point loss), with the permanent MAC and
  the physical radio id.
  At most 2,000 lines; past that the newer half is kept. At most 256 lines
  wait for the disk; past that new events are dropped and counted.

At `steer` the status has one more part (`steer`) and the journal more events;
both are listed under `Level steer`.

Nothing reads either file back for a decision. **What they keep:** SSIDs,
BSSIDs and the radios' permanent MACs, with times. `/run` is a tmpfs: the
files survive a backend restart and turning the level off, and are gone at the
next reboot or when removed. Copy them off the box for a walk; delete them
when done.

## What a round does

1. One `get_stats` from the sender, mapped onto every interface by `iface` or
   source address (`sender-port.ts`). Only the sender this backend launched is
   read: the streaming module reports it (pid and start time confirmed after
   launch). Before and after the connect, the process must still have that
   start time, its control socket must be a socket of this backend's user, and
   the listener bound at that path (`/proc/net/unix`) must be one the owned
   process holds open (`/proc/<pid>/fd`). Ownership is checked again after
   every read. Without an owned sender nothing connects. Every link of the
   reply, with arrival counters or not, is checked for its mapping, and a
   change of which connection is on which interface starts the spans afresh. The capability document is read once per connection;
   `set_link_standby` in its method list means the sender can hold a link.
   A read that takes longer than 1 s has failed.
2. The radios (`radio-port.ts`). A radio is considered only through upstream's
   admission (`admitWifiAdapter`): a verified identity row bound to the exact
   registry object, currently published, with a sampled lifetime. Limited,
   Unverified, unpublished, removed or replaced rows, `clap-*` AP legs and
   excluded radios are skipped. Verified twins (two radios with one permanent
   MAC, registered as `MAC@port`) are skipped as `twin`: the shared admission
   accepts bare-MAC rows only, as the diversity check and the two-radio
   adapter do. Admitting them is a change to that shared admission, for every
   consumer at once, not to this module. NetworkManager's state comes from the registry row (a station
   is `infrastructure` mode with an address); the link from
   `iw dev <if> link` every round and the phy from `iw dev` at most every 5 s,
   or at once when the set of admitted radios (name and physical id) changed,
   so a replaced radio never inherits another phy's AP state (neither read
   scans, and neither leaves a debug trace per call). Every radio's
   admission is taken again after all reads, and a radio that changed
   meanwhile is skipped for the round.
3. The decision (`observer.ts`), pure, state keyed by the physical radio id
   (`physicalWifiAdapterId`), so a radio replugged under the same name starts
   with nothing.

## Three readings for a walk

- **Which access point each radio is on, and whether they share one.** Two
  radios on one access point both go when it goes.
- **`seen-bssids` and the scan rule**: how many access points the active
  profile has connected to, whether it fixes a BSSID, and its key management,
  read with one `nmcli -g 802-11-wireless.seen-bssids,802-11-wireless.bssid,
  802-11-wireless-security.key-mgmt connection show uuid <uuid>` at most once
  a minute per profile (the count is kept, not the access points; an open
  profile has no security setting, so its key-management line is absent), and
  reported only if the same profile is still active when the round is
  assembled. `scanRule`: `rare` (fewer than two, no fixed BSSID, no 802.1X:
  NetworkManager's once-a-day interval above -70 dBm, so the radio will not
  look for another access point by itself), `normal`, or `other` (a fixed
  BSSID or 802.1X, which follow other rules). It describes the profile as
  NetworkManager will configure it at its next activation; a running
  association keeps the interval it started with.
- **The dead-link window** (`loss-watch.ts`): per access point loss, the time
  from the radio's kernel carrier going down (cfg80211 drops it when the
  station disconnects) to the IP list on disk (`setup.ips_file`, the file the
  sender reads on reload) no longer naming one of the radio's addresses. So a
  failed write or a timed-out sidecar is judged by what actually reached the
  file. Read every 100 ms from sysfs and that file; the sender applies a new
  list on its next reload, which this does not include. Outcomes:
  `left-bond` (the window), `recovered` (the carrier came back first),
  `unordered` (both changed within 100 ms), `not-in-bond`, `radio-replaced`
  (another radio took the name, also while its carrier was being read),
  `uncertain` (the list could not be read at some point, its first look
  included; the loss is followed until it can be; a missing list, before any
  stream, is an empty one), `shared-address` (another interface has one of the
  addresses the watch keeps for the radio, checked at every look, so the list
  cannot tell; noted, not measured), a conclusive look at the deadline wins
  over it,
  `timeout` (30 s). During a loss the record keeps the access point that went
  and the addresses the sender had; what the rounds saw meanwhile becomes the
  radio's state when the loss ends. Every admitted client radio is watched,
  associated or not, and a loss in progress is followed to its end. At most
  256 ended losses wait for the journal; older ones are dropped and counted
  (`lossDropped`); stop joins a tick in flight before the last drain.
- An unreadable link, the radio's own or a partner's, leaves the sharing as
  last known: it is no split.

## The decision

A radio's own link fades by slice 1's rule (`policy.ts`): level at or below
-70 dBm, a slope of -1 dB/s or steeper over 10 s, or its CC loss above 5 %.
For a fading radio the observer reports `would-nudge` only when all of these
hold, and otherwise `would-wait` with the reasons:

| Blocker | Meaning |
|---|---|
| `hotspot`, `hotspot-unknown` | an AP is active on the radio (NetworkManager AP mode, an active concurrent AP leg, or AP mode on its phy), or the phy could not be read; a hybrid radio is reserved whole. A radio that merely could serve a hotspot is a client radio |
| `not-a-station` | NetworkManager does not have it activated in infrastructure mode with an address |
| `no-sender-evidence` | no owned sender, no answer, or no per-link arrival counters |
| `sender-evidence-stale` | the sender's state has not moved for 3 s (a sender that answers but hangs) |
| `uncounted-sender-link` | a sender link has no arrival counters, so the bond cannot be judged |
| `unmapped-sender-link`, `ambiguous-sender-link` | a sender link maps to no interface, to more than one, or shares one with another link |
| `radio-link-not-mapped` | the radio's own link is not among the sender's |
| `no-delivering-stayer` | no other mapped link delivered at least 95 % of what it was offered over a complete, unbroken span (`proof.ts`) |
| `sender-without-standby` | the sender has no `set_link_standby` (or it is unknown), so no hold would exist |
| `cooldown` | 15 s after a would-nudge, doubling to 10 min while the radio stays on the same access point; 30 s after the radio moved by itself |

A radio without a link is no candidate; its status says `not-associated` or
`link-unreadable`.

A radio's share of the bond is not a fade signal: with several links no radio
carries the encoder's whole rate.

## Stop

`stop()` (shutdown, before streaming teardown) ends the loop and, within 2 s,
waits for the round in flight, closes the sender client, writes a final
`stopped` status and drains the journal. Then the file writer is sealed: a
write still in progress stops at its next step (a status written to its
temporary file is discarded, not renamed; a journal rotation that has read
the file writes nothing), and a late sender connection is closed unread. A
file operation the kernel already has can still complete after the deadline;
nothing after it runs.

## Level steer

Once a second, after the observer has read the radios, `steer` reads every
Wi-Fi radio of the box, asks the rules for at most one change, and carries it
out only if a second look, just before it is sent, still agrees.

- **The rules** (`steer-policy.ts`), the first that fires: `drift`, `lifetime`,
  `sweep`, `partner-gone` clear a lock this backend owns; `rescue` and `probe`
  try another access point for a radio whose link delivers nothing; `let-go`
  moves a locked radio that fades to a clearly better access point; `split` and
  `hold` put two radios of one network on two access points and lock each one
  where it is.
- **A radio that stops sending** while its partner carries the stream alone
  (the partner's link shows delivery in the sender's newest report), with both
  locks free and no third link: the radio is reassociated where it is (the
  Wi-Fi client's `Reattach`) at most every 10 s, and if it is still dead 8 s
  after the first try, the partner is locked in place and the radio moved to an
  access point the partner is not on. Reassociations, locks and moves share
  four tries; then it is given up (`revive` in the status) until its own link
  has delivered for 15 s. One radio is reassociated at a time, and only while
  another link delivers, read again just before the request; a radio just
  reassociated counts only with what was confirmed after its reassociation.
- **Driver faults** (`kernel-faults.ts`): an rtw89 `SER catches error` line in
  the kernel log (`/dev/kmsg`, nothing from before the start and nothing older
  than 30 s when read) has that radio reassociated once, even before its link
  is seen dead, if its partner is settled on an access point and delivers.
- **Split move without its receipt**: when the partner of a split falls silent
  while the radio being split off is out of the bond, the move is sent at once,
  unless the partner or the radio itself delivers again by then; a radio that
  delivers where it is stays there.
- **Which access points** (`steer-candidates.ts`): seen lately in
  NetworkManager's list, same network and security, strong enough, and not held
  after a failure there.
- **What must be true first** (`steer-receipt.ts`, `steer-sender.ts`): for a
  planned change the other links must just have carried the stream by the
  sender's own counters. Where they cannot show that with the radio in the bond,
  its link is taken out first (`steer-mark-first.ts`). When the link of a split
  falls silent while the radio being split off is out, that radio is moved
  without waiting for the receipt: both share the access point that went
  silent, and the move is sent once no other link is seen delivering again.
- **Carrying it out** (`steer-runner.ts`, `steer-operation.ts`): one change at a
  time, over only when a live read of the radio says so, never because a timer
  ran out.
- **What closes the box** (`steer-gate.ts`): a radio whose Wi-Fi client holds
  another lock than NetworkManager applied, or a roam of ours that may still
  come.
- **Starting and stopping** (`steer-restart.ts`, `steer-retire.ts`): a starting
  backend first makes sure no request of the one before can still arrive, then
  takes off what that one left. A stopping backend takes its own locks off
  within 1.6 s.
- **Putting it together** (`steer-coordinator.ts`, `steer-loop.ts`) and the only
  file that knows the box (`steer-wiring.ts`).

A person comes first. While Wi-Fi work by a person or another part of the box
runs, and for a minute after it, nothing is moved or locked, and a change that
is being prepared is dropped. No such work ever waits for this level.

It does nothing but read unless the installed NetworkManager is the qualified
one and answers as the patched build does, the counter connection is active, the
sender reports all the fields the receipts need, and the Wi-Fi client's states
arrive. `steer.waiting` says what is missing. A hotspot radio, one set up as a
hotspot, one that may be one, and one with enterprise security are never moved
or locked.

### Status, `steer`

| Field | Meaning |
|---|---|
| `waiting` | why nothing is moved or locked now, or null; `waitingFor` is the radio it comes from, where one does |
| | setup: `no-actuator`, `nm-unqualified`, `no-counter`, `no-sender-receipts`, `no-supplicant-feed` |
| | the box: `lock-mismatch`, `pin-changing`, `set-rejected`, `roam-pending`, `restart`, `start-sweep`, `radios-unreadable`, `admission`, `ap-age-unreadable` |
| | the moment: `wifi-busy`, `no-report`, `operation-open`, `stopped` |
| `stream` | `streaming`, `idle` or `unavailable` |
| `radios` | per radio: `lock` (`free`, `owned`, or `fixed` for one that is not ours or not clear), `lockBssid`, `at`, `unsteerable` (`eap`, `hotspot`, `hotspot-mode`, `hotspot-unknown`, `not-admitted`, `twin`, `excluded`), `gate` and `revive` (`trying`, `given-up`, or null) |
| `omitted` | radios whose admission is not known this round; they stop moves and locks |
| `notes` | per network: `single`, `one-bss`, `extra-radio` |
| `holds` | access points kept off after a failure, and for how long |
| `open`, `preparing` | radios with a change open, and the one being prepared |
| `notSent` | the last decision that was not sent, and why |
| `readmissions` | links that were taken out and how they come back |
| `scans` | scans asked for since the start |
| `leftover` | locks of ours that are still there after a stop or a start |

### Journal, `steer`

`steer-sent`, `steer-watching`, `steer-proven`, `steer-fence`, `steer-undo` and
`steer-ended` follow one change; `steer-ended` has where the radio was and
ended, NetworkManager's refusal if there was one, and how long it took.
`steer-superseded` is a decision a newer one replaced. `steer-not-sent` names
why a decision was dropped, once per reason: for example `list-unadopted` (the
sender has not shown that it uses the current link list) and `first-minute` (too
few reports since the stream began). `steer-notes` is written when the notes
change, `steer-restart` during a start, `stale-sighting` when a move to an
access point heard less than 18 s ago did not end there.
`steer-rush` is a split move sent without its receipt. `steer-driver-fault` is
a fault from the kernel log, `steer-reattach` a reassociation and its outcome
(`requested`, `spacing`, `refused`), `steer-revive-given-up` a radio given up.
`steer-look` is one line for each request that was looked at after its tick: which
rule or repair (`path`), what it asked for (`op`), `sent` or why not (`outcome`)
and how long the look took (`ms`, at most 100 for a request that went out). It is
written after the request has gone or was refused, and nothing is decided on it.

An access point counts as there when NetworkManager saw it at most 2 s ago. One
heard in a scan this process asked for also counts for 4 s after that scan ended,
but not once it was heard more than 15 s ago. If a full scan takes longer than
that, too few access points count, and radios stay where they are.

## The actuator

It is how `steer` keeps a radio on an access point. Stock
NetworkManager refuses a BSSID change on a live station; a patched build
accepts one through stock `Reapply` and passes it to the Wi-Fi client. The
actuator is two files:

- **`actuator-rules.ts`**, pure rules that talk to nothing:
  - the wire: a write changes only `802-11-wireless.bssid` and a marker in
    `user.data` (`v1:<instance>:<seq>:<BSSID or none>`); a fence changes only
    its nonce; every `Reapply` carries the version id read with the settings
    (never 0, never an empty connection) and only `PRESERVE_EXTERNAL_IP`;
  - settlement: a station sample is five reads in order (the kernel's
    station table, the applied connection, the client's `State` and its
    network's `bssid`, the applied connection again, the station table
    again). It is settled only on one authorized association that did not
    change between the two kernel reads, with both applied reads on one
    version. An applied lock the client does not hold is a mismatch;
  - admission: a lock names where the radio is; a move goes only from the
    caller's origin and only from an unlocked radio or a lock this instance
    owns; a clear only of an owned lock. An operator's lock is never touched;
  - provenance: before each write the actuator ticks a dummy counter
    connection and reads its version id P. NetworkManager hands out version
    ids from one counter, so a write whose marker reads back at P + 1 is
    proven, as is one where every id in between is held by another active
    connection. Anything else is ambiguous. A timeout fence takes its own
    tick and its own nonce on every retry, and is proven only against its
    own tick;
  - the owned file (`/run/ceralive/wifi-roaming/owned.json`, 0600) is bound
    to NetworkManager's unique name, process start and boot id, so a record
    from an earlier instance owns nothing.
- **`nm-actuator.ts`**, the only file that makes calls: `GetNameOwner` and
  `GetConnectionUnixProcessID` on the bus (every other call goes to a unique
  name, so a call meant for a restarted daemon fails at the bus),
  NetworkManager's `GetDevices`, property reads, `GetAppliedConnection(0)`
  (no secrets), `RequestScan` with one SSID at most every 8 s per radio and
  `Reapply`; the Wi-Fi client's properties (to bind: `Interfaces`,
  `Ifname`, `Networks`, `CurrentNetwork`; then `State`, `Scanning` and a
  network's `Properties`) and its `Reattach`, at most every 8 s per radio; and `iw dev <radio> station dump`, held to those
  exact arguments by the actuator's own guard test. It binds one activation
  by sysfs ifindex, permanent MAC, active connection and the client's one
  network, which must be its current network or, after a link loss under a
  kept activation, no current network at all (so an owned lock can still be
  cleared), and the same before and after that read. With no current network
  the bind cannot tell NetworkManager's network from a sole replacement; the
  sample's mismatch and the confirmation's takeover rules still apply to it.
  A reconnect of the bus connection ends every binding, reads included,
  until the next bind reads NetworkManager's instance again. It refuses a
  second BSSID write on a radio until the first one's outcome has been read,
  or a live read shows that activation or the client network it was meant
  for gone (`release`). `Reapply` is a compare-and-swap on the version it
  read, so a write still queued and the next one cannot both commit on one
  version. Fences are outside that barrier: each is a compare-and-swap on
  the version it read, so at most one of them and the request commits. The
  send step runs the caller's re-check and the `Reapply` without awaiting in
  between. A tick counts only when the counter's next read shows the same
  activation and that tick's marker. A later `Reapply` of the counter that
  keeps the marker would also pass; its id was still issued before the send,
  which is all the proof needs from P. Owned-file updates, and the read of
  the file for a new NetworkManager instance, run one at a time.

It runs only on the fork's `network-manager` package (`+ceralive.N`, read
from dpkg's status, held or not, because the bus `Version` is upstream's
only) when the daemon reports the same upstream version, runs the package's
binary (its `/proc/<pid>/exe` is exactly `/usr/sbin/NetworkManager`, not
marked deleted) and the counter connection is active. A wrong-version probe tells the builds apart without changing
anything: stock answers `IncompatibleConnection`, the patched build
`VersionIdMismatch`.

Tests: `actuator-rules.test.ts` checks the rules on their own;
`nm-actuator.test.ts` runs the actuator against a model of the patched
daemon (`src/tests/helpers/nm-v1-model.ts`) with restarts, a bus that reuses
a name, self-roams, other writers, failed activations, lost and dropped
replies and fence retries. `src/tests/wifi-roaming-actuator-guards.test.ts`
holds the actuator to the calls above and the rules to no calls at all, with
an injected change for each rule. An end-to-end run against two simulated
radios waits for the patched packages.

## Guards

`src/tests/wifi-roaming-observe-guards.test.ts` checks every file here but
the actuator and the wiring of `steer`, nested ones and every script kind
included, in every literal and import style:
- no command word that changes a radio, a profile or the network;
- no NetworkManager or Wi-Fi client member, sender control, exec or lock;
- no secret;
- only reads, the pure modules and these files loaded (static, side-effect,
  dynamic and `require`), and from shared modules only the listed symbols;
- the sender client narrowed to its two reads;
- `iw` with the interface list or one radio's link as the only command, at
  exactly the listed call sites.

The wiring may load only the listed files and, from shared modules, only the
listed symbols. `src/tests/wifi-roaming-observe-boot.test.ts` starts the backend
part at each level and shows that by default, at `off`, at `observe` and beside
the two-radio coordinator nothing that moves a radio is built.

The diversity check, the rescan path, bond admission and the sender lists do
not reference this module, and only `main.ts` loads it.

## Tests

```sh
bun test apps/backend/src/modules/network/wifi-roaming/ apps/backend/src/tests/wifi-roaming-observe-guards.test.ts apps/backend/src/tests/wifi-roaming-observe-boot.test.ts apps/backend/src/tests/wifi-roaming-actuator-guards.test.ts
```
