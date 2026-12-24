# Wi-Fi sign-in

A hotel or café lets in each device separately, so a sign-in on somebody's own
device does not count for the box. While a joined Wi-Fi answers with a sign-in
page, its row in Links says so and offers **Sign the box in**. Every other row
stays as it is, so there is no setting. A person always accepts the venue's
terms: the box presses no button for them and never changes or copies a MAC.

The venue's page opens the shortest way the device in hand allows:

| Device | What happens |
| --- | --- |
| An app that can open a page through a proxy | The app shows the page itself through the [sign-in proxy](#the-sign-in-proxy). Nothing else on the device changes. |
| A browser on the box's own Wi-Fi | The page opens in a new tab, or in place in an app's web view without tabs. Until the sign-in ends, the box sends this device's web traffic and DNS through the venue: the [forwarding window](#the-forwarding-window). |
| A browser that reaches the box another way, such as over Ethernet | The row asks to join the box's own Wi-Fi. Where a proxy can listen for this device it also offers **Use a proxy**, with the values to set by hand. |

No web page can set a proxy for another page, so the last way suits a computer
with a second browser. A proxy set in a phone's Wi-Fi settings covers all its
apps and would cut off this dashboard; on a phone, join the box's own Wi-Fi.

The sign-in ends by itself: a few seconds after the Wi-Fi reaches the internet,
when the Wi-Fi changes, or after ten minutes. **Cancel sign-in** ends it at once.
One sign-in runs at a time. A relayed remote session cannot open one; when it asks,
it hears that nothing runs, and so does a page whose way to the box no longer
holds. The status carries the seconds left instead of a time of day, because a box
that is not online yet may not know what time it is.

## The forwarding window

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

Both ends are bound to an exact lifetime. A Wi-Fi's row offers the sign-in only
while it is a station holding a connection, reads captive and has a published
identity; a hybrid radio that also hosts the box's AP qualifies. A start carries the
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
The private table sends the selected traffic to the venue's gateway. A page or a
resolver that stands in the venue's own net is reached directly, as any guest's
device reaches it, because a gateway need not pass that traffic back.

A kernel timed set binds the selected source IP and MAC to the AP. Only TCP
80/443, the port of the page the venue redirects to, every TCP port of the
venue's own gateway and TCP/UDP 53 match, because many venues put their page on
a port of its own. DNS is sent to the selected Wi-Fi's resolver. Local
web control stays local: traffic to the box's own IPv4 addresses (taken when
the window opens) is never selected. The rules need only core nf_tables plus
conntrack, NAT, masquerade and reject, which CeraLive kernels carry; they avoid
`fib`, which those kernels do not build. An IPv4 address the box gains while a
window is open is not in that set: the phone's web traffic to it is selected
(it still reaches the box), and such a flow can stall when the window expires
until it is torn down. IPv6 traffic to the box is never selected. During the window, the selected phone’s alternative
web/DNS protocols receive TCP resets or kernel-rate-limited ICMP errors for UDP,
as detailed below. Two limits follow from this. If the venue's page loads a part
from another port of a host that is not its gateway, that request goes out over the
box's other links and usually fails; the proxy has no such limit. And a device that
asks a resolver for `.local` names, instead of the network it is on, gets the
venue's answer for the box's name too; the box's address always reaches the box.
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
its named actions: `open`, `close`, `sweep` and `relay` as single commands, and
`proxy` as a child that lives as long as its sign-in. Arbitrary Python commands
are refused.

## The sign-in proxy

An authenticated session that reaches the box over one of the box's own networks
can ask for a proxy instead of the window. A device on the venue's network cannot,
because the proxy would listen on the venue's side. The box's own screen and a
session through a tunnel that ends on the box cannot either: they arrive from the
box itself, so there is no device to keep the proxy to. The backend starts
`captive-portal-window.py proxy` for this one sign-in:

- It listens on a random port of the address the caller reached the box at,
  accepts only the caller's address, and wants a user name, always `box`, and a
  password that is made for this sign-in. Only the caller's own session is shown
  the password, never a URL or a log. Twenty wrong passwords end the proxy.
- Some browsers send that name and password on to the venue's page too, inside
  the page's own encrypted connection, where the proxy cannot remove them. They
  open nothing there: the proxy answers only the caller's device.
- Every connection to the venue is bound to the selected radio and its address, so
  nothing falls through to another link. Names are asked at the venue's resolver.
- `CONNECT` to any TCP port and plain `http://` requests pass. The box's own names
  are refused before the venue's resolver is asked: its answer would open under the
  name where a browser keeps the dashboard's login. The box's own addresses are
  refused after a name is resolved, and the binding to the radio keeps the box's
  other networks out of reach.
- It gives up root once its port is bound, and ends with the sign-in: when the
  backend closes it, when the time is up, or when the backend dies. Open
  connections are cut. It logs no addresses, contents or credentials.

### For an app that shows the dashboard

The dashboard looks for a message handler named `captivePortalSignIn`:
`window.webkit.messageHandlers.captivePortalSignIn` on iOS, and
`window.captivePortalSignIn` on Android, where `WebViewCompat.addWebMessageListener`
puts it. If there is one, **Sign the box in** asks for the proxy and posts one JSON
string:

