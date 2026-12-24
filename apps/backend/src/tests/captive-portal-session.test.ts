import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import * as dns from "node:dns";
import * as net from "node:net";
import type { PortalBindingReaders } from "../modules/wifi/captive-portal-session.ts";

// Guard imports as well as test calls: no host command, socket, DNS or D-Bus access.
const forbidden = mock(() => {
	throw new Error("native access forbidden in portal tests");
});
const nativeGuards = [
	spyOn(Bun, "spawn").mockImplementation(forbidden),
	spyOn(Bun, "spawnSync").mockImplementation(forbidden),
	spyOn(Bun, "connect").mockImplementation(forbidden),
	spyOn(Bun, "listen").mockImplementation(forbidden),
	spyOn(Bun, "serve").mockImplementation(forbidden),
	spyOn(net, "connect").mockImplementation(forbidden),
	spyOn(net, "createConnection").mockImplementation(forbidden),
	spyOn(dns, "resolve").mockImplementation(forbidden),
	spyOn(globalThis, "fetch").mockImplementation(forbidden),
];
mock.module("@httptoolkit/dbus-native", () => ({
	default: { systemBus: forbidden, sessionBus: forbidden },
	systemBus: forbidden,
	sessionBus: forbidden,
}));
const { captureWifiPortalBinding } = await import(
	"../modules/wifi/wifi-interfaces.ts"
);
const { addWifiInterface, removeWifiInterface } = await import(
	"../modules/wifi/wifi-connections.ts"
);
const { isolateWifiRegistry, restoreWifiRegistry } = await import(
	"./helpers/wifi-registry.ts"
);
const { portalRadioIdentity } = await import(
	"./helpers/portal-radio-identity.ts"
);
const { wifiRadioIdentity } = await import(
	"../modules/wifi/wifi-radio-identity.ts"
);
const { invalidateWifiRadioRow } = await import(
	"../modules/wifi/wifi-radio-publication.ts"
);
const identity = portalRadioIdentity();
let inherited: ReturnType<typeof isolateWifiRegistry>;
beforeEach(async () => {
	inherited = isolateWifiRegistry();
	await identity.install();
});
afterEach(async () => {
	await identity.uninstall();
	restoreWifiRegistry(inherited);
	expect(forbidden).not.toHaveBeenCalled();
	for (const guard of nativeGuards) expect(guard).not.toHaveBeenCalled();
});
afterAll(() => {
	for (const guard of nativeGuards) guard.mockRestore();
});

const PROFILE = "00000000-0000-4000-8000-000000000001";
// Short: a refusal that waits for a publication must not slow every case.
const WAIT_MS = 100;
function fixture(id = 1) {
	const permanentMac = `02:00:00:00:00:0${id}`;
	const ifname = `wlan${id}`;
	const radio = {
		id,
		ifname,
		conn: PROFILE,
		activeConn: PROFILE,
		activeMode: "infrastructure" as const,
		hw: "Synthetic radio",
		available: new Map(),
		saved: { venue: PROFILE },
		savedAll: {},
	};
	addWifiInterface(permanentMac, radio);
	// The venue row is Verified: its own PHY, a coherent permanent address.
	void identity.prove(radio, {
		ifindex: id + 1,
		phy: id,
		permanent: permanentMac,
	});
	const state = {
		epoch: { busId: "0123456789abcdef0123456789abcdef", nmOwner: ":1.42" },
		activation: {
			ifname,
			profileUuid: PROFILE,
			activationPath: `/org/freedesktop/NetworkManager/ActiveConnection/${id}`,
			stationMac: permanentMac,
			bssid: "02:00:00:00:01:01",
		},
		link: {
			ifname,
			ifindex: id + 1,
			physicalPath: `/sys/devices/synthetic/radio${id}`,
			permanentMac,
			stationMac: permanentMac,
			address: "192.0.2.10",
			gateway: "192.0.2.1",
			dnsServers: ["192.0.2.1"],
			prefixLength: 24,
			routeTable: 100 + id,
			routeMetric: 10,
		},
	};
	const readers: PortalBindingReaders = {
		readEpoch: mock(async () => structuredClone(state.epoch)),
		readActivation: mock(async () => structuredClone(state.activation)),
		readLink: mock(async () => structuredClone(state.link)),
	};
	// The token the phone chose this row by, fixed at its first use.
	let chosen: string | undefined;
	const incarnation = async () => {
		await identity.published();
		chosen ??= identity.token(radio);
		return chosen;
	};
	return {
		state,
		radio,
		readers,
		permanentMac,
		incarnation,
		capture: async (wait = WAIT_MS) =>
			captureWifiPortalBinding(id, await incarnation(), readers, wait),
	};
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((a, b) => {
		resolve = a;
		reject = b;
	});
	return { resolve, reject, promise };
}

