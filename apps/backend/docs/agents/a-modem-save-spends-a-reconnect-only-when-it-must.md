<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## A MODEM SAVE SPENDS A RECONNECT ONLY WHEN IT MUST [EXISTS]

`applyModemConfig` used to end with an UNCONDITIONAL `nmDisconnect(connUuid)` —
one line, no guard — so re-saving an untouched dialog, or toggling roaming and
putting it back, tore the bearer down exactly as hard as a real edit. Operator
report: "disabling and enabling the roaming or the automatic APN shouldn't
trigger another search reconnection."

**Both halves of the question were answered on the board** (Rock 5B+,
NetworkManager 1.42.4, 2026-08-17), and the second one is the reason this is a
SCOPING fix rather than a removal:

- The tear-down really was unconditional, and the board's own journal shows it
  firing at a modem holding nothing:
  `nmDisconnect err: … '091ca73b-…' is not an active connection`.
- And no lighter apply path exists for a modem that IS connected. NM keeps a
  per-property reapply allowlist and refuses everything outside it
  (`Can't reapply changes to '802-3-ethernet.mac-address' setting`), the gsm
  device answers `Device is not activated`, and a bare profile write moves
  nothing — NM logs `gsm-6: connection profile changed` and leaves the device
  alone. Every field here is consumed by ModemManager at `Simple.Connect`:
  `gsm.home-only` becomes the bearer's allow-roaming, `gsm.auto-config` decides
  whether the APN is looked up at all, `gsm.apn`/`username`/`password`/
  `network-id` are connect parameters. So the reconnect is unavoidable for a
  real edit on a live bearer — which is precisely why it must not be spent on
  anything else.

**The rule lives in `@ceraui/rpc` (`modem-apply-scope.ts`), not here**, because
the dialog warns the operator BEFORE the save and this module decides whether to
act. Two copies would drift into a UI promising no interruption while the device
causes one. `decideModemReactivation` answers in a fixed order: unchanged ⇒
never; NM not holding the profile ⇒ never; otherwise reconnect and say which
fields forced it.

- **The comparison is of NORMALIZED values** (`normalizeModemConnectionFields`,
  mirroring `sanitizeModemConfigForNetworkManager`). A stale APN behind an
  enabled automatic-APN switch, an operator lock behind a disabled roaming
  switch, and an automatic-APN toggle on a device that cannot honour it are all
  written identically, so none of them is a change. Comparing raw form values
  would reconnect for all three.
- **The hold is READ, never assumed** — `readModemConnectionHold` runs
  `nmcli --get-values GENERAL.STATE connection show <uuid>`, which prints
  `activated` for an attached profile and NOTHING for a detached one (both
  measured). Non-empty means NM has it in hand, including `activating`, where a
  bearer is being built from the values about to be replaced.
- **`unknown` is treated as HELD.** A failed read is not evidence of an idle
  profile, and skipping there would leave the operator's setting unapplied with
  nothing on screen saying so — worse than an interruption they were warned
  about.
- **The hold is only read once a change is established**, so an untouched save
  costs no nmcli spawn either.
- **The hold is read BEFORE the profile write.** NetworkManager checks
  autoconnect again on every profile update, so a profile that is idle and
  free to autoconnect is dialled from the new values the moment they are
  written; read after the write, that dial looks held and the save would take
  down the activation that applies its change. The writer reads it through
  `beforeWrite` right before it dispatches `nmcli con modify`, after its own
  profile lookup and carrier-intent record, so a dial that starts from the old
  values while those run still reads held. A writer that never calls back
  leaves it to a read after the write.
- **Automatic APN over an entered APN with a password takes two writes.**
  NetworkManager merges the stored password into a write that clears it and,
  finding one, turns `gsm.auto-config` off again, which leaves neither an APN
  nor a lookup (measured on 1.54.3). The password is cleared first and the hold
  is read after that, so a dial that starts without the password reads held. If
  either write fails, the entered APN and login are written back and the save
  reports `write_failed`.
- **A save that also changes the network type reads the hold after the
  write**, so a dial NetworkManager started from the write is taken down
  before the mode command; a profile blocked from autoconnect is not taken
  down, and the save dials it after the mode command.
- **The profile WRITE stays unconditional.** Todo 50's ranking can re-point a
  save at a different duplicate, so skipping it would leave the operator's
  values on a profile NetworkManager is not using. Only the tear-down is gated.
