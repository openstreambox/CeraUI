import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DbusTransport,
	type DbusValue,
	type MethodCall,
	type SignalListener,
	variant,
} from "@ceralive/modem-control/transport";
import { WifiMutationTokens } from "../modules/wifi/wifi-mutation-tokens.ts";
import { wifiRecoveryBudget } from "../modules/wifi/wifi-recovery-budget.ts";
import { WifiRecoveryNm } from "../modules/wifi/wifi-recovery-nm.ts";
import { runWifiRecoveryObserver } from "../modules/wifi/wifi-recovery-runtime.ts";
import { WifiRecoveryScanAssist } from "../modules/wifi/wifi-recovery-scan.ts";

const NM = "org.freedesktop.NetworkManager";
const ROOT = "/org/freedesktop/NetworkManager";
const DEVICE = `${NM}.Device`;
const WIRELESS = `${DEVICE}.Wireless`;
const PROPERTIES = "org.freedesktop.DBus.Properties";
const OWNER = ":1.10";
const dict = (entries: Record<string, DbusValue>): DbusValue =>
	Object.entries(entries);

function model(budgetFile?: string, withThird = false) {
	let now = 100_000;
	let backendStarted = 0;
	const backendNow = () => now - backendStarted;
	let connected = false;
	let owner = OWNER;
	let enabled = true;
	let wirelessEnabled = true;
	let hardwareEnabled = true;
	let reads = 0;
	const tokens = new WifiMutationTokens(() => now);
	const requests: { call: MethodCall; at: number }[] = [];
	const listeners = new Map<string, SignalListener>();
	const radio = (id: number) => ({
		id,
		state: 100,
		incarnation: `device-${id}`,
		path: `${ROOT}/Devices/${id}`,
		ifname: `wlan${id}`,
		active: `${ROOT}/ActiveConnection/${id}`,
		profile: `${ROOT}/Settings/${id}`,
		lastScan: -1,
		scanning: false,
		profileEnabled: true,
		profileIfname: "",
		profileSsid: [65],
		seenBssids: [] as string[],
		hasIp: true,
		saved: true,
		reserved: false,
		peer: "",
		autoconnect: true,
	});
	const first = radio(1);
	const second = radio(2);
	const third = radio(3);
	const radios = withThird ? [first, second, third] : [first, second];
	let onRecheck: (() => void) | undefined;
	let onRequest: (() => Promise<void>) | undefined;
	let beforePhyRead: (() => void) | undefined;
	let afterSecondPhyRead: (() => void) | undefined;
	let onBudgetWrite: (() => void) | undefined;
	let phyReads = 0;
	let onFirstActiveRead: (() => void) | undefined;
	let onSettingsRead: { path: string; fn: () => void } | undefined;
	const bus: DbusTransport = {
		async connect() {
			connected = true;
		},
		async disconnect() {
			connected = false;
		},
		isConnected: () => connected,
		async subscribeSignal(spec, listener) {
			listeners.set(`${spec.interface}.${spec.member}`, listener);
			return {
				unsubscribe: async () => {
					listeners.delete(`${spec.interface}.${spec.member}`);
				},
			};
		},
		on() {},
		off() {},
		subscriptionCount: () => listeners.size,
		async callMethod(call) {
			const radio = radios.find((candidate) =>
				[candidate.path, candidate.active, candidate.profile].includes(
					call.path,
				),
			);
			const body = async (): Promise<DbusValue[]> => {
				switch (call.member) {
					case "GetNameOwner":
						reads++;
						return [owner];
					case "GetInterface":
						return [
							`/fi/w1/wpa_supplicant1/Interfaces/${String(call.args?.[0]).at(-1)}`,
						];
					case "Get":
						return [
							variant(
								"b",
								radios.some(
									(item) => call.path.endsWith(`/${item.id}`) && item.scanning,
								),
							),
						];
					case "GetSettings":
						if (!radio?.saved) throw new Error("profile gone");
						if (onSettingsRead?.path === call.path) {
							const { fn } = onSettingsRead;
							onSettingsRead = undefined;
							fn();
						}
						return [
							dict({
								connection: dict({
									type: "802-11-wireless",
									autoconnect: radio.profileEnabled,
									"interface-name": radio.profileIfname,
									timestamp: BigInt(Math.floor(now / 1_000)),
								}),
								"802-11-wireless": dict({
									mode: "infrastructure",
									ssid: radio.profileSsid,
									"seen-bssids": radio.seenBssids,
								}),
							}),
						];
					case "RequestScan":
						requests.push({ call, at: now });
						await onRequest?.();
						return [];
					case "GetAllAccessPoints":
						return [[]];
					case "GetAll":
						break;
					default:
						throw new Error(`Unexpected call ${call.member}`);
				}
				if (call.path === ROOT)
					return [
						dict({
							Devices: radios.map((radio) => radio.path),
							NetworkingEnabled: true,
							WirelessEnabled: wirelessEnabled,
							WirelessHardwareEnabled: hardwareEnabled,
						}),
					];
				if (!radio) throw new Error("Unknown object");
				const up = radio.state === 100;
				switch (call.args?.[0]) {
					case DEVICE:
						onRecheck?.();
						return [
							dict({
								DeviceType: 2,
								Interface: radio.ifname,
								State: radio.state,
								Managed: true,
								Autoconnect: radio.autoconnect,
								ActiveConnection: up ? radio.active : "/",
								AvailableConnections: up && radio.saved ? [radio.profile] : [],
								Ip4Config:
									up && radio.hasIp ? `${ROOT}/IP4Config/${radio.id}` : "/",
								Ip6Config: "/",
							}),
						];
					case WIRELESS:
						return [
							dict({
								Mode: 2,
								ActiveAccessPoint: up ? `${ROOT}/AccessPoint/${radio.id}` : "/",
								LastScan: BigInt(radio.lastScan),
							}),
						];
					case `${NM}.Connection.Active`:
						if (onFirstActiveRead) {
							const edit = onFirstActiveRead;
							onFirstActiveRead = undefined;
							edit();
						}
						return [dict({ Connection: radio.profile })];
					case `${NM}.Settings.Connection`:
						return [dict({ Unsaved: false })];
					default:
						throw new Error("Unknown interface");
				}
			};
			return { signature: "", body: await body() };
		},
	};
	const createNm = (wake?: () => void) =>
		new WifiRecoveryNm(
			{
				open: () => bus,
				now: backendNow,
				bootMs: () => now,
				kernelRadio: (ifname) => {
					const radio = radios.find((item) => item.ifname === ifname);
					return radio && { incarnation: radio.incarnation, ifindex: radio.id };
				},
				reserved: (ifname) =>
					radios.some((item) => item.ifname === ifname && item.reserved),
				phyHasNoSibling: (ifname: string) =>
					radios.some((item) => item.ifname === ifname && item.peer === ""),
				async iwDev() {
					beforePhyRead?.();
					const dump = radios
						.map(
							(radio) =>
								`phy#${radio.id}\n\tInterface ${radio.ifname}\n\t\tifindex ${radio.id}\n\t\ttype managed\n${radio.peer}`,
						)
						.join("\n");
					if (++phyReads === 2) afterSecondPhyRead?.();
					return dump;
				},
			},
			wake,
		);
	let nm = createNm();
	const fileBudget = budgetFile
		? wifiRecoveryBudget(budgetFile, () => now, 0)
		: undefined;
	const budget = fileBudget && {
		...fileBudget,
		write(...args: Parameters<typeof fileBudget.write>) {
			fileBudget.write(...args);
			onBudgetWrite?.();
		},
	};
	const createAssist = () =>
		new WifiRecoveryScanAssist(
			nm,
			backendNow,
			() => enabled,
			() => tokens.snapshot(),
			budget,
		);
	let assist = createAssist();
	const state = (radio: typeof first, next: number, reason: number) => {
		const previous = radio.state;
		radio.state = next;
		if (next === 100) {
			for (const [iface, props] of [
				[
					DEVICE,
					{
						ActiveConnection: radio.active,
						Ip4Config: radio.hasIp ? `${ROOT}/IP4Config/${radio.id}` : "/",
					},
				],
				[WIRELESS, { ActiveAccessPoint: `${ROOT}/AccessPoint/${radio.id}` }],
			] satisfies [string, Record<string, DbusValue>][]) {
				listeners.get(`${PROPERTIES}.PropertiesChanged`)?.({
					path: radio.path,
					interface: PROPERTIES,
					member: "PropertiesChanged",
					sender: owner,
					signature: "sa{sv}as",
					body: [iface, dict(props), []],
				});
			}
		}
		listeners.get(`${DEVICE}.StateChanged`)?.({
			path: radio.path,
			interface: DEVICE,
			member: "StateChanged",
			sender: owner,
			signature: "uuu",
			body: [next, previous, reason],
		});
	};
	const tick = async (ms = 0) => {
		now += ms;
		await assist.observe();
	};
	const settingsSignal = (path: string, member: string) => {
		const iface = `${NM}.Settings.Connection`;
		listeners.get(`${iface}.${member}`)?.({
			path,
			interface: iface,
			member,
			sender: owner,
			signature: "",
			body: [],
		});
	};
	return {
		first,
		second,
		third,
		requests,
		state,
		tokens,
		tick,
		assist,
		startRuntime() {
			let timer: { readonly at: number; readonly tick: () => void } | undefined;
			let opens = 0;
			const stop = runWifiRecoveryObserver({
				enabled: () => enabled,
				now: () => now,
				mutations: () => tokens.snapshot(),
				open: (wake) => {
					opens++;
					nm = createNm(wake);
					return nm;
				},
				schedule(tick, ms) {
					const entry = { tick, at: now + ms };
					timer = entry;
					return () => {
						if (entry === timer) timer = undefined;
					};
				},
			});
			return {
				get pendingTimer() {
					return timer !== undefined;
				},
				get opens() {
					return opens;
				},
				stop,
				async advance(ms = 0) {
					now += ms;
					const scheduled = timer;
					if (scheduled && scheduled.at <= now) {
						timer = undefined;
						scheduled.tick();
					}
					await Bun.sleep(0);
				},
			};
		},
		async restartBackend() {
			assist.stop();
			await nm.stop();
			backendStarted = now;
			nm = createNm();
			assist = createAssist();
		},
		elapse(ms: number) {
			now += ms;
		},
		get reads() {
			return reads;
		},
		disable() {
			enabled = false;
		},
		rfkill() {
			hardwareEnabled = false;
		},
		disableWireless() {
			wirelessEnabled = false;
		},
		restart() {
			owner = ":1.11";
		},
		deferRequest(fn: () => Promise<void>) {
			onRequest = fn;
		},
		profileUpdated(radio: typeof first, member = "Updated") {
			settingsSignal(radio.profile, member);
		},
		settingsSignal,
		get nm() {
			return nm;
		},
		beforeRecheck(fn: () => void) {
			beforePhyRead = () => {
				onRecheck = fn;
			};
		},
		afterFinalPhySnapshot(fn: () => void) {
			afterSecondPhyRead = fn;
		},
		afterBudgetWrite(fn: () => void) {
			onBudgetWrite = () => {
				onBudgetWrite = undefined;
				fn();
			};
		},
		duringFirstActiveRead(fn: () => void) {
			onFirstActiveRead = fn;
		},
		duringSettingsRead(radio: typeof first, fn: () => void) {
			onSettingsRead = { path: radio.profile, fn };
		},
		async loseBoth() {
			await tick();
			state(second, 120, 53);
			state(second, 30, 0);
			await tick(1);
			state(first, 120, 11);
			state(first, 30, 0);
			await tick(1);
		},
		complete(radio: typeof first) {
			radio.lastScan = now;
			radio.scanning = false;
		},
	};
}

