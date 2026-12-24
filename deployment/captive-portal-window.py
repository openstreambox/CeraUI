#!/usr/bin/env python3
"""Captive sign-in for one Wi-Fi radio: the phone window, the sign-in proxy and the relay question.

`open`, `close` and `sweep` run bounded IPv4 web/DNS forwarding with phone-only protocol fallback
and own only their private table and rule. `proxy` serves one device until its time is up, and
`relay` asks the stream's receiver for an answer. Both use the hotel's radio and nothing else.
"""
import asyncio
import base64
import errno
import hmac
import ipaddress
import itertools
import os
import json
import re
import socket
import struct
import subprocess
import sys
import signal

TABLE = 'ceralive_portal'
MARK = '0xcb000100'
ROUTE_TABLE = '16413'
PRIORITY = '90'
COMMAND_ENV = {**os.environ, 'LC_ALL': 'C.UTF-8'}


def run(*args, data=None, check=True):
    return subprocess.run(args, input=data, text=True, capture_output=True,
                          timeout=5, check=check, env=COMMAND_ENV).stdout


def validate_path(c, near, addresses):
    """The device's side and the hotel's radio, for at most ten minutes."""
    for key in (near, 'wan'):
        if not re.fullmatch(r'[a-zA-Z0-9_.][a-zA-Z0-9_.-]{0,14}', c[key]):
            raise ValueError('invalid interface')
    if c[near] == c['wan']:
        raise ValueError('separate interface required')
    for key in addresses:
        ipaddress.IPv4Address(c[key])
    if not isinstance(c['seconds'], int) or not 1 <= c['seconds'] <= 600:
        raise ValueError('invalid duration')


def validate(c):
    validate_path(c, 'ap', ('phone', 'address', 'gateway', 'dns'))
    if not re.fullmatch(r'(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}', c['mac']):
        raise ValueError('invalid station')
    if type(c.get('page_port', 443)) is not int or not 1 <= c.get('page_port', 443) <= 65535:
        raise ValueError('invalid page port')
    if type(c['ap_ifindex']) is not int or not 1 <= c['ap_ifindex'] <= 0x7fffffff:
        raise ValueError('invalid ingress lifetime')


def ifindex(name):
    with open(f'/sys/class/net/{name}/ifindex', encoding='ascii') as f:
        return int(f.read(32).strip())


def pinned(c):
    """The AP must still be the lifetime the backend pinned, never a same-name replacement."""
    try:
        current = ifindex(c['ap'])
    except (OSError, ValueError):
        raise ValueError('ingress changed') from None
    if current != c['ap_ifindex']:
        raise ValueError('ingress changed')


def local_addresses():
    """The box's own IPv4 addresses now, for the local-destination exemption."""
    found = set()
    for link in json.loads(run('ip', '-j', '-4', 'address', 'show')):
        for entry in link.get('addr_info', []):
            if entry.get('family') == 'inet':
                address = ipaddress.IPv4Address(entry['local'])
                if not address.is_loopback:
                    found.add(address)
    return sorted(found)


def hotel_nets(c):
    """The hotel's own net: a page or resolver in it answers directly, not through the gateway."""
    return {route['dst'] for route in json.loads(run(
        'ip', '-j', '-4', 'route', 'show', 'dev', c['wan'], 'scope', 'link', 'src', c['address']))}


