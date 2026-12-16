import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type LendingDeps, parseLendingSettings } from "./lending";

/**
 * DEV ONLY (`CERAUI_MOCK_MODEM_LENDING=1`): a lending service that answers from
 * the settings file it is given. The password picks the story:
 *  - contains `wrong`: the stream refuses it
 *  - contains `silent`: logged in for two minutes, nothing came through
 *  - contains `blocked`: the stream sends, nothing comes back
 *  - contains `unplugged`: the second modem is not plugged in
 *  - anything else: the first modem carries, the second is ready
 */
export function createMockLendingDeps(
	isStreaming: () => boolean,
): Omit<LendingDeps, "encoder" | "idle" | "health" | "later"> {
	const data = process.env.CERALIVE_DATA_DIR?.trim();
	const directory = path.join(
		data || fs.mkdtempSync(path.join(os.tmpdir(), "ceraui-mock-lending-")),
		"moblink-lend",
	);
	const modems = [
		{ port: "3-1.1", interface: "usb0", label: "Quectel RM520N-GL" },
		{ port: "3-1.2", interface: "usb1", label: "Quectel RM520N-GL" },
	] as const;
	const settings = () => {
		try {
			return parseLendingSettings(
				fs.readFileSync(path.join(directory, "settings"), "utf8"),
			);
		} catch {
			return undefined;
		}
	};
	const plugged = () =>
		settings()?.password?.includes("unplugged")
			? modems.slice(0, 1)
			: [...modems];

	return {
		directory,
		installed: () => true,
		restart: async () => undefined,
		old: { handOver: async () => undefined, stop: async () => undefined },
		now: Date.now,
		listModems: async () => plugged(),
		readReport: () => {
			const current = settings();
			if (!current?.enabled || current.password === undefined) return undefined;
			const updated = Math.floor(Date.now() / 1000);
			const { password } = current;
			const addresses =
				current.streams === "auto" ? ["192.0.2.10"] : current.streams;
			const state = (index: number) => {
				if (password.includes("wrong")) return "wrong-password";
				if (password.includes("silent")) return "connected";
				if (password.includes("blocked")) return "no-reply";
				return index === 0 ? "carrying" : "standby";
			};
			const lent = modems.filter(
				({ port }) => current.modems === "all" || current.modems.includes(port),
			);
			return {
				version: 1,
				updated,
				state: isStreaming()
					? "paused"
					: password.includes("wrong")
						? "waiting"
						: "lending",
				message: null,
				streams: addresses.map((address) => ({ address, problem: null })),
				modems: lent.map((modem, index) => {
					if (!plugged().includes(modem))
						return { ...modem, interface: null, label: null, state: "absent" };
					const carrying = state(index) === "carrying";
					const last_reply =
						carrying || state(index) === "standby" ? updated : null;
					return {
						...modem,
						state: state(index),
						last_reply,
						up_kbps: carrying ? 4200 : 0,
						down_kbps: carrying ? 90 : 0,
						links: addresses.map((stream) => ({
							stream,
							state: state(index),
							connected_since: updated - 120,
							last_reply,
						})),
					};
				}),
			};
		},
	};
}
