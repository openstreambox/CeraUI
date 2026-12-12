/**
 * A setting stays with the modem: long random histories against a plain model.
 *
 * Three modems without a usable USB serial, three sockets, and port keys that
 * are handed out anew at every boot. Each history plugs, moves and unplugs
 * modems, reboots, reads the modem list, updates a modem's firmware, loses the
 * device key, and sets and clears the setting. After every step the store's answer for every
 * present modem is compared with a model that is written in the owner's terms.
 *
 * TWO MODELS, BECAUSE THERE ARE TWO PROMISES.
 *
 * 1. While this release runs with its device key and every change is made for
 *    a modem ModemManager has listed, the model is one map: what the owner
 *    last set for each modem. Nothing else is needed.
 *
 * 2. With a release that does not know the modem's own key, a boot without the
 *    device key, or a change made before the modem is listed, the port entry
 *    is all there is to go by. The second model adds exactly the rules the
 *    module header of `modem-setting-keys.ts` states for that:
 *      - such a change acts on the port entry, for whatever modem is filed there;
 *      - an entry that is nobody's goes to the first known modem seen on that
 *        port that has no setting of its own;
 *      - "clear" and a later "set" on the same port, with no modem list read by
 *        this release in between, restores what "clear" took;
 *      - when the device has another key, every modem is a stranger again:
 *        what is filed on a port entry is nobody's, and a setting that had no
 *        port entry any more is gone. That holds from the first moment under
 *        the other key, whoever made it (this release after the key file was
 *        lost, a release without these keys, or a replaced file), and whether
 *        or not this release has dropped the earlier key's settings yet.
 *
 * Both stores that use the keys run the same histories through their real
 * functions: the bond opt-out in `config.json` and the data usage policy file.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	getConfig,
	loadConfig,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { modeChoiceKeyId } from "../modules/modems/mode-choice-key.ts";
import {
	mintLinkId,
	type PhysicalDeviceRecord,
} from "../modules/modems/physical-identity.ts";
import {
	carryUsagePolicyToModem,
	dropUsagePolicyPointers,
	dropUsagePolicyPointersAtNothing,
	type ModemUsagePolicy,
	readUsagePolicy,
	refreshUsagePolicies,
	resetUsagePolicyState,
	usagePolicySlotKey,
	writeModemUsagePolicy,
	writeUsagePolicy,
} from "../modules/modems/usage-policy.ts";
import {
	carryBondOptOutToModem,
	dropBondOptOutPointers,
	dropBondOptOutPointersAtNothing,
	isBondOptedOut,
	resetSessionBondOptOutForTest,
	setPersistentBondOptOut,
} from "../modules/network/bond-preference.ts";
import { setBondIdentityResolverForTest } from "../modules/streaming/bond-entry.ts";
import { resetBondFixture } from "./helpers/bond-toggle-fixture.ts";
import {
	deleteDeviceKey,
	dropDeviceKey,
	loseDeviceKey,
	replaceDeviceKey,
	restoreDeviceKey,
	useNewDeviceKey,
} from "./helpers/modem-unit-fixture.ts";

const MODEMS = [0, 1, 2] as const;
const SOCKETS = [0, 1, 2] as const;
/** One more key than sockets, so a boot can also bring a key not seen before. */
const PORT_KEYS = [0, 1, 2, 3] as const;

type Backend = "current" | "without-device-key" | "older";

/** A modem's place and what the box knows about it. */
interface Seat {
	readonly port: number;
	/** The modem's own key, when the box knows the modem by itself right now. */
	readonly known: boolean;
}

/** One store under test, driven through its real functions. */
interface Store<V> {
	readonly values: readonly V[];
	open(): Promise<void>;
	close(): Promise<void>;
	/** A restart: what is on disk is all that is left. */
	reload(): Promise<void>;
	read(modem: number, seat: Seat): V | undefined;
	set(modem: number, seat: Seat, value: V): Promise<void>;
	clear(modem: number, seat: Seat): Promise<void>;
	/** The same two changes as a release without the modem's own key makes them. */
	olderSet(port: number, value: V): Promise<void>;
	olderClear(port: number): Promise<void>;
	/** What this release does when it has read the modem list. */
	modemListRead(seats: ReadonlyArray<readonly [number, Seat]>): Promise<void>;
	/**
	 * What this release does at a start: drop what was filed for a modem by
	 * itself under another device key than the one in use, or all of it where
	 * no key exists and a new one is about to be made.
	 */
	dropOtherKeys(inUse: string | undefined): Promise<void>;
}