def rules(c, local=()):
    validate(c)
    ingress, wan, phone, mac, dns, seconds = (
        c[k] for k in ('ap_ifindex', 'wan', 'phone', 'mac', 'dns', 'seconds'))
    # Traffic to the box itself (its UI on the AP address, any other own
    # address) is never selected, so its connections keep no portal mark and
    # survive the window. A set of the addresses at opening time instead of
    # `fib daddr type local`: CeraLive kernels ship without nft fib.
    own = ', '.join(['127.0.0.0/8', *(str(ipaddress.IPv4Address(a)) for a in local)])
    # Sign-in pages often live on a port of their own: the one the redirect named,
    # and any port of the hotel's gateway, where access controllers take the login.
    web = ', '.join(str(port) for port in sorted({80, 443, c.get('page_port', 443)}))
    # After sharing's mangle hook: override ONLY the selected web/DNS packets.
    # A separate timed set gates replies too; expired conntracks are dropped,
    # never restored onto a healthy link with the hotel's old NAT identity.
    # Ingress is the AP's pinned numeric ifindex, never its name: nft does not
    # resolve anything at install time, so a replacement under the same name
    # never matches. The policy rule below also needs our mark.
    match = f'meta iif {ingress} ip saddr . ether saddr @phone'
    v6 = f'meta iif {ingress} meta nfproto ipv6 ether saddr @station'
    return f'''table inet {TABLE} {{
 set station {{ type ether_addr; flags timeout; elements = {{ {mac} timeout {seconds}s }}; }}
 set doh4 {{ type ipv4_addr; elements = {{ 1.1.1.1, 1.0.0.1, 8.8.8.8, 8.8.4.4, 9.9.9.9, 149.112.112.112 }}; }}
 set phone {{ type ipv4_addr . ether_addr; flags timeout; elements = {{ {phone} . {mac} timeout {seconds}s }}; }}
 set reply {{ type ipv4_addr; flags timeout; elements = {{ {phone} timeout {seconds}s }}; }}
 set local4 {{ type ipv4_addr; flags interval; elements = {{ {own} }}; }}
 chain selected {{ meta mark set {MARK}; ct mark set {MARK}; return; }}
 chain pre {{ type filter hook prerouting priority -140; policy accept;
  {match} udp dport 53 jump selected
  {match} tcp dport 53 jump selected
  ct direction reply return
  ip daddr @local4 return
  {match} tcp dport {{ {web} }} jump selected
  {match} ip daddr {c['gateway']} tcp dport 1-65535 jump selected
  ct mark {MARK} meta mark != {MARK} drop
 }}
 chain dns {{ type nat hook prerouting priority -110; policy accept;
  meta mark {MARK} udp dport 53 dnat ip to {dns}
  meta mark {MARK} tcp dport 53 dnat ip to {dns}
 }}
 chain input {{ type filter hook input priority -10; policy accept;
  {v6} tcp dport {{ 53, 853 }} reject with tcp reset
  {v6} udp dport {{ 53, 853 }} reject with icmpx port-unreachable
 }}
 chain forward {{ type filter hook forward priority -10; policy accept;
  {v6} tcp dport {{ 53, 80, 443, 853 }} reject with tcp reset
  {v6} udp dport {{ 53, 443, 853 }} reject with icmpx port-unreachable
  {match} udp dport 443 reject with icmpx port-unreachable
  {match} tcp dport 853 reject with tcp reset
  {match} udp dport 853 reject with icmpx port-unreachable
  {match} ip daddr @doh4 tcp dport 443 reject with tcp reset
  ct mark {MARK} ip daddr @reply accept
  ct mark {MARK} meta mark {MARK} oifname "{wan}" accept
  ct mark {MARK} drop
 }}
 chain nat {{ type nat hook postrouting priority 90; policy accept;
  meta iif {ingress} meta mark {MARK} oifname "{wan}" masquerade
 }}
}}\n'''


def clear_flows(c):
    # Exactly what the rules select; UDP streaming and every other phone survive.
    web = [('--dport', str(port)) for port in sorted({53, 80, 443, c.get('page_port', 443)})]
    for proto, selected in [('tcp', [*web, ('-d', c['gateway'])]), ('udp', [('--dport', '53')])]:
        for match in selected:
            result = subprocess.run(['conntrack', '-D', '-f', 'ipv4', '-s', c['phone'],
                                     '-p', proto, *match, '--src-nat'],
                                    text=True, capture_output=True, timeout=5, env=COMMAND_ENV)
            if result.returncode and '0 flow entries have been deleted' not in result.stderr:
                raise ValueError('connection cleanup unavailable')


