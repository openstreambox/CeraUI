# Client carrying liveness

A stream can use the box without using its encoder. `getStreamLiveness()` combines
encoder ownership with `CarryingTracker`: either positive source is streaming;
only two confirmed idle answers permit an idle-only action. Unreadable evidence
is unknown and withholds permission.

Client-facing hotspot/shared-LAN RX counters are sampled every five seconds.
An upload above 1,000,000 bits/s starts 20-second qualification. Samples above
250,000 bits/s keep qualification and an existing hold alive, tolerating adaptive
bitrate dips. A new upload below the entry threshold does not qualify on its own
unless real session/upload protection is already held. Counters
are per interface, so resets, additions and removals do not manufacture a delta.
Gaps above ten seconds restart qualification. Recent entry-level traffic withholds
idle for 20 seconds even if a short dip resets qualification. An isolated burst
therefore has bounded checking time, while repeated stalls cannot open idle gaps.
A backend restart within the same boot seeds a separate two-minute checking
window. It reports unknown, never carrying without real evidence, and ambient
keep-level traffic cannot extend it. A restart therefore cannot lose the
remaining protection. The first start after a boot takes no such window: no
earlier process held evidence to lose, anything carried before the reboot was
already cut, and new client traffic is measured from the first sample interval.
The first readable sample is only a baseline: it clears "unreadable", and the
first rate needs a second sample of the same interfaces, five seconds later.
A phone already forwarding when the backend starts is therefore reported idle
for up to one heartbeat before it counts as qualifying traffic.
The backend tells the two apart by creating `/run/ceralive/carrying-boot-claim`
(`CERALIVE_CARRYING_BOOT_CLAIM`): `/run` is empty after every boot, and the unit
keeps its runtime directory across restarts. A claim that already exists or
cannot be created counts as a restart. Without this, every boot refused restart,
power-off and the SSH switch for about two minutes after the backend started.
Packages from before the claim never wrote it, so the package's postinst writes
it before restarting the backend on every upgrade while systemd runs: that is a
restart within the boot. It does not ask systemd whether the backend ran, because
an old prerm may already have stopped, disabled and unloaded the unit, which
clears that record. At worst a backend that had not run yet gets the restart
hold. A fresh install and an image build write nothing.
A two-minute hold after the last
positive evidence covers reconnects. While an above-threshold upload is still
qualifying, liveness is unknown, so idle actions wait without calling a short burst
a carried stream. This is deliberately conservative: local
uploads to the box may also hold idle actions. Uplink RX/TX and the box's own
background downloads never qualify. Unlike a shaper-child counter, client RX is
available before any streaming root is installed and through the NM sharing floor.

SRT connection events and RTMP publisher polling provide immediate session
protection. Session owners call `carryingTracker.session(source, true|false|null,
performance.now())`; null means unreadable. Independent bonding senders and relay
supervisors must report their owned session through that same seam when added;
this change does not launch or discover a new relay/sender service.

For `srt-forward`, report true only while a publisher is connected and the owned
forwarding sender is alive. Report false immediately on disconnect or intentional
stop, and null on a process fault. Do not stack another carrying grace period on
top of the central 120-second hold. Register initially with null until the first
verified observation. Reports are event-driven and persist until replaced; a
source owner must report faults rather than silently abandon its state.

The OTA sentinel has two owners. Clearing encoder protection cannot remove
carrying protection, and ending carrying cannot remove encoder protection.
The stream session reads the sentinel through `encoderOtaStreamLiveness()`: a
marker this process wrote only for carrying (created from absence, or kept by
carrying after a confirmed encoder idle) is not stream evidence. Otherwise the
startup hold, which is published before the first reconciliation, would make
every clean boot look like an inherited marker; an idle engine pushes no status
on subscribe, so the session would stay `reconciling` until an operator Stop.
A carrying-only marker holds the line `carrying`; a stream's marker is empty,
and the image checks existence only. `/run` outlives a backend restart, so a
new process that finds that line learns that its predecessor held the file for
carrying alone, as far as that process knew at its last write. Without it, a
restart inside the hold or while carrying (a crash, or the image restarting
the service early in boot) stayed `reconciling` and refused Start until a Stop.
Any other marker present before carrying wrote it still counts as unknown, so a
restart beside a running stream stays unconfirmed and protected: a restarted
backend never owns its predecessor's sender (see below).

