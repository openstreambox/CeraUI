import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
	parseQdiscTree,
	parseShaperFilters,
	type ShaperApplyRequest,
	UplinkShaperApplier,
} from "../modules/network/uplink-shaper/index.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/index.ts";
import {
	netnsPrivilegePrefix,
	netnsUnshareFlag,
} from "./helpers/netns-privilege.ts";

/** Same CERALIVE_NETNS_ISOLATED gate as `uplink-shaper-netns.test.ts`. */
const NETNS_ISOLATED = process.env.CERALIVE_NETNS_ISOLATED === "1";

async function exec(argv: readonly string[]): Promise<string> {
	const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(`${argv.join(" ")}: ${stderr.trim()}`);
	}
	return stdout;
}

/** A private network namespace with one veth `wan0`, its root set to fq_codel. */
async function netnsFixture() {
	const fixturePath = fileURLToPath(import.meta.url);
	const privilege = await netnsPrivilegePrefix(fixturePath);
	// `unshare` execs the holder in place, so its pid owns the namespace.
	const holder = Bun.spawn(
		[...privilege, "unshare", netnsUnshareFlag(privilege), "sleep", "30"],
		{ stdout: "ignore", stderr: "ignore" },
	);
	const enter = [
		...privilege,
		"nsenter",
		"-t",
		String(holder.pid),
		...(privilege.length === 0 ? ["-U", "--preserve-credentials"] : []),
		"-n",
	];
	const close = async () => {
		holder.kill();
		await holder.exited;
	};
	try {
		for (let attempt = 0; attempt < 50; attempt += 1) {
			try {
				await exec([...enter, "true"]);
				break;
			} catch {
				await Bun.sleep(20);
			}
		}
		await exec([
			...enter,
			"ip",
			"link",
			"add",
			"wan0",
			"type",
			"veth",
			"peer",
			"name",
			"wan_peer",
		]);
		await exec([
			...enter,
			"tc",
			"qdisc",
			"replace",
			"dev",
			"wan0",
			"root",
			"fq_codel",
		]);
	} catch (error) {
		await close();
		throw error;
	}
	const commands: string[] = [];
	const deps = {
		readQdiscs: async (ifname: string) =>
			parseQdiscTree(
				await exec([...enter, "tc", "qdisc", "show", "dev", ifname]),
			),
		readFilters: async (ifname: string) =>
			parseShaperFilters(
				await exec([
					...enter,
					"tc",
					"filter",
					"show",
					"dev",
					ifname,
					"parent",
					"ca00:",
				]),
			),
		runTc: async (argv: readonly string[]) => {
			commands.push(argv.join(" "));
			await exec([...enter, "tc", ...argv]);
		},
		readBacklog: async () => 0,
	};
	const tree = () => exec([...enter, "tc", "qdisc", "show", "dev", "wan0"]);
	return { enter, commands, deps, tree, close };
}

describe.skipIf(!NETNS_ISOLATED)(
	"uplink shaper transitions — kernel netns semantics",
	() => {
		test("the kernel accepts idle -> streaming -> idle -> streaming without a stale tree", async () => {
			const {
				enter,
				commands,
				deps: applierDeps,
				tree,
				close,
			} = await netnsFixture();
			try {
				const applier = new UplinkShaperApplier(applierDeps);
				const uplinks = [
					{
						ifname: "wan0",
						mark: stableUplinkMark("wan-a"),
						capBps: 4_000_000,
					},
				];
				const idle: ShaperApplyRequest = { mode: "idle", uplinks };
				const streaming: ShaperApplyRequest = { mode: "streaming", uplinks };

				await applier.apply(idle);
				expect(await tree()).toMatch(/^qdisc fq_codel ca00: root/m);

				await applier.apply(streaming);
				expect(commands).toContain("qdisc del dev wan0 root handle ca00:");
				const streamingTree = await tree();
				expect(streamingTree).toMatch(/^qdisc prio ca00: root/m);
				expect(streamingTree).toMatch(/ parent ca00:1/m);
				expect(streamingTree).toMatch(/ ca20: parent ca00:2/m);

				const before = commands.length;
				await applier.apply(streaming);
				expect(commands.length).toBe(before);

				// Real tc output matches the planned tree: a restart rebuilds nothing.
				const restarted = new UplinkShaperApplier({
					readQdiscs: applierDeps.readQdiscs,
					readFilters: applierDeps.readFilters,
					runTc: applierDeps.runTc,
					readBacklog: async () => 0,
				});
				commands.length = 0;
				await restarted.apply(streaming);
				expect(commands).not.toContain("qdisc del dev wan0 root handle ca00:");

				// A moved mark leaves one filter, and a child removed outside the
				// shaper comes back.
				const moved = [{ ...uplinks[0], mark: stableUplinkMark("wan-b") }];
				await restarted.apply({ mode: "streaming", uplinks: moved });
				const filters = parseShaperFilters(
					await exec([
						...enter,
						"tc",
						"filter",
						"show",
						"dev",
						"wan0",
						"parent",
						"ca00:",
					]),
				);
				expect(filters).toHaveLength(1);
				await exec([
					...enter,
					"tc",
					"qdisc",
					"del",
					"dev",
					"wan0",
					"parent",
					"ca00:2",
				]);
				await restarted.apply({ mode: "streaming", uplinks: moved });
				expect(await tree()).toMatch(/ ca20: parent ca00:2/m);

				await applier.apply(idle);
				const idleTree = await tree();
				expect(idleTree).toMatch(/^qdisc fq_codel ca00: root/m);
				expect(idleTree).not.toMatch(/parent ca00:/);

				await applier.apply(streaming);
				expect(await tree()).toMatch(/^qdisc prio ca00: root/m);

				await applier.teardown();
				const restored = await tree();
				expect(restored).not.toMatch(/ ca00: /);
				// The veth was never up, so tc lists no root after the delete and
				// the recorded fq_codel is added back.
				expect(commands.at(-1)).toBe(
					"qdisc add dev wan0 root handle ca0f: fq_codel",
				);
				expect(restored).toMatch(/^qdisc fq_codel \S+ root/m);
			} finally {
				await close();
			}
		}, 20_000);

		test("the kernel refuses the restore over a root installed after the delete", async () => {
			const { enter, deps, tree, close } = await netnsFixture();
			try {
				const tbf = [
					...enter,
					"tc",
					"qdisc",
					"replace",
					"dev",
					"wan0",
					"root",
					"handle",
					"1:",
					"tbf",
					"rate",
					"1mbit",
					"burst",
					"32kbit",
					"latency",
					"400ms",
				];
				let raced = false;
				const applier = new UplinkShaperApplier({
					...deps,
					runTc: async (argv) => {
						if (argv[1] === "add" && !raced) {
							raced = true;
							await exec(tbf);
						}
						await deps.runTc(argv);
					},
				});
				const uplinks = [
					{
						ifname: "wan0",
						mark: stableUplinkMark("wan-a"),
						capBps: 4_000_000,
					},
				];
				await applier.apply({ mode: "streaming", uplinks });
				expect(await tree()).toMatch(/^qdisc prio ca00: root/m);

				await expect(applier.teardown()).rejects.toThrow();
				expect(await tree()).toMatch(/^qdisc tbf 1: root/m);
				expect(Object.keys(applier.recordedRoots())).toEqual(["wan0"]);

				await applier.teardown();
				expect(await tree()).toMatch(/^qdisc tbf 1: root/m);
				expect(applier.recordedRoots()).toEqual({});
			} finally {
				await close();
			}
		}, 20_000);
	},
);
