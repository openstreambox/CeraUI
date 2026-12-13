import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { senderStatsSchema } from "@ceraui/srtla-send/control";
import { logger } from "../helpers/logger.ts";
import { InterfaceReplacedError } from "../modules/network/interface-effect.ts";
import {
	netdevPresence,
	retireNetdev,
} from "../modules/network/netdev-lifetime.ts";
import * as netifAdmission from "../modules/network/netif-admission.ts";
import { getNetworkInterfaces } from "../modules/network/network-interfaces.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import {
	type BindMapWriterDeps,
	isBindMapWriterSettled,
	resetBindMapWriter,
} from "../modules/streaming/bind-map-writer.ts";
import {
	bondRowHeldSince,
	resetBondRowAgesForTest,
	setBondRowClockForTest,
} from "../modules/streaming/bond-row-age.ts";
import {
	noteSenderLinkReport,
	resetSenderLinkReport,
} from "../modules/streaming/sender-link-report.ts";
import {
	captureBond,
	publishSrtlaBond,
	resetPublishedBond,
} from "../modules/streaming/srtla.ts";
import { prepareSrtlaIpAddresses } from "../modules/streaming/streamloop/srtla-ip-preparation.ts";

const radio = { ip: "192.0.2.1", iface: "test-radio0", linkId: "radio" };
const spare = { ip: "192.0.2.2", iface: "test-spare0", linkId: "spare" };
const rows = [radio, spare];
const ips = "/test/ips";
const map = "/test/map";
type List = { generation: number; ips_file_sha256: string };
let now: number;
let spareIndex: number;
let files: Map<string, string>;
let writer: BindMapWriterDeps;
const netif = getNetworkInterfaces();
let restoreIfindex: () => void;
let restoreRefresh: () => void;

function admit({ iface, ip }: (typeof rows)[number]) {
	netif[iface] = { ip, enabled: true, error: 0, tp: 0, txb: 0, rxb: 0 };
}

beforeEach(() => {
	resetBindMapWriter();
	resetPublishedBond();
	resetBondRowAgesForTest();
	resetSenderLinkReport();
	now = 0;
	spareIndex = 100;
	setBondRowClockForTest(() => now);
	for (const row of rows) admit(row);
	const indices = spyOn(netdevPresence, "ifindex").mockImplementation((name) =>
		name === spare.iface ? spareIndex : undefined,
	);
	restoreIfindex = () => indices.mockRestore();
	// A refusal rereads the interfaces; keep the host's out of this fixture but
	// let the reread install the retirement listener as it does on a device.
	const refresh = spyOn(
		netifAdmission,
		"refreshNetifFromOs",
	).mockImplementation(async (ports) => ports.installScanSettlement());
	restoreRefresh = () => refresh.mockRestore();
	files = new Map();
	writer = {
		ipsFile: ips,
		sidecarFile: map,
		deadlineMs: 1_000,
		retryDelaysMs: [60_000],
		writeFile: async (path, contents) => {
			files.set(path, contents);
		},
		renameFile: async (from, to) => {
			const contents = files.get(from);
			if (contents === undefined) throw new Error("Missing staged file");
			files.set(to, contents);
			files.delete(from);
		},
		removeFile: async (path) => {
			files.delete(path);
		},
	};
});

afterEach(() => {
	for (const { iface } of rows) delete netif[iface];
	restoreIfindex();
	restoreRefresh();
	resetBindMapWriter();
	resetPublishedBond();
	resetBondRowAgesForTest();
	resetSenderLinkReport();
});

const readList = (): List => {
	const { generation, ips_file_sha256 } = JSON.parse(files.get(map) ?? "");
	return { generation, ips_file_sha256 };
};

const publish = (entries: readonly BondEntry[], deps = writer) =>
	publishSrtlaBond(entries, deps, {
		current: captureBond(entries, () => entries),
		isStreaming: async () => false,
	});

function push(
	list?: List | null,
	ifindex = spareIndex,
	connected = true,
	birthMap = list?.generation,
) {
	noteSenderLinkReport(
		senderStatsSchema.parse({
			mode: "classic",
			applied_bind_map: list,
			links: [
				{
					conn_id: 1,
					iface: spare.iface,
					ip: spare.ip,
					link_id: spare.linkId,
					connected,
					timed_out: false,
					stall_gated: false,
					window: 1,
					in_flight: 0,
					rtt_ms: 10,
					nak_count: 0,
					bitrate_bytes_per_sec: 0,
					base_score: 1,
					quality_multiplier: 1,
					bind_observation: {
						generation: "1",
						dev: "1",
						inode: "1",
						ifindex: String(ifindex),
						birth_map: birthMap?.toString(),
					},
				},
			],
		}),
	);
}