- **A write that FAILED reconnects nothing** and still reports `write_failed`.
- **The network-type half is untouched.** `--set-allowed-modes` is mmcli's own
  path with its own guard (`msg.network_type !== modem.network_type.active`) and
  must not start depending on the connect-time diff, or one save would
  re-establish the radio twice.

`modems.configure` now reports what it actually did (`reconnected`, additive-
optional on `modemConfigOutputSchema`) rather than what the dialog predicted.
The effectful surface is injected through `ModemApplyDeps` /
`defaultModemApplyDeps` so the decision is provable with no nmcli on the host.

**Honest status:** the not-held and unchanged arms are board-proven (three saves
including two real edits produced ZERO `nmcli conn down` and no mmcli state
transition at all, while `nmcli` confirmed the new values landed). The HELD arm
is proven by the state-string discriminator measured on the board plus the unit
table — the bench Quectel is rejected by its network (`searching`, todo 49), so
no gsm bearer has ever been up on it to interrupt.

Coverage: `@ceraui/rpc` `modem-apply-scope.test.ts` (the decision table),
`tests/modem-config-reconnect-scope.test.ts` (the wiring, driven through the
REAL `applyModemConfig`). Frontend half:
`apps/frontend/src/main/dialogs/ModemConfigDialog.reconnect.test.ts`.

## ...and the save dials what it took down [EXISTS]

The tear-down above is `nmcli conn down`, and nothing dialled afterwards: the
save relied on NetworkManager to bring the profile back up. It does not. A
connection taken down by a client is a requested disconnect, and
NetworkManager blocks autoconnect for that profile until something activates
it again. Measured on a ROCK 5B+ with a cellular modem (NetworkManager 1.52):
after a save that changed the APN source, the device stayed `disconnected`
with reason 39 (`Device disconnected by user or client`) for ten minutes in
each direction (hand-set APN to automatic, automatic to hand-set), with
`connection.autoconnect yes` on the profile and the modem registered the whole
time. The page showed the modem as "registered", and the reply had said
`reconnected: true`, which only ever meant "the connection was taken down".
A second save changed nothing (unchanged, so no reconnect), and the bond
switch for the link had left the page with the address. `nmcli conn up` from a
shell brought data back in about 12 s.

Nothing else in the backend covers this either. The redial after a drop acts on
profiles the preparation owns (`connection.autoconnect no` plus the grant) and
on those NetworkManager has left at rest, never on one with reason 39, and the
first-activation dial runs once per ModemManager object.

`applyModemConfig` now dials the profile itself (`ModemApplyDeps.connect`,
`nmcli -w 10 conn up`) after the writes, in two cases:

- **it took the connection down**, and
- **the profile is idle on a registered modem**. This is what makes Save the
  retry: a modem a previous dial left down comes back by saving again, with or
  without an edit. A modem that is not registered is left alone, as is one
  whose save restarted it for a network type.

The second case is decided on two reads taken right before the dial, after the
network type is written: the profile's `GENERAL.STATE` in NetworkManager
(`ModemApplyDeps.readActivation`) and, only when that reads idle, the modem's
state in ModemManager (`ModemApplyDeps.readRegistered`, true for `registered`
alone). The status row plays no part. It can be half a minute old, so a modem
it still shows connected can be off the network, and one it shows registered
can have lost its registration. Each read is given 3 s, and a state that could
not be read dials nothing. Because the read of the modem takes time, the
profile is read once more after it, and only a profile that is still idle is
dialled; one NetworkManager has started on by then is watched. An unchanged
save on a connected modem costs the one `nmcli` read.

The reads come that late because NetworkManager dials a changed profile by
itself as soon as it is written, so an earlier read can say idle about a
profile that is activating by then. A profile NetworkManager is working on is
never dialled, because an Up would restart that activation. The save waits for
it instead (`ModemApplyDeps.watch`) and reports what came of it.

The dial is stamped on the per-modem dial clock (`noteModemDial`) and runs
inside the save's `inhibit`, so the redial of a profile the device owns and the
first activation neither run during it nor dial on top of it. A dial that ended
connected is marked as one (`noteModemDialConnected`), so the next registration
of that modem waits the short return delay and not the five minutes that follow
a failed dial. If the save's dial fails, what retries afterwards is unchanged:
the device's redial for a profile it owns, NetworkManager's autoconnect for a
hand-set one (an explicit `conn up` lifts the block the `conn down` set).

