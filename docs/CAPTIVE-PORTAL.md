# Bounded Wi-Fi sign-in (experimental)

Off by default. In Settings › System, open **Wi-Fi sign-in (experimental)** and turn it on to show the
card in Links. Absent or false `captive_portal_enabled` rejects new starts at
the backend too. The setting is persisted and broadcast only after a successful
save. Disabling prevents new windows; existing cleanup, expiry and startup
recovery remain active. This is experimental and still needs real-network tests.

The Links view offers a ten-minute IPv4 web and DNS window to an authenticated
phone associated with the box's AP. Select the connected venue Wi-Fi, open the
hotel's page, and accept its terms yourself in your browser. Use **Check sign-in**
or **Cancel sign-in** to close the window early. Remote helpers cannot open it.

The backend derives the source address from the WebSocket peer, resolves its
neighbor MAC and confirms association on the AP. Behind the image's
device-bound front door the TCP peer is loopback; a direct on-link WebSocket
then arrives on the private Unix listener in `/run/ceralive-button-ingress`
(root-only), and the front door's `X-Ceralive-Button-Path` evidence names the
phone. That header is never read on the TCP listener. On that path the window
also belongs to the proven arrival interface: it must be the hotspot AP the
phone's address routes through, every action rechecks the path, and the same
address arriving on another link cannot open, check or cancel the window. It captures the existing radio
session identity twice before opening and checks for changes during the window.
No credentials, cookies, page contents or terms acceptance are collected.

Both ends are bound to an exact lifetime. The card offers a Wi-Fi only while it
is a station holding a connection, reads captive and has a published identity;
a hybrid radio that also hosts the box's AP qualifies. A start carries the
radio's numeric id and the `incarnation` it was chosen by. Every bracketed read
re-resolves that exact registry row and requires its Verified identity (own PHY,
coherent permanent MAC, sampled lifetime matching the kernel ifindex) and the
same published incarnation. A rotated incarnation reports a changed Wi-Fi; a
Limited or Unverified radio, or a publication that does not return within two
seconds, reports unconfirmed identity. The AP the phone arrived through (the
front door's proven arrival interface, else the route back to the phone) is
pinned separately at entry, before any cleanup or identity capture. Behind the
front door the private listener records the arrival interface's kernel ifindex
and netif incarnation when it accepts the socket's evidence; the socket's path
stops holding once either changes, and a proven AP is pinned before the first
route read and must still be that accepted lifetime. The pin holds: its hotspot
row and operation, active AP profile, NM activation (active connection path and
profile instance), netif incarnation and kernel ifindex. Only that pin is used
afterwards. Fresh observations of both ends bracket the association evidence
and the window installation, before the helper runs and after it returns; a
change on either end closes the installed window. Each periodic identity check
rechecks both. The helper matches ingress only by the pinned numeric ifindex
(`meta iif <index>`, never the AP name) and refuses or rolls back if the
interface under the AP name is not that ifindex. A Stop, restart, same-profile
reactivation on the same netdev or replacement under the same name closes the
window; nothing transfers to the newcomer. The marked policy route and its
exact cleanup are unchanged.

`captive-portal-window.py` is shipped beside the application in `/opt/ceralive`.
It needs Python 3, nftables, iproute2 and conntrack, and runs with the backend's
existing root privilege. No image routing changes or global default-route changes
are needed. Existing IPv4 forwarding must already be enabled by AP sharing.
Foreign rule priority 90 or route table 16413 causes refusal. Only
`inet ceralive_portal`, that priority's exact source/iif/mark rule and that private
table are owned. Sharing and physical source-routing tables remain separate.

A kernel timed set binds the selected source IP and MAC to the AP. Only TCP
80/443 and TCP/UDP 53 match; DNS is sent to the selected Wi-Fi's resolver. Local
web control stays local: traffic to the box's own IPv4 addresses (taken when
the window opens) is never selected. The rules need only core nf_tables plus
conntrack, NAT, masquerade and reject, which CeraLive kernels carry; they avoid
`fib`, which those kernels do not build. An IPv4 address the box gains while a
window is open is not in that set: the phone's web traffic to it is selected
(it still reaches the box), and such a flow can stall when the window expires
until it is torn down. IPv6 traffic to the box is never selected. During the window, the selected phone’s alternative
web/DNS protocols receive TCP resets or kernel-rate-limited ICMP errors for UDP,
as detailed below.
VPNs, Private Relay and strict Private DNS / secure DNS may still require a temporary pause
on this phone if the page fails; restore them afterwards. The temporary path
never changes a station MAC, automates acceptance, or copies another device's MAC.

Expiry is enforced in nftables even if the backend dies. Portal-marked stale
connections are dropped after expiry; exact phone/port conntracks are retired on
open and close. The cleanup deliberately never flushes streaming UDP connections
or another phone's connections. Startup and each new opening reconcile leftover
live or expired state: flush the timed sets, retire only portal-marked conntracks,
then remove the exact owned policy rules, private routes and nft table. Foreign
policy rules cause refusal. Missing rules/routes/tables are already closed;
permission and I/O errors remain retryable failures. A reconnect that removes
the venue route therefore cannot wedge later sign-ins.

