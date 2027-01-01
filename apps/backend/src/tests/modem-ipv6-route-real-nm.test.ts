/**
 * What is bound to a modem finds that modem's IPv6 route, and nothing else does.
 *
 * The real NetworkManager applies the profile fields of two modems and of a
 * wired link that has IPv6 too. `ip route get ... from ... oif ...` then asks
 * the kernel what it asks itself for every packet of a bound socket.
 */
import { expect, test } from "bun:test";
import { readlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runTestCommand } from "./helpers/run-test-command.ts";

const child = process.env.CERALIVE_NM_PROFILE_CHILD === "1";
const binaries = ["unshare", "mount", "NetworkManager", "nmcli", "dbus-daemon"];
const missing = binaries.filter((binary) => !Bun.which(binary));
const probe =
	child || missing.length
		? undefined
		: await runTestCommand(["unshare", "-Urnm", "true"]);
const unavailable =
	missing.length > 0 || (probe !== undefined && probe.code !== 0);
if (!child && unavailable && process.env.CERALIVE_REQUIRE_REAL_NM === "1")
	throw new Error("Required real-NM namespace capability unavailable");

const MODEMS = { wwu1u3i4: "2001:db8:3::2", wwu1u4i4: "2001:db8:4::2" };
const WIRED = { eth9: "2001:db8:9::2" };

async function command(...argv: string[]): Promise<string> {
	const result = await runTestCommand(argv);
	if (result.code !== 0) throw new Error(`${argv.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

/** The link a packet to the Internet takes; undefined when no route exists. */
async function linkFor(
	...selector: readonly string[]
): Promise<string | undefined> {
	const result = await runTestCommand([
		...["ip", "-6", "route", "get", "2001:db8:ffff::53"],
		...selector,
	]);
	return / dev (\S+)/.exec(result.stdout)?.[1];
}

(unavailable ? test.skip : test)(
	unavailable
		? "modem IPv6 route: unavailable namespace/runtime"
		: "only what is bound to a modem uses its IPv6 route",
	async () => {
		if (!child) {
			const result = await runTestCommand(
				[
					"unshare",
					"-Urnm",
					"bash",
					fileURLToPath(
						new URL("./fixtures/cellular-profile-netns.sh", import.meta.url),
					),
					fileURLToPath(import.meta.url),
				],
				{
					env: {
						CELLULAR_HOST_NETNS: readlinkSync("/proc/self/ns/net"),
						CELLULAR_HOST_MNTNS: readlinkSync("/proc/self/ns/mnt"),
						CELLULAR_BUN: process.execPath,
						CELLULAR_UNMANAGED: "interface-name:far-*",
					},
				},
			);
			expect(result.code, result.stdout + result.stderr).toBe(0);
			return;
		}
		const { bearerIpFamilyFields, convergeBearerIpFamily } = await import(
			"../modules/modems/bearer-ip-family.ts"
		);
		const { nmConnGetFields, nmConnSetFields } = await import(
			"../modules/network/network-manager.ts"
		);

		// A stored rule reads back the way it was written.
		const uuid = process.env.CERALIVE_PROFILE_UUID;
		if (!uuid) throw new Error("Missing synthetic profile");
		const converge = () =>
			convergeBearerIpFamily(
				uuid,
				"ipv4v6",
				{ getFields: nmConnGetFields, setFields: nmConnSetFields },
				"wwu1u4i4",
			);
		expect(await converge()).toBe("updated");
		expect(await converge()).toBe("unchanged");

		for (const [name, address] of Object.entries({ ...MODEMS, ...WIRED })) {
			const far = `far-${name}`;
			await command(
				...["ip", "link", "add", name, "type", "veth", "peer", "name", far],
			);
			await command("ip", "link", "set", far, "up");
			const fields = {
				...(name in MODEMS ? bearerIpFamilyFields("ipv4v6", name) : {}),
				// Nobody answers DHCP or advertises a router here.
				"ipv4.method": "disabled",
				"ipv6.method": "manual",
				"ipv6.addresses": `${address}/64`,
				"ipv6.gateway": "fe80::1",
			};
			await command(
				...["nmcli", "con", "add", "type", "ethernet", "ifname", name],
				...["con-name", name, "autoconnect", "no"],
				...Object.entries(fields).flat(),
			);
			await command("nmcli", "--wait", "15", "con", "up", name);
		}

		for (const [name, address] of Object.entries(MODEMS)) {
			expect(await linkFor("oif", name)).toBe(name);
			expect(await linkFor("from", address, "oif", name)).toBe(name);
		}
		expect(await linkFor()).toBe("eth9");

		// Without the wired link there is still no default route for the rest.
		await command("ip", "link", "del", "eth9");
		expect(await linkFor()).toBeUndefined();
		expect(await linkFor("oif", "wwu1u3i4")).toBe("wwu1u3i4");
	},
	30_000,
);
