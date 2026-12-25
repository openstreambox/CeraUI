# Passive radio health

The cellular row's Details disclosure contains a read-only Radio health panel.
Registration, serving layer and band, per-source RSRP/RSRQ/SNR/SINR, LTE transmit
power, neighbouring modem bands and payload activity, and USB events are separate
facts. A reading that failed for a stated reason says **Unavailable** with that
reason; a slot nothing reported gets no row. Zero payload bytes never claims
radio silence. Values keep source, technology, units and capture time. QENG LTE
SINR is raw; QMI SNR is dB. They remain different measurements.

An administrator can suspend only this sampler by creating
`/run/ceralive/radio-health-disabled`, and resume it by removing the file. The
next retained poll clears/restarts the cache without changing modem or stream
state. The sampler only reads observations.

The retained modem status poll owns sampling. Ready activations run before diagnostics,
and diagnostic I/O holds no modem update lock. A refresh already in flight makes
the next refresh skip immediately; success or failure releases that guard.
There is no additional timer or
network probe. The RPC `modems.getRadioHealth` returns the cached snapshot; it
cannot trigger a query. The ordinary modem broadcast carries the latest sample only; the dedicated RPC returns the full bounded timeline.
History stays in bounded process memory (120 samples per modem); no subscriber
identifiers or raw command output enters it. USB reads are bounded to 512 journal
records per interval and 128 modem events. Unreadable journal or unresolved USB
port is unavailable, rather than zero events.

Only the listed RM520N-GL firmware family ending A08M4G gets fixed QMI NAS reads
through the existing modem facade and QMI proxy. The QENG serving read is
independent of the firmware revision. It uses a read-only lease on the RM520's
second AT port, when a modem support package releases it from ModemManager ([FREE-AT-PORT.md](FREE-AT-PORT.md)):
stock ModemManager refuses `mmcli --command` outside debug mode. The lease opens
that port only when it is released in udev, ModemManager does not own it and no
other process holds it, and writes only `AT+QENG="servingcell"`. Otherwise the record carries a `servingCell`
field that says **Unavailable** with its fixed reason (for example
`not available: not-released`), and the port is looked at again after ten
minutes, preserving the original refusal timestamp; a failed query says `no reading` with its reason. The application never
enables debug mode, inhibits ModemManager or opens a port ModemManager owns.
The DW5821e and FM350 use only the observations ModemManager already exposes.
This build does not enable extended signal reporting. No modem receives a setup,
scan, mode change, reset or write from this readout. Availability and
control-port cost still need qualification on the target hardware before deployment.

Findings are informational, never admission or recovery commands:

- A refusal identifies **SIM or account** only for an explicit subscriber or account rejection on the observed home network. A refused device (`illegal-me`), congestion, network failures and unidentified causes remain Unknown; the cellular row names the specific reason.
- **Data path** requires registration, attached packet service and at least two fresh failed path probes already owned by the host. No new traffic is generated.
- **Possible disturbance** requires independent radio evidence of an idle neighbour becoming active, a healthy baseline and a subsequent USB event or comparable quality drop. Payload counter increases cannot establish this contrast. The deployed sampler has no independent radio-idle source, so it does not emit this finding. Synthetic evidence tests cover the positive and negative cases; correlation still cannot establish a cause.

A carrier that answers every request with its own web page (a used-up or blocked
SIM) is no **Data path** finding: its probes are answered. The modem's row reads
**No data** and names that reason after three page replies (usually 10 to
15 seconds). One or two missed checks preserve the count. Three consecutive
misses clear it. The warning clears when the link reads up again (five
good rounds in a row, at least 15 seconds). A reconnect or restart would not
help, so none is started because of it.