async function carrierDecision() {
	let written: readonly BondEntry[] = [];
	await prepareSrtlaIpAddresses(
		"receiver.example",
		{
			isLocal: () => false,
			localList: () => [],
			bondedList: () => rows,
			carrierLost: (name) => name === radio.iface,
			carrierDown: (name) => name === radio.iface,
			carrierUp: () => true,
			roamingMoveRule: (entries) => ({
				entries,
				holds: () => true,
				settle: () => {},
			}),
			writeList: async (entries) => {
				written = entries;
				return { ok: false, reason: "unmappable", changed: false };
			},
		},
		"refresh",
		{ carrierRule: true },
	);
	return written.map((entry) => entry.iface);
}

test("the launch list qualifies immediately and an unchanged write keeps its identity", async () => {
	await publish(rows);
	const launchList = readList();
	expect(await publish(rows)).toMatchObject({ ok: true, changed: false });
	expect(readList()).toEqual(launchList);
	push(launchList);
	expect(await carrierDecision()).toEqual([spare.iface]);
	now = 2_501;
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
});

test("the launch race and a missed reload cannot credit the old list for a relisted row", async () => {
	await publish(rows);
	const launchList = readList();
	await publish([radio]);
	await publish(rows);
	const relisted = readList();
	now = 6_000;
	push(launchList);
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	push({ ...relisted, ips_file_sha256: "f".repeat(64) });
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	push(null);
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	push(relisted, spareIndex, false);
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	await publish([{ ...radio, weight: 2 }, spare]);
	push(readList());
	expect(await carrierDecision()).toEqual([spare.iface]);
});

test("an older push still needs 2.5 seconds of row age", async () => {
	await publish(rows);
	now = 2_499;
	push();
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	now = 2_500;
	expect(await carrierDecision()).toEqual([spare.iface]);
});

test("coalesced callers only date the rows the writer actually published", async () => {
	await publish(rows);
	const first = readList();
	const staging = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const held = {
		...writer,
		writeFile: async (path: string, contents: string) => {
			staging.resolve();
			await release.promise;
			await writer.writeFile(path, contents);
		},
	};
	const active = publish(rows, held);
	await staging.promise;
	const omitted = publish([radio]);
	const kept = publish(rows);
	release.resolve();
	expect(await active).toMatchObject({ ok: true, changed: false });
	expect(await omitted).toEqual(await kept);
	expect(readList()).toEqual(first);
	expect(bondRowHeldSince(spare)).toBe(0);
	push(first);
	expect(await carrierDecision()).toEqual([spare.iface]);
});

test("a refusal before rename preserves a spare omitted by the refused caller", async () => {
	await publish(rows);
	const first = readList();
	now = 5_000;
	const denied = Object.assign(() => false, { rows: () => false });
	await expect(
		publishSrtlaBond([radio], writer, { current: denied }),
	).rejects.toBeInstanceOf(InterfaceReplacedError);
	expect(readList()).toEqual(first);
	expect(bondRowHeldSince(spare)).toBe(0);
	expect(await publish(rows)).toMatchObject({ ok: true, changed: false });
	expect(bondRowHeldSince(spare)).toBe(0);
});

test.each([false, true])(
	"same-key replacement needs an applied new map and socket (refusal=%s)",
	async (refused) => {
		await publish(rows);
		const first = readList();
		now = 5_000;
		spareIndex += 1;
		push(first, 100);
		expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
		if (refused) {
			const recaptured = captureBond(rows, () => rows);
			await expect(
				publishSrtlaBond(rows, writer, {
					current: Object.assign(() => false, {
						...recaptured,
						rows: () => false,
					}),
				}),
			).rejects.toBeInstanceOf(InterfaceReplacedError);
			expect(readList()).toEqual(first);
		}
		expect(await publish(rows)).toMatchObject({ ok: true, changed: true });
		const replacement = readList();
		expect(replacement.ips_file_sha256).toBe(first.ips_file_sha256);
		expect(replacement.generation).toBeGreaterThan(first.generation);
		expect(bondRowHeldSince(spare)).toBe(5_000);
		expect(bondRowHeldSince(radio)).toBe(0);
		push(first, 100);
		expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
		push(replacement, 100);
		expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
		push(replacement);
		expect(await carrierDecision()).toEqual([spare.iface]);
		expect(await publish(rows)).toMatchObject({ ok: true, changed: false });
		expect(readList()).toEqual(replacement);
	},
);

