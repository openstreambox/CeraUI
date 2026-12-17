import fs from "node:fs";
import path from "node:path";
import { run } from "../../helpers/run";
import { setup } from "../setup";
import { LENDING_DIRECTORY, type LendingDeps } from "./lending";

const UNIT = "moblink-lend.service";
const STATUS_FILE = "/run/moblink-lend/status.json";
const STATUS_MAX_BYTES = 256 * 1024;

export function lendingInstalled(): boolean {
	return (
		Bun.which("moblink-lend") !== null &&
		["/usr/lib/systemd/system", "/lib/systemd/system", "/etc/systemd/system"]
			.map((directory) => path.join(directory, UNIT))
			.some((file) => fs.existsSync(file))
	);
}

export const hasEncoder = () => setup.engine !== "none";

/**
 * A USB 3 hub is two hubs to the kernel, one per bus, so the same socket is
 * `3-1.1.3` for a slow device and `4-1.1.3` for a fast one. A modem can change
 * between the two when it starts again, and the service takes either name.
 */
export function otherUsbName(
	port: string,
	devices = "/sys/bus/usb/devices",
): string | undefined {
	const [, parent, socket] = /^(\d+-\d+(?:\.\d+)*)\.(\d+)$/.exec(port) ?? [];
	const [, bus, rootSocket] = /^(\d+)-(\d+)$/.exec(port) ?? [];
	const hub = parent ?? (bus && `usb${bus}`);
	if (!hub) return undefined;
	try {
		const peer = path.basename(
			fs.readlinkSync(
				path.join(
					devices,
					hub,
					parent ? `${hub}:1.0` : `${bus}-0:1.0`,
					`${hub}-port${socket ?? rootSocket}`,
					"peer",
				),
			),
		);
		const [, otherHub, otherSocket] = /^(.+)-port(\d+)$/.exec(peer) ?? [];
		if (!otherHub) return undefined;
		return otherHub.startsWith("usb")
			? `${otherHub.slice(3)}-${otherSocket}`
			: `${otherHub}.${otherSocket}`;
	} catch {
		return undefined;
	}
}

/** The lending service as its package installs it. */
export const lendingService = {
	directory: LENDING_DIRECTORY,
	readReport: () => {
		try {
			if (fs.statSync(STATUS_FILE).size > STATUS_MAX_BYTES) return undefined;
			return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
		} catch {
			return undefined;
		}
	},
	listModems: async () =>
		JSON.parse(
			await run("moblink-lend", ["modems", "--json"], {
				timeout: 5000,
				quiet: true,
			}),
		),
	otherName: otherUsbName,
	restart: async () => {
		await run("systemctl", ["restart", UNIT], { timeout: 20_000 });
	},
} satisfies Partial<LendingDeps>;

/** Changes nothing else in its settings, and ends the lending at once. */
export const switchLendingOff = () =>
	run("moblink-lend", ["off"], { timeout: 20_000 });

/** Also takes back a start that systemd has not got to yet. */
export const stopLending = () =>
	run("systemctl", ["stop", UNIT], { timeout: 20_000 });
