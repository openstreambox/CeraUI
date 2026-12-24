import asyncio
import base64
import importlib.util
import itertools
import pathlib
import re
import socket
import threading
import unittest
import subprocess
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('portal', pathlib.Path(__file__).parents[2] / 'deployment/captive-portal-window.py')
portal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(portal)

class WindowTests(unittest.TestCase):
    def config(self, **changes):
        return dict(ap='ap0', ap_ifindex=7, phone='10.42.0.2', mac='02:00:00:00:00:02', wan='wan1', address='198.51.100.1', gateway='198.51.100.2', dns='198.51.100.2', seconds=600, **changes)

    def test_expiry_is_kernel_enforced(self):
        rules = portal.rules(self.config())
        self.assertIn('timeout 600s', rules)
        self.assertIn('ip saddr . ether saddr @phone', rules)
        self.assertIn('ct mark 0xcb000100 drop', rules)
        self.assertNotIn('hook output', rules)
        self.assertNotIn('flush ruleset', rules)

    def test_only_web_and_dns_and_local_control_exempt(self):
        rules = portal.rules(self.config())
        self.assertIn('tcp dport { 80, 443 }', rules)
        self.assertIn('udp dport 53', rules)
        self.assertIn('ip daddr @local4 return', rules)
        self.assertIn('udp dport 443 reject with icmpx port-unreachable', rules)
        self.assertIn('priority -140', rules)

    def test_phone_only_protocol_fallback(self):
        rules = portal.rules(self.config())
        self.assertIn('chain input { type filter hook input priority -10;', rules)
        self.assertIn('set station { type ether_addr; flags timeout;', rules)
        self.assertIn('02:00:00:00:00:02 timeout 600s', rules)
        self.assertIn('meta iif 7 meta nfproto ipv6 ether saddr @station', rules)
        self.assertIn('tcp dport { 53, 80, 443, 853 } reject with tcp reset', rules)
        self.assertIn('udp dport { 53, 443, 853 } reject with icmpx port-unreachable', rules)
        self.assertIn('ip saddr . ether saddr @phone tcp dport 853 reject with tcp reset', rules)
        self.assertIn('ip daddr @doh4 tcp dport 443 reject with tcp reset', rules)
        for address in ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9', '149.112.112.112']:
            self.assertIn(address, rules)

    def test_rejects_unbounded_and_injection(self):
        for field, value in [('seconds', 601), ('seconds', 0), ('wan', 'wan0; reboot'), ('phone', '::1'), ('mac', 'bad'),
                             ('ap_ifindex', 0), ('ap_ifindex', '7'), ('ap_ifindex', True),
                             ('ap_ifindex', 7.0), ('ap_ifindex', 2 ** 31), ('ap_ifindex', -7)]:
            config = self.config()
            config[field] = value
            with self.assertRaises(ValueError):
                portal.rules(config)

    def test_the_page_may_live_on_its_own_port(self):
        rules = portal.rules(self.config(page_port=8443))
        self.assertIn('ip saddr . ether saddr @phone tcp dport { 80, 443, 8443 } jump selected', rules)
        # Any port of the hotel's gateway, and of no other address.
        self.assertIn('ip saddr . ether saddr @phone ip daddr 198.51.100.2 tcp dport 1-65535 jump selected', rules)
        self.assertEqual(rules.count('1-65535'), 1)
        for port in [0, 65536, '8443', True, 80.0, '80 }; accept']:
            with self.assertRaises(ValueError):
                portal.rules(self.config(page_port=port))

    def test_open_and_close_forget_exactly_the_selected_connections(self):
        calls = []
        with patch.object(portal.subprocess, 'run', side_effect=lambda args, **_: calls.append(args[4:]) or
                          subprocess.CompletedProcess(args, 0, '', '')):
            portal.clear_flows(self.config(page_port=8443))
        phone = ['-s', '10.42.0.2', '-p']
        self.assertEqual(calls, [[*phone, 'tcp', '--dport', port, '--src-nat'] for port in ('53', '80', '443', '8443')] + [
            [*phone, 'tcp', '-d', '198.51.100.2', '--src-nat'], [*phone, 'udp', '--dport', '53', '--src-nat']])

    def test_ingress_is_bound_to_the_pinned_interface_lifetime(self):
        rules = portal.rules(self.config())
        # A name follows a same-name replacement: every ingress match is the
        # pinned numeric ifindex, and the AP name never appears in the table.
        self.assertNotIn('iifname', rules)
        self.assertNotIn('"ap0"', rules)
        self.assertNotIn('ap0', rules)
        self.assertIn('meta iif 7 ip saddr . ether saddr @phone', rules)
        self.assertIn('meta iif 7 meta mark 0xcb000100 oifname "wan1" masquerade', rules)
        iifs = re.findall(r'\biif\s+(\S+)', rules)
        self.assertTrue(iifs)
        self.assertEqual(set(iifs), {'7'})
        self.assertEqual(rules.count('meta iif 7'), len(iifs))
        with self.assertRaises(KeyError):
            portal.rules({k: v for k, v in self.config().items() if k != 'ap_ifindex'})


