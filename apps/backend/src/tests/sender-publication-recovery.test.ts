/**
 * Recovery after a bind-map publication times out or fails, and the reload a
 * launch is owed.
 *
 * - a republication that times out again, or a write that fails, is retried on
 *   a capped backoff until the newest snapshot is on disk or a newer
 *   submission supersedes it; the stale state is visible while it lasts;
 * - storage that hangs for good holds at most two abandoned attempts' file
 *   operations, and every caller still gets an answer within its deadline;
 * - a writer repair after uncertain disk state always reports `changed`, and
 *   reloads refuse while the IP list on disk is uncertain (a timeout, a failed
 *   sync after the rename); a refused reload is owed to the next landed list,
 *   and every landed repair is announced, changed or not;
 * - a timed-out publication never registers rows that were not written;
 * - a reload delivery that never settles cannot wedge later reloads;
 * - a publication that lands after the launch read its bond, but before the
 *   launch is committed as streaming, is reloaded once it commits.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import { createHash } from "node:crypto";
import { logger } from "../helpers/logger.ts";
import { InterfaceReplacedError } from "../modules/network/interface-effect.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import {
	defaultBindMapSpawnDeps,
	resolveBindMapArgs,
} from "../modules/streaming/bind-map-spawn.ts";
import {
	BIND_MAP_RETRY_DELAYS_MS,
	type BindMapPublication,
	type BindMapWriterDeps,
	getBindMapPublicationHealth,
	isBindMapIpListUncertain,
	oweBindMapReload,
	publishBondMapping,
	resetBindMapWriter,
} from "../modules/streaming/bind-map-writer.ts";
import {
	bondRowHeldSince,
	noteBondRowsWritten,
	resetBondRowAgesForTest,
	setBondRowClockForTest,
} from "../modules/streaming/bond-row-age.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	noteSenderLaunchBond,
	publishSrtlaBond,
	reloadOwedAtLaunchCommit,
	resetPublishedBond,
	resetSrtlaReloadForTest,
	restartSrtla,
} from "../modules/streaming/srtla.ts";
import * as processRunner from "../modules/streaming/streamloop/process-runner.ts";

const IPS = "/tmp/recovery-ips";
const MAP = "/tmp/recovery-map";

interface SidecarDocument {
	readonly generation: number;
	readonly ips_file_sha256: string;
	readonly links: readonly { readonly iface: string }[];
}

/** An in-memory filesystem that records every effect in order. */
function memoryFs(deadlineMs = 20) {
	const files = new Map<string, string>();
	const documents: SidecarDocument[] = [];
	const deps = {
		ipsFile: IPS,
		sidecarFile: MAP,
		deadlineMs,
		writeFile: async (path: string, bytes: string) => {
			files.set(path, bytes);
			if (path.startsWith(MAP)) documents.push(JSON.parse(bytes));
		},
		renameFile: async (from: string, to: string) => {
			const bytes = files.get(from);
			if (bytes === undefined) throw new Error(`ENOENT ${from}`);
			files.delete(from);
			files.set(to, bytes);
		},
		removeFile: async (path: string) => {
			files.delete(path);
		},
	} satisfies BindMapWriterDeps;
	const sidecar = (): SidecarDocument => JSON.parse(files.get(MAP) ?? "null");
	return { files, documents, deps, sidecar };
}

const link = (iface: string, ip = "192.0.2.1"): BondEntry[] => [
	{ ip, iface, linkId: "lnk_example" },
];

const sha256 = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");

function expectOneDocumentPerGeneration(documents: readonly SidecarDocument[]) {
	const byGeneration = new Map<number, string>();
	for (const document of documents) {
		const body = JSON.stringify([document.links, document.ips_file_sha256]);
		const seen = byGeneration.get(document.generation);
		if (seen !== undefined) expect(body).toBe(seen);
		byGeneration.set(document.generation, body);
	}
}

/** Wait for a condition the writer reaches on its own timers, with a bound. */
async function eventually(condition: () => boolean, withinMs = 2_000) {
	const until = performance.now() + withinMs;
	while (!condition()) {
		if (performance.now() > until) throw new Error("condition not reached");
		await Bun.sleep(5);
	}
}

// The rows here are synthetic: no netdev holds them, so none can be replaced.
const syntheticBond = Object.assign(() => true, { rows: () => true });
const notStreaming = {
	isStreaming: async () => false,
	retryDelayMs: 0,
	current: syntheticBond,
};

let errors: Mock<(...args: unknown[]) => unknown>;
let infos: Mock<(...args: unknown[]) => unknown>;
let quiet: Mock<(...args: unknown[]) => unknown>[] = [];
beforeEach(() => {
	errors = spyOn(logger, "error").mockImplementation(() => logger) as Mock<
		(...args: unknown[]) => unknown
	>;
	infos = spyOn(logger, "info").mockImplementation(() => logger) as Mock<
		(...args: unknown[]) => unknown
	>;
	quiet = [
		errors,
		infos,
		spyOn(logger, "warn").mockImplementation(() => logger) as Mock<
			(...args: unknown[]) => unknown
		>,
	];
	resetBindMapWriter();
	resetPublishedBond();
	resetSrtlaReloadForTest();
});
afterEach(() => {
	resetBindMapWriter();
	resetSrtlaReloadForTest();
	for (const spy of quiet) spy.mockRestore();
});

const logged = (spy: Mock<(...args: unknown[]) => unknown>, text: string) =>
	spy.mock.calls.some(([message]) => String(message).includes(text));