/**
 * Which device key the box has; another one gives every modem another key.
 * The key file itself changes with it (`anotherDeviceKey`).
 */
let deviceKeyNumber = 0;
const deviceKey = (modem: number) =>
	mintLinkId(`modem-unit:${deviceKeyNumber}:${String(modem).repeat(64)}`);

// ── The bond opt-out ─────────────────────────────────────────────────────────

function bondStore(): Store<true> {
	const linkId = (port: number) => mintLinkId(`id-path:sequence-port-${port}`);
	const ifname = (port: number) => `wwseq${port}`;
	const seats = new Map<string, PhysicalDeviceRecord>();
	const seat = (modem: number, at: Seat) => {
		const name = ifname(at.port);
		seats.set(name, {
			identityKey: `id-path:sequence-port-${at.port}`,
			anchor: "id-path",
			linkId: linkId(at.port),
			...(at.known ? { deviceLinkId: deviceKey(modem) } : {}),
			ifname: name,
			displayName: "Modem",
		});
		return name;
	};
	let path = "";
	return {
		values: [true],
		async open() {
			resetBondFixture();
			path = join(mkdtempSync(join(tmpdir(), "settings-seq-")), "config.json");
			writeFileSync(path, "{}");
			setConfigFilePath(path);
			await loadConfig();
			setBondIdentityResolverForTest((name) => {
				const record = seats.get(name);
				if (record === undefined) throw new Error("no modem on this port");
				return record;
			});
		},
		async close() {
			resetBondFixture();
			setConfigFilePath("config.json");
			await rm(join(path, ".."), { recursive: true, force: true });
		},
		async reload() {
			resetSessionBondOptOutForTest();
			await loadConfig();
		},
		read: (modem, at) => (isBondOptedOut(seat(modem, at)) ? true : undefined),
		async set(modem, at) {
			setPersistentBondOptOut(seat(modem, at), true);
			// The per-interface memory of a toggle is not what is under test.
			resetSessionBondOptOutForTest();
		},
		async clear(modem, at) {
			setPersistentBondOptOut(seat(modem, at), false);
			resetSessionBondOptOutForTest();
		},
		// The released toggle: one exact key on a copy of the map.
		async olderSet(port) {
			getConfig().bond_opt_out = {
				...getConfig().bond_opt_out,
				[linkId(port)]: true,
			};
			saveConfig();
		},
		async olderClear(port) {
			const next = { ...getConfig().bond_opt_out };
			delete next[linkId(port)];
			getConfig().bond_opt_out =
				Object.keys(next).length === 0 ? undefined : next;
			saveConfig();
		},
		async modemListRead(listed) {
			dropBondOptOutPointersAtNothing();
			for (const [modem, at] of listed) carryBondOptOutToModem(seat(modem, at));
		},
		async dropOtherKeys(inUse) {
			dropBondOptOutPointers(inUse);
		},
	};
}

// ── The data usage policy ────────────────────────────────────────────────────

function usageStore(): Store<ModemUsagePolicy> {
	const stableKey = (port: number) => `platform-sequence.usb-usb-0:${port}`;
	const owner = (modem: number, at: Seat) => ({
		legacyId: String(modem),
		stableKey: stableKey(at.port),
		deviceKey: at.known ? deviceKey(modem) : undefined,
	});
	let dir = "";
	return {
		values: [
			{ cycleDay: 1, thresholdBytes: 1_000 },
			{ cycleDay: 15 },
			{ thresholdBytes: 5_000_000 },
		],
		async open() {
			dir = mkdtempSync(join(tmpdir(), "settings-seq-"));
			process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = join(dir, "policy.json");
			resetUsagePolicyState();
		},
		async close() {
			resetUsagePolicyState();
			delete process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
			await rm(dir, { recursive: true, force: true });
		},
		async reload() {
			resetUsagePolicyState();
			await refreshUsagePolicies();
		},
		read: (modem, at) => readUsagePolicy(owner(modem, at)),
		async set(modem, at, value) {
			const written = await writeModemUsagePolicy(owner(modem, at), {
				cycleDay: value.cycleDay ?? null,
				thresholdBytes: value.thresholdBytes ?? null,
			});
			expect(written.ok).toBe(true);
		},
		async clear(modem, at) {
			const written = await writeModemUsagePolicy(owner(modem, at), {
				cycleDay: null,
				thresholdBytes: null,
			});
			expect(written.ok).toBe(true);
		},
		// The released write: the port slot, and nothing else.
		async olderSet(port, value) {
			await writeUsagePolicy(usagePolicySlotKey("0", stableKey(port)), {
				cycleDay: value.cycleDay ?? null,
				thresholdBytes: value.thresholdBytes ?? null,
			});
		},
		async olderClear(port) {
			await writeUsagePolicy(usagePolicySlotKey("0", stableKey(port)), {
				cycleDay: null,
				thresholdBytes: null,
			});
		},
		async modemListRead(listed) {
			await dropUsagePolicyPointersAtNothing();
			for (const [modem, at] of listed)
				await carryUsagePolicyToModem(owner(modem, at));
		},
		async dropOtherKeys(inUse) {
			expect(await dropUsagePolicyPointers(inUse)).toBeDefined();
		},
	};
}

