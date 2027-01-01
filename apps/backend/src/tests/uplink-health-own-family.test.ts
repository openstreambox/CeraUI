/*
  Which address family an interface's internet check runs over, through the
  health runtime's default wiring: only the DNS answers and curl are doubles.
  A carrier without IPv4 leaves the modem's interface with an IPv6 address
  only, and its translator interface carries IPv4 beside it.
*/

import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";

import {
	DEAD_BEARER_HOLD_MS,
	runDeadBearerRecovery,
	setDeadBearerDepsForTest,
} from "../modules/modems/dead-bearer-recovery.ts";
import {
	getModemIds,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	resetClatTranslationStateForTest,
	setClatTranslationsForTest,
} from "../modules/network/clat-translation.ts";
import {
	defaultDeviceBoundProbeDeps,
	PROBE_STATUS_MARKER,
} from "../modules/network/device-bound-probe.ts";
import { setDnsResolverFactoryForTest } from "../modules/network/dns.ts";
import {
	getNetworkInterfaces,
	resetNetifSnapshotForTest,
} from "../modules/network/network-interfaces.ts";
import { UPLINK_HEALTH_CONFIG } from "../modules/network/uplink-health/model.ts";
import { UplinkHealthRuntime } from "../modules/network/uplink-health/runtime.ts";
import {
	getPhoneLinkCounts,
	getUplinkHealthEngine,
	isUplinkClientSteeringEligible,
	setUplinkHealthEngineForTest,
} from "../modules/network/uplink-health/state.ts";
import { setForwardActive } from "../modules/streaming/forward-activity.ts";
import { resetLifecycleInterlock } from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";

const EPOCH = 1_798_000_000_000;
const MODEM_POLL_MS = 30_000;
const DEAD_MODEM = "9b0c1f3e-4f4f-4a51-9a51-3a0d1b7e2c11";

const realProbeDeps = { ...defaultDeviceBoundProbeDeps };
let runtime: UplinkHealthRuntime;
/** Milliseconds since the test began. */
let now = 0;
/** The families each interface was asked over. */
let asked: Record<string, Set<"IPv4" | "IPv6">>;
/** Interfaces that have an address but pass no data. */
let silent: Set<string>;

const address = (addr: { ip?: string; ipv6?: string }) => ({
	...addr,
	enabled: true,
	error: 0,
	tp: 0,
	txb: 0,
	rxb: 0,
});

/** The translator's interface appears beside wwan0, as its lease does. */
function translate(): void {
	getNetworkInterfaces().clat7 = address({ ip: "10.254.0.7" });
	setClatTranslationsForTest(
		new Map([["clat7", { parent: "wwan0", tun: "clat7", ipv4: "10.254.0.7" }]]),
	);
}

async function pass(ms: number): Promise<void> {
	const until = now + ms;
	while (now < until) {
		now += UPLINK_HEALTH_CONFIG.probeRoundCadenceMs;
		setSystemTime(new Date(EPOCH + now));
		await runtime.tick();
	}
}

const stateOf = (iface: string) => getUplinkHealthEngine().get(iface)?.state;

beforeEach(() => {
	now = 0;
	asked = {};
	silent = new Set();
	setSystemTime(new Date(EPOCH));
	resetNetifSnapshotForTest();
	resetClatTranslationStateForTest();
	setUplinkHealthEngineForTest(null);
	setDnsResolverFactoryForTest(() => ({
		cancel() {},
		resolve4: (name, settle) =>
			settle(null, [
				name.startsWith("wellknown") ? "127.1.33.7" : "192.0.2.204",
			]),
		resolve6: (_name, settle) => settle(null, ["2001:db8::204"]),
	}));
	defaultDeviceBoundProbeDeps.shouldUseMocks = () => false;
	defaultDeviceBoundProbeDeps.runProbe = async (argv) => {
		const iface = (argv[argv.indexOf("--interface") + 1] ?? "").slice(3);
		const overIpv6 = new URL(argv.at(-1) ?? "").hostname.includes(":");
		asked[iface] ??= new Set();
		asked[iface].add(overIpv6 ? "IPv6" : "IPv4");
		const own = getNetworkInterfaces()[iface];
		const answers =
			!silent.has(iface) && (overIpv6 ? own?.ipv6 : own?.ip) !== undefined;
		return {
			stdout: `${PROBE_STATUS_MARKER}${answers ? "204" : "000"}`,
			stderr: "",
			exitCode: answers ? 0 : 7,
		};
	};
	runtime = new UplinkHealthRuntime();
});