class IngressLifetimeTests(unittest.TestCase):
    def test_replaced_ap_refuses_before_any_mutation(self):
        calls = []
        with patch.object(portal, 'run', side_effect=lambda *a, **k: calls.append(a) or ''), \
                patch.object(portal, 'ifindex', return_value=8):
            with self.assertRaises(ValueError):
                portal.open_window(WindowTests().config())
        self.assertFalse(any(a[:2] in [('nft', '-f'), ('nft', '--check')] or a[:4] == ('ip', '-4', 'route', 'add')
                             for a in calls))

    def test_vanished_ap_refuses(self):
        with patch.object(portal, 'run', return_value=''), \
                patch.object(portal, 'ifindex', side_effect=FileNotFoundError()):
            with self.assertRaises(ValueError):
                portal.open_window(WindowTests().config())

    def test_replacement_during_open_rolls_back(self):
        closed = []
        with patch.object(portal, 'run', return_value=''), patch.object(portal, 'clear_flows'), \
                patch.object(portal, 'local_addresses', return_value=[]), \
                patch.object(portal, 'hotel_nets', return_value=[]), \
                patch.object(portal, 'ifindex', side_effect=[7, 8]), \
                patch.object(portal, 'close_window', side_effect=closed.append):
            with self.assertRaises(ValueError):
                portal.open_window(WindowTests().config())
        self.assertEqual(len(closed), 1)

    def test_unchanged_ap_opens(self):
        with patch.object(portal, 'run', return_value=''), patch.object(portal, 'clear_flows'), \
                patch.object(portal, 'local_addresses', return_value=[]), \
                patch.object(portal, 'hotel_nets', return_value=[]), \
                patch.object(portal, 'ifindex', return_value=7), \
                patch.object(portal, 'close_window') as close:
            portal.open_window(WindowTests().config())
        close.assert_not_called()


class HotelNetTests(unittest.TestCase):
    def test_what_stands_beside_the_gateway_is_reached_directly(self):
        config = WindowTests().config()
        calls = []
        def run(*args, data=None, check=True):
            calls.append(args)
            if args[:5] == ('ip', '-j', '-4', 'route', 'show'):
                self.assertEqual(args[5:], ('dev', 'wan1', 'scope', 'link', 'src', '198.51.100.1'))
                return json_dump([{'dst': '198.51.100.0/24', 'protocol': 'kernel', 'flags': []}])
            return '[]' if '-j' in args else ''
        with patch.object(portal, 'run', side_effect=run), patch.object(portal, 'clear_flows'), \
                patch.object(portal, 'ifindex', return_value=config['ap_ifindex']):
            portal.open_window(config)
        self.assertEqual([call for call in calls if call[0] == 'ip' and 'add' in call], [
            ('ip', '-4', 'route', 'add', 'table', '16413', 'default',
             'via', '198.51.100.2', 'dev', 'wan1', 'onlink'),
            ('ip', '-4', 'route', 'add', 'table', '16413', '198.51.100.0/24', 'dev', 'wan1', 'scope', 'link'),
            ('ip', '-4', 'rule', 'add', 'priority', '90', 'iif', 'ap0', 'from', '10.42.0.2',
             'fwmark', portal.MARK, 'lookup', '16413')])