```json
{
  "host": "192.168.50.1",
  "port": 40123,
  "username": "box",
  "password": "made for this sign-in",
  "page": "http://10.1.0.1:8880/guest/",
  "secondsLeft": 600
}
```

The app accepts the message only from the box's own page in the main frame. It
opens `page` in a web view with a data store of its own that uses this HTTP proxy
without a direct fallback, and closes it when the person is done or the time is up.
The app reports nothing back: closing its view ends nothing on the box, where the
sign-in runs on until it succeeds, is cancelled in the dashboard or the time is up.

An app without this handler needs no change on the box's own Wi-Fi: the page opens
in place in its web view, and going back page by page returns to the dashboard. An
app that remembers the last page it showed may open the venue's page the next time;
its person then has to enter the box's address again.

## After the sign-in

While a sign-in runs, the backend asks for the test page through the selected
device every four seconds. After the first exact empty HTTP 204 it leaves the
venue's last page on the screen for four seconds more, closes the sign-in and
checks again, now with a validated HTTPS 204 as well. Cancel closes and checks the
same way. A positive result says only that the Wi-Fi reaches the web. The row says
that the sign-in is still open only when a page of the venue answered that check. If
nothing answered, or only a server error (any 5xx but 511), it says that this did
not work and offers the button again. An error page alone does not make a Wi-Fi read
captive either.

A row can ask for the outcome for a minute, so a page that was away can still show
it. A success is forgotten after 15 seconds if the same Wi-Fi reads captive again.

A venue can open the web and still keep the stream's relay out, so the backend then
asks the relay through the same device: a registration for a group the relay does
not know, which it answers without setting anything up. Only an SRTLA relay with a
public address is asked; about any other the row says nothing.

Both results are for the reader and let nothing in. The sender has every joined
Wi-Fi with an address in its list, also while the venue wants a sign-in. It sends
media over a link only once the relay has accepted its own registration there, and a
venue that keeps the box out keeps that registration out as well.
Opening requires a current captive-portal reading; only that interface's health
probe is held captive until closure, including an in-flight result. Other uplinks
probe normally. No bond weights, SRTLA or Moblink processes are changed. When a
venue ends its session during a stream, the link drops out like any other link that
fails, and its row offers the sign-in again.

## Host proof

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

Un hotel o un café da acceso a cada dispositivo por separado, así que iniciar sesión
en tu propio dispositivo no cuenta para el equipo. Mientras un Wi-Fi conectado
responda con una página de inicio de sesión, su fila en Enlaces lo dice y ofrece
**Iniciar sesión para el equipo**. Las demás filas no cambian y no hay ningún ajuste.
Acepta las condiciones tú mismo en la página del hotel.

- En el Wi-Fi del equipo, la página se abre en una pestaña nueva, o en la misma vista
  dentro de una app sin pestañas. Hasta que termine el inicio de sesión, las páginas
  web y el chat de este dispositivo pasan por el Wi-Fi del hotel y pueden detenerse un
  momento.
- Si llegas al equipo de otra forma, por ejemplo por Ethernet, la fila te pide
  conectarte al Wi-Fi del equipo y ofrece **Usar un proxy**, con los datos para
  configurarlo a mano en otro navegador. No lo configures en los ajustes de Wi-Fi de
  un teléfono: valdría para todas sus aplicaciones y cortaría este panel.

El inicio de sesión termina solo: unos segundos después de que el Wi-Fi llegue a
internet, cuando el Wi-Fi cambia o a los diez minutos. **Cancelar inicio de sesión**
lo termina enseguida. Después, el equipo comprueba el acceso web por ese Wi-Fi y
pregunta por él al servidor de retransmisión. Las comprobaciones normales deciden
cuándo puede ayudar con la transmisión. Si la página no abre, desactiva temporalmente
la VPN, Private Relay o DNS privado y vuelve a activarlos al terminar.

## Recovery and messages

A changed Wi-Fi session ends the sign-in at the next identity check. Checks
start every four seconds. Sign-in errors distinguish a disconnected Wi-Fi, a changed
session, unconfirmed identity, a sign-in that is already open, cleanup in progress, a
Wi-Fi that does not need sign-in and a device outside the box's own Wi-Fi. Unknown
failures use a calm retry message. When closing fails, the row names the time the
sign-in ends anyway and offers **Close again**. Cancel closes before it checks web
access.

### Recuperación y mensajes

Al iniciar el servicio y antes de abrir otra ventana, el equipo retira las reglas
anteriores, incluso si aún no vencieron. Si el Wi-Fi cambia, la ventana se cierra
en la siguiente comprobación de identidad. Las comprobaciones se inician cada cuatro segundos.
Los mensajes distinguen una red desconectada, una red que cambió, una identidad
sin confirmar, otra ventana abierta, un cierre en curso, una red que no necesita
inicio de sesión y un dispositivo fuera del Wi-Fi del equipo. La fila de un Wi-Fi
ofrece el inicio de sesión solo mientras está conectado como cliente y detecta un
portal cautivo; un radio híbrido que además emite el Wi-Fi del equipo también lo
ofrece. Si el Wi-Fi cambió, vuelve a intentarlo. Detener, reiniciar o reemplazar el
Wi-Fi del equipo cierra la ventana; nunca pasa al nuevo punto de acceso. Si no se
puede cerrar, la fila muestra a qué hora termina de todos modos. Cancelar cierra la
ventana antes de comprobar el acceso web.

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