describe("a publication that stays stale", () => {
	test("an ordinary rename failure removes its staged temp", async () => {
		const fs = memoryFs();
		const removed: string[] = [];
		const deps = {
			...fs.deps,
			renameFile: async (from: string) => {
				throw Object.assign(new Error(`EIO ${from}`), { code: "EIO" });
			},
			removeFile: async (path: string) => {
				removed.push(path);
				await fs.deps.removeFile(path);
			},
		};
		expect(await publishBondMapping(link("eth0"), deps)).toMatchObject({
			ok: false,
			reason: "ips_write_failed",
		});
		expect(removed.some((path) => path.endsWith(".tmp"))).toBe(true);
		expect(
			[...fs.files.keys()].filter((path) => path.endsWith(".tmp")),
		).toEqual([]);
	});

	test("a republication whose netdev was replaced is not retried and asks for a reread", async () => {
		const fs = memoryFs();
		await publishBondMapping(link("eth0", "192.0.2.1"), fs.deps);
		let replaced = false;
		let rereads = 0;
		let renames = 0;
		let stalls = 1;
		const deps = {
			...fs.deps,
			retryDelaysMs: [10],
			onReplaced: () => {
				rereads += 1;
			},
			writeFile: async (path: string, bytes: string) => {
				if (stalls > 0 && path.startsWith(IPS)) {
					stalls -= 1;
					await Bun.sleep(60); // past the deadline: the caller hears timed_out
				}
				await fs.deps.writeFile(path, bytes);
			},
			renameFile: async (from: string, to: string) => {
				renames += 1;
				await fs.deps.renameFile(from, to);
			},
		};
		const receipt = publishBondMapping(
			link("eth0", "192.0.2.2"),
			deps,
			() => !replaced,
		);
		expect(await receipt).toMatchObject({ ok: false, reason: "timed_out" });
		// The netdev is replaced before the writer's own republication renames.
		replaced = true;
		await eventually(() => rereads > 0);
		const after = renames;
		await Bun.sleep(80);
		expect(rereads).toBe(1);
		expect(renames).toBe(after);
		expect(getBindMapPublicationHealth()).toMatchObject({
			stale: true,
			retryScheduled: false,
		});
		// No staged temp outlives the refused attempt.
		expect(
			[...fs.files.keys()].filter((path) => path.endsWith(".tmp")),
		).toEqual([]);
	});

	test("a republication that also times out is retried until the newest snapshot lands", async () => {
		const fs = memoryFs();
		// What the previous session left on disk.
		await publishBondMapping(link("eth0", "192.0.2.1"), fs.deps);
		let stalls = 2;
		const deps = {
			...fs.deps,
			retryDelaysMs: [30],
			writeFile: async (path: string, bytes: string) => {
				if (stalls > 0 && path.startsWith(IPS)) {
					stalls -= 1;
					await Bun.sleep(60); // storage recovers after the deadline
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		expect(
			await publishBondMapping(link("eth0", "192.0.2.2"), deps),
		).toMatchObject({ ok: false, reason: "timed_out" });
		expect(getBindMapPublicationHealth().stale).toBe(true);

		await eventually(() => !getBindMapPublicationHealth().stale);
		expect(fs.files.get(IPS)).toBe("192.0.2.2");
		expect(fs.sidecar().ips_file_sha256).toBe(sha256("192.0.2.2"));
		expectOneDocumentPerGeneration(fs.documents);
	});

	test("a failed write is retried on a capped backoff and the stale state is visible meanwhile", async () => {
		const fs = memoryFs();
		const attempts: number[] = [];
		let failures = 3;
		const deps = {
			...fs.deps,
			retryDelaysMs: [10, 20, 40],
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(IPS)) {
					attempts.push(performance.now());
					if (failures > 0) {
						failures -= 1;
						throw new Error("EIO");
					}
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		expect(await publishBondMapping(link("eth0"), deps)).toMatchObject({
			ok: false,
			reason: "ips_write_failed",
		});
		expect(getBindMapPublicationHealth()).toMatchObject({
			stale: true,
			lastFailure: "ips_write_failed",
			retryScheduled: true,
		});
		expect(logged(errors, "stale")).toBe(true);

		await eventually(() => !getBindMapPublicationHealth().stale);
		expect(attempts).toHaveLength(4);
		const gaps = attempts.slice(1).map((at, i) => at - (attempts[i] ?? 0));
		expect(gaps[0]).toBeGreaterThanOrEqual(9);
		expect(gaps[1]).toBeGreaterThanOrEqual(19);
		expect(gaps[2]).toBeGreaterThanOrEqual(39);
		expect(fs.sidecar().links[0]?.iface).toBe("eth0");
		expect(getBindMapPublicationHealth()).toMatchObject({
			stale: false,
			failures: 0,
			retryScheduled: false,
		});
		expect(logged(infos, "current again")).toBe(true);
	});

	test("storage that keeps failing is retried on its capped schedule, never in a busy loop", async () => {
		expect(BIND_MAP_RETRY_DELAYS_MS).toEqual([2_000, 5_000, 15_000, 60_000]);
		const fs = memoryFs();
		let attempts = 0;
		const deps = {
			...fs.deps,
			retryDelaysMs: [5, 10, 20],
			writeFile: async (path: string) => {
				if (path.startsWith(IPS)) attempts += 1;
				throw new Error("EIO");
			},
		};
		await publishBondMapping(link("eth0"), deps);
		await Bun.sleep(150);
		// 0, +5, +10, then every 20 ms: about nine in 150 ms.
		expect(attempts).toBeGreaterThanOrEqual(2);
		expect(attempts).toBeLessThanOrEqual(12);
		expect(getBindMapPublicationHealth().stale).toBe(true);
		resetBindMapWriter();
		const after = attempts;
		await Bun.sleep(50);
		expect(attempts).toBe(after);
	});

	test("a newer submission supersedes a scheduled retry", async () => {
		const fs = memoryFs();
		let fail = true;
		let writes = 0;
		const deps = {
			...fs.deps,
			retryDelaysMs: [40],
			writeFile: async (path: string, bytes: string) => {
				writes += 1;
				if (fail && path.startsWith(IPS)) {
					fail = false;
					throw new Error("EIO");
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		expect((await publishBondMapping(link("wwan0"), deps)).ok).toBe(false);
		expect((await publishBondMapping(link("eth0"), deps)).ok).toBe(true);
		expect(getBindMapPublicationHealth().stale).toBe(false);
		const settled = writes;
		await Bun.sleep(80);
		expect(writes).toBe(settled);
		expect(fs.sidecar().links[0]?.iface).toBe("eth0");
	});
});

describe("a late rename during a newer publication", () => {
	test("is repaired even though the newer publication itself succeeded", async () => {
		const fs = memoryFs();
		await publishBondMapping(link("eth0", "192.0.2.1"), fs.deps);
		const releaseLate = Promise.withResolvers<void>(),
			releaseNewer = Promise.withResolvers<void>(),
			newerHeld = Promise.withResolvers<void>();
		let holdLate = true,
			holdNewer = true;
		const deps = {
			...fs.deps,
			renameFile: async (from: string, to: string) => {
				if (holdLate && to === IPS) {
					holdLate = false; // the stale write's IP rename lands much later
					await releaseLate.promise;
				}
				const bytes = fs.files.get(from) ?? "";
				if (holdNewer && to === MAP && bytes.includes(sha256("192.0.2.3"))) {
					holdNewer = false; // the newer publication is between its renames
					newerHeld.resolve();
					await releaseNewer.promise;
				}
				await fs.deps.renameFile(from, to);
			},
		};
		expect(
			await publishBondMapping(link("wwan0", "192.0.2.2"), deps),
		).toMatchObject({ reason: "timed_out" });
		const newer = publishBondMapping(link("eth1", "192.0.2.3"), deps);
		await newerHeld.promise;
		expect(fs.files.get(IPS)).toBe("192.0.2.3");
		// The abandoned 192.0.2.2 rename lands over the newer IP list ...
		releaseLate.resolve();
		await Bun.sleep(5);
		expect(fs.files.get(IPS)).toBe("192.0.2.2");
		// ... and only then does the newer publication commit its sidecar.
		releaseNewer.resolve();
		expect((await newer).ok).toBe(true);
		await eventually(() => !getBindMapPublicationHealth().stale);
		expect(fs.files.get(IPS)).toBe("192.0.2.3");
		expect(fs.sidecar().ips_file_sha256).toBe(sha256("192.0.2.3"));
		expect(fs.sidecar().links[0]?.iface).toBe("eth1");
		expectOneDocumentPerGeneration(fs.documents);
	});
});

for (const capped of [false, true]) {
	test(`overlapped successful publication repairs immediately (capped=${capped})`, async () => {
		const fs = memoryFs(200);
		await publishBondMapping(link("eth0", "192.0.2.1"), fs.deps);
		const releaseLate = Promise.withResolvers<void>(),
			releaseNewer = Promise.withResolvers<void>(),
			newerHeld = Promise.withResolvers<void>();
		let warming = capped;
		let failures = 0;
		const repaired: BindMapPublication[] = [];
		let holdLate = true,
			holdNewer = true;
		const deps: BindMapWriterDeps = {
			...fs.deps,
			...(capped ? { retryDelaysMs: [100, 200, 1_000] } : {}),
			onSettled: (_entries, publication, { republished }) => {
				if (republished && publication.ok) repaired.push(publication);
			},
			writeFile: async (path: string, bytes: string) => {
				if (warming) {
					failures += 1;
					throw new Error("EIO");
				}
				await fs.deps.writeFile(path, bytes);
			},
			renameFile: async (from: string, to: string) => {
				if (holdLate && to === IPS) {
					holdLate = false; // the stale write's IP rename lands much later
					await releaseLate.promise;
				}
				const bytes = fs.files.get(from) ?? "";
				if (holdNewer && to === MAP && bytes.includes(sha256("192.0.2.3"))) {
					holdNewer = false; // the newer publication is between its renames
					newerHeld.resolve();
					await releaseNewer.promise;
				}
				await fs.deps.renameFile(from, to);
			},
		};
		if (capped) {
			await publishBondMapping(link("wwan0", "192.0.2.2"), deps);
			// Four failures schedule 100/200/1000/1000 ms: the backoff is capped.
			await eventually(() => failures >= 4, 4_000);
			expect(getBindMapPublicationHealth().retryScheduled).toBe(true);
			warming = false;
		}
		expect(
			await publishBondMapping(link("wwan0", "192.0.2.2"), deps),
		).toMatchObject({ reason: "timed_out" });
		const newer = publishBondMapping(link("eth1", "192.0.2.3"), deps);
		await newerHeld.promise;
		expect(fs.files.get(IPS)).toBe("192.0.2.3");
		// The abandoned 192.0.2.2 rename lands over the newer IP list ...
		releaseLate.resolve();
		await eventually(
			() => getBindMapPublicationHealth().abandonedUnsettled === 0,
		);
		expect(fs.files.get(IPS)).toBe("192.0.2.2");
		// ... and only then does the newer publication commit its sidecar.
		releaseNewer.resolve();
		expect((await newer).ok).toBe(true);
		// Neither the production 2 s step nor the scaled 1 s cap may delay repair.
		await eventually(() => !getBindMapPublicationHealth().stale, 250);
		expect(repaired).toContainEqual(expect.objectContaining({ changed: true }));
		expect(fs.files.get(IPS)).toBe("192.0.2.3");
		expect(fs.sidecar().ips_file_sha256).toBe(sha256("192.0.2.3"));
		expect(fs.sidecar().links[0]?.iface).toBe("eth1");
		expectOneDocumentPerGeneration(fs.documents);
	});
}

describe("random stalls, late wakes and write errors", () => {
	/** Small seeded generator, so a failing run can be replayed by its seed. */
	const generator = (seed: number) => () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};

	test("60 seeded runs all end with the newest snapshot on disk at the highest generation", async () => {
		const choices = [
			link("eth0", "192.0.2.1"),
			link("eth1", "192.0.2.1"),
			link("wwan0", "192.0.2.2"),
			[...link("eth0", "192.0.2.1"), ...link("wwan0", "192.0.2.2")],
		];
		for (let seed = 1; seed <= 60; seed += 1) {
			resetBindMapWriter();
			const random = generator(seed);
			const fs = memoryFs(6);
			let faulty = 40; // file operations that may stall or fail
			const disturb = async () => {
				if (faulty <= 0) return;
				faulty -= 1;
				const roll = random();
				if (roll < 0.1) throw new Error("EIO");
				if (roll < 0.45) await Bun.sleep(Math.floor(random() * 15));
			};
			const deps = {
				...fs.deps,
				retryDelaysMs: [3],
				writeFile: async (path: string, bytes: string) => {
					await disturb();
					await fs.deps.writeFile(path, bytes);
				},
				renameFile: async (from: string, to: string) => {
					await disturb();
					await fs.deps.renameFile(from, to);
				},
			};
			const receipts: Promise<BindMapPublication>[] = [];
			let last: BondEntry[] = [];
			for (let i = 0; i < 8; i += 1) {
				last = choices[Math.floor(random() * choices.length)] ?? [];
				receipts.push(publishBondMapping(last, deps));
				await Bun.sleep(Math.floor(random() * 8));
			}
			await Promise.all(receipts);
			await eventually(() => {
				const health = getBindMapPublicationHealth();
				return !health.stale && health.abandonedUnsettled === 0;
			}, 3_000);
			const expected = last.map((entry) => entry.ip).join("\n");
			const label = `seed ${seed}`;
			expect([label, fs.files.get(IPS)]).toEqual([label, expected]);
			const sidecar = fs.sidecar();
			expect([label, sidecar.links.map((row) => row.iface)]).toEqual([
				label,
				last.map((entry) => entry.iface),
			]);
			expect([label, sidecar.ips_file_sha256]).toEqual([
				label,
				sha256(expected),
			]);
			const highest = Math.max(...fs.documents.map((d) => d.generation));
			expect([label, sidecar.generation]).toEqual([label, highest]);
			expectOneDocumentPerGeneration(fs.documents);
		}
	}, 30_000);
});

describe("storage that hangs for good", () => {
	test("holds at most two abandoned attempts' file operations and still answers every caller", async () => {
		const fs = memoryFs(10);
		await publishBondMapping(link("eth0"), fs.deps);
		let outstanding = 0;
		let peak = 0;
		const deps = {
			...fs.deps,
			retryDelaysMs: [5],
			writeFile: () => {
				outstanding += 1;
				peak = Math.max(peak, outstanding);
				return new Promise<void>(() => {});
			},
		};
		const receipts: BindMapPublication[] = [];
		for (let i = 0; i < 8; i += 1) {
			const started = performance.now();
			receipts.push(
				await publishBondMapping(link(i % 2 ? "eth0" : "wwan0"), deps),
			);
			// One deadline, plus at most one more while waiting behind a live write.
			expect(performance.now() - started).toBeLessThan(200);
		}
		await Bun.sleep(40);
		for (const receipt of receipts) {
			expect(receipt).toMatchObject({ ok: false, reason: "timed_out" });
		}
		expect(peak).toBeLessThanOrEqual(2);
		expect(getBindMapPublicationHealth()).toMatchObject({
			stale: true,
			abandonedUnsettled: 2,
		});
	});
});

describe("a repair after uncertain disk state", () => {
	test("reports changed even when the snapshot cannot be mapped", async () => {
		const fs = memoryFs();
		const unmappable: BondEntry[] = [{ ip: "192.0.2.1", iface: "eth0" }];
		expect(await publishBondMapping(unmappable, fs.deps)).toMatchObject({
			ok: false,
			reason: "unmappable",
			changed: true,
		});
		let hang = true;
		const republished: BindMapPublication[] = [];
		const deps = {
			...fs.deps,
			renameFile: async (from: string, to: string) => {
				if (hang && to === IPS) {
					hang = false;
					await Bun.sleep(40);
				}
				await fs.deps.renameFile(from, to);
			},
			onSettled: (
				_entries: readonly BondEntry[],
				publication: BindMapPublication,
				origin: { readonly republished: boolean },
			) => {
				if (origin.republished) republished.push(publication);
			},
		};
		expect(await publishBondMapping(unmappable, deps)).toMatchObject({
			reason: "timed_out",
		});
		await eventually(() => republished.length > 0);
		await Bun.sleep(50); // the late rename lands and is repaired too
		for (const publication of republished) {
			expect(publication).toMatchObject({
				ok: false,
				reason: "unmappable",
				changed: true,
			});
		}
	});
});

describe("a bond replaced after the writer's last check", () => {
	test("the next written list reloads, even unchanged and unmappable", async () => {
		const fs = memoryFs();
		// An unmappable row: no linkId, so the list publishes without a sidecar.
		const rows: BondEntry[] = [{ ip: "192.0.2.7", iface: "eth0" }];
		let netdevCurrent = true;
		const check = Object.assign(() => netdevCurrent, {
			rows: () => netdevCurrent,
		});
		const signals = spyOn(processRunner, "signalSenders").mockReturnValue(1);
		quiet.push(signals as unknown as Mock<(...args: unknown[]) => unknown>);
		srtla.noteSenderLaunchBond();
		const first = await publishSrtlaBond(
			rows,
			{
				...fs.deps,
				// Runs at settlement, after every writer check and before srtla's own.
				onSettled: () => {
					netdevCurrent = false;
				},
			},
			{ ...notStreaming, current: check },
		);
		expect(first).toMatchObject({ ok: false, reason: "unmappable" });
		// The record is what is on disk, and its check refuses guarded effects.
		expect(srtla.getLastPublishedBond()?.current?.()).toBe(false);
		// A reread whose IP list does not land keeps the stale list's failing check:
		// the launch's owed reload is refused by the production delivery.
		const failed = await publishSrtlaBond(
			rows,
			{
				...fs.deps,
				renameFile: async () => {
					throw new Error("EIO");
				},
			},
			notStreaming,
		);
		expect(failed).toMatchObject({ ok: false, reason: "ips_write_failed" });
		expect(srtla.getLastPublishedBond()?.current?.()).toBe(false);
		expect(
			await srtla.reloadOwedAtLaunchCommit(() => true, undefined, notStreaming),
		).toBe(false);
		expect(signals).not.toHaveBeenCalled();
		// The reread that lands publishes the same rows on the netdev now holding
		// the name, reports changed, and the launch then reloads.
		const reread = await publishSrtlaBond(rows, fs.deps, notStreaming);
		expect(reread).toMatchObject({ reason: "unmappable", changed: true });
		expect(
			await srtla.reloadOwedAtLaunchCommit(() => true, undefined, notStreaming),
		).toBe(true);
		expect(signals).toHaveBeenCalledTimes(1);
		expect((await publishSrtlaBond(rows, fs.deps, notStreaming)).changed).toBe(
			false,
		);
	});
});

describe("an IP list whose landing is uncertain", () => {
	test("a list that landed before its publication timed out carries its own check, and reloads wait for the repair", async () => {
		const fs = memoryFs();
		let previousCurrent = true;
		const previous = Object.assign(() => previousCurrent, {
			rows: () => previousCurrent,
		});
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, {
			...notStreaming,
			current: previous,
		});
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let stalled = true;
		const deps = {
			...fs.deps,
			retryDelaysMs: [5],
			writeFile: async (path: string, bytes: string) => {
				// The sidecar's temp write hangs past the deadline; the IP list lands.
				if (stalled && path.startsWith(`${MAP}.`)) await gate;
				await fs.deps.writeFile(path, bytes);
			},
		};
		const receipt = await publishSrtlaBond(
			link("eth0", "192.0.2.2"),
			deps,
			notStreaming,
		);
		expect(receipt).toMatchObject({
			ok: false,
			reason: "timed_out",
			ipListLanded: true,
		});
		expect(fs.files.get(IPS)).toContain("192.0.2.2");
		// The record checks the list on disk, not the previous bond's.
		previousCurrent = false;
		expect(srtla.getLastPublishedBond()?.current?.()).toBe(true);
		// Until a repair lands, a reload refuses although that check passes.
		expect(isBindMapIpListUncertain()).toBe(true);
		const signals = spyOn(processRunner, "signalSenders").mockReturnValue(1);
		quiet.push(signals as unknown as Mock<(...args: unknown[]) => unknown>);
		expect(() => srtla.runWithPublishedBond(() => 1)).toThrow(
			InterfaceReplacedError,
		);
		expect(await restartSrtla(undefined, notStreaming)).toBe(false);
		expect(signals).not.toHaveBeenCalled();
		stalled = false;
		release();
		await eventually(
			() => !getBindMapPublicationHealth().stale && !isBindMapIpListUncertain(),
		);
		expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
	});

	test("an IP rename whose directory sync fails refuses reloads until a later list lands, and that list reloads", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, notStreaming);
		const repairs: boolean[] = [];
		const unwatch = srtla.onBondRepublished((changed) => {
			repairs.push(changed);
		});
		let syncFailures = 1;
		const deps = {
			...fs.deps,
			retryDelaysMs: [5],
			renameFile: async (from: string, to: string) => {
				await fs.deps.renameFile(from, to);
				if (to === IPS && syncFailures-- > 0)
					throw Object.assign(new Error("EIO fsync"), { code: "EIO" });
			},
		};
		try {
			expect(
				await publishSrtlaBond(link("eth0", "192.0.2.2"), deps, notStreaming),
			).toMatchObject({ ok: false, reason: "ips_write_failed" });
			// The rename landed: the new list is readable, but nobody knows that.
			expect(fs.files.get(IPS)).toContain("192.0.2.2");
			expect(isBindMapIpListUncertain()).toBe(true);
			expect(() => srtla.runWithPublishedBond(() => 1)).toThrow(
				InterfaceReplacedError,
			);
			await eventually(() => repairs.length > 0);
			expect(repairs).toEqual([true]);
			expect(isBindMapIpListUncertain()).toBe(false);
			expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
		} finally {
			unwatch();
		}
	});

	test("a landed repair is announced when its list is unchanged too", async () => {
		const fs = memoryFs();
		// Unmappable rows (no linkId): a repair of the same list owes no reload.
		const rows: BondEntry[] = [{ ip: "192.0.2.7", iface: "eth0" }];
		await publishSrtlaBond(rows, fs.deps, notStreaming);
		const repairs: boolean[] = [];
		const unwatch = srtla.onBondRepublished((changed) => {
			repairs.push(changed);
		});
		let failures = 1;
		const deps = {
			...fs.deps,
			retryDelaysMs: [5],
			writeFile: async (path: string, bytes: string) => {
				// The temp write fails, so nothing was renamed and the disk is known.
				if (path.startsWith(`${IPS}.`) && failures-- > 0)
					throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
				await fs.deps.writeFile(path, bytes);
			},
		};
		try {
			expect(await publishSrtlaBond(rows, deps, notStreaming)).toMatchObject({
				ok: false,
				reason: "ips_write_failed",
			});
			expect(isBindMapIpListUncertain()).toBe(false);
			await eventually(() => repairs.length > 0);
			expect(repairs).toEqual([false]);
		} finally {
			unwatch();
		}
	});

	test("every list that lands is told to the list listeners, the writer's own repair included", async () => {
		const fs = memoryFs();
		const rows: BondEntry[] = [{ ip: "192.0.2.7", iface: "eth0" }];
		const landed: Array<{ ifaces: string[]; ok: boolean }> = [];
		const unwatch = srtla.onSrtlaListLanded((entries, publication) => {
			landed.push({
				ifaces: entries.map((entry) => entry.iface),
				ok: publication.ok,
			});
		});
		let failures = 1;
		const deps = {
			...fs.deps,
			retryDelaysMs: [5],
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(`${IPS}.`) && failures-- > 0)
					throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
				await fs.deps.writeFile(path, bytes);
			},
		};
		try {
			// The caller's write fails: nothing landed, nothing is told.
			expect(await publishSrtlaBond(rows, deps, notStreaming)).toMatchObject({
				ok: false,
				reason: "ips_write_failed",
			});
			expect(landed).toEqual([]);
			// The writer repairs it on its own, and that list is told.
			await eventually(() => landed.length > 0);
			expect(landed[0]?.ifaces).toEqual(["eth0"]);
		} finally {
			unwatch();
		}
	});

	test("an abandoned IP rename that rejects late closes reloads before cleanup, and its repair does not wait for that cleanup", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, notStreaming);
		let releaseRename = () => {};
		const renameGate = new Promise<void>((resolve) => {
			releaseRename = resolve;
		});
		let first: string | undefined;
		let uncertainAtCleanup: boolean | undefined;
		const deps = {
			...fs.deps,
			retryDelaysMs: [60_000],
			renameFile: async (from: string, to: string) => {
				if (to === IPS && first === undefined) {
					first = from;
					await renameGate;
					// The rename lands, then the directory sync fails.
					await fs.deps.renameFile(from, to);
					throw Object.assign(new Error("EIO fsync"), { code: "EIO" });
				}
				await fs.deps.renameFile(from, to);
			},
			removeFile: async (path: string) => {
				if (path === first) {
					uncertainAtCleanup = isBindMapIpListUncertain();
					// The abandoned attempt's temp cleanup never returns.
					await new Promise(() => {});
				}
				await fs.deps.removeFile(path);
			},
		};
		expect(
			await publishSrtlaBond(link("eth0", "192.0.2.2"), deps, notStreaming),
		).toMatchObject({ ok: false, reason: "timed_out" });
		// The writer's own retry lands the list; the abandoned rename is still out.
		await eventually(() => !getBindMapPublicationHealth().stale);
		expect(isBindMapIpListUncertain()).toBe(true);
		expect(() => srtla.runWithPublishedBond(() => 1)).toThrow(
			InterfaceReplacedError,
		);
		releaseRename();
		// Rejected after it may have landed: uncertain before its cleanup starts.
		await eventually(() => uncertainAtCleanup !== undefined);
		expect(uncertainAtCleanup).toBe(true);
		// The repair runs while that cleanup still hangs, and lands.
		await eventually(
			() => !getBindMapPublicationHealth().stale && !isBindMapIpListUncertain(),
		);
		expect(getBindMapPublicationHealth().abandonedUnsettled).toBe(1);
		expect(fs.files.get(IPS)).toContain("192.0.2.2");
		expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
	});

	test("the reload guard opens in the same turn that installs the landed list's check", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, notStreaming);
		// A rename that fails without telling whether it landed: the list is uncertain.
		expect(
			await publishSrtlaBond(
				link("eth0", "192.0.2.1"),
				{
					...fs.deps,
					retryDelaysMs: [60_000],
					renameFile: async () => {
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					},
				},
				notStreaming,
			),
		).toMatchObject({ ok: false, reason: "ips_write_failed" });
		expect(isBindMapIpListUncertain()).toBe(true);
		// While the next list settles, no turn may open the guard on a check that
		// describes a different list than the one on disk.
		let violations = 0;
		const probe = (turns: number) => {
			const bond = srtla.getLastPublishedBond();
			const onDisk = fs.files.get(IPS) ?? "";
			if (
				!isBindMapIpListUncertain() &&
				bond !== undefined &&
				!bond.entries.every((entry) => onDisk.includes(entry.ip))
			)
				violations += 1;
			if (turns > 0) queueMicrotask(() => probe(turns - 1));
		};
		const deps = {
			...fs.deps,
			renameFile: async (from: string, to: string) => {
				await fs.deps.renameFile(from, to);
				probe(200);
			},
		};
		expect(
			await publishSrtlaBond(link("eth0", "192.0.2.3"), deps, notStreaming),
		).toMatchObject({ ok: true, changed: true });
		await Bun.sleep(5);
		expect(violations).toBe(0);
		expect(isBindMapIpListUncertain()).toBe(false);
	});

	test("a late sidecar-only effect leaves the repaired IP list's reloads open", async () => {
		const fs = memoryFs();
		// Unmappable rows: the publication retires the sidecar after its IP list.
		const rows = (ip: string): BondEntry[] => [{ ip, iface: "eth0" }];
		await publishSrtlaBond(rows("192.0.2.1"), fs.deps, notStreaming);
		let stalls = 1;
		let sawUncertain = false;
		const watch = (turns: number) => {
			if (isBindMapIpListUncertain()) sawUncertain = true;
			if (turns > 0) queueMicrotask(() => watch(turns - 1));
		};
		let lateUnlinkDone = false;
		const deps = {
			...fs.deps,
			removeFile: async (path: string) => {
				if (path === MAP && stalls > 0) {
					stalls -= 1;
					await Bun.sleep(60); // past the deadline, after the IP list landed
					await fs.deps.removeFile(path);
					lateUnlinkDone = true;
					watch(200);
					return;
				}
				await fs.deps.removeFile(path);
			},
		};
		expect(
			await publishSrtlaBond(rows("192.0.2.2"), deps, notStreaming),
		).toMatchObject({ ok: false, reason: "timed_out", ipListLanded: true });
		// The immediate repair lands the same list.
		await eventually(() => !isBindMapIpListUncertain());
		await eventually(() => lateUnlinkDone);
		await eventually(
			() => getBindMapPublicationHealth().abandonedUnsettled === 0,
		);
		await Bun.sleep(5);
		// The late unlink could only touch the sidecar: the IP guard stayed open.
		expect(sawUncertain).toBe(false);
		expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
	});

	test("a repaired IP list opens reloads again while its sidecar keeps failing", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, notStreaming);
		const repairs: boolean[] = [];
		const unwatch = srtla.onBondRepublished((changed) => {
			repairs.push(changed);
		});
		let sidecarWrites = 0;
		const deps = {
			...fs.deps,
			retryDelaysMs: [1_000],
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(`${MAP}.`)) {
					sidecarWrites += 1;
					// The first hangs past the deadline, every later one fails.
					if (sidecarWrites === 1) await Bun.sleep(60);
					else throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		try {
			expect(
				await publishSrtlaBond(link("eth0", "192.0.2.2"), deps, notStreaming),
			).toMatchObject({ ok: false, reason: "timed_out", ipListLanded: true });
			await eventually(() => repairs.length > 0);
			expect(repairs).toEqual([true]);
			expect(srtla.getLastPublishedBond()?.publication).toMatchObject({
				reason: "sidecar_write_failed",
			});
			// The sidecar is still stale, but the list the sender reads is known.
			expect(getBindMapPublicationHealth().stale).toBe(true);
			expect(isBindMapIpListUncertain()).toBe(false);
			expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
		} finally {
			unwatch();
		}
	});

	test("a reload owed while a write is in flight is paid by that write", async () => {
		const fs = memoryFs();
		const rows: BondEntry[] = [{ ip: "192.0.2.7", iface: "eth0" }];
		await publishBondMapping(rows, fs.deps);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const deps = {
			...fs.deps,
			deadlineMs: 1_000,
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(`${IPS}.`)) await gate;
				await fs.deps.writeFile(path, bytes);
			},
		};
		const receipt = publishBondMapping(rows, deps);
		await Bun.sleep(5);
		// A reload refused now owes the list this write is about to land.
		oweBindMapReload();
		release();
		expect(await receipt).toMatchObject({
			reason: "unmappable",
			changed: true,
		});
		expect((await publishBondMapping(rows, fs.deps)).changed).toBe(false);
	});

	test("a late sidecar-only effect while the repair is settling leaves that repair's IP list known", async () => {
		const fs = memoryFs();
		const rows = (ip: string): BondEntry[] => [{ ip, iface: "eth0" }];
		await publishSrtlaBond(rows("192.0.2.1"), fs.deps, notStreaming);
		let releaseLate = () => {};
		const lateGate = new Promise<void>((resolve) => {
			releaseLate = resolve;
		});
		let releaseRepair = () => {};
		const repairGate = new Promise<void>((resolve) => {
			releaseRepair = resolve;
		});
		let retirements = 0;
		const deps = {
			...fs.deps,
			retryDelaysMs: [60_000],
			removeFile: async (path: string) => {
				if (path === MAP) {
					retirements += 1;
					// The first retirement hangs past the deadline; the repair's waits.
					await (retirements === 1 ? lateGate : repairGate);
				}
				await fs.deps.removeFile(path);
			},
		};
		expect(
			await publishSrtlaBond(rows("192.0.2.2"), deps, notStreaming),
		).toMatchObject({ ok: false, reason: "timed_out", ipListLanded: true });
		// The immediate repair has landed its IP list and is retiring the sidecar.
		await eventually(() => retirements === 2);
		// The abandoned unlink settles first, while the repair is still out.
		releaseLate();
		await eventually(
			() => getBindMapPublicationHealth().abandonedUnsettled === 0,
		);
		releaseRepair();
		await eventually(() =>
			Boolean(
				srtla
					.getLastPublishedBond()
					?.entries.some((entry) => entry.ip === "192.0.2.2") &&
					srtla.getLastPublishedBond()?.publication.changed,
			),
		);
		await Bun.sleep(5);
		// The repair's IP list and check are current: reloads are open again,
		// although the sidecar state waits for the next retry.
		expect(isBindMapIpListUncertain()).toBe(false);
		expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
	});

	test("a refused reload is owed to the next list that lands, unchanged rows included", async () => {
		const fs = memoryFs();
		let netdevCurrent = true;
		const check = Object.assign(() => netdevCurrent, {
			rows: () => netdevCurrent,
		});
		const options = { ...notStreaming, current: check };
		expect(
			(await publishSrtlaBond(link("eth0"), fs.deps, options)).changed,
		).toBe(true);
		expect(
			(await publishSrtlaBond(link("eth0"), fs.deps, options)).changed,
		).toBe(false);
		netdevCurrent = false;
		expect(() => srtla.runWithPublishedBond(() => 1)).toThrow(
			InterfaceReplacedError,
		);
		netdevCurrent = true;
		expect(
			(await publishSrtlaBond(link("eth0"), fs.deps, options)).changed,
		).toBe(true);
		expect(srtla.runWithPublishedBond(() => 1)).toBe(1);
		expect(
			(await publishSrtlaBond(link("eth0"), fs.deps, options)).changed,
		).toBe(false);
	});
});

