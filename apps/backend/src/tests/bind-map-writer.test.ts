/**
 * The WRITER half of ADR-003, and the duplicate-IP policy split it unlocks.
 *
 * The fixture is the bench's real defect: two Huawei HiLink twins that ship ONE
 * factory MAC and both lease the host `192.168.8.100`. Before this change the
 * pair was flagged and dropped from the bond entirely; the operator saw one link
 * where two were plugged in, with no explanation anywhere.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { probeExclusionReason } from "../modules/network/connectivity-candidates.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	NETIF_ERR_DUPIPV4,
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
	netIfBuildMsg,
	processIfconfigOutput,
	resetBondOptOut,
	resetNetifSnapshotForTest,
	setBondOptOut,
	setNetifDupIpSuppression,
	setQueueUpdateGwHook,
} from "../modules/network/network-interfaces.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	type BondEntry,
	collisionGroups,
	isMappableEntry,
	renderIpsFile,
	sameMapping,
} from "../modules/streaming/bind-map.ts";
import {
	defaultBindMapWriterDeps,
	defaultSidecarPath,
	publishBondMapping,
	resetBindMapWriter,
} from "../modules/streaming/bind-map-writer.ts";
import { genSrtlaBondEntries } from "../modules/streaming/srtla.ts";
import { createTestTempDir } from "./helpers/test-temp-dir.ts";

const TWIN_IP = "192.168.8.100";

function ifconfigStanza(name: string, ip: string): string {
	return [
		`${name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		`        inet ${ip}  netmask 255.255.255.0  broadcast 192.168.8.255`,
		"        ether 0c:5b:8f:27:9a:64  txqueuelen 1000  (Ethernet)",
		"        RX packets 200  bytes 20000 (20.0 KB)",
		"        TX packets 100  bytes 1000 (1.0 KB)",
	].join("\n");
}

function attachTwins(): void {
	processIfconfigOutput(
		[
			ifconfigStanza("enx0c5b8f279a64", TWIN_IP),
			ifconfigStanza("eth1", TWIN_IP),
			ifconfigStanza("eth0", "192.168.78.132"),
		].join("\n\n"),
	);
}

function iface(over: Partial<NetworkInterface> = {}): NetworkInterface {
	return {
		ip: TWIN_IP,
		tp: 0,
		txb: 0,
		rxb: 0,
		enabled: true,
		error: 0,
		...over,
	};
}

function writerDeps(): ReturnType<typeof defaultBindMapWriterDeps> {
	const dir = createTestTempDir("bindmap-");
	const ips = join(dir, "srtla_ips");
	return defaultBindMapWriterDeps(ips, defaultSidecarPath(ips));
}

const entry = (ip: string, ifname: string, linkId: string): BondEntry => ({
	ip,
	iface: ifname,
	linkId,
});

function resetFixtures(): void {
	resetNetifSnapshotForTest();
	setNetifState({});
	for (const name of ["enx0c5b8f279a64", "eth1", "eth0"]) {
		setNetifDupIpSuppression(name, false);
	}
	resetBondOptOut();
	resetBindMapWriter();
	setQueueUpdateGwHook(null);
}

beforeEach(resetFixtures);
afterEach(resetFixtures);

describe("duplicate-IP policy split", () => {
	test("the twins stay FLAGGED and stay invalid for a source-IP probe", () => {
		attachTwins();
		netIfBuildMsg();

		const netif = getNetworkInterfaces();
		const twinA = netif.enx0c5b8f279a64;
		const twinB = netif.eth1;
		expect(twinA?.error).toBe(NETIF_ERR_DUPIPV4);
		expect(twinB?.error).toBe(NETIF_ERR_DUPIPV4);
		expect(probeExclusionReason(twinA)).toBe("duplicate IPv4 addr");
		expect(probeExclusionReason(twinB)).toBe("duplicate IPv4 addr");
	});

	test("...and become BONDING-ELIGIBLE, producing two same-IP lines", () => {
		attachTwins();
		netIfBuildMsg();

		const entries = genSrtlaBondEntries();
		const twins = entries.filter((e) => e.ip === TWIN_IP);
		expect(twins).toHaveLength(2);
		expect(twins.map((e) => e.iface).sort()).toEqual([
			"enx0c5b8f279a64",
			"eth1",
		]);
		expect(new Set(twins.map((e) => e.linkId)).size).toBe(2);
		expect(renderIpsFile(twins)).toBe(`${TWIN_IP}\n${TWIN_IP}`);
	});

	test("the operator's bond toggle still governs membership", () => {
		attachTwins();
		netIfBuildMsg();

		setBondOptOut("eth1", true);
		const entries = genSrtlaBondEntries();
		expect(entries.filter((e) => e.ip === TWIN_IP)).toHaveLength(1);
		expect(entries.some((e) => e.iface === "eth1")).toBe(false);
	});

	test("a NON-dup error still disqualifies outright", () => {
		expect(isBondCandidate("wlan0", iface({ error: NETIF_ERR_HOTSPOT }))).toBe(
			false,
		);
		expect(
			isBondCandidate(
				"wlan0",
				iface({ error: NETIF_ERR_HOTSPOT | NETIF_ERR_DUPIPV4 }),
			),
		).toBe(false);
		expect(isBondCandidate("eth0", iface({ enabled: false }))).toBe(false);
		expect(isBondCandidate("eth0", iface({ ip: undefined }))).toBe(false);
	});

	test("a link that cannot be DESCRIBED is not made eligible by wishing", () => {
		expect(isMappableEntry(entry(TWIN_IP, "eth0", "lnk_a"))).toBe(true);
		expect(
			isMappableEntry(entry(TWIN_IP, "an-interface-name-too-long", "lnk_a")),
		).toBe(false);
		expect(isMappableEntry(entry(TWIN_IP, "a/b", "lnk_a"))).toBe(false);
		expect(isMappableEntry(entry(TWIN_IP, "eth 0", "lnk_a"))).toBe(false);
		expect(isMappableEntry(entry(TWIN_IP, "eth0", "lnk a"))).toBe(false);
		expect(isMappableEntry(entry("", "eth0", "lnk_a"))).toBe(false);
	});
});

describe("collision groups (what legacy mode loses)", () => {
	test("a same-IP group names its representative and its excluded lines", () => {
		const groups = collisionGroups([
			entry("10.0.0.1", "eth0", "lnk_a"),
			entry(TWIN_IP, "enx0c5b8f279a64", "lnk_b"),
			entry(TWIN_IP, "eth1", "lnk_c"),
		]);
		expect(groups).toEqual([
			{ ip: TWIN_IP, effective_index: 1, excluded_indices: [2] },
		]);
	});

	test("unique links produce no group at all", () => {
		expect(
			collisionGroups([
				entry("10.0.0.1", "eth0", "lnk_a"),
				entry("10.0.0.2", "eth1", "lnk_b"),
			]),
		).toEqual([]);
	});
});

describe("ADR-003 publication protocol", () => {
	test("udev ID_PATH provenance is withheld from the sender while absolute sysfs provenance is kept", async () => {
		const deps = writerDeps();
		const entries: BondEntry[] = [
			{
				...entry(TWIN_IP, "enx0c5b8f279a64", "lnk_aaaaaaaaaaaaaaaa"),
				idPath: "platform-xhci-hcd.0.auto-usb-0:1.3.2",
			},
			{
				...entry(TWIN_IP, "eth1", "lnk_bbbbbbbbbbbbbbbb"),
				idPath: "/sys/devices/platform/xhci-hcd.0.auto/usb1/1-1/1-1.3/1-1.3.1",
			},
		];

		await publishBondMapping(entries, deps);

		const sidecar = JSON.parse(readFileSync(deps.sidecarFile, "utf8"));
		expect(sidecar.links).toEqual([
			{
				link_id: "lnk_aaaaaaaaaaaaaaaa",
				ip: TWIN_IP,
				iface: "enx0c5b8f279a64",
			},
			{
				link_id: "lnk_bbbbbbbbbbbbbbbb",
				ip: TWIN_IP,
				iface: "eth1",
				id_path: "/sys/devices/platform/xhci-hcd.0.auto/usb1/1-1/1-1.3/1-1.3.1",
			},
		]);
	});

	test("the twins produce a coherent pair the sender would accept", async () => {
		const deps = writerDeps();
		const entries = [
			entry(TWIN_IP, "enx0c5b8f279a64", "lnk_aaaaaaaaaaaaaaaa"),
			entry(TWIN_IP, "eth1", "lnk_bbbbbbbbbbbbbbbb"),
		];

		const published = await publishBondMapping(entries, deps);
		expect(published.ok).toBe(true);

		const ipsBytes = readFileSync(deps.ipsFile);
		expect(ipsBytes.toString()).toBe(`${TWIN_IP}\n${TWIN_IP}`);

		const sidecar = JSON.parse(readFileSync(deps.sidecarFile, "utf8"));
		expect(sidecar.schema_version).toBe(1);
		expect(sidecar.generation).toBe(1);
		expect(sidecar.ips_file_sha256).toBe(
			new Bun.CryptoHasher("sha256").update(ipsBytes).digest("hex"),
		);
		expect(sidecar.links).toEqual([
			{
				link_id: "lnk_aaaaaaaaaaaaaaaa",
				ip: TWIN_IP,
				iface: "enx0c5b8f279a64",
			},
			{ link_id: "lnk_bbbbbbbbbbbbbbbb", ip: TWIN_IP, iface: "eth1" },
		]);
	});

	test("the sidecar is not group- or world-writable (the reader refuses those)", async () => {
		const deps = writerDeps();
		await publishBondMapping([entry("10.0.0.1", "eth0", "lnk_a")], deps);
		expect(statSync(deps.sidecarFile).mode & 0o077).toBe(0);
	});

	test("generation advances on mapping changes and stays stable on no-op publication", async () => {
		const deps = writerDeps();
		const first = await publishBondMapping(
			[entry("10.0.0.1", "eth0", "lnk_a")],
			deps,
		);
		// SAME ip bytes, DIFFERENT interface — the digest cannot see this, so only
		// the generation can, and `changed` must still ask for a SIGHUP.
		const second = await publishBondMapping(
			[entry("10.0.0.1", "eth9", "lnk_a")],
			deps,
		);
		const third = await publishBondMapping(
			[entry("10.0.0.1", "eth9", "lnk_a")],
			deps,
		);

		expect(first.ok && first.generation).toBe(1);
		expect(second.ok && second.generation).toBe(2);
		expect(second.changed).toBe(true);
		expect(third.changed).toBe(false);
		expect(third.ok && third.generation).toBe(2);
		expect(third.ok && third.ipsFileSha256).toBe(
			second.ok && second.ipsFileSha256,
		);
	});

	test("overlapping publications cannot reuse a generation or leave the older map on disk", async () => {
		const deps = writerDeps();
		const arriving = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const older = publishBondMapping([entry("10.0.0.1", "eth0", "lnk_a")], {
			...deps,
			async writeFile(path, contents) {
				if (path.startsWith(deps.sidecarFile)) {
					arriving.resolve();
					await release.promise;
				}
				await deps.writeFile(path, contents);
			},
		});
		await arriving.promise;
		let newerWrites = 0;
		const newer = publishBondMapping([entry("10.0.0.1", "eth9", "lnk_a")], {
			...deps,
			async writeFile(path, contents) {
				newerWrites += 1;
				await deps.writeFile(path, contents);
			},
		});
		// An unqueued publication writes before the loop turns; a queued one cannot.
		await new Promise<void>((resolve) => setImmediate(resolve));
		try {
			expect(newerWrites).toBe(0);
		} finally {
			// A red run must not leave the publication queue parked for later tests.
			release.resolve();
		}
		const [first, second] = await Promise.all([older, newer]);
		expect([
			first.ok && first.generation,
			second.ok && second.generation,
		]).toEqual([1, 2]);
		const sidecar = JSON.parse(readFileSync(deps.sidecarFile, "utf8"));
		expect(sidecar.generation).toBe(2);
		expect(sidecar.links).toEqual([
			{ link_id: "lnk_a", ip: "10.0.0.1", iface: "eth9" },
		]);
	});

	test("optional adapter capture completes before either new file is visible", async () => {
		const deps = writerDeps();
		const entries = [entry("10.0.0.1", "eth0", "lnk_a")];
		const steps: string[] = [];
		const capturing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const publication = publishBondMapping(entries, {
			...deps,
			async captureAdapterProof(generation, captured) {
				steps.push(`capture ${generation} ${captured.map((e) => e.linkId)}`);
				capturing.resolve();
				await release.promise;
			},
			async renameFile(from, to) {
				steps.push(to === deps.ipsFile ? "ips" : "sidecar");
				await deps.renameFile(from, to);
			},
		});
		try {
			await Promise.race([publication, capturing.promise]);
			expect(steps).toEqual(["capture 1 lnk_a"]);
		} finally {
			release.resolve();
			await publication;
		}
		expect(steps).toEqual(["capture 1 lnk_a", "ips", "sidecar"]);
	});

	test("a capture that never settles costs only the proof, also for the next publication", async () => {
		const deps = writerDeps();
		let captures = 0;
		const stalled = {
			...deps,
			deadlineMs: 400,
			captureAdapterProof: () => {
				captures += 1;
				return new Promise<void>(() => {});
			},
		};
		const first = await publishBondMapping(
			[entry("10.0.0.1", "eth0", "lnk_a")],
			stalled,
		);
		expect(first.ok && first.generation).toBe(1);
		const second = await publishBondMapping(
			[entry("10.0.0.1", "eth9", "lnk_a")],
			stalled,
		);
		expect(second.ok && second.generation).toBe(2);
		expect(captures).toBe(2);
		expect(JSON.parse(readFileSync(deps.sidecarFile, "utf8")).generation).toBe(
			2,
		);
	});

	test("a capture hook that throws before it returns still publishes the map", async () => {
		const deps = writerDeps();
		const result = await publishBondMapping(
			[entry("10.0.0.1", "eth0", "lnk_a")],
			{
				...deps,
				captureAdapterProof: () => {
					throw new Error("synchronous hook failure");
				},
			},
		);
		expect(result.ok && result.generation).toBe(1);
	});

	test("unavailable adapter proof still publishes the map", async () => {
		const deps = writerDeps();
		const result = await publishBondMapping(
			[entry("10.0.0.1", "eth0", "lnk_a")],
			{
				...deps,
				async captureAdapterProof() {
					throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
				},
			},
		);
		expect(result.ok && result.generation).toBe(1);
		expect(JSON.parse(readFileSync(deps.sidecarFile, "utf8")).generation).toBe(
			1,
		);
	});

	test("an undescribable link publishes the IP list and retires the sidecar", async () => {
		const deps = writerDeps();
		await publishBondMapping([entry("10.0.0.1", "eth0", "lnk_a")], deps);
		expect(statSync(deps.sidecarFile).isFile()).toBe(true);

		const result = await publishBondMapping(
			[entry("10.0.0.1", "eth0", "lnk_a"), entry("10.0.0.2", "a/b", "lnk_b")],
			deps,
		);

		expect(result.ok).toBe(false);
		expect(!result.ok && result.reason).toBe("unmappable");
		expect(readFileSync(deps.ipsFile, "utf8")).toBe("10.0.0.1\n10.0.0.2");
		expect(() => statSync(deps.sidecarFile)).toThrow();
	});

	test("a failed sidecar write leaves NO stale sidecar behind", async () => {
		const deps = writerDeps();
		let removed = false;
		const failing = {
			...deps,
			writeFile: async (path: string, contents: string) => {
				if (path.startsWith(deps.sidecarFile)) throw new Error("ENOSPC");
				await deps.writeFile(path, contents);
			},
			removeFile: async (path: string) => {
				removed = true;
				await deps.removeFile(path);
			},
		};

		const result = await publishBondMapping(
			[entry("10.0.0.1", "eth0", "lnk_a")],
			failing,
		);

		expect(!result.ok && result.reason).toBe("sidecar_write_failed");
		expect(removed).toBe(true);
		expect(readFileSync(deps.ipsFile, "utf8")).toBe("10.0.0.1");
	});

	test("A4 a failed IP write owes no reload and preserves the applied comparison", async () => {
		const deps = writerDeps();
		const entries = [entry("192.0.2.2", "eth9", "lnk_7b0bd35950ec673f")];
		const failing = {
			...deps,
			writeFile: async (path: string, contents: string) => {
				if (path.startsWith(deps.ipsFile)) throw new Error("IP write failure");
				await deps.writeFile(path, contents);
			},
		};

		const first = await publishBondMapping(entries, failing);
		const second = await publishBondMapping(entries, deps);
		const third = await publishBondMapping(entries, deps);
		console.log(
			"A4",
			JSON.stringify([first.changed, second.changed, third.changed]),
		);
		expect(first).toEqual({
			ok: false,
			reason: "ips_write_failed",
			changed: false,
		});
		expect(second.changed).toBe(true);
		expect(third.changed).toBe(false);
	});

	test("the session fires SIGHUP off `changed`, not off the IP list", () => {
		// `refreshSrtlaIpAddresses` is private to start(), so the wiring is pinned
		// statically — the same technique cellular-boot-order.test.ts uses for a
		// module it cannot import and run. Keying the reload on an IP-list diff
		// instead would silently skip every mapping-only reload.
		const session = readFileSync(
			new URL("../modules/streaming/streamloop/session.ts", import.meta.url)
				.pathname,
			"utf8",
		);
		// A cleared Wi-Fi mark also reloads (`wifiCarrierReadmissions`), so a
		// link whose fresh bind failed while it was out is bound again.
		expect(session.replace(/\s+/g, " ")).toContain(
			"if ((publication.changed || readmitted) && getIsStreaming()) void restartSrtla();",
		);
	});
});

test("a queued withdrawal is never coalesced into a readmission", async () => {
	const deps = writerDeps();
	let release!: () => void;
	const barrier = new Promise<void>((r) => {
		release = r;
	});
	const writes: string[] = [];
	let first = true;
	const slowed = {
		...deps,
		writeFile: async (path: string, contents: string, target?: string) => {
			if (first) {
				first = false;
				await barrier;
			}
			return deps.writeFile(path, contents, target);
		},
		onSettled: (entries: readonly BondEntry[]) => {
			writes.push(entries.map((e) => e.clatGeneration ?? e.iface).join(","));
		},
	};
	const old = [
		{ ...entry("10.254.0.3", "clat3", "lnk_physical"), clatGeneration: "old" },
	];
	const next = [
		{ ...entry("10.254.0.3", "clat3", "lnk_physical"), clatGeneration: "new" },
	];
	const a = publishBondMapping(old, slowed);
	const withdrawal = publishBondMapping([], slowed);
	const b = publishBondMapping(next, slowed);
	release();
	await Promise.all([a, withdrawal, b]);
	expect(writes).toEqual(["old", "", "new"]);
});

test("a CLAT activation change advances mapping generation with identical IP bytes", async () => {
	const deps = writerDeps();
	const old = [
		{ ...entry("10.254.0.3", "clat3", "lnk_physical"), clatGeneration: "old" },
	];
	const next = [
		{ ...entry("10.254.0.3", "clat3", "lnk_physical"), clatGeneration: "new" },
	];
	expect(sameMapping(old, next)).toBe(false);
	const a = await publishBondMapping(old, deps);
	const b = await publishBondMapping(next, deps);
	expect(a.ok && b.ok && b.generation > a.generation && b.changed).toBe(true);
});

test("source revalidation runs after queued and observer work, before writing", async () => {
	const deps = writerDeps();
	let valid = true;
	const written: string[] = [];
	let registered: readonly BondEntry[] = [];
	await publishBondMapping([entry("10.254.0.3", "clat3", "lnk_physical")], {
		...deps,
		reserve: async () => {
			valid = false;
		},
		prepareEntries: async (entries) => (valid ? entries : []),
		writeFile: async (path, contents, target) => {
			written.push(contents);
			await deps.writeFile(path, contents, target);
		},
		onSettled: (entries) => {
			registered = entries;
		},
	});
	expect(written[0]).toBe("");
	expect(registered).toEqual([]);
});