**A save that took the connection down and made no dial of its own leaves it
to the redial** (`oweModemDial`). Three saves end that way: one whose modem
the index no longer names for certain, one whose attach APN was not taken over
by a modem that then does not show as registered, and one that waited for
NetworkManager's dial while that brought nothing up. The block of the `conn
down` is still set then, and only an activation lifts it, so without the redial
a hand-set profile stayed down until the next save. The redial dials it once
the modem is registered and the profile is down, and drops it when the profile
came up some other way. A failed dial of the save's own owes nothing (it lifted
the block), nor does a save that restarts the modem (the first activation dials
it). The dial belongs to the port the modem had when the save was admitted,
because the index can name another modem by the end of it.

The reply reports the profile's state in NetworkManager after the dial
(`modules/modems/save-dial.ts`), not the exit code of `nmcli conn up`. The two
disagree when an Up is refused while NetworkManager's own dial brings the
profile up, when `nmcli -w` gives up while the activation carries on, and when
a connection drops right after it came up. `GENERAL.STATE` of the profile is
read once the Up has returned and then every 0.5 s while NetworkManager is
still working on it, until 10 s after the start of the dial; the last read is
taken when that wait ends. Each of those reads is cut off at the time left of
the wait, and at 1 s at least, so the reply does not hang on an `nmcli` that
waits for NetworkManager. The Up itself is cut off 2 s after the wait
(`upProfileWithin`): `nmcli -w 10` counts only from the moment NetworkManager
has accepted the request, and one that never answers it would hold the save
until the 30 s process limit. The `nmcli` is left to end by itself and the
profile is read as after any Up. `reconnected:
true` means the profile read `activated`. `disconnected: true` means it did
not: it read idle twice in a row (one idle read can fall between two of
NetworkManager's own attempts), or it was still activating when the wait ran
out, so `disconnected` can mean "not connected yet". When the state cannot be
read, or not in time, nmcli's answer stands for a dial the save started (an Up
that was cut off counts as failed), and a watched dial reports nothing. A save that restarts the modem for a network type
answers `reconnected: false` with `restarting`.

Four things stay open.

- NetworkManager can start its own dial after the save's last read of the
  profile and before it has accepted the save's Up: the start of `nmcli`, its
  call over D-Bus and NetworkManager's authorization of it. The save does no
  work of its own in that time. The Up then restarts that activation, which
  costs one more dial, however long a dial takes on that modem (about 0.3 s on
  the one this was measured with). `nmcli` offers no Up that is refused when an
  activation is already running, so this cannot be closed from here.
- A save that takes the connection down sends its Up without looking again.
  A Down that worked blocks NetworkManager's own dial for that profile. A Down
  that failed does not, and a network type written between the Down and the Up
  takes seconds. A dial NetworkManager began in that time is restarted by the
  Up, at the same cost. Reading the profile once more before that Up would
  close it and is not done here.
- The reply is the state the profile ends in only when that state can be read.
  When it cannot, the reply is what `nmcli` answered to the Up.
- `disconnected` is not carried on a save that is refused or fails after the
  dial (a refused network type, a failed usage policy write): the dialog shows
  that refusal.

The writes before the dial are not bounded by any of this. Each is one `nmcli`
or `mmcli` with the 30 s process limit it had before.

The dialog holds a save pending for 25 s (`configure` in
`lib/modem/async-surface.ts`). A save whose dial does not finish uses, after
its writes (about 4 s on a board): 10 s of wait, or 12 s when the Up does not
return, a last read of 1 s at most, and the status read of about 3 s at most.
That is 14 to 16 s, so 18 to 20 s with the writes. The reads before the dial
(up to three, 3 s each at most) answer in well under a second on a board; if
each used its 3 s, the answer would come after the 25 s, which the dialog
handles as described next. The call itself can stay open until its own 30 s
timeout. The dialog never closes on the echo of the stored settings while
the call is open, neither before the 25 s are over nor after: an answer that
comes late can still be a refusal or a failed dial. Past the 25 s with the
settings shown stored it stays open and busy until the call has ended, also
once the operation registry has dropped the timed-out save (4 s later) and
reads `idle` again. When the
call fails (the connection dropped, the call timed out) and the device has
shown the settings stored, it closes as it did before it waited for the reply,
whether the echo came before the failure or after the "not confirmed" band was
up; without that echo it shows "not confirmed". On `disconnected` it stays open
on an amber band (`modem-save-disconnected`) that says the settings were saved,
the modem is not connected, and to check the APN and save again. The band is
the device's answer about that save and the row is a reading that can be half a
minute old, so a row that still reads connected does not hide it. It goes away
once the row has shown the modem not connected and then connected, and a later
drop does not bring it back. Otherwise only the next save or closing the dialog
clears it. A row is not dated and the device sends it again from its memory on
many occasions, so neither elapsed time nor the number of updates shows a
reading newer than the answer.

So that the row does show the modem down, the configure procedure reads it
again before it answers `disconnected` (`refreshModemStatus`, given 3 s) and
sends it the way a poll does. A failure of that read is not counted towards
"not responding" (`failureCounts: false`): it gets less time than a poll's
read, and that label switches the row's Configure control off. The read comes after the reply's `applied` is
taken, because it also replaces the network type that names. A dial that needed
more than the 10 s then clears the band at the first poll after the modem is
up. The band stays up until the next save or the close only when that read
failed, or when it already showed the modem connected: it connected between
the save's last look at the profile and that read, or NetworkManager was not
finished with a connection the modem already had.

Coverage: `tests/modem-save-dial.test.ts` (the verdict from the profile's
state), `tests/modem-config-reconnect-scope.test.ts` (the dial after a
tear-down, the idle-profile dial, the watched dial, the cases that must not
dial), `tests/modems-configure-dial.test.ts` (the reply through the real
procedure and the `nmcli` argv), `tests/fm350-attach-apn-save.test.ts` and
`tests/modem-index-swap.test.ts` (the dial left to the redial),
`ModemConfigDialog.saveDial.test.ts` (the dialog).

## Applied configuration receipts [EXISTS]

`modules/modems/modem-nm-config.ts` owns the shared NM normalization used for
creation, saves and duplicate enforcement. It uses
`normalizeModemConnectionFields` before constructing any NM property: automatic
APN clears APN, username and password and sets password flags to `4`; a capability
opt-out leaves automatic APN disabled; roaming disabled clears the operator lock.
The in-memory configuration and the written properties therefore agree.

`rpc/procedures/modems-configure.ts` captures the successful applied configuration
and radio mode under the modem update lock. Its response uses that snapshot,
including the capability-gated automatic APN value, rather than the request.
Later usage-policy persistence or a later modem save cannot replace the receipt.
The authenticated procedure and mutation journal admission remain in force.

`tests/modem-configure-normalization.test.ts` drives the real configure RPC and
NM writer against an argv-level nmcli double. It covers capability-disabled
automatic APN, stale credentials with automatic APN enabled, and an unquoted
manual APN. The writer passes string values directly in argv and adds no literal
quote characters. The source of the older quoted bench APNs remains unknown;
this change does not strip operator-supplied characters or migrate old profiles.
Host coverage does not establish a successful carrier data session.

Release documentation handoff for docs.ceralive.tv (EN/es-419):

- EN: Saving modem settings reports the values applied by the device. Automatic
  APN clears manual APN credentials when supported; a device that cannot enable
  it reports it as disabled.
- es-419: Al guardar los ajustes del módem, ves los valores que aplicó el
  dispositivo. El APN automático borra las credenciales manuales cuando es
  compatible; si el dispositivo no puede activarlo, aparece desactivado.

## …AND EVERY PROFILE BOUND TO THE SIM CARRIES THE SAME ANSWER [EXISTS]

Todo 50 fixed WHICH NetworkManager profile a modem save writes to, and disarmed
`connection.autoconnect` on the clones its retired duplicate-factory had left
behind. That narrows NetworkManager's own selection race; it does not close it,
because nothing forbids NM from activating a DISARMED profile — an explicit
`nmcli connection up <uuid>`, an autoconnect-priority change, a boot-time
reconnect. Board-measured on the bench Quectel RM530N-GL: ONE SIM, **FOURTEEN**
gsm profiles sharing an identical `gsm.device-id` + `gsm.sim-id`, **eleven** of
them still reading `gsm.home-only: no` while the operator had roaming DISABLED.

That is a safety defect rather than an untidiness one. `gsm.home-only` becomes
the bearer's allow-roaming flag at ModemManager's `Simple.Connect`, so activating
any of those eleven registers a roaming session — no error, no notification, and
a UI still reporting the value of the one profile CeraUI wrote.

**The guarantee comes from the profiles AGREEING, not from predicting which one
NM picks.** `modules/modems/gsm-duplicate-reconcile.ts`
(`reconcileDuplicateGsmProfiles`) runs three ordered steps, and only the first is
the guarantee:

1. **ENFORCE** — write the operator's own gsm fields to EVERY profile sharing
   this (device, SIM). After this, "which profile does NM activate" cannot change
   any operator-visible behaviour.
2. **DEMOTE** — disarm `connection.autoconnect` on the duplicates (todo 50's fix,
   preserved verbatim).
3. **PRUNE** — delete only what `classifyGsmDuplicate` can PROVE is abandoned.

- **The order is load-bearing in both directions.** Enforcing before demoting
  means a profile NM activates DURING the reconciliation already carries the
  right values; classifying from the PRE-demotion audit means step 2 cannot
  manufacture the evidence step 3 acts on. A prune that fails costs nothing,
  because step 1 already holds.
- **Automatic APN reaches a duplicate in the same two writes as the saved
  profile** (`writeLookupOverPassword`): first the password goes, then the
  settings are written, or NetworkManager turns the lookup off again. The audit
  reads no secrets, so every duplicate gets both. An entered APN is one write.
- **The saved profile stays the selected one.** When NetworkManager holds none
  of them, `preferGsmConnection` takes the one with a carrier record before the
  lowest uuid; a save writes that record and removes the duplicates' own. After
  a replug a duplicate would otherwise be selected and the saved profile
  disarmed next to it, so that nothing dials.
- **Deletion is now permitted — todo 50's "demote, never delete" is SUPERSEDED
  by decision, not by drift — but only on positive evidence.** Todo 50 stopped
  because "created by us" was inferred from a shared device+SIM alone; this adds
  the missing evidence rather than dropping the requirement. A duplicate is
  prunable only when it is not the selected profile, NM is not holding it (an
  EMPTY `GENERAL.STATE`), `connection.autoconnect` is already `no` (CeraUI's own
  footprint — nothing else writes it on a same-(device, SIM) clone), AND
  `connection.timestamp` is `0`, i.e. NetworkManager has never successfully
  activated it. Nothing reasons from absence: an unreadable timestamp parses to
  NaN and RETAINS.
- **A parked profile is never prunable.** The SIM swap parking
  (`gsm-sim-swap.ts`) also writes `connection.autoconnect=no`, meaning "its SIM
  is out", not "superseded". A duplicate with a park record
  (`gsm-sim-park-store.ts`) is RETAINED whatever else holds, and an unreadable
  park store counts as parked. Parking is therefore never evidence for a
  deletion; once its SIM is back and it is re-armed, it re-enters the ordinary
  two-pass convergence below. Parking skips a never-activated profile that has
  a sibling for the same device and SIM, because a build without park records
  would read it, disarmed, as prunable.
- **Convergence is two-pass by construction.** An armed clone is enforced and
  demoted on one pass and can only become prunable on a LATER audit that observes
  the demotion — so a profile is never deleted on the strength of a flag we set
  moments earlier.
- **A different SIM is untouched.** NM matches a gsm profile on
  `gsm.device-id`/`gsm.sim-id`, so a second SIM in the same slot carries a
  different `sim-id`, falls outside the reconciled set entirely, and still gets
  its own profile from `addConnectionForModem`. Consolidation here removes no
  per-SIM capability.
- **The audit is READ FRESH, never from `gsmConnections`.** That cache is a
  snapshot taken for a different purpose at an unrelated moment, and this is the
  input to a destructive decision. A prune calls `resetGsmConnections()`, because
  the cache it invalidated is what the caller read its `keepUuid` from.

**Two call sites, and both are needed.** `applyModemConfig` fans the save out
(`enforceAcrossProfiles`, injected — it runs immediately after the primary write
and BEFORE any reconnect, so the profile NM brings back up already agrees), and
`registerModem` reconciles at discovery from the SELECTED profile's own values —
which is what covers a duplicate that appeared, or drifted, since the last save.
The registration call sanitizes a COPY of the config; normalizing the live one
there would rewrite state the operator did not touch.

**Todo 50 and todo 57 are unaffected.** `preferGsmConnection` still puts the
profile NetworkManager is using first (pruning only shrinks its candidate set),
and `decideModemReactivation` still reads the SELECTED profile's hold —
enforcement adds no `nmcli conn down`.
An unchanged save still reconnects nothing and still re-asserts the answer
everywhere, which costs no bearer interruption and is exactly the case a drifted
duplicate needs.

Coverage: `tests/modem-roaming-enforcement.test.ts` (the classifier table incl.
every retain arm, the board's own 14-profile fixture ending with roaming
disabled everywhere, the enforce-before-delete ordering, the failed-prune
fallback, the armed-clone two-pass rule, the foreign-SIM and consolidated-modem
negatives, and the `applyModemConfig` wiring driven through the REAL procedure) +
the retargeted policy locks in `tests/modem-config-save-reliability.test.ts`.

