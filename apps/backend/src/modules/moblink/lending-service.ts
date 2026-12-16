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

/** A box without one has the single-password screen instead of the page. */
export const hasEncoder = () => setup.engine !== "none";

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
	restart: async () => {
		await run("systemctl", ["restart", UNIT], { timeout: 20_000 });
	},
} satisfies Partial<LendingDeps>;