An inert ownership table is installed before route writes, so a hard stop
between route and rule installation is also recoverable. Enabling the timed
window atomically replaces that inert table.

The helper handles SIGTERM by rolling back; its backend deadline exceeds the
bounded command sequence. An open failure triggers another close. If that close
also fails, the owner and conservative expiry remain visible as closing, and
cleanup retries automatically. Venue health is released after successful cleanup
or at the forwarding deadline, even if kernel cleanup remains unavailable.
The interpreter capability accepts only isolated execution of this helper and
its three named actions; arbitrary Python commands are refused.

After closure the backend checks exact empty HTTP 204 and validated HTTPS 204
through the selected device. A positive result says only that Wi-Fi reaches the
web. The normal uplink health gate still owns admission. Opening requires a
current captive-portal reading; only that interface’s health probe is held captive
until closure, including an in-flight result. Other uplinks probe normally.
No bond weights, SRTLA or Moblink processes are changed. Radio-bound DNS integrity
and receiver-specific UDP qualification remain separate follow-up checks.

Generate a ruleset with `bun scripts/tests/captive-portal-rules.ts` and pass its
file path as the fixture’s first argument. The fixture installs the production
sharing rules alongside the window, including protection for unanswered portal
conntracks.

Host proof: `scripts/tests/captive-portal-netns.py`, under a private PID and network
namespace with root network capabilities, builds a fake phone, hotel portal and
healthy receiver over veth. It verifies phone-only web/DNS steering, two fake UDP
relay ports (640/640 packets across two source-bound uplinks), persistent local
control, local UDP egress, an unselected client, unchanged main routes,
kernel expiry and cleanup. It is not a real-radio qualification.

## Español (Latinoamérica)

Desactivada de forma predeterminada. Activa **Inicio de sesión Wi-Fi (experimental)**
en Ajustes para mostrar la tarjeta en Enlaces. Desactivarla impide nuevas ventanas;
el cierre y la caducidad de las ventanas abiertas siguen activos. Aún requiere
pruebas con redes reales.

En Enlaces, elige el Wi-Fi del hotel y abre su página desde un teléfono conectado
al Wi-Fi del equipo. El equipo necesita su propio inicio de sesión. Acepta las
condiciones tú mismo en la página del hotel. La ventana dura como máximo diez
minutos; puedes cerrarla antes. El chat del teléfono puede pausarse mientras
inicias sesión. Los enlaces que llevan la transmisión no cambian.

Después de cerrar la ventana, el equipo comprueba el acceso web por ese Wi-Fi.
Las comprobaciones normales deciden cuándo puede ayudar con la transmisión.
Si la página no abre, desactiva temporalmente la VPN, Private Relay o DNS privado
y vuelve a activarlos al terminar. Esta función experimental requiere pruebas
en el dispositivo antes de publicarse para uso normal.


## Recovery and messages

A changed Wi-Fi session closes the window at the next identity check. Checks
start every ten seconds. Sign-in errors distinguish a disconnected Wi-Fi, a changed session,
unconfirmed identity, an already-open window, cleanup in progress, a Wi-Fi that
does not need sign-in and a phone outside the AP. Unknown failures use a calm
retry message. Closing reports the latest forwarding expiry and reassures the
user that the stream is unaffected. Check and Cancel both close before checking
web access.

### Recuperación y mensajes

Al iniciar el servicio y antes de abrir otra ventana, el equipo retira las reglas
anteriores, incluso si aún no vencieron. Si el Wi-Fi cambia, la ventana se cierra
en la siguiente comprobación de identidad. Las comprobaciones se inician cada diez segundos.
Los mensajes distinguen una red desconectada, una red que cambió, una identidad
sin confirmar, otra ventana abierta, un cierre en curso, una red que no necesita
inicio de sesión y un teléfono fuera del Wi-Fi del equipo. La tarjeta ofrece
un Wi-Fi solo mientras está conectado como cliente y detecta un portal cautivo;
un radio híbrido que además emite el Wi-Fi del equipo también aparece. Si el
Wi-Fi elegido cambió, vuelve a elegirlo. Detener, reiniciar o reemplazar el
Wi-Fi del equipo cierra la ventana; nunca pasa al nuevo punto de acceso. El cierre muestra
la hora límite del acceso web. Tu transmisión no se ve afectada.
Comprobar y cancelar cierran la ventana antes de comprobar el acceso web.

Remaining qualification: DHCP lease cross-checking of the neighbor MAC, strict
reverse-path filtering on target images, coordinated mark-layout changes, and
event-driven closure faster than the periodic identity check. REACHABLE/STALE
neighbor state and current station association are required, but are not a DHCP
identity proof. No radio or venue qualification is implied by the namespace tests.

The client RPC deadline covers startup reconciliation, pre-open sweep, opening
with rollback and retirement (four 120-second helper budgets plus identity reads).
Detached ingress flags are recovery metadata, not additional rule selectors;
foreign selectors still cause refusal. Closing clears active route configuration;
only a one-use binding snapshot remains for the post-close web check.