describe("authoritative private Wi-Fi binding capture", () => {
	test("keeps duplicate-address/SSID radios distinct using the actual owner registry", async () => {
		const a = fixture(1),
			b = fixture(2);
		const ca = await a.capture(),
			cb = await b.capture();
		expect(ca.ok && cb.ok).toBe(true);
		if (!ca.ok || !cb.ok) throw new Error("fixture capture unavailable");
		expect(ca.binding.link.address).toBe(cb.binding.link.address);
		expect(ca.binding.radio.permanentMac).not.toBe(
			cb.binding.radio.permanentMac,
		);
		expect(ca.binding.link.ifindex).not.toBe(cb.binding.link.ifindex);
	});
	test("has no native/default authoritative reader", async () => {
		const f = fixture();
		expect(await captureWifiPortalBinding(1, await f.incarnation())).toEqual({
			ok: false,
			reason: "identity_unavailable",
		});
	});
	for (const missing of ["busId", "nmOwner"] as const)
		test(`refuses missing authoritative ${missing}`, async () => {
			const f = fixture();
			f.readers.readEpoch = async () => ({
				...f.state.epoch,
				[missing]: undefined,
			});
			expect(await f.capture()).toEqual({
				ok: false,
				reason: "identity_unavailable",
			});
		});
	test("refuses AP, removed, unaddressed and ambiguous cached owners before NM reads", async () => {
		const f = fixture();
		for (const changes of [
			{ activeMode: "ap" },
			{ removed: true },
			{ conn: null },
		]) {
			addWifiInterface(f.permanentMac, {
				...f.radio,
				...changes,
			} as typeof f.radio);
			expect((await f.capture()).ok).toBe(false);
		}
		addWifiInterface(f.permanentMac, f.radio);
		addWifiInterface("02:00:00:00:00:09", { ...f.radio });
		expect((await f.capture()).ok).toBe(false);
		expect(f.readers.readEpoch).not.toHaveBeenCalled();
	});
	test("detects NM restart reusing activation path, profile and IP during capture", async () => {
		const f = fixture();
		let reads = 0;
		f.readers.readEpoch = async () => ({
			...f.state.epoch,
			nmOwner: reads++ === 0 ? ":1.42" : ":1.43",
		});
		expect(await f.capture()).toEqual({ ok: false, reason: "binding_changed" });
	});
	test("revalidates registry around a deferred read and refuses removed/reused id", async () => {
		const f = fixture();
		const pending = deferred<unknown>(),
			started = deferred<void>();
		f.readers.readActivation = async () => {
			started.resolve();
			return pending.promise;
		};
		const capture = f.capture();
		await started.promise;
		removeWifiInterface(f.permanentMac);
		fixture(2);
		pending.resolve(f.state.activation);
		expect((await capture).ok).toBe(false);
	});
	test("detects source drift between awaited reads and copies mutable reader snapshots", async () => {
		const f = fixture();
		let reads = 0;
		f.readers.readLink = async () => {
			if (reads++) f.state.link.address = "192.0.2.20";
			return f.state.link;
		};
		expect(await f.capture()).toEqual({ ok: false, reason: "binding_changed" });
	});
	for (const field of [
		"physicalPath",
		"permanentMac",
		"ifindex",
		"stationMac",
		"address",
		"gateway",
		"dnsServers",
		"routeTable",
		"routeMetric",
		"prefixLength",
	])
		test(`refuses missing ${field}`, async () => {
			const f = fixture();
			f.readers.readLink = async () => ({
				...f.state.link,
				[field]: undefined,
			});
			expect((await f.capture()).ok).toBe(false);
		});
	test("refuses missing activation or BSSID rather than using profile UUID", async () => {
		const f = fixture();
		for (const field of ["activationPath", "bssid"]) {
			f.readers.readActivation = async () => ({
				...f.state.activation,
				[field]: undefined,
			});
			expect((await f.capture()).ok).toBe(false);
		}
	});
});

