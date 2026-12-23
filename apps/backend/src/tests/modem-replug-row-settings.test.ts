import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import * as runner from "../helpers/run.ts";
import {
	initCellularStack,
	resetCellularStack,
} from "../modules/cellular/cellular-stack.ts";
import {
	getDbusModemCache,
	REASON_MM_RESTARTING,
	REASON_MM_UNAVAILABLE,
} from "../modules/cellular/dbus-modem-cache.ts";
import { foldDbusModemViews } from "../modules/cellular/dbus-view-fold.ts";
import type { Modem, ModemId } from "../modules/modems/mmcli.ts";
import { buildModemsWireMessage } from "../modules/modems/modem-status.ts";
import {
	createUnlistedModemRead,
	UNLISTED_MODEM_READS,
	UNLISTED_MODEM_REREAD_MS,
	type UnlistedModemRead,
} from "../modules/modems/modem-unlisted-read.ts";
import {
	initModemUpdateLoop,
	setModemPresenceDepsForTest,
	stopModemUpdateLoop,
	whenModemUpdatesSettled,
} from "../modules/modems/modem-update-loop.ts";
import {
	refreshModemUsbModes,
	resetModemUsbModes,
	setModemUsbModeReaderForTest,
} from "../modules/modems/modem-usb-mode-source.ts";
import {
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import { setModemsState } from "../modules/modems/state/modems-state-cache.ts";
import { withModemUpdateLock } from "../modules/network/state/device-lock.ts";
import { managedObjectsTree } from "./support/mm-tree-fixture.ts";

/*
  A modem is unplugged and plugged in again. ModemManager gives it a new index
  and announces it on D-Bus, so its row is on the page at once. Its saved APN
  settings and its USB mode are joined to that row by the index, and only a
  read of the modem list fills them in. That read used to be the next 30 s
  status poll and nothing else; no poll runs in this file.
*/

const EPOCH = ":1.42";
const BEFORE: ModemId = 0;
const AFTER: ModemId = 1;
const PHYSDEV =
	"/sys/devices/platform/fc400000.usb/xhci-hcd.0.auto/usb1/1-1/1-1.4";

const views = (...ids: ModemId[]) =>
	foldDbusModemViews(
		managedObjectsTree(
			ids.map((id) => ({
				path: `/org/freedesktop/ModemManager1/Modem/${id}`,
				ifname: "wwan0",
				model: "RM520N-GL",
				manufacturer: "Quectel",
				equipmentId: "000000000012345",
				physdev: PHYSDEV,
			})),
		),
	);

const announce = (...ids: ModemId[]) =>
	getDbusModemCache().applySnapshot(EPOCH, views(...ids));

function savedModem(): Modem {
	return {
		ifname: "wwan0",
		name: "RM520N-GL - 12345",
		sim_network: "Test Carrier",
		model: "RM520N-GL",
		manufacturer: "Quectel",
		iccid: "8900000000000000001",
		network_type: { supported: {}, active: null },
		config: {
			conn: "11111111-2222-3333-4444-555555555555",
			autoconfig: false,
			apn: "internet",
			username: "",
			password: "",
			roaming: true,
			network: "",
		},
	} as unknown as Modem;
}

const row = () => {
	const rows = Object.values(buildModemsWireMessage()).filter(
		(candidate) => candidate.ifname === "wwan0",
	);
	expect(rows).toHaveLength(1);
	return rows[0];
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let listed: ModemId[] = [];
let reads = 0;
let registers: (id: ModemId) => void = () => {};

beforeEach(async () => {
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	getDbusModemCache().reset();
	spyOn(runner, "run").mockResolvedValue("");
	await initCellularStack({
		backend: "dbus",
		createDbusBackend: () => ({
			start: async () => ({ ok: true }),
			stop: async () => undefined,
		}),
	});
	const stableKey = deriveModemStableKey(views(BEFORE)[0]?.idPath);
	setModemUsbModeReaderForTest(
		async () => new Map(stableKey === undefined ? [] : [[stableKey, "qmi"]]),
	);
	reads = 0;
	listed = [];
	registers = (id) => setModem(id, savedModem());
	setModemPresenceDepsForTest({
		listModems: async () => {
			reads += 1;
			return [...listed];
		},
		registerModem: async (id) => registers(id),
		refreshStatus: async () => {},
		refreshIdPaths: async () => refreshModemUsbModes(),
	});
	listed = [BEFORE];
	announce(BEFORE);
	await initModemUpdateLoop({
		monitor: { on() {}, off() {}, start() {}, stop() {} },
		autoDiscover: true,
		autoUnlock: false,
		startPoll: false,
	});
	reads = 0;
});

afterEach(async () => {
	stopModemUpdateLoop();
	await whenModemUpdatesSettled();
	setModemPresenceDepsForTest(null);
	resetModemUsbModes();
	resetCellularStack();
	getDbusModemCache().reset();
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	spyOn(runner, "run").mockRestore();
});

describe("a modem that is plugged in again", () => {
	test("shows its saved settings and USB mode without waiting for the status poll", async () => {
		expect(row()).toMatchObject({
			usb_mode: "qmi",
			config: { apn: "internet", autoconfig: false, roaming: true },
		});

		listed = [];
		announce();
		listed = [AFTER];
		announce(AFTER);
		await pause(20);
		await whenModemUpdatesSettled();

		expect(row()).toMatchObject({
			usb_mode: "qmi",
			config: { apn: "internet", autoconfig: false, roaming: true },
		});
		expect(reads).toBe(1);
	});

	test("a row whose modem is already known asks for no read", async () => {
		announce();
		announce(BEFORE);
		await pause(20);
		await whenModemUpdatesSettled();

		expect(reads).toBe(0);
	});

	test("the read does not take the place of modem work that waits for its turn", async () => {
		const running = Promise.withResolvers<void>();
		const first = withModemUpdateLock(() => running.promise);
		let saved = false;
		const save = withModemUpdateLock(async () => {
			saved = true;
		});

		listed = [AFTER];
		announce(AFTER);
		await pause(20);
		running.resolve();
		await first;
		await save;

		expect(saved).toBe(true);
		expect(reads).toBe(0);
	});
});

describe("the read a row without its modem asks for", () => {
	type Row = { runtimeId: number; availabilityReason?: string };
	let rows: Row[] = [];
	let known: number[] = [];
	let asked = 0;
	let answer: () => void | boolean | Promise<void> = () => {};
	let unlisted: UnlistedModemRead;

	const advance = async (ms: number): Promise<void> => {
		jest.advanceTimersByTime(ms);
		for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
	};

	beforeEach(() => {
		jest.useFakeTimers();
		rows = [{ runtimeId: 7 }];
		known = [];
		asked = 0;
		answer = () => {};
		unlisted = createUnlistedModemRead({
			views: () => rows,
			isListed: (id) => known.includes(id),
			read: async () => {
				asked += 1;
				return (await answer()) !== false;
			},
		});
	});

	afterEach(() => {
		unlisted.stop();
		jest.useRealTimers();
	});

	test("is repeated until the list names the modem", async () => {
		unlisted.check();
		await advance(0);
		expect(asked).toBe(1);

		answer = () => {
			known = [7];
		};
		await advance(UNLISTED_MODEM_REREAD_MS);
		expect(asked).toBe(2);

		await advance(10 * UNLISTED_MODEM_REREAD_MS);
		expect(asked).toBe(2);
	});

	test("stops after a few tries and leaves the modem to the status poll", async () => {
		unlisted.check();
		for (let n = 0; n < 20; n += 1) {
			await advance(UNLISTED_MODEM_REREAD_MS);
			unlisted.check();
		}
		expect(asked).toBe(UNLISTED_MODEM_READS);
	});

	test("does not count a read that was skipped because another one ran", async () => {
		answer = () => false;
		unlisted.check();
		await advance(0);
		for (let n = 0; n < 5; n += 1) await advance(UNLISTED_MODEM_REREAD_MS);
		expect(asked).toBe(6);

		answer = () => {};
		for (let n = 0; n < 20; n += 1) await advance(UNLISTED_MODEM_REREAD_MS);
		expect(asked).toBe(6 + UNLISTED_MODEM_READS);
	});

	test("is asked again for an index that left and came back during a read", async () => {
		unlisted.check();
		await advance(0);
		for (let n = 1; n < UNLISTED_MODEM_READS - 1; n += 1)
			await advance(UNLISTED_MODEM_REREAD_MS);
		const last = Promise.withResolvers<void>();
		answer = () => last.promise;
		await advance(UNLISTED_MODEM_REREAD_MS);
		expect(asked).toBe(UNLISTED_MODEM_READS);

		rows = [];
		unlisted.check();
		rows = [{ runtimeId: 7 }];
		unlisted.check();
		answer = () => {
			known = [7];
		};
		last.resolve();
		await advance(0);
		await advance(0);
		expect(asked).toBe(UNLISTED_MODEM_READS + 1);
	});

	test("is asked again for an index that left and came back", async () => {
		for (let n = 0; n < 5; n += 1) {
			unlisted.check();
			await advance(UNLISTED_MODEM_REREAD_MS);
		}
		rows = [];
		unlisted.check();
		rows = [{ runtimeId: 7 }];
		unlisted.check();
		await advance(0);
		expect(asked).toBe(UNLISTED_MODEM_READS + 1);
	});

	test("comes at once for a second modem that appears during a read", async () => {
		const first = Promise.withResolvers<void>();
		answer = () => first.promise;
		unlisted.check();
		rows = [{ runtimeId: 7 }, { runtimeId: 8 }];
		unlisted.check();
		expect(asked).toBe(1);

		known = [7];
		answer = () => {
			known = [7, 8];
		};
		first.resolve();
		await advance(0);
		await advance(0);
		expect(asked).toBe(2);
	});

	test.each([REASON_MM_RESTARTING, REASON_MM_UNAVAILABLE])(
		"is not asked for a row kept from an earlier ModemManager (%s)",
		async (availabilityReason) => {
			rows = [{ runtimeId: 7, availabilityReason }];
			unlisted.check();
			await advance(0);
			expect(asked).toBe(0);
		},
	);

	test("is not asked after the loop stopped", async () => {
		unlisted.check();
		await advance(0);
		unlisted.stop();
		await advance(10 * UNLISTED_MODEM_REREAD_MS);
		expect(asked).toBe(1);
	});
});