// ── The models ───────────────────────────────────────────────────────────────

/** Promise 1: what the owner last set for each modem, and nothing else. */
class OwnerModel<V> {
	readonly #set = new Map<number, V>();
	set(modem: number, value: V): void {
		this.#set.set(modem, value);
	}
	clear(modem: number): void {
		this.#set.delete(modem);
	}
	read(modem: number): V | undefined {
		return this.#set.get(modem);
	}
}

/** Promise 2: the owner's settings, plus the rules for a port-only change. */
class PortRulesModel<V> {
	/** A modem's own setting, and the port entry it is filed on (null: none). */
	readonly #own = new Map<number, { value: V; port: number | null }>();
	/** Port entries that are nobody's. */
	readonly #loose = new Map<number, V>();
	/** What a port-only "clear" took, until this release reads the modem list. */
	readonly #taken = new Map<number, Set<number>>();

	#filedOn(port: number): number[] {
		return [...this.#own].flatMap(([modem, own]) =>
			own.port === port ? [modem] : [],
		);
	}

	/** Other modems filed on a port entry that is taken or dropped keep theirs. */
	#release(port: number | null | undefined, except: number): void {
		if (port === null || port === undefined) return;
		for (const modem of this.#filedOn(port)) {
			const own = this.#own.get(modem);
			if (modem !== except && own) this.#own.set(modem, { ...own, port: null });
		}
	}

	#forgetTaken(modem: number): void {
		for (const [port, modems] of this.#taken)
			if (modems.has(modem)) this.#taken.delete(port);
	}

	read(modem: number, seat: Seat): V | undefined {
		if (seat.known)
			return this.#own.get(modem)?.value ?? this.#loose.get(seat.port);
		const [filed] = this.#filedOn(seat.port);
		return (
			this.#loose.get(seat.port) ??
			(filed === undefined ? undefined : this.#own.get(filed)?.value)
		);
	}

	set(modem: number, seat: Seat, value: V): void {
		if (!seat.known) {
			this.portSet(seat.port, value);
			return;
		}
		this.#forgetTaken(modem);
		this.#taken.delete(seat.port);
		this.#release(this.#own.get(modem)?.port, modem);
		this.#release(seat.port, modem);
		this.#loose.delete(seat.port);
		this.#own.set(modem, { value, port: seat.port });
	}

	clear(modem: number, seat: Seat): void {
		if (!seat.known) {
			this.portClear(seat.port);
			return;
		}
		this.#forgetTaken(modem);
		this.#release(this.#own.get(modem)?.port, modem);
		this.#own.delete(modem);
		this.#loose.delete(seat.port);
	}

	portSet(port: number, value: V): void {
		const back = this.#taken.get(port);
		if (back !== undefined) {
			for (const modem of back) this.#own.set(modem, { value, port });
			this.#taken.delete(port);
			return;
		}
		const filed = this.#filedOn(port);
		if (filed.length === 0) this.#loose.set(port, value);
		for (const modem of filed) this.#own.set(modem, { value, port });
	}

	portClear(port: number): void {
		this.#loose.delete(port);
		const filed = this.#filedOn(port);
		if (filed.length === 0) return;
		this.#taken.set(port, new Set(filed));
		for (const modem of filed) this.#own.delete(modem);
	}

	newDeviceKey(): void {
		this.#taken.clear();
		for (const own of this.#own.values())
			if (own.port !== null) this.#loose.set(own.port, own.value);
		this.#own.clear();
	}

	modemListRead(seats: ReadonlyArray<readonly [number, Seat]>): void {
		this.#taken.clear();
		for (const [modem, seat] of seats) {
			const value = this.#loose.get(seat.port);
			if (!seat.known || value === undefined || this.#own.has(modem)) continue;
			this.#own.set(modem, { value, port: seat.port });
			this.#loose.delete(seat.port);
		}
	}
}

// ── The histories ────────────────────────────────────────────────────────────

/** mulberry32: small, seeded, the same on every run. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

interface World {
	backend: Backend;
	/** Socket → the port key it has in this boot. */
	portKey: number[];
	/** Modem → socket, when plugged. */
	socket: Array<number | undefined>;
	/** Modem → ModemManager has listed it in this boot. */
	listed: boolean[];
	firmware: number[];
}

async function runHistory<V>(
	store: Store<V>,
	seed: number,
	steps: number,
	portOnlyChanges: boolean,
): Promise<{ checked: number; compared: number }> {
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T => {
		const item = items[Math.floor(next() * items.length)];
		if (item === undefined) throw new Error("nothing to pick from");
		return item;
	};
	const world: World = {
		backend: "current",
		portKey: [0, 1, 2],
		socket: [0, undefined, undefined],
		listed: [false, false, false],
		firmware: [1, 1, 1],
	};
	const owner = new OwnerModel<V>();
	const rules = new PortRulesModel<V>();
	deviceKeyNumber = 0;
	const log: string[] = [];
	let checked = 0;
	let compared = 0;

	const present = () => MODEMS.filter((m) => world.socket[m] !== undefined);
	const freeSockets = () =>
		SOCKETS.filter((socket) => !world.socket.includes(socket));
	const seatOf = (modem: number): Seat => {
		const socket = world.socket[modem];
		const port = socket === undefined ? undefined : world.portKey[socket];
		if (port === undefined) throw new Error("modem is not plugged");
		return {
			port,
			known: world.backend === "current" && world.listed[modem] === true,
		};
	};
	const seats = () => present().map((m) => [m, seatOf(m)] as const);

	const events: Array<readonly [number, () => Promise<string | undefined>]> = [
		[
			8,
			async () => {
				world.backend = !portOnlyChanges
					? "current"
					: pick([
							"current",
							"current",
							"current",
							"older",
							"older",
							"without-device-key",
						] as const);
				const keys = [...PORT_KEYS];
				world.portKey = SOCKETS.map(() => {
					const [key] = keys.splice(Math.floor(next() * keys.length), 1);
					return key ?? 0;
				});
				world.listed = [false, false, false];
				// A boot without a usable device key cannot read the key file.
				if (world.backend === "without-device-key") loseDeviceKey();
				else restoreDeviceKey();
				await store.reload();
				// Now and then the device has another key at a start.
				let key = "";
				if (portOnlyChanges && next() < 0.15) {
					if (world.backend === "current" && next() < 0.5) {
						// The key file was lost: this release drops everything filed
						// for a modem by itself, and then a new key is made.
						deleteDeviceKey();
						await store.dropOtherKeys(undefined);
						key = ", key lost and made anew";
					} else key = ", another key in the file";
					restoreDeviceKey();
					replaceDeviceKey();
					if (world.backend === "without-device-key") loseDeviceKey();
					deviceKeyNumber += 1;
					rules.newDeviceKey();
				}
				// The start's own step. Not every start gets to it (a store that
				// cannot be written), and what is read must not depend on it.
				if (world.backend === "current" && next() < 0.6) {
					await store.dropOtherKeys(modeChoiceKeyId());
					key += ", other keys' settings dropped";
				}
				return `boot ${world.backend} ports ${world.portKey.join("")}${key}`;
			},
		],
		[
			25,
			async () => {
				if (world.backend === "older") return undefined;
				// One modem in five is not in this read yet: its detail read failed,
				// or it has only just come up.
				for (const modem of present())
					if (next() < 0.8) world.listed[modem] = true;
				// Without the device key this release reads the list and leaves the
				// stored keys alone.
				if (world.backend === "current") {
					await store.modemListRead(seats());
					rules.modemListRead(seats());
				}
				return "list";
			},
		],
		[
			8,
			async () => {
				const absent = MODEMS.filter((m) => world.socket[m] === undefined);
				if (absent.length === 0 || freeSockets().length === 0) return undefined;
				const modem = pick(absent);
				world.socket[modem] = pick(freeSockets());
				world.listed[modem] = false;
				return `plug ${modem} into ${world.socket[modem]}`;
			},
		],
		[
			6,
			async () => {
				if (present().length === 0) return undefined;
				const modem = pick(present());
				world.socket[modem] = undefined;
				world.listed[modem] = false;
				return `unplug ${modem}`;
			},
		],
		[
			8,
			async () => {
				if (present().length === 0 || freeSockets().length === 0)
					return undefined;
				const modem = pick(present());
				world.socket[modem] = pick(freeSockets());
				world.listed[modem] = false;
				return `move ${modem} to ${world.socket[modem]}`;
			},
		],
		[
			4,
			async () => {
				if (present().length === 0) return undefined;
				const modem = pick(present());
				// New firmware: the modem comes back as a new ModemManager object.
				world.firmware[modem] = (world.firmware[modem] ?? 0) + 1;
				world.listed[modem] = false;
				return `firmware ${modem}`;
			},
		],
		[
			41,
			async () => {
				const candidates = portOnlyChanges
					? present()
					: present().filter((m) => world.listed[m]);
				if (candidates.length === 0) return undefined;
				const modem = pick(candidates);
				const seat = seatOf(modem);
				const value = next() < 0.55 ? pick(store.values) : undefined;
				if (world.backend === "older") {
					if (value === undefined) await store.olderClear(seat.port);
					else await store.olderSet(seat.port, value);
				} else if (value === undefined) await store.clear(modem, seat);
				else await store.set(modem, seat, value);
				if (value === undefined) {
					owner.clear(modem);
					rules.clear(modem, seat);
				} else {
					owner.set(modem, value);
					rules.set(modem, seat, value);
				}
				return `${value === undefined ? "clear" : "set"} ${modem} on port ${seat.port}${seat.known ? "" : " (port only)"}`;
			},
		],
	];
	const total = events.reduce((sum, [weight]) => sum + weight, 0);

	for (let step = 0; step < steps; step++) {
		let at = next() * total;
		const event = events.find(([weight]) => {
			at -= weight;
			return at < 0;
		});
		const said = await event?.[1]();
		if (said === undefined) continue;
		log.push(`${step}: ${said}`);
		for (const [modem, seat] of seats()) {
			checked++;
			const told = `seed ${seed}, modem ${modem} on port ${seat.port}${seat.known ? "" : " (not known)"}\n${log.slice(-25).join("\n")}`;
			const answer = store.read(modem, seat);
			expect({ told, answer }).toEqual({
				told,
				answer: rules.read(modem, seat),
			});
			if (portOnlyChanges || !seat.known) continue;
			compared++;
			expect({ told, answer }).toEqual({ told, answer: owner.read(modem) });
		}
	}
	return { checked, compared };
}

const SEEDS = [11, 12, 13, 14, 15, 16];
const STEPS = 400;

describe.each([
	["the bond opt-out", bondStore],
	["the data usage policy", usageStore],
] as const)("a setting stays with the modem: %s", (_name, make) => {
	// biome-ignore lint/suspicious/noExplicitAny: one harness for both value types
	let store: Store<any>;

	beforeEach(async () => {
		useNewDeviceKey();
		store = make();
		await store.open();
	});

	afterEach(async () => {
		await store.close();
		dropDeviceKey();
	});

	test.each(SEEDS)(
		"what the owner last set for a modem is its setting, on every port and in every boot (seed %i)",
		async (seed) => {
			const { compared } = await runHistory(store, seed, STEPS, false);
			// A history that never had a listed modem to ask would prove nothing.
			expect(compared).toBeGreaterThan(STEPS / 2);
		},
		60_000,
	);

	test.each(SEEDS)(
		"with port-only changes mixed in, the stated port rules are all that differs (seed %i)",
		async (seed) => {
			const { checked } = await runHistory(store, seed + 100, STEPS, true);
			expect(checked).toBeGreaterThan(STEPS / 2);
		},
		60_000,
	);
});
