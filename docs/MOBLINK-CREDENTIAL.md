# Managed Moblink credential

There are two ways a device can lend its modems to a Moblin streamer, and only
one is ever in charge:

- On a device with an encoder, where the `moblink-lend` package is installed, its
  systemd unit owns the relay and the credential. See
  [Modem lending service](#modem-lending-service).
- Everywhere else, so always on a phone-only device, the backend can own a relay
  child process. The sections after that one describe it.

To the streamer both are the same thing, a Moblink relay. What differs is on this
device: `moblink-lend` offers modems only, sends each one's data through that
modem without changing the routes, starts with the device, pauses for the
device's own stream, and reports per modem whether replies came back.

## Modem lending service

`moblink-lend.service` runs the relays, picks the routes, pauses while this
device streams and resumes by itself. Where it is in charge the backend never
starts, signals or supervises a relay of its own, whatever
`/etc/ceralive/moblink-managed` says. The backend does three things:

- It writes `/data/moblink-lend/settings` (root, 0600, in a 0700 directory,
  replaced atomically) and then runs `systemctl restart moblink-lend.service`,
  also when lending is switched off. A `.not-applied` file beside the settings
  exists from before they are written until that restart succeeds.
- It reads `/run/moblink-lend/status.json`. A report older than 10 s counts as
  "not reporting", not as lending.
- It asks `moblink-lend modems --json` which modems can be chosen. One the
  service is not sure about (`in_all: false`, such as a phone) is marked as
  perhaps not a modem, is never preselected, and is lent only when chosen.

Settings > Lend modems appears only on an image that has both the command and
the unit, and not on a phone-only device. That one keeps its single password
field and the relay the backend owns, because its stream may run through that
relay, and `setLending` is refused there. An image may still bring the package:
it does nothing without a settings file. At every start, and before its own
relay, the backend switches it off with `moblink-lend off` if the settings say
on, and then stops the unit whatever they say, so two relays never log in side by
side. The settings stay, only `LEND=` changes. If the unit can't be stopped, or
the settings still say on, the backend's relay stays off until the next start and
Box health says so.

Modems are chosen by the name `moblink-lend modems --json` gives them: the USB
port, or port and model for a phone, such as `3-1.3@04e8:6863`. The page shows
the port only. Names in the settings file that no modem has now are kept as they
stand, so a modem that is unplugged while somebody saves is lent again when it
returns. A hub that comes back on its other bus number (`4-1.3` for `3-1.3`)
counts as the same port.

Saving in the page replaces the settings file, so comments and unknown lines in
a hand-edited file are lost. The page shows what it could read and says when the
file does not fit. An empty `MODEMS=` or `STREAMS=`, or one with no usable name,
is shown as no choice, never as "all" or "automatic": lending cannot be saved as
on until something is chosen. Switched off in that state, the file keeps the
empty value, which the service accepts only while lending is off.

If the restart fails, or the backend dies before it, the service may still lend
by the settings before. The page then shows what the service really does, says
that the change is not in effect and offers Save again. The backend also
restarts the service once at its next start.

| RPC | Answer |
|---|---|
| `moblink.getLending` | Settings without the password (`password_set` only), overall state, one row per modem, one row per configured streamer |
| `moblink.setLending` | `success`, or `unavailable`, `password-required`, `failed` (nothing saved), `restart-failed` (saved, service did not restart) or `refused` (saved, but the service does not accept it; its message says why) |

Both are refused for relay senders and the control channel, like the rest of the
namespace. Any field left out of `setLending` keeps what is stored; the page
turns lending off with `enabled: false` alone.

### What the modem states mean

A connected relay proves only that the password fits and the WebSocket is open.
The page says a modem is in use when replies from the streamer came back through
it and it sends at a real rate; with replies but little traffic it is ready. If
data goes out and nothing comes back, the page says so and names the
likely cause: the network blocks UDP, or the route leads elsewhere. If nothing
has been sent through a connected modem for a minute, the page says that too.
A `carrying` or `standby` without a `last_reply` is shown as unknown.

A streamer logs a silent modem out and in again about every 40 seconds, so the
service's own link states go round `connected`, `no-reply` and `connecting`
without anything having changed. The backend evens that out
(`lending-report.ts`): data that went out unanswered stays "nothing comes back"
through the next login, and silence is counted across logouts of up to 20
seconds. It keeps this in memory only, and starts over when it restarts the
service or has not looked for 45 seconds.

### Updates and restarts while lending

While a lent modem carries a stream, this device counts as in use, as it
does for a client's stream over its own network: package and image updates,
restarts and power-off wait, until two minutes after the modem last carried it. A modem
that is only ready holds nothing back. That is its normal state for hours while
the streamer's own connection works, and the device could otherwise never be
updated. Lending that has stopped or isn't reporting holds nothing back either.

An update started while the modems were only ready is not interrupted when they
start to carry. The restart at its end checks again and waits.

### Taking over an earlier password

At the first start with the service installed, a credential saved by the backend
owner moves into the service's settings: lending on, streamers found
automatically, every modem. The old file is deleted only once the new one is a
regular file of the backend's user in a real directory of its own, neither open
to anyone else, and file and directories are synced to storage; if any of that
fails it stays, and the next start tries again. Settings that already exist win, and the old file then stays
unless they hold the same password. A password the service cannot use (longer than 128
characters, or with leading or trailing spaces or control characters) also stays
where it is, with a warning in the log at each start. Saving a new password in the
page removes the old file. Saving anything else removes it only if it holds the
same password.

An older image does not read the new settings. After a rollback lending is off
there, and the password has to be entered again. One saved there is kept after
the next update until a new one is entered in the page.

### Where the password goes

Into the settings file and nowhere else: not into an RPC answer, a status
broadcast, a command line, an environment variable or a log line. Support
downloads treat it as a held secret and mask it. A password shorter than eight
characters is not used for that masking, because a value such as `1234` would
blank ordinary numbers in every line; the service never logs it.

### Trying it without the package

`CERAUI_MOCK_MODEM_LENDING=1` in mock mode emulates the service. The password
chooses what happens: one containing `wrong` is refused, `silent` connects but
never sends, `blocked` gets no reply and is logged out and in again every 40
seconds, `unplugged` loses the second modem, `phone` adds a phone that is lent
only when chosen, and anything else lends.

## Backend-owned relay

The backend owns `/data/moblink` (0700) and `credential` (0600), using its service
UID. Set/replace uses an exclusive temporary file, fsync and rename; clear
unlinks and fsyncs; an absent directory is already clear and is never created.
Symlinks, hard links, foreign ownership, oversized files and
incorrect modes fail closed on inspection. Replace atomically renames over an
unsafe credential name; clear unlinks it without following links. An own-UID
directory is repaired to 0700. Startup, save and clear remove own-UID regular
`.credential-*` remnants and fsync the directory. Unrelated files are retained.
This recoverable secret is outside general config.
Local means any authenticated non-relayed session (LAN, hotspot or tailnet),
not physical proximity. Only locally authenticated device operators can call
`moblink.setCredential`,
`clearCredential` or `getStatus`. Relay senders and the control channel are
refused. There is no credential getter. Status contains availability and a
configured boolean; errors use fixed codes, and traces omit the whole namespace.

The patch changes the separate `datagutt/moblink-rust` project, using source from
the `openstreambox/moblink-rust-relay` fork. It is carried only in this fork
until the relay maintainer accepts file input. No upstream contact is included.

Provisioning must apply `deployment/moblink-password-file.patch` to relay source
`fc2333022ca259a844bbccba84c462d3a0668874` (use `patch -p1` or
`git apply --unidiff-zero` in that source tree), install the resulting
`/usr/local/bin/moblink-relay-service`, and install the
root-owned, non-writable `/etc/ceralive/moblink-managed` marker only after removing
any previous relay supervisor. Neither is installed by this topic. Both files
must be regular, root-owned and not group/world writable. Mocks cannot enable
this owner. Without provisioning, save is unavailable; clear remains possible
through local RPC while idle. Backend startup restores the credential to its
owned child. Termination stops only that child with bounded TERM/KILL cleanup.
The relay's existing internal reconnect loop handles wrong/changed passwords;
this topic does not claim authentication or media health from a successful save.

The inspected relay CLI had only `--password`: its argv is readable by ordinary
local users through `/proc/<pid>/cmdline`. The included patch adds
`--password-file`, with a bounded read, exact 0600 mode, own-UID, regular-file,
single-link and no-symlink checks. The adapter uses only this option; an unpatched
binary fails instead of falling back to argv. Child output is discarded and the
supervisor uses a fixed label. Root/the service UID can still inspect the file
or memory. Follow-up for the relay: maintain/release this option in its own
source and qualify the exact artifact.

A dedicated non-root relay UID is REQUIRED before any release image enables
this feature. The root backend unit is not a relay unit: it retains hardware
privileges. This repository contains no relay systemd unit; the `moblink-lend`
package brings its own and replaces this owner on a device with an encoder.
For the backend-owned relay, image provisioning must supply a separate dedicated-UID relay unit or a verified
privilege-dropping child launcher, migrate private storage ownership and backend owner validation to that UID,
retain the relay's own-UID file checks, and prove restart/clear and negative
cross-UID access before installing the managed marker. Until then this topic
remains draft and must not be enabled in a release image.

No password value is returned to RPC, status, logs or remote
fan-out, or application browser storage. The field uses `autocomplete="off"` with password-manager ignore hints;
browser extensions and password-manager policies remain outside app control.
If a stream starts while the relay is stopping for a mutation, the unchanged
credential is restarted when available; a failed or impossible restart marks Box health.
Mutations require confirmed idle, including
carrying evidence. This does not add per-link admission, media telemetry or
real-phone validation. Empty/unsafe stored files and unexpected child exits mark
the existing Moblink line in Box health. Clear or replacement retracts that failure;
a successful save is still not authentication evidence.

One credential serves all local discovered Moblin streamers that share it.
There is no phone identity binding; use a unique password for isolation. The
device takes Moblin's existing password, preserving the phone's other relays.

A stream starting during save or clear leaves the credential unchanged. Only a relay that was running before the stop is restarted; a relay that was already stopped does not gain a Box health warning from that refusal. A failed or impossible attempt to resume a previously running relay still reports the fault.

Si una transmisión empieza durante el guardado o borrado, la contraseña no cambia. Solo se reinicia el retransmisor si estaba funcionando antes de detenerlo. Un retransmisor que ya estaba detenido no genera un aviso de estado por ese rechazo; si la reanudación de uno que sí estaba funcionando falla o ya no es posible, el aviso permanece.
