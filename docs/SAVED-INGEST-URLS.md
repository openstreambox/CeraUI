# Saved ingest URLs

**Status:** `[PARTIAL]`. The backend, the RPC procedures and their unit tests
exist. There is no settings form yet. The image carrier is a separate change in
the image repository. Nothing here has run on a board.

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
interface or an Ethernet port in shared-LAN mode.

## What can be saved

| Form | Notes |
|---|---|
| `rtmp://<ipv4>[:port]/<app>/<key>` | port defaults to 1935; a query is ignored |
| `srt://<ipv4>:<port>?streamid=publish:<path>` | only this stream id form |

At most four URLs. A list with an entry that can never be served is refused as
a whole, with a reason per entry: `not_a_url`, `protocol` (anything but RTMP
and SRT, including RTMPS), `address` (a host name, IPv6, or not a unicast IPv4
address), `port`, `path`, `stream_id`.

A stored entry can also be left out for a reason that depends on the current
state: `protocol_off` (that ingest protocol is switched off), `same_network`
(the address lies inside a client network without being the device's own, so
the publisher resolves it on the link and never sends it to the device) and
`duplicate`.

## RPC

- `network.getSavedIngest` returns `{ state, entries, zones }`. `state` is
  `off` (nothing saved), `waiting` (no client network is up), `active`,
  `unsupported` (the system image has no carrier, or the host is emulated) or
  `failed` (the carrier refused the request).
- `network.setSavedIngest({ urls })` replaces the list and returns
  `{ saved, status }`.

The list is stored in `config.json` under `ingest_saved_urls`. It is not part
of `network_ingest`, whose values may appear in logs: a saved URL usually ends
in the stream key. The module logs no URL, path or address.

## When it reconciles

At boot, on every network interface change (a hotspot coming up, going down or
changing its address moves a client network), when the list is set and when an
ingest protocol is switched on or off. Passes never overlap; a request during a
pass schedules exactly one more. The unit is started only when there is
something to serve, reloaded only when the file changed, and stopped (file
removed first) when nothing is left.

## Limits

- The publisher must use the device as its gateway, which a DHCP lease from
  the hotspot gives it. A publisher with a static address in the old network is
  not covered.
- IPv4 literals only.
- SRT stream ids other than `publish:<path>` are not translated.
- One input: a saved-URL publish and a direct publish compete for the same
  slot.