def open_window(c):
    validate(c)
    if run('nft', 'list', 'table', 'inet', TABLE, check=False):
        raise ValueError('window cleanup required')
    if run('ip', '-4', 'route', 'show', 'table', ROUTE_TABLE, check=False):
        raise ValueError('route table occupied')
    if any(line.startswith(PRIORITY + ':') for line in run('ip', '-4', 'rule', 'show').splitlines()):
        raise ValueError('rule priority occupied')
    pinned(c)
    local = local_addresses()
    nets = hotel_nets(c)
    run('nft', '--check', '-f', '-', data=rules(c, local))
    try:
        # Publish ownership before the first route write. Even a hard stop between
        # route and rule installation then leaves enough evidence for startup.
        run('nft', '-f', '-', data=f'table inet {TABLE} {{ set phone {{ type ipv4_addr . ether_addr; flags timeout; }}; set reply {{ type ipv4_addr; flags timeout; }}; }}\n')
        run('ip', '-4', 'route', 'add', 'table', ROUTE_TABLE, 'default',
            'via', c['gateway'], 'dev', c['wan'], 'onlink')
        for net in nets:
            run('ip', '-4', 'route', 'add', 'table', ROUTE_TABLE, net, 'dev', c['wan'], 'scope', 'link')
        run('ip', '-4', 'rule', 'add', 'priority', PRIORITY, 'iif', c['ap'],
            'from', c['phone'], 'fwmark', MARK, 'lookup', ROUTE_TABLE)
        clear_flows(c)
        run('nft', '-f', '-', data=f'delete table inet {TABLE}\n' + rules(c, local))
        # The rules match only the pinned index; a name that no longer names it
        # means the AP was replaced during installation, so roll back.
        pinned(c)
    except BaseException:
        close_window(c)
        raise


def absent_ok(*args, **kwargs):
    """Only a kernel 'already absent' result is success; permission/I/O errors retry."""
    try:
        return run(*args, **kwargs)
    except subprocess.CalledProcessError as error:
        if not any(text in (error.stderr or '') for text in
                   ('No such file or directory', 'No such process', 'does not exist')):
            raise
        return ''


def close_window(c):
    validate(c)
    # Keep the tombstone until the exact conntracks are gone.
    absent_ok('nft', '-f', '-', data=f'flush set inet {TABLE} phone\nflush set inet {TABLE} reply\n')
    absent_ok('nft', 'flush', 'set', 'inet', TABLE, 'station')
    clear_flows(c)
    absent_ok('ip', '-4', 'rule', 'del', 'priority', PRIORITY, 'iif', c['ap'],
              'from', c['phone'], 'fwmark', MARK, 'lookup', ROUTE_TABLE)
    absent_ok('ip', '-4', 'route', 'flush', 'table', ROUTE_TABLE)
    absent_ok('nft', 'delete', 'table', 'inet', TABLE)


def sweep(_config):
    """Recover only our reserved mark/table; never remove a foreign rule."""
    rules_now = json.loads(run('ip', '-j', '-4', 'rule', 'show'))
    owned = []
    for rule in rules_now:
        if str(rule.get('table')) != ROUTE_TABLE:
            continue
        if (rule.get('priority') != int(PRIORITY) or
                int(str(rule.get('fwmark', '0')), 0) != int(MARK, 0) or
                rule.get('fwmask', '0xffffffff') not in ('0xffffffff', 4294967295) or
                not rule.get('iif') or rule.get('src') == 'all'):
            raise ValueError('foreign route owner')
        if (ipaddress.IPv4Network(rule['src'], strict=False).prefixlen != 32 or
                set(rule) - {'priority', 'src', 'fwmark', 'fwmask', 'iif', 'iif_detached', 'table', 'protocol'}):
            raise ValueError('foreign rule selectors')
        if not re.fullmatch(r'[a-zA-Z0-9_.][a-zA-Z0-9_.-]{0,14}', rule['iif']):
            raise ValueError('invalid ingress')
        owned.append(rule)
    table = absent_ok('nft', 'list', 'table', 'inet', TABLE)
    routes = run('ip', '-4', 'route', 'show', 'table', ROUTE_TABLE, check=False)
    if routes and not (owned or table):
        raise ValueError('route table occupied')
    if table:
        run('nft', '-f', '-', data=f'flush set inet {TABLE} phone\nflush set inet {TABLE} reply\n')
    absent_ok('nft', 'flush', 'set', 'inet', TABLE, 'station')
    # Mark-scoped retirement works even after sets expire or an interface vanished.
    result = subprocess.run(['conntrack', '-D', '-f', 'ipv4', '--mark', MARK],
                            text=True, capture_output=True, timeout=5, env=COMMAND_ENV)
    if result.returncode and '0 flow entries have been deleted' not in result.stderr:
        raise ValueError('connection cleanup unavailable')
    for rule in owned:
        absent_ok('ip', '-4', 'rule', 'del', 'priority', PRIORITY, 'iif', rule['iif'],
                  'from', rule['src'], 'fwmark', MARK, 'lookup', ROUTE_TABLE)
    if owned or table:
        absent_ok('ip', '-4', 'route', 'flush', 'table', ROUTE_TABLE)
    absent_ok('nft', 'delete', 'table', 'inet', TABLE)


