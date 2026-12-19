import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type LendingDeps, parseLendingSettings } from "./lending";

/**
 * DEV ONLY (`CERAUI_MOCK_MODEM_LENDING=1`): a lending service that answers from
 * the settings file it is given. The password picks the story:
 *  - contains `wrong`: the stream refuses it
 *  - contains `silent`: logged in for two minutes, nothing came through
 *  - contains `blocked`: the stream sends, nothing comes back, and it logs the
 *    modem out and in again every 40 s
 *  - contains `unplugged`: the second modem is not plugged in
 *  - contains `phone`: a phone is plugged in too, lent only when it is chosen
 *  - anything else: the first modem carries, the second is ready
 */
export function createMockLendingDeps(
	isStreaming: () => boolean,
): Omit<LendingDeps, "installed" | "health"> {
	const data = process.env.CERALIVE_DATA_DIR?.trim();
	const directory = path.join(
		data || fs.mkdtempSync(path.join(os.tmpdir(), "ceraui-mock-lending-")),
		"moblink-lend",
	);
	const modems = [
		{ port: "3-1.1", interface: "usb0", label: "Quectel RM520N-GL" },
		{ port: "3-1.2", interface: "usb1", label: "Quectel RM520N-GL" },
	].map((modem) => ({ name: modem.port, ...modem }));
	const phone = {
		name: "3-1.3@04e8:6863",
		port: "3-1.3",
		interface: "usb3",
		label: "Android phone",
	};
	const settings = () => {
		try {
			return parseLendingSettings(
				fs.readFileSync(path.join(directory, "settings"), "utf8"),
			);
		} catch {
			return undefined;
		}
	};
	const story = (word: string) => settings()?.password?.includes(word) === true;
	const plugged = () => [
		...(story("unplugged") ? modems.slice(0, 1) : modems),
		...(story("phone") ? [{ ...phone, in_all: false }] : []),
	];

	return {
		directory,
		restart: async () => undefined,
		old: { handOver: async () => undefined, stop: async () => undefined },
		now: Date.now,
		listModems: async () => plugged(),
		otherName: () => undefined,
		readReport: () => {
			const current = settings();
			if (!current?.enabled || current.password === undefined) return undefined;
			const updated = Math.floor(Date.now() / 1000);
			const { password } = current;
			const addresses =
				current.streams === "auto" ? ["192.0.2.10"] : current.streams;
			const blocked = password.includes("blocked");
			const sinceLogin = updated % 40;
			const sinceSent = (sinceLogin + 10) % 40;
			const state = (index: number) => {
				if (password.includes("wrong")) return "wrong-password";
				if (password.includes("silent")) return "connected";
				if (blocked)
					return sinceLogin < 10
						? "connected"
						: sinceLogin < 30
							? "no-reply"
							: "connecting";
				return index === 0 ? "carrying" : "standby";
			};
			const lent = [...modems, phone].filter(({ name }) =>
				current.modems === "all"
					? name !== phone.name
					: current.modems.includes(name),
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
					if (!plugged().some(({ name }) => name === modem.name))
						return {
							...modem,
							interface: null,
							label: "modem",
							state: "absent",
						};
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
							connected_since: !blocked
								? updated - 120
								: sinceLogin < 30
									? updated - sinceLogin
									: null,
							last_sent: blocked
								? updated - (sinceSent < 20 ? sinceSent : 0)
								: last_reply,
							last_reply,
						})),
					};
				}),
			};
		},
	};
}