# Every word the helper's ruleset may use. Core nf_tables words need nothing
# beyond NF_TABLES/NF_TABLES_INET; module words need the listed kernel symbols.
# A word in neither list fails the test, so a new expression has to be
# classified here (and checked against the image kernel) before it ships.
CORE_WORDS = {
    'table', 'inet', 'set', 'type', 'flags', 'timeout', 'interval', 'elements',
    'ipv4_addr', 'ether_addr', 'chain', 'hook', 'priority', 'policy', 'filter',
    'nat', 'prerouting', 'input', 'forward', 'postrouting', 'accept', 'drop',
    'return', 'jump', 'meta', 'mark', 'nfproto', 'ipv4', 'ipv6', 'iif', 'iifname',
    'oifname', 'ip', 'saddr', 'daddr', 'ether', 'tcp', 'udp', 'dport', 'sport',
}
MODULE_WORDS = {
    'fib': {'NFT_FIB_INET', 'NFT_FIB_IPV4', 'NFT_FIB_IPV6'},
    'local': {'NFT_FIB_INET', 'NFT_FIB_IPV4', 'NFT_FIB_IPV6'},  # fib ... type local
    'ct': {'NFT_CT', 'NF_CONNTRACK_MARK'},
    'direction': {'NFT_CT'},
    'masquerade': {'NFT_MASQ'},
    'dnat': {'NFT_NAT'},
    'snat': {'NFT_NAT'},
    'to': {'NFT_NAT'},
    'redirect': {'NFT_REDIR'},
    'reject': {'NFT_REJECT', 'NFT_REJECT_INET'},
    'with': {'NFT_REJECT'},
    'icmpx': {'NFT_REJECT_INET'},
    'port-unreachable': {'NFT_REJECT_INET'},
    'reset': {'NFT_REJECT'},
    'limit': {'NFT_LIMIT'},
    'numgen': {'NFT_NUMGEN'},
    'quota': {'NFT_QUOTA'},
    'log': {'NFT_LOG'},
    'queue': {'NFT_QUEUE'},
    'jhash': {'NFT_HASH'},
    'symhash': {'NFT_HASH'},
    'socket': {'NFT_SOCKET'},
    'tproxy': {'NFT_TPROXY'},
    'osf': {'NFT_OSF'},
    'synproxy': {'NFT_SYNPROXY'},
    'count': {'NFT_CONNLIMIT'},
    'flow': {'NFT_FLOW_OFFLOAD'},
    'dup': {'NFT_DUP_IPV4'},
    'fwd': {'NFT_FWD_NETDEV'},
    'ipsec': {'NFT_XFRM'},
}
# What CeraLive images guarantee for nftables consumers (the image's required
# kernel symbol list). The sign-in helper must stay inside it.
IMAGE_NFT_SYMBOLS = {'NFT_CT', 'NF_CONNTRACK_MARK', 'NFT_NAT', 'NFT_MASQ',
                     'NFT_REJECT', 'NFT_REJECT_INET'}


def ruleset_words(ruleset):
    import re
    text = re.sub(r'"[^"]*"', ' ', ruleset)
    names = set(re.findall(r'\b(?:table inet|set|chain)\s+([A-Za-z0-9_]+)', text))
    names |= set(re.findall(r'@([A-Za-z0-9_]+)', text))
    text = re.sub(r'@[A-Za-z0-9_]+', ' ', text)
    text = re.sub(r'\b0x[0-9a-fA-F]+\b', ' ', text)
    text = re.sub(r'\b(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b', ' ', text)
    text = re.sub(r'\b\d+(?:\.\d+){3}(?:/\d+)?\b', ' ', text)
    text = re.sub(r'-?\b\d+[smhd]?\b', ' ', text)
    return set(re.findall(r'[A-Za-z][A-Za-z0-9_-]*', text)) - names