test("a caller repair after a late overwrite restarts the stamps", async () => {
	await publish(rows);
	const release = Promise.withResolvers<void>();
	const retried = Promise.withResolvers<void>();
	let holdFirstRename = true;
	const slow = {
		...writer,
		deadlineMs: 20,
		renameFile: async (from: string, to: string) => {
			if (to === ips && holdFirstRename) {
				holdFirstRename = false;
				await release.promise;
				await writer.renameFile(from, to);
			} else {
				await writer.renameFile(from, to);
				if (to === map) retried.resolve();
			}
		},
	};
	now = 1_000;
	expect(await publish([radio], slow)).toMatchObject({ reason: "timed_out" });
	await retried.promise;
	now = 2_000;
	expect(await publish(rows)).toMatchObject({ ok: true });
	const beforeOverwrite = readList();
	expect(bondRowHeldSince(spare)).toBe(2_000);
	now = 3_000;
	const repaired = Promise.withResolvers<Awaited<ReturnType<typeof publish>>>();
	// A caller submits after the writer records the late rename and before
	// the automatic repair takes the empty writer slot.
	const warns = spyOn(logger, "warn").mockImplementation((message) => {
		if (message === "bind-map: an abandoned IP-list rename settled late") {
			repaired.resolve(publish(rows));
		}
		return logger;
	});
	try {
		release.resolve();
		expect(await repaired.promise).toMatchObject({ ok: true });
	} finally {
		warns.mockRestore();
	}
	expect(bondRowHeldSince(spare)).toBe(3_000);
	expect(isBindMapWriterSettled()).toBe(true);
	push(beforeOverwrite);
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	push(readList());
	expect(await carrierDecision()).toEqual([spare.iface]);
});

test.each(["IP list", "sidecar"])(
	"the repair after an overlapping %s overwrite renews row stamps",
	async (file) => {
		await publish(rows);
		const releaseOld = Promise.withResolvers<void>();
		const retried = Promise.withResolvers<void>();
		let delayFirstRename = true;
		const lateTarget = file === "IP list" ? ips : map;
		const obsolete =
			lateTarget === ips ? [radio] : [radio, { ...spare, linkId: "obsolete" }];
		const slow = {
			...writer,
			deadlineMs: 20,
			renameFile: async (from: string, to: string) => {
				if (to === lateTarget && delayFirstRename) {
					delayFirstRename = false;
					await releaseOld.promise;
				}
				await writer.renameFile(from, to);
				if (to === map) retried.resolve();
			},
		};
		expect(await publish(obsolete, slow)).toMatchObject({
			reason: "timed_out",
		});
		await retried.promise;
		now = 2_000;
		expect(await publish(rows)).toMatchObject({ ok: true });
		const beforeOverwrite = readList();
		push(beforeOverwrite);

		const staged = Promise.withResolvers<void>();
		const releaseCurrent = Promise.withResolvers<void>();
		const held = {
			...writer,
			renameFile: async (from: string, to: string) => {
				if (to === map) {
					staged.resolve();
					await releaseCurrent.promise;
				}
				await writer.renameFile(from, to);
			},
		};
		now = 2_500;
		const overlapping = publish(rows, held);
		await staged.promise;
		const repaired =
			Promise.withResolvers<Awaited<ReturnType<typeof publish>>>();
		const warns = spyOn(logger, "warn").mockImplementation((message) => {
			const lateWarning =
				lateTarget === ips
					? "bind-map: an abandoned IP-list rename settled late"
					: "bind-map: an abandoned publication landed late";
			if (message === lateWarning) {
				repaired.resolve(
					publish(rows, {
						...writer,
						prepareEntries: async (entries) => {
							now = 3_000;
							return entries;
						},
					}),
				);
				releaseCurrent.resolve();
			}
			return logger;
		});

		try {
			releaseOld.resolve();
			expect(await overlapping).toMatchObject({ ok: true });
			expect(await repaired.promise).toMatchObject({ ok: true, changed: true });
		} finally {
			warns.mockRestore();
		}
		expect(isBindMapWriterSettled()).toBe(true);
		expect(bondRowHeldSince(spare)).toBe(3_000);
		expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
		push(readList());
		expect(await carrierDecision()).toEqual([spare.iface]);
	},
);

test("a replacement that reuses the ifindex needs a socket admitted under its new map", async () => {
	await publish(rows);
	const first = readList();
	retireNetdev(spare.iface, false, true);
	// Retirement withdraws the old netdev's row once the netif owner listens;
	// the poll then admits the successor under the same name and address.
	admit(spare);
	now = 5_000;
	expect(await publish(rows)).toMatchObject({ ok: true, changed: true });
	const replacement = readList();
	push(replacement, spareIndex, true, first.generation);
	expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
	push(replacement);
	expect(await carrierDecision()).toEqual([spare.iface]);
});

test.each([false, true])(
	"an index reused from an earlier netdev still needs a new socket (omitted=%s)",
	async (omitted) => {
		await publish(rows);
		const first = readList();
		spareIndex = 101;
		expect(await publish(rows)).toMatchObject({ ok: true, changed: true });
		if (omitted) await publish([radio]);
		spareIndex = 100;
		expect(await publish(rows)).toMatchObject({ ok: true, changed: true });
		const replacement = readList();
		// The sender can miss the publication at index 101 and still hold the
		// original socket when it commits the last map.
		push(replacement, spareIndex, true, first.generation);
		expect(await carrierDecision()).toEqual(rows.map((row) => row.iface));
		push(replacement);
		expect(await carrierDecision()).toEqual([spare.iface]);
	},
);