describe("telemetry after a timeout", () => {
	test("rows that were never written are not registered", async () => {
		const fs = memoryFs(10);
		const registered: string[][] = [];
		const options = {
			...notStreaming,
			registerBond: (entries: readonly BondEntry[]) =>
				registered.push(entries.map((entry) => entry.iface)),
		};
		// A written publication registers its rows ...
		expect((await publishSrtlaBond(link("eth0"), fs.deps, options)).ok).toBe(
			true,
		);
		expect(registered).toEqual([["eth0"]]);
		const deps = {
			...fs.deps,
			retryDelaysMs: [1_000],
			writeFile: () => new Promise<void>(() => {}),
		};
		// ... one that timed out keeps the rows the sender can still be reading.
		expect(await publishSrtlaBond(link("wwan0"), deps, options)).toMatchObject({
			reason: "timed_out",
		});
		await Bun.sleep(40);
		expect(registered).toEqual([["eth0"]]);
	});
});

describe("bond row ages for the carrier rule", () => {
	// A row is its interface, address and link id; every fixture row has this id.
	const heldSince = (iface: string, ip: string) =>
		bondRowHeldSince({ iface, ip, linkId: "lnk_example" });

	afterEach(() => resetBondRowAgesForTest());

	test("a written row is stamped when the write settles, not when it was submitted", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs(10_000);
		const deps = {
			...fs.deps,
			renameFile: async (from: string, to: string) => {
				// A slow disk: the IP list lands 8 s after submission.
				if (to === IPS) now = 8_000;
				await fs.deps.renameFile(from, to);
			},
		};
		await publishSrtlaBond(link("eth0", "192.0.2.9"), deps, notStreaming);
		expect(heldSince("eth0", "192.0.2.9")).toBe(8_000);
	});

	test("a publication that never reached the sender leaves the ages as they were", async () => {
		resetBondRowAgesForTest();
		let now = 100;
		setBondRowClockForTest(() => now);
		const fs = memoryFs(10);
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, notStreaming);
		now = 200;
		const stuck = {
			...fs.deps,
			retryDelaysMs: [1_000],
			writeFile: () => new Promise<void>(() => {}),
		};
		expect(
			await publishSrtlaBond(link("eth0", "192.0.2.2"), stuck, notStreaming),
		).toMatchObject({ reason: "timed_out" });
		expect(heldSince("eth0", "192.0.2.1")).toBe(100);
		expect(heldSince("eth0", "192.0.2.2")).toBeUndefined();
	});

	test("the writer's own republication after a failed write stamps its rows", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0", "192.0.2.1"), fs.deps, notStreaming);
		let failures = 1;
		const deps = {
			...fs.deps,
			retryDelaysMs: [10],
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(IPS) && failures > 0) {
					failures -= 1;
					throw new Error("EIO");
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		now = 1_000;
		expect(
			await publishSrtlaBond(link("eth0", "192.0.2.2"), deps, notStreaming),
		).toMatchObject({ ok: false, reason: "ips_write_failed" });
		// The failed write left the old address's age in place ...
		expect(heldSince("eth0", "192.0.2.1")).toBe(0);
		now = 2_000;
		await eventually(() => !getBindMapPublicationHealth().stale);
		// ... and the retry that landed retired it and stamped the new one.
		expect(heldSince("eth0", "192.0.2.1")).toBeUndefined();
		expect(heldSince("eth0", "192.0.2.2")).toBe(2_000);
	});

	test("a caller's write after one that did not reach disk restarts every row's age", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs(20);
		const rows = [...link("wlan0", "192.0.2.1"), ...link("eth0", "192.0.2.3")];
		await publishSrtlaBond(rows, fs.deps, notStreaming);
		now = 1_000;
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = {
			...fs.deps,
			retryDelaysMs: [60_000],
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(IPS)) await held;
				await fs.deps.writeFile(path, bytes);
			},
		};
		expect(
			await publishSrtlaBond(link("wlan0", "192.0.2.1"), slow, notStreaming),
		).toMatchObject({ reason: "timed_out" });
		// The ages still say 0, but the abandoned Wi-Fi-only list may land late.
		expect(heldSince("eth0", "192.0.2.3")).toBe(0);
		release();
		await Bun.sleep(30);
		now = 2_000;
		// An ordinary refresh repairs it.
		expect(
			(
				await publishSrtlaBond(
					rows,
					{ ...fs.deps, deadlineMs: 2_000 },
					notStreaming,
				)
			).ok,
		).toBe(true);
		// eth0 was missing from the list that landed late: its age starts over.
		expect(heldSince("eth0", "192.0.2.3")).toBe(2_000);
		// wlan0 was in every list since that late landing settled.
		expect(heldSince("wlan0", "192.0.2.1")).toBe(1_000);
	});

	test("a timed-out publish leaves the next written list restarting every age", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs(10);
		const rows = [...link("wlan0", "192.0.2.1"), ...link("eth0", "192.0.2.3")];
		await publishSrtlaBond(rows, fs.deps, notStreaming);
		const stuck = {
			...fs.deps,
			retryDelaysMs: [60_000],
			writeFile: () => new Promise<void>(() => {}),
		};
		now = 1_000;
		// The caller is answered timed_out; the abandoned attempt never settles.
		expect(
			await publishSrtlaBond(link("wlan0", "192.0.2.1"), stuck, notStreaming),
		).toMatchObject({ reason: "timed_out" });
		now = 2_000;
		// The next list that does reach the sender, from any caller, restarts them all.
		noteBondRowsWritten(rows);
		expect(heldSince("eth0", "192.0.2.3")).toBe(2_000);
		expect(heldSince("wlan0", "192.0.2.1")).toBe(2_000);
	});

	test("the writer's own republication restarts every row's age", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		const rows = [...link("wlan0", "192.0.2.1"), ...link("eth0", "192.0.2.3")];
		await publishSrtlaBond(rows, fs.deps, notStreaming);
		let failures = 1;
		const deps = {
			...fs.deps,
			retryDelaysMs: [10],
			writeFile: async (path: string, bytes: string) => {
				if (path.startsWith(IPS) && failures > 0) {
					failures -= 1;
					throw new Error("EIO");
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		now = 1_000;
		// The same rows, but the write fails: what the sender read is in doubt.
		await publishSrtlaBond(
			[...link("wlan0", "192.0.2.1"), ...link("eth0", "192.0.2.4")],
			deps,
			notStreaming,
		);
		now = 3_000;
		await eventually(() => !getBindMapPublicationHealth().stale);
		// The repair restarts every row, the unchanged wlan0 included.
		expect(heldSince("wlan0", "192.0.2.1")).toBe(3_000);
	});

	const THREE = [
		...link("wlan0", "192.0.2.1"),
		...link("wlan1", "192.0.2.2"),
		...link("eth0", "192.0.2.3"),
	];
	const ages = () =>
		THREE.map((row) => `${row.iface} ${heldSince(row.iface, row.ip)}`);

	// A condition of the caller's own that ended during the write (a roaming
	// move's hold): the check fails, the netdevs are the same.
	const ended = Object.assign(() => false, {
		rows: () => false,
		netdevs: () => true,
	});

	test("a write refused before its rename, with every netdev as it was, keeps the age of every row it carried", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		await publishSrtlaBond(THREE, fs.deps, notStreaming);
		const before = fs.files.get(IPS);
		now = 5_000;
		await expect(
			publishSrtlaBond(THREE, fs.deps, { ...notStreaming, current: ended }),
		).rejects.toBeInstanceOf(InterfaceReplacedError);
		// The sender still reads the three rows it has had since 0.
		expect(fs.files.get(IPS)).toBe(before);
		expect(ages()).toEqual(["wlan0 0", "wlan1 0", "eth0 0"]);
		now = 6_000;
		// The reread writes that same list: nothing starts over.
		expect((await publishSrtlaBond(THREE, fs.deps, notStreaming)).ok).toBe(
			true,
		);
		expect(ages()).toEqual(["wlan0 0", "wlan1 0", "eth0 0"]);
	});

	test("a row the refused write left out starts over: nothing checked its netdev", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		await publishSrtlaBond(THREE, fs.deps, notStreaming);
		const before = fs.files.get(IPS);
		now = 5_000;
		// A list without wlan0, refused when its hold ended.
		await expect(
			publishSrtlaBond(THREE.slice(1), fs.deps, {
				...notStreaming,
				current: ended,
			}),
		).rejects.toBeInstanceOf(InterfaceReplacedError);
		expect(fs.files.get(IPS)).toBe(before);
		expect(ages()).toEqual(["wlan0 undefined", "wlan1 0", "eth0 0"]);
		now = 6_000;
		expect((await publishSrtlaBond(THREE, fs.deps, notStreaming)).ok).toBe(
			true,
		);
		expect(ages()).toEqual(["wlan0 6000", "wlan1 0", "eth0 0"]);
	});

	test("a write refused while an abandoned rename can still land restarts every row's age", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		await publishSrtlaBond(THREE, fs.deps, notStreaming);
		// A write of the Wi-Fi rows alone times out with its IP-list rename
		// issued and not settled. The writer's own retry lands that list.
		let release: (() => void) | undefined;
		const stuck = {
			...fs.deps,
			retryDelaysMs: [60_000],
			renameFile: async (from: string, to: string) => {
				if (to === IPS && release === undefined)
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				await fs.deps.renameFile(from, to);
			},
		};
		now = 1_000;
		expect(
			await publishSrtlaBond(THREE.slice(0, 2), stuck, notStreaming),
		).toMatchObject({ reason: "timed_out" });
		await eventually(() => !getBindMapPublicationHealth().stale);
		// The next write lands. The timeout's "restart every age" is used up,
		// and the first rename is still out.
		const patient = { ...fs.deps, deadlineMs: 2_000, retryDelaysMs: [60_000] };
		now = 2_000;
		expect((await publishSrtlaBond(THREE, patient, notStreaming)).ok).toBe(
			true,
		);
		expect(ages()).toEqual(["wlan0 1000", "wlan1 1000", "eth0 2000"]);
		expect(isBindMapIpListUncertain()).toBe(true);
		// A write refused before its own rename: the list on disk is not known.
		now = 5_000;
		await expect(
			publishSrtlaBond(THREE, patient, { ...notStreaming, current: ended }),
		).rejects.toBeInstanceOf(InterfaceReplacedError);
		// The abandoned rename lands on top: the list without eth0 is on disk.
		release?.();
		await eventually(() => !fs.files.get(IPS)?.includes("192.0.2.3"));
		now = 6_000;
		// A caller's write repairs it, and no age survives the overwrite.
		expect((await publishSrtlaBond(THREE, patient, notStreaming)).ok).toBe(
			true,
		);
		expect(ages()).toEqual(["wlan0 6000", "wlan1 6000", "eth0 6000"]);
	});

	test("a write refused because one netdev was replaced restarts that row's age only", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		await publishSrtlaBond(THREE, fs.deps, notStreaming);
		now = 5_000;
		// Another device took wlan1's name, address and link id: the same row
		// key, and a socket the sender has not held for 5 s. A plain capture has
		// no `netdevs`; its `rows` is that question.
		const sameNetdevs = (rows: readonly BondEntry[]) =>
			rows.every((row) => row.iface !== "wlan1");
		const replaced = Object.assign(() => sameNetdevs(THREE), {
			rows: sameNetdevs,
		});
		await expect(
			publishSrtlaBond(THREE, fs.deps, { ...notStreaming, current: replaced }),
		).rejects.toBeInstanceOf(InterfaceReplacedError);
		expect(ages()).toEqual(["wlan0 0", "wlan1 undefined", "eth0 0"]);
		now = 6_000;
		expect((await publishSrtlaBond(THREE, fs.deps, notStreaming)).ok).toBe(
			true,
		);
		expect(ages()).toEqual(["wlan0 0", "wlan1 6000", "eth0 0"]);
	});

	test("a write refused after its IP list landed still restarts every row's age", async () => {
		resetBondRowAgesForTest();
		let now = 0;
		setBondRowClockForTest(() => now);
		const fs = memoryFs();
		await publishSrtlaBond(THREE, fs.deps, notStreaming);
		now = 5_000;
		// The condition ends between the two renames: the list without wlan0
		// is on disk, and no settlement stamped it.
		let holds = true;
		const ended = Object.assign(() => holds, {
			rows: () => holds,
			netdevs: () => true,
		});
		const deps = {
			...fs.deps,
			renameFile: async (from: string, to: string) => {
				await fs.deps.renameFile(from, to);
				if (to === IPS) holds = false;
			},
		};
		await expect(
			publishSrtlaBond(THREE.slice(1), deps, {
				...notStreaming,
				current: ended,
			}),
		).rejects.toBeInstanceOf(InterfaceReplacedError);
		expect(fs.files.get(IPS)).not.toContain("192.0.2.1");
		now = 6_000;
		expect((await publishSrtlaBond(THREE, fs.deps, notStreaming)).ok).toBe(
			true,
		);
		expect(ages()).toEqual(["wlan0 6000", "wlan1 6000", "eth0 6000"]);
	});
});

