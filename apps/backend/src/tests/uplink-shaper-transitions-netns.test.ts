import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
	parseRootQdisc,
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

describe.skipIf(!NETNS_ISOLATED)(
	"uplink shaper transitions — kernel netns semantics",
	() => {
		test("the kernel accepts idle -> streaming -> idle -> streaming without a stale tree", async () => {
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
				const commands: string[] = [];
				const applier = new UplinkShaperApplier({
					readRoot: async (ifname) =>
						parseRootQdisc(
							await exec([...enter, "tc", "qdisc", "show", "dev", ifname]),
						),
					runTc: async (argv) => {
						commands.push(argv.join(" "));
						await exec([...enter, "tc", ...argv]);
					},
					readBacklog: async () => 0,
				});
				const tree = () =>
					exec([...enter, "tc", "qdisc", "show", "dev", "wan0"]);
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

				await applier.apply(idle);
				const idleTree = await tree();
				expect(idleTree).toMatch(/^qdisc fq_codel ca00: root/m);
				expect(idleTree).not.toMatch(/parent ca00:/);

				await applier.apply(streaming);
				expect(await tree()).toMatch(/^qdisc prio ca00: root/m);

				await applier.teardown();
				expect(await tree()).not.toMatch(/ ca00: /);
			} finally {
				holder.kill();
				await holder.exited;
			}
		}, 20_000);
	},
);
