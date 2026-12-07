# Saved ingest URLs

**Status:** `[PARTIAL]`. The backend, the RPC procedures and their unit tests
exist. There is no settings form yet. The image carrier is a separate change in
the image repository.

Run once on a device (Rock 5B+) together with that carrier and a Wi-Fi client
on the hotspot: the two RPC procedures took the state through `waiting`,
`active`, a protocol switched off and on, the hotspot stopped and started, an
emptied list, a reboot and a changed hotspot address, and the client's publish
to the saved URL reached the encoder. A log export and a support bundle taken
while the journal held the saved path carried the mask and not the path.

## What it is for

A camera or encoder on the device hotspot often has an ingest URL saved that
points somewhere else, for example `rtmp://172.20.10.1:1935/live/<key>` from
the time a phone was the receiver. The operator enters that URL once and the
publisher keeps working unchanged: the device answers the saved address and
port on its client networks and takes the saved path.

## Split

The backend decides, the image carries, the same split as uplink sharing.

- `apps/backend/src/modules/network/network-ingest-alias.ts` turns the saved
  URLs and the current client networks into the carrier's desired state, writes
  it to `/run/ceralive/ingest-alias.conf` (mode 0600) and starts, reloads or
  stops `ceralive-ingest-alias.service`.
- The carrier validates the file, loads a destination NAT rule bound to each
  client-network interface and adds the saved path to the ingest gateway as a
  second, publish-only name. It never adds the saved address to the device, so
  a phone that owns that address can still be an uplink.

The desired state is two record kinds, one per line:

```
zone <ifname> <device-ipv4-on-that-interface>
endpoint <rtmp|srt> <saved-ipv4> <saved-port> <path>
```

A client network is what uplink steering calls a client zone: a hotspot AP
interface or an Ethernet port in shared-LAN mode. An Ethernet port counts from
the moment its shared-LAN role is saved, as it does for uplink steering.

## What can be saved

| Form | Notes |
|---|---|
| `rtmp://<ipv4>[:port]/<app>/<key>` | port defaults to 1935; a query is ignored |
| `srt://<ipv4>:<port>?streamid=publish:<path>` | only this stream id form |

At most four URLs of at most 512 characters each. A list with an entry that
can never be served is refused as a whole, with a reason per entry:
`not_a_url`, `protocol` (anything but RTMP and SRT, including RTMPS), `address`
(a host name, IPv6, or not a unicast IPv4 address), `port`, `path`,
`stream_id`.

A path is one to 128 characters of letters, digits, `_`, `.` and `-` in
segments separated by single slashes. It is taken as written, because the name
served has to be the name the publisher asks for:

- A trailing slash or a doubled slash is refused, not trimmed. The gateway
  keeps them and a trimmed entry would serve a different name.
- A segment that is only `.` or `..` is refused. The gateway rejects a
  configuration that names one. A dot inside a segment (`v1.2/key`) is fine.
- An SRT URL with more than one `streamid` is refused. Publishers differ in
  which one they send.

A stored entry can also be left out for a reason that depends on the current
state: `protocol_off` (that ingest protocol is switched off), `same_network`
(the address lies inside a client network without being the device's own, so
the publisher resolves it on the link and never sends it to the device) and
`duplicate`.

## RPC

- `network.getSavedIngest` returns `{ state, entries, zones }`. `state` is
  `off` (nothing to serve: nothing saved, or every entry has a reason),
  `waiting` (no client network is up), `active`, `unsupported` (the system
  image has no carrier, or the host is emulated) or `failed` (the requested
  state was not reached and nothing is served).
- `network.setSavedIngest({ urls })` replaces the list and returns
  `{ saved, status }`. `saved` says the list was stored. Whether it is served
  is in `status`: a stored list that could not be applied comes back as
  `saved: true` with `state: "failed"`.

## Where the URLs can be read

A saved URL usually ends in the stream key, so it is treated as one.