def hotel_socket(c, kind):
    """A socket that can use nothing but the hotel's radio, with the address it has now."""
    s = socket.socket(socket.AF_INET, kind)
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, c['wan'].encode())
        s.bind((c['address'], 0))
    except OSError:
        s.close()
        raise
    return s


def relay(c):
    """Does the receiver answer through this radio? A hotel can let web pages out and nothing else.

    The question is a registration for a group the receiver does not know. It answers
    that without setting anything up, so this is safe beside a running stream.
    """
    question = b'\x92\x01' + os.urandom(256)
    with hotel_socket(c, socket.SOCK_DGRAM) as s:
        s.connect((str(ipaddress.IPv4Address(c['relay'])), c['port']))
        s.settimeout(1)
        for _ in range(3):
            try:
                s.send(question)
                if s.recv(512)[:1] == b'\x92':
                    return {'answered': True}
            except OSError:  # silence or a refusal
                continue
    return {'answered': False}


# The sign-in proxy: one device fetches the hotel's page through the hotel's radio.
HEAD = 65536
NOT_FORWARDED = {b'host', b'connection', b'keep-alive', b'te', b'trailer', b'transfer-encoding', b'upgrade', b'expect'}


def is_own(address):
    """The kernel lets us bind exactly the addresses that are the box itself, loopback, or a broadcast."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.bind((address, 0))
        except OSError as error:
            return error.errno != errno.EADDRNOTAVAIL
    return True


def first_address(reply):
    """The first A record in a DNS reply."""
    def after_name(at):
        while reply[at]:
            if reply[at] >= 192:
                return at + 2
            at += reply[at] + 1
        return at + 1
    questions, answers = struct.unpack('!HH', reply[4:8])
    at = 12
    for _ in range(questions):
        at = after_name(at) + 4
    for _ in range(answers):
        at = after_name(at)
        kind, _, _, size = struct.unpack('!HHIH', reply[at:at + 10])
        if (kind, size) == (1, 4):
            return socket.inet_ntoa(reply[at + 10:at + 14])
        at += 10 + size
    raise ValueError('no address')


async def resolve(c, host):
    """Ask the hotel's own resolver: its page may have a name nobody else knows."""
    try:
        return str(ipaddress.IPv4Address(host))
    except ValueError:
        labels = host.rstrip('.').encode('idna').split(b'.')
    query = (os.urandom(2) + b'\1\0\0\1\0\0\0\0\0\0' +
             b''.join(bytes([len(label)]) + label for label in labels) + b'\0\0\1\0\1')
    loop = asyncio.get_running_loop()
    with hotel_socket(c, socket.SOCK_DGRAM) as s:
        s.setblocking(False)
        s.connect((c['dns'], 53))
        for _ in range(3):
            await loop.sock_sendall(s, query)
            try:
                async with asyncio.timeout(2):
                    while (reply := await loop.sock_recv(s, 4096))[:2] != query[:2]:
                        pass
                return first_address(reply)
            except TimeoutError:
                continue
    raise ValueError('no answer')


def plain_name(host):
    """A box's name without the number it gets beside other boxes: ceralive, ceralive2, ceralive-2."""
    return host.partition('.')[0].lower().rstrip('-0123456789')


async def dial(c, host, port):
    # A browser keeps the dashboard's login under the box's name, and in here the hotel says who has which name.
    if plain_name(host) == plain_name(socket.gethostname()) or is_own(address := await resolve(c, host)):
        raise PermissionError('the box itself')
    s = hotel_socket(c, socket.SOCK_STREAM)
    try:
        s.setblocking(False)
        async with asyncio.timeout(10):
            await asyncio.get_running_loop().sock_connect(s, (address, port))
        return await asyncio.open_connection(sock=s, limit=HEAD)
    except BaseException:
        s.close()
        raise


async def copy(source, target, forward=True):
    while data := await source.read(HEAD):
        if forward:
            target.write(data)
            await target.drain()
    target.write_eof()


def fields(head):
    first, *lines = head[:-4].split(b'\r\n')
    return first, [(line.partition(b':')[0].strip().lower(), line) for line in lines]


def join(first, lines):
    return b'\r\n'.join([first, *lines, b'Connection: close', b'', b''])