type Simulation = ReturnType<typeof model>;

describe("Wi-Fi recovery scan assist", () => {
	test("a scan starting during the final PHY dump blocks dispatch", async () => {
		const sim = model();
		sim.second.reserved = true;
		await sim.loseBoth();
		sim.afterFinalPhySnapshot(() => {
			sim.first.scanning = true;
		});
		await sim.tick(4_999);
		expect(sim.requests).toHaveLength(0);
		sim.first.scanning = false;
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([sim.first.path]);
	});

	test("a slow budget write cannot shrink the dispatch interval", async () => {
		const directory = mkdtempSync(join(tmpdir(), "wifi-recovery-budget-"));
		const file = join(directory, "budget.json");
		try {
			const sim = model(file);
			sim.deferRequest(async () => {
				throw new Error(`${DEVICE}.NotAllowed: test refusal`);
			});
			await sim.loseBoth();
			sim.afterBudgetWrite(() => sim.elapse(2_000));
			await sim.tick(4_999);
			await Bun.sleep(0);
			expect(sim.requests).toHaveLength(1);
			await sim.tick(29_999);
			expect(sim.requests).toHaveLength(1);
			const firstDispatch = sim.requests[0]?.at;
			await sim.tick(1);
			expect(firstDispatch).toBeDefined();
			expect(sim.requests.map(({ at }) => at)).toEqual([
				firstDispatch,
				Number(firstDispatch) + 30_000,
			]);
		} finally {
			if (existsSync(file)) unlinkSync(file);
			rmdirSync(directory);
		}
	});

	test("an AP sibling added after the final PHY sample still blocks dispatch", async () => {
		const sim = model();
		sim.second.reserved = true;
		await sim.loseBoth();
		sim.afterFinalPhySnapshot(() => {
			sim.first.peer = "\tInterface ap1\n\t\tifindex 30\n\t\ttype AP\n";
		});
		await sim.tick(4_999);
		expect(sim.requests).toHaveLength(0);
		sim.first.peer = "";
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([sim.first.path]);
	});

	test("a profile edit during the first activation read invalidates that proof", async () => {
		const sim = model();
		sim.second.saved = false;
		sim.duringFirstActiveRead(() => {
			sim.first.profileSsid = [66];
			sim.profileUpdated(sim.first);
		});
		await sim.loseBoth();
		await sim.tick(4_999);
		expect(sim.requests).toHaveLength(0);
		sim.first.active = `${ROOT}/ActiveConnection/3`;
		sim.state(sim.first, 100, 0);
		await sim.tick();
		sim.state(sim.first, 30, 53);
		await sim.tick(5_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([sim.first.path]);
	});

	test("an activation with no usable IP config cannot extend the outage cap", async () => {
		const sim = model();
		await sim.loseBoth();
		sim.elapse(599_998);
		sim.first.hasIp = false;
		sim.state(sim.first, 100, 0);
		sim.state(sim.first, 30, 53);
		await sim.tick(5_000);
		expect(sim.requests).toHaveLength(0);
		expect(sim.assist.observationDelay()).toBeUndefined();
	});

	test("a restored reservation expires after the cooldown when its radio is idle", async () => {
		const directory = mkdtempSync(join(tmpdir(), "wifi-recovery-abandoned-"));
		const file = join(directory, "budget.json");
		try {
			const sim = model(file);
			wifiRecoveryBudget(file).write(130_000, {
				owner: OWNER,
				path: sim.first.path,
				incarnation: sim.first.incarnation,
				lastScan: sim.first.lastScan,
			});
			await sim.loseBoth();
			await sim.tick(29_998 - 1);
			expect(sim.requests).toHaveLength(0);
			sim.first.scanning = true;
			await sim.tick(1);
			expect(sim.requests).toHaveLength(0);
			sim.first.scanning = false;
			await sim.tick(90_000);
			expect(sim.requests).toHaveLength(1);
		} finally {
			if (existsSync(file)) unlinkSync(file);
			rmdirSync(directory);
		}
	});

	test("a restart before recording the dispatch time waits a full interval", async () => {
		const directory = mkdtempSync(join(tmpdir(), "wifi-recovery-unrecorded-"));
		const file = join(directory, "budget.json");
		try {
			const sim = model(file);
			wifiRecoveryBudget(file).write(0, {
				owner: OWNER,
				path: sim.first.path,
				incarnation: sim.first.incarnation,
				lastScan: sim.first.lastScan,
				awaitingDispatchTime: true,
			});
			await sim.loseBoth();
			await sim.tick(29_998 - 1);
			expect(sim.requests).toHaveLength(0);
			await sim.tick(1);
			expect(sim.requests).toHaveLength(1);
		} finally {
			if (existsSync(file)) unlinkSync(file);
			rmdirSync(directory);
		}
	});

	test("a station becoming unavailable during final admission is skipped", async () => {
		const sim = model();
		sim.second.reserved = true;
		await sim.loseBoth();
		sim.afterFinalPhySnapshot(() => sim.state(sim.first, 20, 35));
		await sim.tick(4_999);
		expect(sim.requests).toHaveLength(0);
		sim.state(sim.first, 30, 0);
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([sim.first.path]);
	});

	test("a kernel-only AP sibling appearing during the final read blocks dispatch", async () => {
		const sim = model();
		await sim.loseBoth();
		sim.second.reserved = true;
		sim.beforeRecheck(() => {
			sim.first.peer = "\tInterface ap1\n\t\tifindex 30\n\t\ttype AP\n";
		});
		await sim.tick(4_999);
		expect(sim.requests).toHaveLength(0);
	});

	test.each(["outstanding scan", "refused scan"])(
		"backend restart preserves the box-wide budget (%s)",
		async (previous) => {
			const directory = mkdtempSync(join(tmpdir(), "wifi-recovery-budget-"));
			const file = join(directory, "budget.json");
			try {
				const sim = model(file);
				const outstanding = previous === "outstanding scan";
				if (!outstanding)
					sim.deferRequest(async () => {
						throw new Error(`${DEVICE}.NotAllowed: test refusal`);
					});
				await sim.loseBoth();
				await sim.tick(4_999);
				expect(sim.requests).toHaveLength(1);
				await Bun.sleep(0);
				sim.first.scanning = outstanding;
				await sim.restartBackend();
				sim.deferRequest(async () => undefined);
				sim.state(sim.second, 100, 0);
				await sim.tick(1_000);
				sim.state(sim.second, 30, 53);
				await sim.tick(5_000);
				expect(sim.requests).toHaveLength(1);
				await sim.tick(25_000);
				if (!outstanding) {
					expect(sim.requests).toHaveLength(2);
					return;
				}
				expect(sim.requests).toHaveLength(1);
				sim.complete(sim.first);
				await sim.tick();
				expect(sim.requests).toHaveLength(2);
			} finally {
				if (existsSync(file)) unlinkSync(file);
				rmdirSync(directory);
			}
		},
	);

	test("a return and new loss between observations restarts the five-second wait", async () => {
		const sim = model();
		await sim.loseBoth();
		await sim.tick(4_000);
		sim.state(sim.first, 100, 0);
		sim.elapse(100);
		sim.state(sim.first, 30, 53);
		await sim.tick(899);
		expect(sim.requests).toHaveLength(0);
		await sim.tick(4_100);
		expect(sim.requests).toHaveLength(0);
		await sim.tick(1);
		expect(sim.requests).toHaveLength(1);
	});

	test("repeated reads of the same active connection do not re-prove an edited profile", async () => {
		const sim = model();
		sim.second.saved = false;
		await sim.tick();
		sim.first.profileIfname = "wlan99";
		sim.profileUpdated(sim.first);
		await sim.tick(1_000);
		await sim.tick(1_000);
		await sim.loseBoth();
		await sim.tick(4_999);
		expect(sim.requests).toHaveLength(0);
		sim.first.profileIfname = sim.first.ifname;
		sim.profileUpdated(sim.first);
		sim.first.active = `${ROOT}/ActiveConnection/3`;
		sim.state(sim.first, 100, 0);
		await sim.tick();
		sim.state(sim.first, 30, 53);
		await sim.tick(5_000);
		expect(sim.requests).toHaveLength(1);
	});

	test.each(["return", "expiry"])(
		"runtime stops its outage timer at %s",
		async (end) => {
			const sim = model();
			const runtime = sim.startRuntime();
			try {
				await runtime.advance();
				expect(runtime.pendingTimer).toBe(false);
				sim.state(sim.first, 30, 53);
				sim.state(sim.second, 30, 53);
				await runtime.advance(1_000);
				expect(runtime.pendingTimer).toBe(true);
				if (end === "return") {
					sim.state(sim.first, 100, 0);
					sim.state(sim.second, 100, 0);
				}
				await runtime.advance(end === "return" ? 1_000 : 600_000);
				expect(runtime.pendingTimer).toBe(false);
				const reads = sim.reads;
				await runtime.advance(60_000);
				expect(sim.reads).toBe(reads);
				sim.state(sim.first, 100, 0);
				await runtime.advance();
				sim.state(sim.first, 30, 53);
				if (end === "return") sim.state(sim.second, 30, 53);
				await runtime.advance();
				expect(runtime.pendingTimer).toBe(true);
			} finally {
				runtime.stop?.();
			}
		},
	);

	test("runtime default-off opens no transport and schedules no timer", async () => {
		const sim = model();
		sim.disable();
		const runtime = sim.startRuntime();
		await runtime.advance();
		expect(runtime.opens).toBe(0);
		expect(runtime.pendingTimer).toBe(false);
	});

	test("starts after five seconds, prefers the last uplink and spaces scans across devices", async () => {
		const sim = model();
		await sim.loseBoth();
		await sim.tick(4_998);
		expect(sim.requests).toHaveLength(0);
		await sim.tick(1);
		expect(
			sim.requests.map(({ call }) => [
				call.path,
				call.destination,
				call.signature,
				call.args,
			]),
		).toEqual([[sim.first.path, OWNER, "a{sv}", [[]]]]);
		sim.complete(sim.first);
		await sim.tick(29_999);
		expect(sim.requests).toHaveLength(1);
		await sim.tick(1);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.second.path,
		]);
	});

	test("Updated signals that leave the saved settings unchanged keep the proof and the episode", async () => {
		const sim = model();
		await sim.tick();
		// Secrets reads and NetworkManager's need-auth step emit Updated without an edit.
		sim.profileUpdated(sim.first);
		sim.profileUpdated(sim.second);
		sim.first.seenBssids = ["02:00:00:00:00:02"];
		await sim.tick(1_000);
		sim.profileUpdated(sim.first);
		await sim.loseBoth();
		sim.profileUpdated(sim.first);
		sim.profileUpdated(sim.second);
		await sim.tick(2_000);
		sim.profileUpdated(sim.second);
		await sim.tick(2_998);
		expect(sim.requests).toHaveLength(0);
		await sim.tick(1);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([sim.first.path]);
		sim.complete(sim.first);
		sim.profileUpdated(sim.first);
		await sim.tick(29_999);
		expect(sim.requests).toHaveLength(1);
		await sim.tick(1);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.second.path,
		]);
	});

	test("a radio still down after the other returns keeps its scans until it returns", async () => {
		const sim = model();
		await sim.loseBoth();
		await sim.tick(4_999);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([sim.first.path]);
		sim.complete(sim.first);
		sim.state(sim.first, 100, 0);
		await sim.tick(1_000);
		await sim.tick(28_999);
		expect(sim.requests).toHaveLength(1);
		await sim.tick(1);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.second.path,
		]);
		sim.complete(sim.second);
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.second.path,
			sim.second.path,
		]);
		sim.complete(sim.second);
		sim.state(sim.second, 100, 0);
		await sim.tick(30_000);
		await sim.tick(60_000);
		expect(sim.requests).toHaveLength(3);
	});

	test("a radio still down after the other returns is not scanned past the ten-minute cap", async () => {
		const sim = model();
		sim.deferRequest(async () => {
			throw new Error(`${DEVICE}.NotAllowed: test refusal`);
		});
		await sim.loseBoth();
		await sim.tick(4_999);
		sim.state(sim.first, 100, 0);
		for (let elapsed = 0; elapsed < 660_000; elapsed += 1_000)
			await sim.tick(1_000);
		expect(sim.requests.at(-1)?.at).toBeLessThan(100_001 + 600_000);
		expect(
			sim.requests.slice(1).every(({ call }) => call.path === sim.second.path),
		).toBe(true);
		const count = sim.requests.length;
		expect(count).toBe(20);
		await sim.tick(60_000);
		expect(sim.requests).toHaveLength(count);
	});

	test("an edit to a newly active profile during another profile's Updated check retires the new proof", async () => {
		const sim = model();
		await sim.tick();
		sim.state(sim.second, 30, 53);
		await sim.tick(1_000);
		sim.second.active = `${ROOT}/ActiveConnection/4`;
		sim.state(sim.second, 100, 0);
		// A secrets read on the first profile, then an edit to the second one
		// while the first profile's settings are compared.
		sim.profileUpdated(sim.first);
		sim.duringSettingsRead(sim.first, () => {
			sim.second.profileSsid = [66];
			sim.profileUpdated(sim.second);
		});
		await sim.tick(1_000);
		await sim.loseBoth();
		await sim.tick(4_999);
		sim.complete(sim.first);
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.first.path,
		]);
	});

	test("the loss of the returned radio after a partial episode expires starts a new episode", async () => {
		const sim = model();
		await sim.loseBoth();
		await sim.tick(4_999);
		sim.complete(sim.first);
		sim.state(sim.first, 100, 0);
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.second.path,
		]);
		sim.complete(sim.second);
		// The first observation past the original limit ends the episode.
		await sim.tick(600_000);
		sim.state(sim.first, 120, 11);
		sim.state(sim.first, 30, 0);
		await sim.tick(1);
		await sim.tick(4_998);
		expect(sim.requests).toHaveLength(2);
		await sim.tick(1);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			sim.first.path,
			sim.second.path,
			sim.first.path,
		]);
	});

	test("a radio that returned is not scanned again until the last link is lost", async () => {
		const sim = model(undefined, true);
		const { first, second, third } = sim;
		const lose = async (radio: typeof first) => {
			sim.state(radio, 120, 11);
			sim.state(radio, 30, 0);
			await sim.tick(1);
		};
		await sim.tick();
		await lose(first);
		await lose(second);
		await lose(third);
		await sim.tick(4_999);
		sim.complete(third);
		sim.state(first, 100, 0);
		sim.state(second, 100, 0);
		await sim.tick(1_000);
		// The first radio drops again while the second one is still up.
		await lose(first);
		await sim.tick(28_999);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			third.path,
			third.path,
		]);
		sim.complete(third);
		await lose(second);
		await sim.tick(30_000);
		expect(sim.requests.map(({ call }) => call.path)).toEqual([
			third.path,
			third.path,
			second.path,
		]);
	});

	test("profile signals are kept only while a read is in progress", async () => {
		const sim = model();
		await sim.tick();
		const edits = (sim.nm as unknown as { profileEdits: ReadonlySet<string> })
			.profileEdits;
		for (let id = 100; id < 1_100; id++)
			sim.settingsSignal(`${ROOT}/Settings/${id}`, "Removed");
		expect(edits.size).toBe(0);
		sim.state(sim.first, 30, 53);
		await sim.tick(1_000);
		sim.first.active = `${ROOT}/ActiveConnection/3`;
		sim.state(sim.first, 100, 0);
		let during = 0;
		sim.duringFirstActiveRead(() => {
			sim.settingsSignal(`${ROOT}/Settings/99`, "Removed");
			during = edits.size;
		});
		await sim.tick(1_000);
		expect(during).toBe(1);
		expect(edits.size).toBe(0);
	});

	test("boot with disconnected radios cannot arm an episode", async () => {
		const sim = model();
		sim.state(sim.first, 30, 53);
		sim.state(sim.second, 30, 53);
		await sim.tick();
		await sim.tick(30_000);
		expect(sim.requests).toEqual([]);
	});

	test("active or activating stations, reserved phys, hotspot legs and P2P groups receive no requests", async () => {
		const sim = model();
		await sim.tick();
		sim.state(sim.first, 30, 53);
		await sim.tick(6_000);
		expect(sim.requests).toEqual([]);
		sim.state(sim.second, 30, 53);
		await sim.tick();
		sim.state(sim.first, 70, 0);
		await sim.tick(6_000);
		expect(sim.requests).toEqual([]);
		sim.state(sim.first, 30, 0);
		sim.first.reserved = true;
		sim.second.peer = "\tInterface ap1\n\t\tifindex 30\n\t\ttype AP\n";
		await sim.tick();
		sim.first.peer = "\tInterface p2p1\n\t\tifindex 31\n\t\ttype P2P-client\n";
		sim.first.reserved = false;
		await sim.tick(30_000);
		expect(sim.requests).toEqual([]);
	});

	const cancellations: [string, (sim: Simulation) => void][] = [
		[
			"manual disconnect during the final state read",
			(sim) => sim.beforeRecheck(() => sim.tokens.note("wifi-disconnect")()),
		],
		["manual forget", (sim) => sim.tokens.note("wifi-forget")()],
		["external disconnect", (sim) => sim.state(sim.first, 30, 39)],
		[
			"forgotten profile",
			(sim) => {
				sim.first.saved = sim.second.saved = false;
			},
		],
		[
			"disabled profile autoconnect",
			(sim) => {
				sim.first.profileEnabled = sim.second.profileEnabled = false;
			},
		],
		[
			"profile policy changes during the final state read",
			(sim) =>
				sim.beforeRecheck(() => {
					sim.first.profileEnabled = sim.second.profileEnabled = false;
					sim.profileUpdated(sim.first);
				}),
		],
		[
			"natural activation during the final state read",
			(sim) => sim.beforeRecheck(() => sim.state(sim.first, 50, 0)),
		],
		[
			"disabled device autoconnect",
			(sim) => {
				sim.first.autoconnect = sim.second.autoconnect = false;
			},
		],
		["feature disabled", (sim) => sim.disable()],
		["Wi-Fi disabled", (sim) => sim.disableWireless()],
		["rfkill", (sim) => sim.rfkill()],
		[
			"device identity replacement",
			(sim) => {
				sim.first.incarnation = "replacement";
			},
		],
		["NetworkManager replacement", (sim) => sim.restart()],
		[
			"Wi-Fi returned",
			(sim) => {
				sim.state(sim.first, 100, 0);
				sim.state(sim.second, 100, 0);
			},
		],
		[
			"profile edit reported by Updated",
			(sim) => {
				sim.first.profileSsid = sim.second.profileSsid = [66];
				sim.profileUpdated(sim.first);
				sim.profileUpdated(sim.second);
			},
		],
		[
			"removed profile",
			(sim) => {
				sim.first.saved = sim.second.saved = false;
				sim.profileUpdated(sim.first, "Removed");
				sim.profileUpdated(sim.second, "Removed");
			},
		],
	];
	for (const [name, cancel] of cancellations) {
		test(`${name} prevents scan dispatch`, async () => {
			const sim = model();
			await sim.loseBoth();
			cancel(sim);
			await sim.tick(5_000);
			await sim.tick(60_000);
			expect(sim.requests).toEqual([]);
		});
	}

	test("feature off causes no requests and takes no NetworkManager observations", async () => {
		const sim = model();
		sim.disable();
		await sim.loseBoth();
		await sim.tick(100_000);
		expect(sim.reads).toBe(0);
		expect(sim.requests).toEqual([]);
	});

	test("a natural or recent scan prevents another request on that slot", async () => {
		const sim = model();
		await sim.loseBoth();
		sim.first.scanning = true;
		await sim.tick(4_998);
		sim.complete(sim.second);
		await sim.tick(1);
		expect(sim.requests).toEqual([]);
	});

	test("a refusal spends the box-wide slot and the episode is capped at ten minutes", async () => {
		const sim = model();
		sim.deferRequest(async () => {
			throw new Error(`${DEVICE}.NotAllowed: test refusal`);
		});
		await sim.loseBoth();
		await sim.tick(4_999);
		await sim.tick(29_999);
		expect(sim.requests).toHaveLength(1);
		await sim.tick(1);
		expect(sim.requests).toHaveLength(2);
		await sim.tick(565_000);
		await sim.tick(30_000);
		expect(sim.requests).toHaveLength(2);
	});

	test("holds the request until the reply and LastScan completion, including across cancellation", async () => {
		const sim = model();
		const pending = Promise.withResolvers<void>();
		sim.deferRequest(() => pending.promise);
		await sim.loseBoth();
		await sim.tick(5_000);
		expect(sim.requests).toHaveLength(1);
		await sim.tick(30_000);
		expect(sim.requests).toHaveLength(1);
		const manual = sim.tokens.note("wifi-disconnect");
		await sim.tick();
		pending.reject(new Error("request timed out"));
		manual();
		sim.state(sim.first, 100, 0);
		await sim.tick();
		sim.state(sim.first, 30, 53);
		await sim.tick(30_000);
		expect(sim.requests).toHaveLength(1);
		sim.second.reserved = true;
		sim.complete(sim.first);
		sim.deferRequest(async () => undefined);
		await sim.tick();
		expect(sim.requests).toHaveLength(1); // Recent scan defers this slot.
		await sim.tick(30_000);
		expect(sim.requests).toHaveLength(2);
	});
});