The line alone is not idle. A stream can begin after it was written (another
control client, while the file could be neither rewritten nor replaced), and a
dead process cannot report that. So a restarted backend keeps the line as it
is, holds the encoder inhibitor and stays `reconciling` until the engine
agrees: two separate status subscriptions that are accepted and hear nothing
(an idle engine is silent, a running session reports status about every two
seconds) commit `idle`; a running session makes the file the stream's and stays
unconfirmed (`reconciling`, protected) until an operator Stop, because a
restarted backend does not own that session's sender. Engine silence without the line keeps its old meaning (unknown), with one exception.

The exception is a stream's marker whose engine is gone. When the session is
already unconfirmed (`reconciling` or `stop_failed`: after a lost engine
connection, a Stop the engine did not confirm, or a boot that found the
stream's marker) and the engine running now started after the marker was last
written (systemd's `ExecMainStartTimestamp` for `cerastream.service`, more than
two seconds after the marker's mtime), a stricter form of the two-query witness
applies. A session lives inside one engine process, and the marker is touched
right before every Start is dispatched (on the connection the engine answered,
retries included) and at every commit to streaming, launched or adopted, so the
stream it stands for ran on an engine that no longer exists. Each of the
two queries must be silent, must be followed by the engine's valid answer
naming no session (an answer that reports nothing does not count, nor does a
stopped unit), and must come from an engine that passes the same start-time
check. This is the case after the engine's watchdog kills it
under a stream: the restarted engine is idle and silent, and without the
exception the device showed the dead stream as live and refused Start and
updates until an operator Stop. The idle commit still needs no `srtla_send`
this process does not supervise and none of this process's encoder-session
processes left; a confirmed `idle` or `streaming` state never uses silence.
Limits: the comparison is in wall-clock time, so a backwards clock step between
the engine's start and the commit that touched the marker could make that same
engine look newer, a touch that fails leaves an older time, and a marker written
by an older backend (before an upgrade within the same boot) has no dispatch
date. CeraUI's own update path needs a confirmed idle first, so that last case
needs an install outside it. Each needs the
engine to be silent with a session running and to report no session as well
before anything commits idle.

"Heard nothing" is proven, not assumed. After a silent window the query sends
`list-switch-targets` on the same connection, and only a reply with still
nothing heard counts: the client tells pending requests about a dropped
connection but not subscriptions, and a status sent in time can sit unread
behind a timer that fired during an event-loop stall. Lines are written and
read in order, so a reply means the connection held and every earlier status
was handled. The reply is the engine's own snapshot of its session: one that
names a `session_id`, an `active_input` or any `switch_targets` is a running
session, never silence. An empty snapshot is treated as no session on any schema,
subject to the unverified assumption below. A reply that reports nothing (a typed
error from an engine without the method, or a result the binding cannot
parse) counts only from an engine whose schema is not newer than the
binding's, because the binding drops statuses it cannot parse without a trace.

A query that cannot reach the engine proves nothing either way, unless the
engine's systemd unit has no process at all (`cerastream.service` loaded,
`MainPID=0`, and inactive, failed or waiting to restart after a crash): a
stream runs inside that process, so this counts like a silent answer. On a
phone-only box (`engine: none`) a unit that is missing or masked counts too. An
engine that stays down therefore does not hold the line, the marker and every
update until reboot. While the engine stays unreachable, each failed recheck
of the engine reconnect loop (about every 30 s) reconciles again as long as a
line waits, so an engine that dies after the boot reconciliation is caught
too; once the engine is reachable the loop reconciles as before.

Limits: it is an unverified assumption, not measured engine behaviour, that every
running session supplies a session id, active input or live switch targets.
Passthrough and composition always have an empty target list; their protection
still depends on the engine supplying `session_id` or `active_input`. A running
engine reads as silent if it sends no status for two windows on a working
connection and omits all three signs from its snapshot, or answers with an error
on a schema the binding reads. A positive idle answer from the engine would close
that gap.

One owner (`createOtaMarkerOwner`) writes the file, and its content follows
from who holds it at each change: a stream keeps it empty, carrying alone keeps
the line, nobody removes it. Every commit to `streaming`, and every running
session a restarted backend finds, makes the file the stream's. A Start changes nothing until its last admission
step, which runs in the same tick as the launch: the stream takes the file
(rewritten, or replaced by rename when it cannot be rewritten), and the launch
goes only if the file is then seen without the line. Otherwise Start is refused
as for unavailable shutdown protection. A cancelled or refused Start therefore
leaves the marker as it was. Content already on disk is never written again,
and the line is written through a renamed sibling first, so a torn write
cannot leave half a line (which would read unknown anyway).
`ota-marker-owner.test.ts` walks every sequence of holder changes, engine
answers, outside starts, write failures (torn writes included) and restarts to
a fixed depth against these rules.
The idle clock includes carrying and its last hold boundary. Updates retain all
existing control leases and final admission checks. A persistent informational
notice explains why updates, reboot, power-off and idle link changes wait, without
asserting whether a platform broadcast has ended. While the startup hold after a
backend restart is the only reason (`isHeldOnlyByCarryingStartup`: the box's own
stream reads idle, and client carrying would with the hold waived), the notice
says CeraUI just restarted and things resume in about 2 minutes, and a Software
Updates check refused for that reason alone returns `restart_hold` with the same
line.

`idleActionPolicy()` is the shared check for home AP pause, home SIM exclusion and
heat's idle-only link rest. Call it at decision time and again immediately before
mutation. Only confirmed idle permits these actions. While carrying or unknown,
keep the AP and SIM links available and use the live heat path. Independent
emergency thermal safety limits are unaffected. Home detection and the heat
ladder are separate topics; no new home/thermal automation is enabled here.

Host coverage includes engine-less boot reconciliation, upload qualification,
reconnect hold, counter faults, OTA owner interleavings, idle actions and a private
network namespace with a veth phone uploading through a shaped forwarding path.
No hardware continuity or field threshold calibration is claimed.

## Español (Latinoamérica)

La caja puede transportar una transmisión sin usar su propio codificador. Una
sesión SRT/RTMP o una carga de clientes de más de 1 Mbit/s durante 20 segundos
protege las actualizaciones y los cambios de enlaces por inactividad. La protección
se mantiene dos minutos después de la última evidencia. Si no se puede leer una
fuente, los cambios esperan. El punto de acceso y los enlaces SIM siguen disponibles;
los límites térmicos de emergencia conservan su autoridad. Los contadores de entrada
de los puertos de clientes también pueden proteger una carga local grande. Estas
pruebas son del host; falta medir los umbrales y la continuidad en hardware.

## Optional legacy RTMP statistics

A refused loopback connection or absent HTTP resource means no legacy RTMP
statistics owner. This does not claim knowledge of a different gateway's sessions;
client counters and other session owners still protect traffic. MediaMTX session
reporting remains a separate integration. Malformed XML, HTTP failures and timeouts
are unknown for at most 120 seconds of consecutive failures, then this optional
probe releases its claim. Each full probe, including body reading, is bounded to
two seconds; overlapping polls are skipped. Valid observations reset the failure
budget. A previous active session still gets the central reconnect hold.

The marker is updated only when protection changes, with failed writes retried.
Qualification samples count as idle-clock activity; after carrying ends the clock
ages from the hold boundary rather than remaining pinned to the current time.

Al iniciar o reiniciar el servicio, la protección dura al menos dos minutos.
Una carga superior a 1 Mbit/s inicia la comprobación de 20 segundos; más de
250 kbit/s mantiene la comprobación y una protección existente. Las actualizaciones,
los reinicios y el apagado esperan tanto las transmisiones de clientes como la propia.
Si no existe el servicio RTMP heredado, no aporta actividad. Los errores de esa
sonda mantienen un estado desconocido durante un máximo de 120 segundos seguidos.

## Action refusal feedback

A manual reboot, power-off, SSH, add-on or display action refused by the disruptive
gate is not queued. For power and SSH, the device sends one named, localized
refusal notification;
the frontend retains or reverts the control without adding a second toast. Add-on
and display refusals use the same localized copy in their existing frontend toast. Try
again when stream traffic is idle and no update is in progress. A refusal never
asserts that any stream has ended. Transport and execution failures still have
frontend feedback.

On a phone-only box (`engine: none`) client traffic alone never makes restart a
dead end. `system.reboot` takes `acceptCarryingCost: true`, which the interface
sends only from a confirmation that says what stops. It waives client traffic,
carried or unknown, and nothing else: the startup hold, the box's own stream
evidence, updates, power-off and factory reset keep refusing, and so does every
relayed session and remote command. Each confirmed restart is logged. The
persistent notice on such a box says that a restart needs a confirmation, not
that it waits.

Such a box has no engine, so one that never answers is normal there: no event, no
warning in the log and no `cerastream` row under Device Versions. If the backend
restarts while the box carries, a missing or masked `cerastream.service` settles
its own stream state at once. Without that it would stay unconfirmed, and refuse
even a confirmed restart, until the power is cut.

Al iniciar, la caja comprueba la actividad durante dos minutos sin afirmar que
transporta una transmisión. El tráfico de fondo de más de 250 kbit/s no prolonga
esa ventana. Una muestra breve de baja velocidad durante la comprobación no
permite acciones por inactividad mientras haya evidencia reciente de tráfico.
Una acción manual rechazada no queda en cola: se muestra un solo aviso y debes
intentarlo de nuevo cuando el tráfico esté inactivo y no haya una actualización
en curso. El rechazo no afirma que una transmisión haya terminado.

En una caja sin codificador (`engine: none`), el tráfico de clientes por sí solo
nunca impide reiniciar. `system.reboot` acepta `acceptCarryingCost: true`, que la
interfaz envía solo desde una confirmación que dice qué se corta. Exime del
tráfico de clientes, transportado o desconocido, y de nada más: la protección
inicial, la evidencia de transmisión propia de la caja, las actualizaciones, el
apagado y el restablecimiento de fábrica siguen rechazando la acción, igual que
toda sesión retransmitida u orden remota. Cada reinicio confirmado queda en el
registro. El aviso persistente de una caja así dice que reiniciar requiere una
confirmación, no que el reinicio espere.

Una caja así no tiene motor, por lo que es normal que nunca responda: no genera
ningún evento, ninguna advertencia en el registro ni una fila `cerastream` en las
versiones del dispositivo. Si el backend se reinicia mientras la caja transporta
tráfico, un `cerastream.service` ausente o enmascarado resuelve enseguida el
estado de su propia transmisión. Sin eso, ese estado quedaría sin confirmar y la
caja rechazaría incluso un reinicio confirmado hasta que se corte la corriente.

## Backend restart and sender ownership

An engine session can remain active after its sender has died. After a backend
restart, that engine status alone does not establish a live stream: the session
stays unconfirmed and shutdown protection remains held. Use Stop to confirm engine
cleanup before starting again. An unowned sender is never stopped by name; while
one remains, or its absence cannot be checked, a replacement Start is refused.
The sender used for SRT forwarding belongs to the backend and does not count.
While the session is unconfirmed, actions that would drop a network link (USB
modem mode, FCC unlock, an exclusive hotspot or a Wi-Fi mode change) are refused
as during a live stream, but the stream is not shown as live. An earlier stream
is not started again; its restoration reports that it could not be restored after
a service restart. When the engine ends a session itself, the backend first stops
its own sender for that session, then reports idle.
This does not preserve media delivery across a backend service restart.

### Reinicio del backend y propiedad del emisor

La sesión del motor puede seguir activa aunque su emisor haya terminado. Después
de reiniciar el backend, ese estado por sí solo no confirma una transmisión en
vivo: la sesión queda sin confirmar y se mantiene la protección contra el apagado.
Usa Detener para confirmar la limpieza del motor antes de iniciar otra vez. Nunca
se detiene un emisor ajeno por su nombre; mientras siga presente, o no se pueda
comprobar su ausencia, se rechaza un nuevo inicio. El emisor que usa el reenvío
SRT pertenece al backend y no cuenta. Mientras la sesión no esté confirmada, se
rechazan las acciones que cortarían un enlace de red (modo USB del módem, desbloqueo
FCC, un punto de acceso exclusivo o un cambio de modo Wi-Fi) como durante una
transmisión en vivo, pero la transmisión no se muestra en vivo. La transmisión
anterior no se inicia otra vez; su restauración indica que no se pudo restaurar
tras reiniciarse un servicio. Cuando el motor termina una sesión por su cuenta, el
backend primero detiene su propio emisor de esa sesión y luego informa inactividad.
Esto no mantiene el envío de contenido durante el reinicio del servicio del backend.
