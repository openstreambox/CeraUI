<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## MEASURED INTERFACE THROUGHPUT [EXISTS]

`netif` entries carry TWO different throughput quantities, and only one of them
is a rate:

| Field | Meaning |
|-------|---------|
| `tp` | raw TX **byte delta** since the previous poll, over an unstated interval (legacy; kept for wire compat) |
| `tx_bps` / `rx_bps` | measured throughput in **bits per second** (additive-optional) |

`tp` cannot be rendered as a rate — nothing on the wire says how long its window
was — which is why the Network page's Bonded Links card read `0 kbps` and its
`TOTAL BANDWIDTH` never moved. `computeInterfaceRate(current, previous,
elapsedMs)` is the pure derivation: 0 with no baseline, 0 when no time elapsed,
and 0 on a counter reset (interface bounce / 32-bit wrap) so a wrap reads as
idle rather than a multi-gigabit spike. `processIfconfigOutput` takes an
injectable `now` so the window is the ACTUAL elapsed time, not the nominal
`NETIF_POLL_INTERVAL_MS`.

**Counter source.** The real netif poll (`readNetifSample`) reads every
netdev's byte counters from `/proc/net/dev` in one snapshot
(`modules/network/netdev-counters.ts`, `netdevCounterSource`). net-tools
`ifconfig` prints `TX packets 0  bytes 0` for a name that uses all 15
characters IFNAMSIZ allows, which is every MAC-derived USB name (`enx…`,
`wlx…`: USB modem RNDIS/ECM data interfaces, USB Wi-Fi adapters), so its text
is only the fallback: for a name missing from the snapshot, when the file
cannot be read, and on the mock path (`processIfconfigOutput`), which passes no
counters. A row records `kernelCounters` when its sample came from the kernel.
Only a sampled row from the same source is a baseline for `tp` and the rates;
anything else (a source switch, a monitor placeholder with `txb: 0`) starts a
new baseline and reads 0 for that poll. A name first seen in ifconfig's
output gets its netdev witness before the counter read, so counters of a
netdev replaced during the read are discarded with the sample. The test
preload stubs `netdevCounterSource.read` to return nothing, so suites never
see the host's interfaces; inject counters with `spyOn`. The published
`NetifState` carries `tx_bps`/`rx_bps` and its diff compares them, so a link
that only starts or stops receiving traffic also broadcasts.

**Translated modem.** When an IPv6-only modem bonds through the image's IPv4
translator, `netIfBuildMsg` projects the translator's address (and legacy `tp`)
onto the modem's row, but `tx_bps`/`rx_bps` stay the modem's own: translated
IPv4 and native IPv6 both leave through the modem, so its counters include the
stream whichever path the sender binds. The translator's counters see only the
IPv4 part and would read idle beside a native IPv6 stream. Coverage:
`modules/network/clat-translation.test.ts`.

These are kernel counters, so they are meaningful whether or not a stream is
running — that is the point. This does NOT relax the Live-Data Discipline rule
for stream telemetry: the HUD's stream-gated `throughputKbps` is unchanged, and
`linkTelemetry` still clears on stop.

Coverage: `tests/netif-throughput-rate.test.ts`, `tests/netif-kernel-counters.test.ts`.