describe("reload delivery", () => {
	test("a delivery that never settles cannot wedge later reloads", async () => {
		const first = restartSrtla(() => new Promise<boolean>(() => {}), {
			...notStreaming,
			deliveryDeadlineMs: 20,
		});
		expect(
			await Promise.race([first, Bun.sleep(500).then(() => "wedged")]),
		).toBe(false);
		let delivered = 0;
		const next = restartSrtla(
			async () => {
				delivered += 1;
				return true;
			},
			{ ...notStreaming, deliveryDeadlineMs: 20 },
		);
		expect(
			await Promise.race([next, Bun.sleep(500).then(() => "wedged")]),
		).toBe(true);
		expect(delivered).toBe(1);
	});
});

describe("the reload a launch is owed", () => {
	const counting = () => {
		let deliveries = 0;
		return {
			deliver: async () => {
				deliveries += 1;
				return true;
			},
			get count() {
				return deliveries;
			},
		};
	};

	test("a refresh that lands before the launch commits is reloaded once it commits", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0"), fs.deps, notStreaming); // the launch's own
		noteSenderLaunchBond(); // the spawn read the bond
		// Not streaming yet, so the refresh's caller does not signal.
		expect(
			(await publishSrtlaBond(link("wwan0"), fs.deps, notStreaming)).changed,
		).toBe(true);
		const reload = counting();
		expect(
			await reloadOwedAtLaunchCommit(() => true, reload.deliver, notStreaming),
		).toBe(true);
		expect(reload.count).toBe(1);
		// Owed once: a second commit check does not signal again.
		expect(
			await reloadOwedAtLaunchCommit(() => true, reload.deliver, notStreaming),
		).toBe(false);
		expect(reload.count).toBe(1);
	});

	test("nothing is owed when no publication changed since the spawn read the bond", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0"), fs.deps, notStreaming);
		noteSenderLaunchBond();
		expect(
			(await publishSrtlaBond(link("eth0"), fs.deps, notStreaming)).changed,
		).toBe(false);
		const reload = counting();
		expect(
			await reloadOwedAtLaunchCommit(() => true, reload.deliver, notStreaming),
		).toBe(false);
		expect(reload.count).toBe(0);
	});

	test("a launch that is no longer current does not signal", async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0"), fs.deps, notStreaming);
		noteSenderLaunchBond();
		await publishSrtlaBond(link("wwan0"), fs.deps, notStreaming);
		const reload = counting();
		expect(
			await reloadOwedAtLaunchCommit(() => false, reload.deliver, notStreaming),
		).toBe(false);
		expect(reload.count).toBe(0);
	});

	test("a launch on a timed-out publication is reloaded at commit once the retry lands", async () => {
		const fs = memoryFs();
		await publishBondMapping(link("eth0", "192.0.2.1"), fs.deps);
		let stalls = 2;
		const deps = {
			...fs.deps,
			retryDelaysMs: [30],
			writeFile: async (path: string, bytes: string) => {
				if (stalls > 0 && path.startsWith(IPS)) {
					stalls -= 1;
					await Bun.sleep(60);
				}
				await fs.deps.writeFile(path, bytes);
			},
		};
		const writerReloads: BindMapPublication[] = [];
		expect(
			await publishSrtlaBond(link("eth0", "192.0.2.2"), deps, {
				...notStreaming,
				reload: async (publication) => {
					writerReloads.push(publication);
				},
			}),
		).toMatchObject({ reason: "timed_out" });
		noteSenderLaunchBond(); // the sender starts on the unconfirmed list
		await eventually(() => !getBindMapPublicationHealth().stale);
		expect(fs.files.get(IPS)).toBe("192.0.2.2");
		expect(writerReloads).toEqual([]); // still not streaming
		const reload = counting();
		expect(
			await reloadOwedAtLaunchCommit(() => true, reload.deliver, notStreaming),
		).toBe(true);
		expect(reload.count).toBe(1);
	});

	test("the spawn records the bond it launches with, also on a failed publication", async () => {
		let noted = 0;
		const deps = {
			...defaultBindMapSpawnDeps(() => undefined),
			noteLaunch: () => {
				noted += 1;
			},
			probe: async () => ({ bindMap: true }) as const,
			announce: () => {},
		};
		expect(await resolveBindMapArgs("unused", deps)).toEqual([]);
		expect(noted).toBe(1);
		expect(defaultBindMapSpawnDeps(() => undefined).noteLaunch).toBe(
			noteSenderLaunchBond,
		);
	});

	test("a launch on a timed-out publication says it starts on an unconfirmed list", async () => {
		const warn = quiet[2] as Mock<(...args: unknown[]) => unknown>;
		await resolveBindMapArgs("unused", {
			getBond: () => ({
				entries: link("eth0"),
				publication: { ok: false, reason: "timed_out", changed: false },
			}),
			probe: async () => ({ bindMap: true }),
			announce: () => {},
		});
		expect(logged(warn, "unconfirmed")).toBe(true);
	});

	test("the production commit hook asks for the owed reload", async () => {
		const owed = spyOn(srtla, "reloadOwedAtLaunchCommit").mockImplementation(
			async () => false,
		);
		try {
			const { streamSessionProductionDeps } = await import(
				"../modules/streaming/stream-session-production.ts"
			);
			streamSessionProductionDeps.onStreamCommitted?.(() => false);
			await eventually(() => owed.mock.calls.length > 0, 1_000);
		} finally {
			owed.mockRestore();
		}
	});
});