def required_symbols(ruleset):
    words = ruleset_words(ruleset)
    unknown = words - CORE_WORDS - set(MODULE_WORDS)
    if unknown:
        raise AssertionError(f'unclassified nft words: {sorted(unknown)}')
    needed = set()
    for word in words & set(MODULE_WORDS):
        needed |= MODULE_WORDS[word]
    return needed


class KernelFeatureTests(unittest.TestCase):
    def ruleset(self):
        return portal.rules(WindowTests().config(), ['10.42.0.1', '198.51.100.1'])

    def test_ruleset_needs_only_what_images_guarantee(self):
        needed = required_symbols(self.ruleset())
        self.assertEqual(needed - IMAGE_NFT_SYMBOLS, set())
        self.assertIn('NFT_CT', needed)
        self.assertIn('NFT_MASQ', needed)

    def test_a_fib_rule_would_be_caught(self):
        # The image kernel has no nft fib; the earlier rule failed to load there.
        self.assertTrue(required_symbols('fib daddr type local return') - IMAGE_NFT_SYMBOLS)

    def test_an_unclassified_expression_fails(self):
        with self.assertRaises(AssertionError):
            required_symbols(self.ruleset() + ' meta cpu 1 counter accept')

    def test_hex_marks_addresses_and_names_are_not_words(self):
        self.assertEqual(ruleset_words('table inet t { set s1 { elements = { 0xcb000100, 10.0.0.0/8, aa:bb:cc:dd:ee:ff } } }'),
                         {'table', 'inet', 'set', 'elements'})

    def test_ruleset_against_a_real_kernel_config(self):
        import os
        path = os.environ.get('CERALIVE_KERNEL_CONFIG')
        if not path:
            self.skipTest('set CERALIVE_KERNEL_CONFIG to a resolved kernel .config')
        enabled = set()
        for line in pathlib.Path(path).read_text().splitlines():
            if line.startswith('CONFIG_') and line.rstrip().endswith(('=y', '=m')):
                enabled.add(line.split('=', 1)[0][len('CONFIG_'):])
        self.assertEqual(required_symbols(self.ruleset()) - enabled, set())


class LocalExemptionTests(unittest.TestCase):
    def test_box_addresses_are_exempt_and_loopback_is_one_range(self):
        listing = json_dump([
            {'ifname': 'lo', 'addr_info': [{'family': 'inet', 'local': '127.0.0.1'}]},
            {'ifname': 'ap0', 'addr_info': [{'family': 'inet', 'local': '10.42.0.1'}]},
            {'ifname': 'wan1', 'addr_info': [{'family': 'inet', 'local': '198.51.100.1'},
                                             {'family': 'inet6', 'local': 'fe80::1'}]},
        ])
        with patch.object(portal, 'run', return_value=listing):
            local = portal.local_addresses()
        self.assertEqual([str(a) for a in local], ['10.42.0.1', '198.51.100.1'])
        rules = portal.rules(WindowTests().config(), local)
        self.assertIn('set local4 { type ipv4_addr; flags interval; elements = { 127.0.0.0/8, 10.42.0.1, 198.51.100.1 }; }', rules)
        # The exemption comes before web traffic is selected.
        self.assertLess(rules.index('ip daddr @local4 return'), rules.index('tcp dport { 80, 443 } jump selected'))

    def test_open_checks_and_loads_the_ruleset_with_current_addresses(self):
        config = WindowTests().config()
        loaded = []
        def run(*args, data=None, check=True):
            if args[:4] == ('ip', '-j', '-4', 'address'):
                return json_dump([{'ifname': 'ap0', 'addr_info': [{'family': 'inet', 'local': '10.42.0.1'}]}])
            if args[:4] == ('ip', '-j', '-4', 'route'):
                return '[]'
            if data and 'table inet ceralive_portal {' in data and 'chain pre' in data:
                loaded.append(data)
            return ''
        with patch.object(portal, 'run', side_effect=run), patch.object(portal, 'clear_flows'), \
                patch.object(portal, 'ifindex', return_value=config['ap_ifindex']):
            portal.open_window(config)
        self.assertEqual(len(loaded), 2)
        for data in loaded:
            self.assertIn('elements = { 127.0.0.0/8, 10.42.0.1 }', data)
            self.assertNotIn('fib', data)