The panel leads with a status chip (icon and word), one short line and the next
step when there is one. A registered modem whose row is connected, with no
finding, reads **OK**, and the line says the signal in one word ("Connected.
Signal good.") or that there is no signal reading yet; registered without a data
connection reads **Registered**, and the line says that no data gets through
while the row reads **No data** on a connection that is up; a missing or unknown
registration reads **Not checked** ("No reading yet." before the first reading)
with the same countdown; a modem without a SIM or still searching says so
without blaming the SIM. A missing SIM outranks any cached finding. Registration
and network type and band follow as label/value rows when they were read, plus
USB events when there are any; the row's own network-type line is left out while
the card names the network.

The whole card opens a dialog with the same status line, the last reading's time
and a countdown to the next one (the status poll runs about every 30 s; at zero
it says it is checking). Then, only for what was measured: **Signal** (RSRP per
layer in dBm, with bars and Good at -90 dBm and above, Fair down to -105 dBm,
Poor below), **Quality** (SINR or SNR in dB when the modem gives it: Good from
13 dB, Fair from 0 dB, Poor below; otherwise RSRQ: Good from -10 dB, Fair from
-15 dB, Poor below) and **Transmit power** (LTE, dBm); registration, network
type and band; other modems that were seen sending or whose band was read, named
like their rows; and the timeline with the evidence behind each finding. The
words are a rough guide, never a finding, and a raw (unscaled) value never gets
one. **Readings and sources**, closed by default, lists every reading with its
own value, source and capture time, the reason for any that could not be read,
and one line naming what was not reported this time. A note after a ";" in a
source string is left out.

The panel uses words and symbols alongside calm suggested actions. For a
**Data path** finding on a model with a bench-qualified software restart
(DW5821e, RM520N-GL), the next step reads "Restart this modem" with its expected
downtime. The row's **Restart modem** button opens a confirmation.
Every other model keeps the replug suggestion with its expected interruption.
The recent timeline is for inspection after streaming.
[Restart modem behavior](MODEM-RESTART.md)

Host tests cover subscriber refusals, synthetic path failures, USB resets during payload activity, independent radio contrasts, journal decoding and parser units. The replay fixture is entirely synthetic, with both matching events and negative controls.

Sampling reads one committed snapshot per modem: its identity, the
registration read committed with its status and its home network. A SIM,
device or registration change commits even when no status field moved. A
committed identity change starts a new generation, so no byte baseline,
history or neighbour reading carries over: a modem changed or removed during
or after a poll has its readings withheld, and the other modems' records and
history drop what they said about it, until it is sampled again. A changed
SIM goes out as a full modem entry. When a later commit changes a modem's
registration, its record shows that registration and no finding until the
next sample. While a SIM swap is read but not yet committed, that modem shows
no readings, at most until the next 30 s poll.

Hardware qualification is not included.

## Español

El panel **Estado de radio** está en los detalles de cada módem y es de solo
lectura. Muestra el registro, la tecnología y banda activas, las mediciones con
fuente, unidad y hora, la actividad de los otros módems y los eventos USB.
Una medición ausente dice **No disponible**; si el segundo puerto AT del RM520
no está liberado de ModemManager, la celda de servicio (QENG) dice **No
disponible** con su motivo, sin modo de depuración ni inhibición del módem.
Cero datos enviados no significa
silencio de radio. El SINR bruto de QENG no se convierte en SNR en dB.

El panel no inicia escaneos, pruebas de red, cambios ni reinicios. Solo usa el
ciclo de lectura existente. Una denegación de una red ajena no se presenta como
un problema de la SIM. Dos pruebas existentes fallidas, con registro y servicio
de datos concedido, pueden indicar un problema de la ruta de datos. La actividad de datos y un evento USB no bastan para indicar interferencia. Sin una observación independiente de silencio de radio seguida de transmisión, el diagnóstico permanece desconocido.

Un operador que responde a todo con su propia página web (una SIM sin saldo o
bloqueada) no es un hallazgo de **ruta de datos**, porque las pruebas reciben
respuesta. La fila del módem dice **Sin datos** y da ese motivo tras tres
respuestas con una página (normalmente en 10 a 15 segundos). Una o dos pruebas
sin respuesta conservan el conteo. Tres seguidas sin respuesta lo borran.
El aviso desaparece cuando el enlace vuelve a estar activo (cinco rondas buenas seguidas, al
menos 15 segundos). Reconectar o reiniciar no ayudaría, así que no se inicia
nada por este motivo.

El panel empieza con una etiqueta de estado (icono y palabra), una frase corta y
el siguiente paso cuando lo hay. Un módem registrado y conectado sin hallazgos
dice **OK**; registrado sin conexión de datos dice **Registrado**, y la frase
indica que no pasan datos mientras la fila diga **Sin datos** con la conexión
activa; sin registro dice **Sin comprobar**. Después vienen el registro, el tipo
de red y la banda, y los eventos USB cuando los hay; la señal queda en la fila
del módem. Toda la tarjeta abre un diálogo con todas las mediciones, su fuente y
hora, los otros módems y el historial con la evidencia de cada hallazgo.

Las acciones son sugerencias. La única excepción es un hallazgo de **ruta de
datos** en un modelo con reinicio por software calificado en banco (DW5821e,
RM520N-GL): el siguiente paso dice "Reinicia este módem" con el tiempo sin
conexión esperado y muestra el botón **Reiniciar módem** de la fila (ver
[MODEM-RESTART.md](MODEM-RESTART.md)). Los demás modelos mantienen la sugerencia
de desconectar y volver a conectar. La lectura nunca reinicia nada por sí misma.
Las pruebas de la lectura en el equipo real aún **NO SE HAN EJECUTADO**.

## Loading another replay

Run `bun apps/backend/src/tests/fixtures/radio-health-replay.ts <fixture.json>`.
The loader validates `durationMs`, `events` (`at`, `kind`), `transmitWindows`
(`start`, `end`, `source`) and `quietWindows` (`start`, `end`). All times are
relative milliseconds. Source is `payload-counter` or
`reviewed-control-activity`; the latter must be independently reviewed, never
created from the victim's reset timestamps. Output distinguishes control-only
coincidences. Strip identity, location and absolute timestamps before sharing a
fixture. An event outside the chosen window is rejected rather than silently
included in a different denominator.