- The list is stored in `config.json` under `saved_ingest_key_urls`. The name
  is deliberate: the shared key rules (`isSensitiveKey`) keep a key of that
  name out of log records and out of the `config` frames every signed-in local
  client receives. It is not part of `network_ingest`, whose values may appear
  in logs. The owner reads the list through `network.getSavedIngest`.
- The module logs no URL, path or address, and the desired-state file is
  written 0600 in the backend's runtime directory.
- The ingest gateway and the relay it starts do name the path in their journal
  lines, as the gateway does for every path. The log export and the support
  bundle mask the saved paths as `[REDACTED:saved_ingest]`
  (`collectHeldSecrets`). That covers the paths saved at the time of the
  export. A line written for a path that has since been removed from the list
  is not masked, and neither is `journalctl` on the device itself.
- Only a path with a key part is masked: two segments or more, such as
  `live/<key>`. A path of a single segment (`live`, `camera`) is a name. Masked
  as a secret it would also match unrelated text, and a match in the bundle's
  own file names stops every export. So a key belongs after a slash; a
  one-segment path that is itself a key is not masked. The gateway's own
  `publish/live` is never masked.
- A masked path shorter than four characters (`a/b`) cannot be matched in
  text, so it stops the log export with `CREDENTIAL_TOO_SHORT (saved_ingest)`,
  like any other held value that short.

## When it reconciles

At boot, on every network interface change (a hotspot coming up, going down or
changing its address moves a client network), when the list is set and when an
ingest protocol is switched on or off. Passes never overlap; a request during a
pass schedules exactly one more. The unit is started only when there is
something to serve, reloaded when the file changed (and once after a backend
start, see below), and stopped (file removed first) when nothing is left.

A step that fails withdraws: the file is removed and the unit stopped, and the
state is `failed`. A unit whose reload failed is still listed as active by
systemd, so it is never trusted to be serving. That also holds when the
withdraw itself fails and leaves the file and the unit in place: until a pass
has succeeded again, a unit listed as active is restarted, so it applies the
file again even when nothing changed. A pass that throws before it could plan
anything also ends in `failed`, never in the state an earlier pass reached.

That memory lives in the backend process, and the file and an active unit can
outlive it. So the first pass after a backend start that finds the unit active
reloads it even when the file is unchanged, and reports the alias as served
only after that reload succeeded. A reload applies the file again and leaves a
running publish alone.

## Limits

- The publisher must use the device as its gateway, which a DHCP lease from
  the hotspot gives it. A publisher with a static address in the old network is
  not covered.
- IPv4 literals only.
- SRT stream ids other than `publish:<path>` are not translated.
- A publish to a saved URL reaches the encoder's input about 300 ms later
  than a direct publish to the device's own URL does, because the gateway
  copies it into that input path (measured on a Rock 5B+ over RTMP; the image
  repository's `docs/ingest-alias.md` has the figures). The first such publish
  after a boot takes about 3 s to start arriving instead of half a second.
- One input: a saved-URL publish and a direct publish compete for the same
  slot, and the newer publisher takes it, as with two direct publishers.
- A publish to a saved path, over RTMP or SRT, is relayed as MPEG-TS, so it
  carries the codecs MPEG-TS carries (H.264, H.265, AAC, Opus, MPEG audio),
  not AV1 or VP9.
- Switching a protocol off, or removing a URL, takes away the rewrite for the
  saved address and the saved path: a new connection to the saved address is
  no longer answered by the device. It does not close the gateway's own
  listener. While the other protocol is on, the gateway keeps running and
  still accepts a publish sent to the device's own address, which is how the
  ingest toggle itself behaves. A publisher that is already connected keeps
  its session until it reconnects.
- An SRT URL with `passphrase=` is stored as written. The gateway has no
  passphrase configured, so an encrypting publisher is not expected to
  connect. This is untested.