def json_dump(value):
    import json
    return json.dumps(value)


class CleanupTests(unittest.TestCase):
    def test_cleanup_failure_retains_tombstone(self):
        from unittest.mock import patch
        config = WindowTests().config()
        calls = []
        with patch.object(portal, 'run', side_effect=lambda *a, **k: calls.append(a) or ''), patch.object(portal, 'clear_flows', side_effect=ValueError('failure')):
            with self.assertRaises(ValueError):
                portal.close_window(config)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][:2], ('nft', '-f'))


# What iproute2 answers while a routing table never had a route since boot.
NO_ROUTE_TABLE = 'Error: ipv4: FIB table does not exist.\nFlush terminated\n'


class RecoveryTests(unittest.TestCase):
    def test_missing_route_and_repeated_close_converge(self):
        calls = []
        def run(*a, **kw):
            calls.append(a)
            if a[:4] == ('ip', '-4', 'route', 'flush'):
                raise subprocess.CalledProcessError(2, a, stderr=NO_ROUTE_TABLE)
            if a[:4] == ('ip', '-4', 'rule', 'del') or a[:3] == ('nft', 'delete', 'table'):
                raise subprocess.CalledProcessError(2, a, stderr='No such file or directory')
            return ''
        with patch.object(portal, 'run', side_effect=run), patch.object(portal, 'clear_flows'):
            portal.close_window(WindowTests().config())
            portal.close_window(WindowTests().config())
        self.assertTrue(any(a[:3] == ('nft', 'delete', 'table') for a in calls))

    def test_sweep_accepts_detached_ingress_flag(self):
        import json
        rule = dict(priority=90, table=16413, fwmark=portal.MARK, iif='ap0', src='10.42.0.2', iif_detached=None)
        calls = []
        def run(*a, **kw):
            calls.append(a)
            return json.dumps([rule]) if a == ('ip', '-j', '-4', 'rule', 'show') else ''
        with patch.object(portal, 'run', side_effect=run), patch.object(portal.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '', '')):
            portal.sweep({})
        self.assertIn(('ip', '-4', 'route', 'flush', 'table', '16413'), calls)

    def test_sweep_ends_a_window_that_stopped_before_its_first_route(self):
        calls = []
        def run(*a, **kw):
            calls.append(a)
            if a[:4] == ('ip', '-4', 'route', 'flush'):
                raise subprocess.CalledProcessError(2, a, stderr=NO_ROUTE_TABLE)
            return {('ip', '-j', '-4', 'rule', 'show'): '[]',
                    ('nft', 'list', 'table', 'inet', portal.TABLE): 'table inet ceralive_portal {}'}.get(a, '')
        with patch.object(portal, 'run', side_effect=run), patch.object(portal.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '', '')):
            portal.sweep({})
        self.assertEqual(calls[-1], ('nft', 'delete', 'table', 'inet', portal.TABLE))

    def test_sweep_refuses_foreign_rules_before_mutation(self):
        import json
        rule = dict(priority=90, table=16413, fwmark='0xca000100', iif='ap0', src='10.42.0.2')
        calls = []
        def run(*a, **kw):
            calls.append(a)
            return json.dumps([rule])
        with patch.object(portal, 'run', side_effect=run):
            with self.assertRaises(ValueError):
                portal.sweep({})
        self.assertEqual(calls, [('ip', '-j', '-4', 'rule', 'show')])

    def test_sweep_rejects_lookalikes_with_extra_selectors(self):
        import json
        base = dict(priority=90, table=16413, fwmark=portal.MARK, iif='ap0', src='10.42.0.2')
        for changes in [dict(src='10.42.0.0/24'), dict(dst='192.0.2.0/24'), dict(ipproto='tcp')]:
            calls = []
            def run(*a, **kw):
                calls.append(a)
                return json.dumps([{**base, **changes}])
            with patch.object(portal, 'run', side_effect=run):
                with self.assertRaises(ValueError):
                    portal.sweep({})
            self.assertEqual(len(calls), 1)

    def test_close_takes_every_private_route_and_names_no_hotel_device(self):
        # A station that vanished took its routes along; naming it would fail the close.
        calls = []
        with patch.object(portal, 'run', side_effect=lambda *a, **k: calls.append(a) or ''), \
                patch.object(portal, 'clear_flows'):
            portal.close_window(WindowTests().config())
        self.assertIn(('ip', '-4', 'route', 'flush', 'table', '16413'), calls)
        self.assertFalse(any('wan1' in call for call in calls))

    def test_real_cleanup_errors_are_not_silenced(self):
        def run(*a, **kw):
            if a[:4] == ('ip', '-4', 'rule', 'del'):
                raise subprocess.CalledProcessError(2, a, stderr='Operation not permitted')
            return ''
        with patch.object(portal, 'run', side_effect=run), patch.object(portal, 'clear_flows'):
            with self.assertRaises(subprocess.CalledProcessError):
                portal.close_window(WindowTests().config())