afterEach(() => {
	runtime.dispose();
	setDeadBearerDepsForTest(null);
	for (const id of getModemIds()) removeModem(id);
	Object.assign(defaultDeviceBoundProbeDeps, realProbeDeps);
	setDnsResolverFactoryForTest(null);
	setUplinkHealthEngineForTest(null);
	resetClatTranslationStateForTest();
	resetNetifSnapshotForTest();
	setSystemTime();
});

test("a translated modem's own interface is checked over IPv6", async () => {
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	translate();
	await pass(60_000);
	expect(asked).toEqual({
		wwan0: new Set(["IPv6"]),
		clat7: new Set(["IPv4"]),
	});
	expect(stateOf("wwan0")).toBe("up");
	expect(stateOf("clat7")).toBe("up");
});

test("a modem that failed its checks before its translation came up recovers with it", async () => {
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	await pass(60_000);
	expect(stateOf("wwan0")).toBe("down");
	translate();
	await pass(60_000);
	expect(stateOf("wwan0")).toBe("up");
});

test("an IPv6-only modem without a translation is asked over IPv4 and is down", async () => {
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	await pass(60_000);
	expect(asked.wwan0).toEqual(new Set(["IPv4"]));
	expect(getUplinkHealthEngine().get("wwan0")).toMatchObject({
		state: "down",
		reason: "probe_failed",
	});
});

test("a translated modem is one ready link, not two", async () => {
	getNetworkInterfaces().eth0 = address({ ip: "192.0.2.20" });
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	translate();
	await pass(60_000);
	expect(getPhoneLinkCounts().ready).toBe(2);
	// The stream runs over the translation, so that is the link that counts.
	silent.add("clat7");
	await pass(60_000);
	expect(getPhoneLinkCounts().ready).toBe(1);
});

test("the page lists a translated modem once, under its own name", async () => {
	getNetworkInterfaces().eth0 = address({ ip: "192.0.2.20" });
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	translate();
	await pass(60_000);
	const listed = () =>
		buildInitialStatus().uplinks.map(({ iface, kind, state }) => [
			iface,
			kind,
			state,
		]);
	expect(listed()).toEqual([
		["eth0", "ethernet", "up"],
		["wwan0", "cellular", "up"],
	]);
	// The stream runs over the translation, so its checks are the modem's state.
	silent.add("clat7");
	await pass(60_000);
	expect(listed()).toContainEqual(["wwan0", "cellular", "down"]);
	expect(stateOf("wwan0")).toBe("up");
});

test("a translated modem's own interface stays out of client routing", async () => {
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	translate();
	await pass(60_000);
	expect(isUplinkClientSteeringEligible("wwan0")).toBe(false);
	expect(isUplinkClientSteeringEligible("clat7")).toBe(true);
});

test("a translation withdrawn for a moment leaves its modem no second ready link", async () => {
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	translate();
	await pass(60_000);
	expect(getPhoneLinkCounts().ready).toBe(1);
	// One failed read is enough for this; both records are still up.
	setClatTranslationsForTest(new Map());
	expect(getPhoneLinkCounts().ready).toBe(0);
	expect(isUplinkClientSteeringEligible("wwan0")).toBe(false);
	// The clients' route goes by the translator's own checks, not by one read.
	expect(isUplinkClientSteeringEligible("clat7")).toBe(true);
	translate();
	expect(getPhoneLinkCounts().ready).toBe(1);
});