def destination(method, target):
    """Where a proxy request goes: the authority as written, host, port, and the path to ask there."""
    authority, path = (target, b'') if method == b'CONNECT' else re.fullmatch(
        rb'http://([^/?#@]+)([/?].*|)', target, re.I).groups()
    host, _, port = authority.decode('ascii').partition(':')
    return authority, host, int(port or 80), path if path.startswith(b'/') else b'/' + path


def authorized(line, token):
    try:
        kind, secret = line.partition(b':')[2].split()
        given = base64.b64decode(secret).partition(b':')[2].lower()
        return kind.lower() == b'basic' and hmac.compare_digest(given, token.encode())
    except ValueError:
        return False


async def serve_one(c, misses, reader, writer):
    """One connection, one request: a second one could carry the password on to the hotel."""
    out = None

    def refuse(status, *lines):
        writer.write(join(b'HTTP/1.1 ' + status, [*lines, b'Content-Length: 0']))

    try:
        if writer.get_extra_info('peername')[0] != c['peer']:
            return writer.transport.abort()
        async with asyncio.timeout(10):
            first, lines = fields(await reader.readuntil(b'\r\n\r\n'))
        headers = dict(lines)
        offered = headers.get(b'proxy-authorization')
        if not offered or not authorized(offered, c['token']):
            if offered and next(misses) >= 20:
                os._exit(0)
            return refuse(b'407 Proxy Authentication Required', b'Proxy-Authenticate: Basic realm="Wi-Fi sign-in"')
        if b'transfer-encoding' in headers:
            return refuse(b'501 Not Implemented')
        try:
            method, target, _ = first.split(b' ')
            authority, host, port, path = destination(method, target)
            length = int(headers.get(b'content-length', b':0').partition(b':')[2])
        except (ValueError, AttributeError):
            return refuse(b'400 Bad Request')
        try:
            back, out = await dial(c, host, port)
        except PermissionError:
            return refuse(b'403 Forbidden')
        except (OSError, ValueError, IndexError, struct.error):
            return refuse(b'502 Bad Gateway')
        if method == b'CONNECT':
            writer.write(b'HTTP/1.1 200 OK\r\n\r\n')
            await asyncio.gather(copy(reader, out), copy(back, writer))
            return
        out.write(join(b' '.join([method, path, b'HTTP/1.1']), [b'Host: ' + authority, *(
            line for name, line in lines if name not in NOT_FORWARDED and not name.startswith(b'proxy-'))]))
        while length > 0 and (data := await reader.read(min(length, HEAD))):
            length -= len(data)
            out.write(data)
            await out.drain()
        first, lines = fields(await back.readuntil(b'\r\n\r\n'))
        writer.write(join(first, [line for name, line in lines if name not in (
            b'connection', b'keep-alive', b'upgrade') and not name.startswith(b'proxy-')]))
        await asyncio.gather(copy(back, writer), copy(reader, out, forward=False))
    except (OSError, EOFError, asyncio.LimitOverrunError):
        pass  # a broken request or a closed connection; nothing is ever logged
    finally:
        for end in (writer, out):
            if end:
                end.close()


async def serve(c):
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda *_: None)
    # Two ends that no connection can delay: the time is up, or the backend let go of stdin.
    loop.call_later(c['seconds'], os._exit, 0)
    loop.add_reader(0, os._exit, 0)
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, c['via'].encode())
    listener.bind((c['listen'], 0))
    # From here on hotel bytes are read, so not as root.
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)
    misses = itertools.count(1)
    server = await asyncio.start_server(
        lambda reader, writer: serve_one(c, misses, reader, writer), sock=listener, limit=HEAD)
    print(json.dumps({'port': listener.getsockname()[1]}), flush=True)
    await server.serve_forever()


def proxy(c):
    validate_path(c, 'via', ('listen', 'peer', 'address', 'dns'))
    if not re.fullmatch(r'[a-z0-9]{8,64}', c['token']):
        raise ValueError('invalid password')
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    asyncio.run(serve(c))


def interrupted(_signum, _frame):
    # Raising runs open's rollback. Ignore a second TERM during that rollback.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    # InterruptedError is swallowed as EINTR by subprocess.wait on some Python versions.
    raise RuntimeError('window interrupted')


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    try:
        action = {'open': open_window, 'close': close_window, 'sweep': sweep, 'proxy': proxy, 'relay': relay}[sys.argv[1]]
        print(json.dumps(action(json.loads(sys.stdin.readline(4097))) or {}))
    except Exception:
        print('window unavailable', file=sys.stderr)
        sys.exit(1)