class RelayTests(unittest.TestCase):
    """Loopback stands in for the hotel's radio."""
    def ask(self, *replies):
        asked = []
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as receiver:
            receiver.bind(('127.0.0.1', 0))
            receiver.settimeout(5)
            def answer():
                for reply in replies:
                    question, peer = receiver.recvfrom(2048)
                    asked.append(question)
                    receiver.sendto(reply, peer)
            thread = threading.Thread(target=answer)
            thread.start()
            result = portal.relay(dict(wan='lo', address='127.0.0.1', relay='127.0.0.1', port=receiver.getsockname()[1]))
            thread.join()
        return result, asked

    def test_a_receiver_that_answers(self):
        result, asked = self.ask(b'\x92\x11')
        self.assertEqual(result, {'answered': True})
        self.assertEqual((len(asked[0]), asked[0][:2]), (258, b'\x92\x01'))

    def test_each_question_names_a_group_nobody_has(self):
        self.assertNotEqual(self.ask(b'\x92\x11')[1], self.ask(b'\x92\x11')[1])

    def test_something_else_on_that_port_is_no_receiver(self):
        result, asked = self.ask(b'?', b'', b'HTTP/1.1 400')
        self.assertEqual((result, len(asked)), ({'answered': False}, 3))

    def test_nobody_there(self):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        self.assertEqual(portal.relay(dict(wan='lo', address='127.0.0.1', relay='127.0.0.1', port=port)), {'answered': False})