test("a modem left with IPv6 alone is no ready link and no client uplink", async () => {
	getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
	translate();
	await pass(60_000);
	setClatTranslationsForTest(new Map());
	delete getNetworkInterfaces().clat7;
	await pass(UPLINK_HEALTH_CONFIG.probeRoundCadenceMs);
	// Its earlier IPv6 checks still hold the record up.
	expect(stateOf("wwan0")).toBe("up");
	expect(getPhoneLinkCounts().ready).toBe(0);
	expect(isUplinkClientSteeringEligible("wwan0")).toBe(false);
});

test("a link with IPv4 stays ready and a client uplink through a missed read", async () => {
	const names = ["eth0", "wlan0", "wwan1"];
	getNetworkInterfaces().eth0 = address({ ip: "192.0.2.20" });
	getNetworkInterfaces().wlan0 = address({
		ip: "192.0.2.21",
		ipv6: "2001:db8:6::3",
	});
	getNetworkInterfaces().wwan1 = address({
		ip: "192.0.2.22",
		ipv6: "2001:db8:7::4",
	});
	await pass(60_000);
	const expectAll = () => {
		expect(getPhoneLinkCounts().ready).toBe(names.length);
		expect(names.filter(isUplinkClientSteeringEligible)).toEqual(names);
	};
	expectAll();
	// A failed address read keeps IPv4 and loses only the IPv6 address.
	getNetworkInterfaces().wlan0 = address({ ip: "192.0.2.21" });
	expectAll();
	// A name that just appeared has no address yet, or is not listed at all.
	getNetworkInterfaces().wwan1 = address({});
	expectAll();
	delete getNetworkInterfaces().wwan1;
	expectAll();
});

const modem = (ifname: string, conn: string): Modem => ({
	ifname,
	name: ifname,
	sim_network: "Test",
	network_type: { supported: {}, active: null },
	status: { connection: "connected", network: "Test", signal: 80 },
	config: {
		conn,
		autoconfig: false,
		apn: "internet",
		username: "",
		password: "",
		roaming: false,
		network: "",
	},
});

for (const live of [false, true])
	test(`a modem that lost its data beside a translated one waits only the short hold (${live ? "streaming" : "idle"})`, async () => {
		resetLifecycleInterlock();
		resetRecoveryBarrier();
		setForwardActive(false);
		getNetworkInterfaces().wwan0 = address({ ipv6: "2001:db8:5::2" });
		getNetworkInterfaces().wwan1 = address({ ip: "192.0.2.3" });
		translate();
		setModem(1, modem("wwan0", "0d8c51d0-62a4-4a0a-8f0f-2f4b1f3d8a10"));
		setModem(2, modem("wwan1", DEAD_MODEM));
		const reconnects: string[] = [];
		// What a box answers is doubled; health and translations are the real ones.
		setDeadBearerDepsForTest({
			now: () => now,
			wallNow: Date.now,
			stableKey: (id) => `port-${id}`,
			streaming: () => live,
			carrying: (iface) => (iface === "wwan1" ? "not_carrying" : "carrying"),
			readAutoconnect: async () => "no",
			automaticReady: async () => true,
			nmState: async () => "100",
			mmState: async () => "connected",
			nmStateReason: async () => "0",
			lastDial: () => undefined,
			noteDial: () => {},
			identity: () => undefined,
			activation: async () => undefined,
			broadcast: () => {},
			resolveDevice: async () => "cdc-wdm0",
			deviceState: async () => ({ state: "30", connection: undefined }),
			sleep: async () => {},
			disconnect: async () => {},
			connect: async (uuid) => {
				reconnects.push(uuid);
				return true;
			},
		});
		await pass(60_000);
		silent.add("wwan1");
		const diedAt = now;
		while (reconnects.length === 0 && now < diedAt + 10 * 60_000) {
			await pass(MODEM_POLL_MS);
			await runDeadBearerRecovery();
		}
		expect(reconnects).toEqual([DEAD_MODEM]);
		// The hold counts from the first poll that sees the failed checks.
		expect(now - diedAt).toBe(MODEM_POLL_MS + DEAD_BEARER_HOLD_MS);
	});