describe("venue identity is the exact registry row's Verified publication", () => {
	test("binds the row's permanent MAC, incarnation and sampled lifetime", async () => {
		const f = fixture();
		const captured = await f.capture();
		if (!captured.ok) throw new Error("fixture capture unavailable");
		const published = wifiRadioIdentity.state.rows.get("wlan1");
		expect(published?.classification).toBe("verified");
		expect(captured.binding.radio).toEqual({
			deviceId: 1,
			permanentMac: f.permanentMac,
			ifname: "wlan1",
			profileUuid: PROFILE,
			mode: "infrastructure",
			incarnation: await f.incarnation(),
			lifetime: {
				ifindex: 2,
				wiphy: 1,
				phyPath: "/sys/devices/equivalence/phy1",
			},
		});
	});
	test("a stale or missing incarnation refuses before any NM read", async () => {
		const f = fixture();
		await f.incarnation();
		for (const stale of ["stale-incarnation", ""])
			expect(
				await captureWifiPortalBinding(1, stale, f.readers, WAIT_MS),
			).toEqual({ ok: false, reason: "binding_changed" });
		expect(f.readers.readEpoch).not.toHaveBeenCalled();
	});
	test("a lifetime rotation during capture is a change, never a pass", async () => {
		const f = fixture();
		await f.incarnation();
		const pending = deferred<unknown>(),
			started = deferred<void>();
		f.readers.readActivation = async () => {
			started.resolve();
			return pending.promise;
		};
		const capture = f.capture();
		await started.promise;
		// Same name, same MAC, a new kernel lifetime: a new incarnation.
		await identity.change("wlan1", { ifindex: 12 });
		pending.resolve(f.state.activation);
		expect(await capture).toEqual({ ok: false, reason: "binding_changed" });
	});
	test("the kernel ifindex read must be the sampled lifetime's", async () => {
		const f = fixture();
		f.state.link.ifindex = 7;
		expect((await f.capture()).ok).toBe(false);
	});
	test("Limited and Unverified station rows refuse", async () => {
		// Limited: a second ordinary netdev on the same PHY.
		const f = fixture();
		const sibling = { ...f.radio, id: 5, ifname: "wlan5" };
		addWifiInterface("02:00:00:00:00:05", sibling);
		await identity.prove(sibling, {
			ifindex: 6,
			phy: 1,
			permanent: "02:00:00:00:00:05",
		});
		expect(wifiRadioIdentity.state.rows.get("wlan1")?.classification).toBe(
			"limited",
		);
		expect(await f.capture()).toEqual({
			ok: false,
			reason: "identity_unavailable",
		});
		removeWifiInterface("02:00:00:00:00:05");
		// Limited: the permanent address is also another PHY's, and that PHY's
		// port is not proven (twins on proven distinct ports are Verified).
		const g = fixture(2);
		await g.incarnation();
		await identity.change("wlan5", {
			phy: 5,
			permanent: g.permanentMac,
			devicePath: null,
		});
		expect(wifiRadioIdentity.state.rows.get("wlan2")?.classification).toBe(
			"limited",
		);
		expect(
			await captureWifiPortalBinding(
				2,
				identity.token(g.radio),
				g.readers,
				WAIT_MS,
			),
		).toEqual({ ok: false, reason: "identity_unavailable" });
		// Unverified: no coherent lifetime sample.
		await identity.change("wlan5", { permanent: "02:00:00:00:00:05" });
		await identity.change("wlan2", { ifindex: 0 });
		expect(wifiRadioIdentity.state.rows.get("wlan2")?.classification).toBe(
			"unverified",
		);
		expect((await g.capture()).ok).toBe(false);
		for (const readers of [f.readers, g.readers])
			expect(readers.readEpoch).not.toHaveBeenCalled();
	});
	test("a registry key that is not the Verified permanent MAC refuses", async () => {
		const f = fixture();
		const token = await f.incarnation();
		removeWifiInterface(f.permanentMac);
		addWifiInterface("02:00:00:00:00:0a", f.radio);
		expect(
			await captureWifiPortalBinding(1, token, f.readers, WAIT_MS),
		).toEqual({ ok: false, reason: "identity_unavailable" });
		expect(f.readers.readEpoch).not.toHaveBeenCalled();
	});
	test("a re-publication in progress is awaited, then binds the same incarnation", async () => {
		const f = fixture();
		const token = await f.incarnation();
		// Discovery invalidates the row before it re-publishes it.
		invalidateWifiRadioRow(f.radio, Number.MAX_SAFE_INTEGER);
		const capture = f.capture(1000);
		await new Promise((resolve) => setTimeout(resolve, 60));
		await identity.change("wlan1", {});
		const captured = await capture;
		expect(captured.ok).toBe(true);
		if (captured.ok) expect(captured.binding.radio.incarnation).toBe(token);
	});
	test("a publication that does not return is a clean refusal, never a pass", async () => {
		const f = fixture();
		await f.incarnation();
		invalidateWifiRadioRow(f.radio, Number.MAX_SAFE_INTEGER);
		expect(await f.capture()).toEqual({
			ok: false,
			reason: "identity_unavailable",
		});
		expect(f.readers.readEpoch).not.toHaveBeenCalled();
	});
});
