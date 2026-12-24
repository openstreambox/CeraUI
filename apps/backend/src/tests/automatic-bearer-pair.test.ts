import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as runner from "../helpers/run.ts";
import * as usbSerial from "../helpers/usb-serial.ts";
import * as mmcli from "../modules/modems/mmcli.ts";
import { parseModemInfo, parseSimInfo } from "../modules/modems/mmcli.ts";
import * as idPaths from "../modules/modems/modem-id-path-source.ts";
import {
	isModemPairAtStableKey,
	type ModemPairReadDeps,
	modemIdOfPairAtStableKey,
	type ReadyModemSim,
} from "../modules/modems/modem-registration.ts";
import {
	type CellularControlTarget,
	resetCellularTarget,
	setCellularInitialEps,
} from "../modules/modems/modems.ts";

function fixture(): { ready: ReadyModemSim; deps: ModemPairReadDeps } {
	const modem = parseModemInfo({
		"modem.generic.model": "Example",
		"modem.generic.state": "registered",
		"modem.generic.ports": ["up0 (net)"],
		"modem.generic.device-identifier": "device-a",
		"modem.generic.equipment-identifier": "000000000000000",
		"modem.generic.signal-quality.value": "50",
	});
	const sim = parseSimInfo({ "sim.properties.iccid": "89000000000000000000" });
	if (!modem.ok || !sim.ok) throw new Error("Invalid fixture");
	const ready = { modemInfo: modem.value, simInfo: sim.value };
	return {
		ready,
		deps: {
			paths: async () =>
				new Map([["up0", "platform-xhci-hcd.0.auto-usb-0:1.4.1:1.4"]]),
			list: async () => [1],
			readSim: async () => ready,
		},
	};
}
const KEY = "platform-xhci-hcd.0.auto-usb-0:1.4.1";
const PAIR = { deviceId: "device-a", simId: "89000000000000000000" };

test("boot recovery resolves physical device+SIM without a hydrated roster", async () => {
	const f = fixture();
	expect(await isModemPairAtStableKey(KEY, PAIR, f.deps)).toBe(true);
	expect(await isModemPairAtStableKey("another-key", PAIR, f.deps)).toBe(false);
	expect(
		await isModemPairAtStableKey(KEY, { ...PAIR, simId: "other-sim" }, f.deps),
	).toBe(false);
});

test("missing, unreadable and ambiguous pair observations fail closed", async () => {
	const f = fixture();
	expect(
		await isModemPairAtStableKey(KEY, PAIR, {
			...f.deps,
			readSim: async () => "unreadable",
		}),
	).toBe(false);
	expect(
		await isModemPairAtStableKey(KEY, PAIR, {
			...f.deps,
			paths: async () => new Map(),
		}),
	).toBe(false);
	expect(
		await isModemPairAtStableKey(KEY, PAIR, {
			...f.deps,
			list: async () => [1, 2],
		}),
	).toBe(false);
	expect(
		await isModemPairAtStableKey(KEY, PAIR, {
			...f.deps,
			list: async () => undefined,
		}),
	).toBe(false);
});

/** Number 0 answers as the modem; ModemManager restarts while 1 is read. */
async function lookUpAcrossARestart(deviceAtNumber0Now: string) {
	const { ready, deps } = fixture();
	let restarted = false;
	return modemIdOfPairAtStableKey(KEY, PAIR, {
		...deps,
		list: async () => [0, 1],
		readSim: async (id) => {
			if (id === 1) {
				restarted = true;
				return undefined;
			}
			if (!restarted) return ready;
			return {
				...ready,
				modemInfo: {
					...ready.modemInfo,
					"modem.generic.device-identifier": deviceAtNumber0Now,
				},
			};
		},
	});
}

test("a number that another modem has after the scan is not told", async () => {
	expect(await lookUpAcrossARestart("device-b")).toBeUndefined();
});

test("a number that is still the modem's after the scan is told", async () => {
	expect(await lookUpAcrossARestart(PAIR.deviceId)).toBe(0);
});