Authenticated relayed sessions may save the experimental setting; opening or controlling a sign-in window still requires the local phone connection. A failed setting save offers a retry of the same requested value.

Las sesiones remotas autenticadas pueden guardar el ajuste experimental; abrir o controlar una ventana sigue requiriendo la conexión local del teléfono. Si falla el guardado, se puede reintentar el mismo valor.

If the setting is disabled while the local card is open, an active window keeps its Check, Cancel or retry-close controls until closure. New starts remain hidden. Reloading with the setting already disabled hides the card; automatic expiry and cleanup still apply. The selector label is **Venue Wi-Fi**; its placeholder remains **Choose Wi-Fi**. Failed saves say “The setting could not be saved.” above **Try again**.

Si se desactiva el ajuste con la tarjeta local abierta, la ventana activa conserva los controles para comprobar, cancelar o reintentar el cierre. No se pueden abrir ventanas nuevas. Al recargar con el ajuste desactivado, se oculta la tarjeta; la caducidad y la limpieza automáticas siguen activas. La etiqueta es **Wi-Fi del lugar**; el selector muestra **Elige un Wi-Fi**. Un guardado fallido indica “No se pudo guardar el ajuste.” sobre el botón para reintentar.
## Protocol fallback during the window

Only the selected station's forwarded IPv6 TCP 53/80/443/853 and UDP 53/443/853
are rejected for the window's remaining lifetime. IPv6 is never routed to the
venue: IPv4 is the default for sign-in. The MAC match covers changing IPv6 privacy
addresses without opening access for other stations. Local control and unrelated
UDP relay ports retain their existing paths. No IPv6 routes or global settings
are changed.

The selected IPv4 address/MAC pair gets ICMP port-unreachable for UDP 443 (QUIC)
and UDP 853 (DNS over QUIC), and TCP resets for TCP 853 (DNS over TLS).
TCP 443 to the six public resolver addresses below also gets a reset.
IPv6 DNS to the box itself (TCP/UDP 53/853) is also rejected in input; local web
and relay control remain available. Forwarding-chain rejects precede sharing's all-down guard, including
established connections, with the same kernel timeout as the window. Close and
startup sweep flush the timed station set; recovery also accepts older tables
without that set.

Six public resolver addresses: Cloudflare 1.1.1.1 / 1.0.0.1, Google 8.8.8.8 / 8.8.4.4,
and Quad9 9.9.9.9 / 149.112.112.112. This finite list is not a complete DNS or
relay classifier. Other DoH endpoints and VPN/Private Relay tunnels can still
hide the portal; no HTTPS content is inspected. Strict encrypted-DNS clients
may refuse fallback and require the on-screen hint. Rejection encourages fallback;
it cannot guarantee a browser's policy. Restore privacy settings after sign-in.

TCP resets give an immediate transport failure. UDP ICMP port-unreachable errors
are kernel-rate-limited per peer/route and globally: a burst can exhaust the
available errors, leaving later packets to time out. Even a delivered error may
be ignored by a QUIC client. The isolated kernel fixture records fast errors and
silent sockets for 50-packet QUIC, DoQ and IPv6 DNS bursts; it does not assert
that every UDP attempt fails promptly.

There is no nftables per-rule exemption for the kernel ICMP limiter. Changing
ICMP sysctls would affect unrelated clients and box traffic; adding a userspace
responder would add lifecycle and packet-spoofing complexity. Neither is used.
The timed phone-only rules retain TCP resets wherever applicable and leave the
kernel limits intact. Browser TCP racing can help, but strict Private DNS /
secure DNS may still require the temporary settings change shown only while
signing in.

Sources: [Cloudflare](https://developers.cloudflare.com/1.1.1.1/),
[Google](https://developers.google.com/speed/public-dns/docs/doh/),
[Quad9](https://docs.quad9.net/services/).

### Alternativas de protocolo durante el inicio de sesión

La ventana rechaza el tráfico web y DNS IPv6 reenviado únicamente de ese teléfono
para permitir que use IPv4. No agrega rutas IPv6 ni cambia otros clientes.
Rechaza QUIC (UDP 443), DNS por TLS (TCP 853), DNS por QUIC (UDP 853) y HTTPS a
las seis direcciones de resolutores públicos indicadas arriba. Las reglas caducan con la ventana.
Algunos clientes con DNS cifrado estricto no permiten volver a DNS normal.
Si la página no aparece, pausa temporalmente la VPN, Private Relay o Private DNS / secure DNS
solo en este teléfono y vuelve a abrir la página. Reactívalos al terminar.
Esta sugerencia aparece solo durante el inicio de sesión. Los intentos TCP
reciben un reset; los errores ICMP de UDP tienen límites de frecuencia del
kernel, por lo que una ráfaga puede dejar paquetes esperando hasta agotar
el tiempo de espera. No se cambian esos límites globales.
La transmisión y el control local conservan sus rutas.