class ProxyTests(unittest.IsolatedAsyncioTestCase):
    """One device, one password, the hotel's radio only. Loopback stands in for both sides."""
    async def asyncSetUp(self):
        self.heard, self.config = [], dict(wan='lo', address='127.0.0.1', dns='127.0.0.1', peer='127.0.0.1', token='r4cept10n')
        async def hotel(reader, writer):
            head = await reader.readuntil(b'\r\n\r\n')
            size = re.search(rb'content-length: (\d+)', head, re.I)
            self.heard.append(head + await reader.readexactly(int(size[1]) if size else 0))
            writer.write(b'HTTP/1.1 302 Found\r\nLocation: /in\r\nKeep-Alive: timeout=5\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nhi')
            writer.close()
        misses = itertools.count(1)
        self.page = await self.listen(hotel)
        self.port = await self.listen(lambda reader, writer: portal.serve_one(self.config, misses, reader, writer))
        # The page is on this machine too, which the proxy rightly refuses otherwise.
        self.own = patch.object(portal, 'is_own', return_value=False)
        self.own.start()
        self.addCleanup(patch.stopall)

    async def listen(self, handler):
        server = await asyncio.start_server(handler, '127.0.0.1', 0, limit=portal.HEAD)
        self.addAsyncCleanup(server.wait_closed)
        self.addCleanup(server.close)
        return server.sockets[0].getsockname()[1]

    async def ask(self, first, *lines, password='r4cept10n', body=b''):
        if password:
            lines = [*lines, 'Proxy-Authorization: Basic ' + base64.b64encode(f'box:{password}'.encode()).decode()]
        reader, writer = await asyncio.open_connection('127.0.0.1', self.port)
        try:
            writer.write('\r\n'.join([first, *lines, '', '']).encode() + body)
            async with asyncio.timeout(5):
                return await reader.read()
        except ConnectionResetError:
            return b'reset'
        finally:
            writer.close()

    async def test_nothing_happens_without_the_password(self):
        url = f'GET http://127.0.0.1:{self.page}/ HTTP/1.1'
        for password in [None, 'wrong', 'r4cept10n1', '']:
            self.assertTrue((await self.ask(url, password=password)).startswith(b'HTTP/1.1 407 '))
        self.assertTrue((await self.ask(url, 'Proxy-Authorization: Bearer r4cept10n', password=None)).startswith(b'HTTP/1.1 407 '))
        self.assertEqual(self.heard, [])
        # A phone's keyboard likes a capital first letter.
        self.assertTrue((await self.ask(url, password='R4cept10n')).startswith(b'HTTP/1.1 302 '))

    async def test_guessing_ends_the_proxy(self):
        with patch.object(portal.os, '_exit') as end:
            await self.ask('CONNECT 127.0.0.1:1 HTTP/1.1', password=None)
            for _ in range(19):
                await self.ask('CONNECT 127.0.0.1:1 HTTP/1.1', password='wrong')
            end.assert_not_called()
            await self.ask('CONNECT 127.0.0.1:1 HTTP/1.1', password='wrong')
            end.assert_called_once_with(0)

    async def test_another_device_gets_no_answer(self):
        self.config['peer'] = '127.0.0.2'
        self.assertIn(await self.ask(f'GET http://127.0.0.1:{self.page}/ HTTP/1.1'), (b'', b'reset'))
        self.assertEqual(self.heard, [])

    async def test_the_hotel_sees_the_request_and_nothing_of_the_proxy(self):
        body = b'code=2468&' + b'x' * 200000
        reply = await self.ask(f'POST http://127.0.0.1:{self.page}/guest?id=1 HTTP/1.1', 'Host: elsewhere.test', 'Cookie: a=b',
                               'Proxy-Connection: keep-alive', 'Connection: keep-alive', f'Content-Length: {len(body)}', body=body)
        head, _, passed_on = self.heard[0].partition(b'\r\n\r\n')
        self.assertEqual(head.split(b'\r\n'), [b'POST /guest?id=1 HTTP/1.1', f'Host: 127.0.0.1:{self.page}'.encode(), b'Cookie: a=b',
                                               f'Content-Length: {len(body)}'.encode(), b'Connection: close'])
        self.assertEqual(passed_on, body)
        # One answer per connection: a second request could carry the password on to the hotel.
        self.assertEqual(reply, b'HTTP/1.1 302 Found\r\nLocation: /in\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi')

    async def test_encrypted_pages_pass_untouched(self):
        async def echo(reader, writer):
            while data := await reader.read(100):
                writer.write(data[::-1])
            writer.close()
        reader, writer = await asyncio.open_connection('127.0.0.1', self.port)
        secret = base64.b64encode(b'box:r4cept10n').decode()
        writer.write(f'CONNECT 127.0.0.1:{await self.listen(echo)} HTTP/1.1\r\nProxy-Authorization: Basic {secret}\r\n\r\n'.encode())
        async with asyncio.timeout(5):
            self.assertEqual(await reader.readuntil(b'\r\n\r\n'), b'HTTP/1.1 200 OK\r\n\r\n')
            writer.write(b'\x16\x03\x01')
            self.assertEqual(await reader.readexactly(3), b'\x01\x03\x16')
            writer.write_eof()
            self.assertEqual(await reader.read(), b'')
        writer.close()

    async def test_the_box_itself_is_out_of_reach(self):
        self.own.stop()
        for address in ['127.0.0.1', '0.0.0.0', '127.8.8.8', '224.0.0.1']:
            self.assertTrue((await self.ask(f'CONNECT {address}:{self.page} HTTP/1.1')).startswith(b'HTTP/1.1 403 '), address)
        self.assertEqual(self.heard, [])
        self.assertFalse(portal.is_own('240.0.0.1'))

    async def test_the_hotel_cannot_answer_for_the_boxs_name(self):
        with patch.object(portal, 'resolve', return_value='127.0.0.1') as resolve, \
                patch.object(portal.socket, 'gethostname') as hostname:
            for hostname.return_value, asked in [
                    ('ceralive', 'ceralive.local'), ('ceralive2', 'CERALIVE-2.local.'), ('ceralive2.lan', 'ceralive'),
                    ('ceralive-3fa09b12cd45', 'ceralive-3fa09b12cd45.fritz.box'), ('ceralive-3fa09b12cd45', 'ceralive-3fa09b12cd452.local')]:
                for first in [f'GET http://{asked}:{self.page}/ HTTP/1.1', f'CONNECT {asked}:{self.page} HTTP/1.1']:
                    self.assertTrue((await self.ask(first)).startswith(b'HTTP/1.1 403 '), first)
            resolve.assert_not_called()
            self.assertEqual(self.heard, [])
            # Its own names may end in .local as well.
            self.assertTrue((await self.ask(f'GET http://portal.local:{self.page}/ HTTP/1.1')).startswith(b'HTTP/1.1 302 '))

    async def test_what_it_cannot_do_is_refused(self):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            closed = s.getsockname()[1]
        for status, first, *lines in [
                (b'400', 'GET /status HTTP/1.1'), (b'400', 'GET ftp://127.0.0.1/ HTTP/1.1'), (b'400', 'CONNECT [::1]:443 HTTP/1.1'),
                (b'400', 'nonsense'), (b'400', f'GET http://127.0.0.1:{self.page}/ HTTP/1.1', 'Content-Length: many'),
                (b'400', f'GET http://user@127.0.0.1:{self.page}/ HTTP/1.1'),
                (b'501', f'POST http://127.0.0.1:{self.page}/ HTTP/1.1', 'Transfer-Encoding: chunked'),
                (b'502', f'CONNECT 127.0.0.1:{closed} HTTP/1.1')]:
            self.assertEqual((await self.ask(first, *lines))[9:12], status, first)
        self.assertEqual(self.heard, [])

    def test_names_come_from_the_hotels_own_resolver(self):
        question = b'\6portal\5hotel\4test\0\0\1\0\1'
        alias = b'\xc0\x0c\0\5\0\1\0\0\0\5\0\4\1a\xc0\x13'
        address = b'\1a\xc0\x13\0\1\0\1\0\0\0\5\0\4\xc6\x33\x64\2'
        reply = b'id\x81\x80\0\1\0\2\0\0\0\0' + question + alias + address
        self.assertEqual(portal.first_address(reply), '198.51.100.2')
        for broken in [reply[:-1], reply[:20], b'id\x81\x83\0\1\0\0\0\0\0\0' + question]:
            with self.assertRaises((ValueError, IndexError, OSError, portal.struct.error)):
                portal.first_address(broken)

    def test_a_grant_has_limits(self):
        grant = dict(via='ap0', listen='10.42.0.1', peer='10.42.0.2', wan='wan1', address='198.51.100.1', dns='198.51.100.2',
                     token='r4cept10n', seconds=600)
        served = []
        with patch.object(portal, 'serve', served.append), patch.object(portal.asyncio, 'run'), patch.object(portal.signal, 'signal'):
            portal.proxy(grant)
            for change in [dict(seconds=601), dict(seconds=0), dict(token='short'), dict(token='R4cept10n'), dict(token='r4cept10n\n'),
                           dict(via='wan1'), dict(wan='wan1; reboot'), dict(listen='::1'), dict(peer='any'), dict(dns='')]:
                with self.assertRaises(ValueError):
                    portal.proxy({**grant, **change})
        self.assertEqual(served, [grant])

if __name__ == '__main__':
    unittest.main()