/** Modem A, read while it had number 0, and an equal modem B on the next port. */
const TARGET = {
	id: 0,
	key: KEY,
	...PAIR,
	ifname: "up0",
	ifindex: "7",
	netDevice: "synthetic-net-device",
	usbDevice: "synthetic-usb",
	generation: "epoch-one",
} as CellularControlTarget;
function twoModems() {
	const { ready: a } = fixture();
	const b: ReadyModemSim = {
		modemInfo: {
			...a.modemInfo,
			"modem.generic.device-identifier": "device-b",
			"modem.generic.ports": ["up1 (net)"],
		},
		simInfo: { ...a.simInfo, "sim.properties.iccid": "89000000000000000001" },
	};
	/** Who has which ModemManager number; nothing moves on USB. */
	let numbers: readonly ReadyModemSim[] = [a, b];
	/** ModemManager restarts while this number is read, and lists B first. */
	let restartsAt: number | undefined;
	let refused = false;
	const sent: string[] = [];
	const paths = spyOn(idPaths, "readModemIdPaths").mockResolvedValue(
		new Map([
			["up0", "platform-xhci-hcd.0.auto-usb-0:1.4.1:1.4"],
			["up1", "platform-xhci-hcd.0.auto-usb-0:1.4.2:1.4"],
		]),
	);
	const stubs = [
		paths,
		spyOn(usbSerial, "usbGeneration").mockResolvedValue(TARGET.generation),
		spyOn(fs, "realpath").mockResolvedValue(TARGET.netDevice as never),
		spyOn(fs, "readFile").mockResolvedValue(TARGET.ifindex as never),
		spyOn(mmcli, "mmList").mockImplementation(async () => [...numbers.keys()]),
		spyOn(mmcli, "mmGetModem").mockImplementation(async (id) => {
			if (id === restartsAt) numbers = [b];
			const modem = numbers[id]?.modemInfo;
			const sim = `/org/freedesktop/ModemManager1/SIM/${id}`;
			return modem && { ...modem, "modem.generic.sim": sim };
		}),
		spyOn(mmcli, "mmGetSim").mockImplementation(
			async (id) => numbers[id]?.simInfo,
		),
		spyOn(runner, "run").mockImplementation(async (_binary, args) => {
			sent.push(args.join(" "));
			if (refused) throw new Error("Synthetic refusal");
			return "";
		}),
	];
	return {
		sent,
		becomes: (
			now: "b-first" | "b-first-midway" | "none-yet" | "unreadable",
		) => {
			if (now === "unreadable")
				paths.mockRejectedValue(new Error("Synthetic timeout"));
			else if (now === "b-first-midway") restartsAt = 1;
			else numbers = now === "b-first" ? [b, a] : [];
		},
		refuse: () => {
			refused = true;
		},
		restore: () => {
			for (const stub of stubs) stub.mockRestore();
		},
	};
}

for (const [what, command, argument] of [
	[
		"attach setting",
		(target: CellularControlTarget) =>
			setCellularInitialEps(target, { apn: "fast.example", family: "ipv4" }),
		"--3gpp-set-initial-eps-bearer-settings=apn=fast.example,ip-type=ipv4",
	],
	["reset", resetCellularTarget, "--reset"],
] as const) {
	for (const [when, now] of [
		["a restarted ModemManager gave its number to another modem", "b-first"],
		[
			"ModemManager gives its number away while the other modem is read",
			"b-first-midway",
		],
		["a restarted ModemManager lists no modem yet", "none-yet"],
		["the USB paths cannot be read", "unreadable"],
	] as const) {
		test(`the ${what} is not sent when ${when}`, async () => {
			const box = twoModems();
			try {
				box.becomes(now);
				const answer = await command(TARGET);
				expect(box.sent).toEqual([]);
				// Not `false`: that is a modem's refusal and holds it.
				expect(answer).toBeUndefined();
			} finally {
				box.restore();
			}
		});
	}

	test(`the ${what} is sent under the modem's own number, and a refusal is told`, async () => {
		const box = twoModems();
		try {
			expect(await command(TARGET)).toBe(true);
			box.refuse();
			expect(await command(TARGET)).toBe(false);
			expect(box.sent).toEqual([`-m 0 ${argument}`, `-m 0 ${argument}`]);
		} finally {
			box.restore();
		}
	});
}