for (const streaming of [true, false]) {
	test(`failed IP writes neither reload nor accrue a launch reload (streaming=${streaming})`, async () => {
		const fs = memoryFs();
		await publishSrtlaBond(link("eth0"), fs.deps, notStreaming);
		noteSenderLaunchBond();
		let attempts = 0;
		let reloads = 0;
		const deps = {
			...fs.deps,
			retryDelaysMs: [10],
			writeFile: async () => {
				attempts += 1;
				throw new Error("EIO");
			},
		};
		await publishSrtlaBond(link("wwan0"), deps, {
			isStreaming: async () => streaming,
			reload: async () => {
				reloads += 1;
			},
		});
		await eventually(() => attempts >= 3);
		expect(reloads).toBe(0);
		let deliveries = 0;
		expect(
			await reloadOwedAtLaunchCommit(
				() => true,
				async () => {
					deliveries += 1;
					return true;
				},
				notStreaming,
			),
		).toBe(false);
		expect(deliveries).toBe(0);
		expect(fs.files.get(IPS)).toBe("192.0.2.1");
	});
}

test("repeated late renames retain capped backoff and recover after storage settles", async () => {
	const fs = memoryFs(20);
	const attempts: number[] = [];
	let slow = true;
	const deps = {
		...fs.deps,
		retryDelaysMs: [50, 100, 150],
		renameFile: async (from: string, to: string) => {
			if (to === IPS) {
				attempts.push(performance.now());
				if (slow) await Bun.sleep(30);
			}
			await fs.deps.renameFile(from, to);
		},
	};
	await publishBondMapping(link("eth0"), deps);
	await eventually(() => attempts.length >= 6);
	const gaps = attempts.slice(1).map((at, i) => at - (attempts[i] ?? 0));
	// One immediate retry is allowed; subsequent retries reach and retain the cap.
	expect(gaps.at(-1)).toBeGreaterThanOrEqual(145);
	expect(gaps.at(-2)).toBeGreaterThanOrEqual(145);
	slow = false;
	await eventually(() => !getBindMapPublicationHealth().stale);
	expect(fs.files.get(IPS)).toBe("192.0.2.1");
	expect(fs.sidecar().links[0]?.iface).toBe("eth0");
});
