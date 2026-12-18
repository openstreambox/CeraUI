import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MoblinkLending } from "@ceraui/rpc/schemas";
import { logger } from "../helpers/logger";
import { collectHeldSecrets } from "../modules/device-logs/bundle-data";
import * as lendingModule from "../modules/moblink/lending";
import {
	formatLendingSettings,
	heldLendingPassword,
	type LendingDeps,
	lendingSwitchedOn,
	ModemLending,
	parseLendingSettings,
	restoreRelay,
} from "../modules/moblink/lending";
import { otherUsbName } from "../modules/moblink/lending-service";
import { MoblinkOwner } from "../modules/moblink/owner";
import { CarryingTracker } from "../modules/system/carrying";
import { decideDisruptiveAction } from "../modules/system/disruptive-action-gate";
import { deriveStreamLiveness } from "../modules/system/stream-liveness-source";

const NOW = 1_700_000_000;
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

const USB = [
	{ port: "3-1.1", interface: "usb0", label: "Quectel RM520N-GL" },
	{ port: "3-1.2", interface: "usb1", label: "Quectel RM520N-GL" },
].map((modem) => ({ name: modem.port, ...modem }));
const PHONE = {
	name: "3-1.3@04e8:6863",
	port: "3-1.3",
	interface: "usb2",
	label: "phone",
};
const AUTO = { streams: "auto", modems: "all" } as const;

function fixture(overrides: Partial<LendingDeps> = {}) {
	const root = mkdtempSync(join(tmpdir(), "modem-lending-"));
	roots.push(root);
	const calls: string[] = [];
	const state = {
		installed: true,
		report: undefined as unknown,
		modems: USB as unknown,
		restartFails: false,
		/** What the service has against the settings it is started with. */
		refusal: undefined as string | undefined,
		now: NOW * 1000,
	};
	const oldDirectory = join(root, "old");
	const old = new MoblinkOwner({
		directory: oldDirectory,
		available: () => true,
		running: () => false,
		idle: () => true,
		start: () => {},
		stop: async () => {},
	});
	const directory = join(root, "moblink-lend");
	const lending = new ModemLending({
		directory,
		installed: () => state.installed,
		readReport: () => state.report,
		listModems: async () => {
			calls.push("list");
			if (state.modems instanceof Error) throw state.modems;
			return state.modems;
		},
		otherName: (port) => {
			const [, bus, socket] = /^([34])(-1\..+)$/.exec(port) ?? [];
			return bus && `${7 - Number(bus)}${socket}`;
		},
		restart: async () => {
			calls.push("restart");
			if (state.refusal !== undefined) {
				const updated = statSync(join(directory, "settings")).mtimeMs / 1000;
				state.report = report({
					state: "error",
					updated: Math.ceil(updated),
					message: state.refusal,
				});
			}
			if (state.restartFails || state.refusal !== undefined)
				throw new Error("unit failed");
		},
		old: {
			handOver: (keep) => old.handOver(keep),
			stop: async () => {
				calls.push("stop-old");
			},
		},
		health: (bad) => {
			calls.push(bad ? "degraded" : "healthy");
		},
		now: () => state.now,
		...overrides,
	});
	const file = join(directory, "settings");
	/** Between two changes, as after a restart of this backend. */
	const marker = join(directory, ".not-applied");
	return {
		lending,
		old,
		state,
		calls,
		directory,
		file,
		marker,
		oldFile: join(oldDirectory, "credential"),
		/** A settings file written by hand, older than the reports below. */
		byHand(text: string) {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeFileSync(file, text, { mode: 0o600 });
			utimesSync(file, NOW - 600, NOW - 600);
		},
	};
}

function report(change: Record<string, unknown> = {}) {
	return {
		version: 1,
		updated: NOW - 1,
		state: "lending",
		message: null,
		streams: [{ address: "ws://192.0.2.10:7777", found: "set", problem: null }],
		modems: [],
		...change,
	};
}
function modem(
	index: 0 | 1,
	state: string,
	change: Record<string, unknown> = {},
) {
	const last_reply = ["carrying", "standby"].includes(state) ? NOW - 2 : null;
	return {
		...USB[index],
		state,
		last_reply,
		up_kbps: 0,
		down_kbps: 0,
		links: [
			{
				stream: "ws://192.0.2.10:7777",
				state,
				connected_since: NOW - 91,
				last_reply,
			},
		],
		...change,
	};
}
const row = (view: MoblinkLending, name: string) =>
	view.modems?.find((entry) => entry.name === name);

describe("settings file", () => {
	test("saving writes exactly the service's format, private and atomically", async () => {
		const f = fixture();
		expect(
			await f.lending.set({
				enabled: true,
				password: "p=ss #1 word",
				streams: ["192.0.2.10", "192.0.2.11:7800"],
				modems: ["3-1.1"],
			}),
		).toEqual({ success: true });
		expect(readFileSync(f.file, "utf8")).toBe(
			[
				"# Saving in the web interface replaces this file.",
				"LEND=on",
				"PASSWORD=p=ss #1 word",
				"STREAMS=192.0.2.10 192.0.2.11:7800",
				"MODEMS=3-1.1",
				"",
			].join("\n"),
		);
		expect(statSync(f.file).mode & 0o7777).toBe(0o600);
		expect(statSync(f.directory).mode & 0o7777).toBe(0o700);
		expect(readdirSync(f.directory)).toEqual(["settings"]);
		expect(f.calls).toEqual(["stop-old", "restart", "healthy"]);
	});

	test("what is written reads back the same", () => {
		const settings = {
			enabled: true,
			password: "two words",
			streams: ["192.0.2.10:7800"],
			modems: ["3-1.1", PHONE.name, "wwan0"],
		};
		for (const change of [
			{},
			{ password: "😀".repeat(128) },
			{ modems: Array.from({ length: 32 }, (_, i) => `usb${i}`) },
			{ enabled: false, streams: [], modems: [] },
		]) {
			const written = { ...settings, ...change };
			expect(parseLendingSettings(formatLendingSettings(written))).toEqual({
				...written,
				invalid: false,
			});
		}
	});

	test("turning off keeps everything else, also what the service refuses", async () => {
		const f = fixture();
		const password = "😀".repeat(65);
		const modems = Array.from({ length: 33 }, (_, i) => `usb${i}`);
		f.byHand(
			`LEND=on\nPASSWORD=${password}\nMODEMS=${modems.join(" ")} usb0\n`,
		);
		expect((await f.lending.status()).settings_invalid).toBe(true);
		await f.lending.set({ enabled: false });
		expect(parseLendingSettings(readFileSync(f.file, "utf8"))).toEqual({
			enabled: false,
			password,
			streams: "auto",
			modems,
			invalid: true,
		});
	});

	test("comments, spacing and defaults follow the service", () => {
		expect(
			parseLendingSettings("# note\n\n LEND = on \r\nPASSWORD= a b \n"),
		).toEqual({
			enabled: true,
			password: "a b",
			streams: "auto",
			modems: "all",
			invalid: false,
		});
		expect(parseLendingSettings("")).toMatchObject({
			enabled: false,
			invalid: false,
		});
	});

	test("a byte order mark belongs to the password, as for the service", () => {
		const password = "\uFEFFsecret\uFEFF";
		const text = formatLendingSettings({ ...AUTO, enabled: false, password });
		expect(parseLendingSettings(text)).toMatchObject({
			password,
			invalid: false,
		});
	});

	test("a value that does not fit marks the file and keeps the rest", () => {
		const kept = { enabled: true, password: "secret" };
		for (const line of [
			"LEND=off",
			"COLOUR=red",
			"no equals sign",
			"STREAMS=phone.local",
			"MODEMS=../etc",
			`STREAMS=${Array.from({ length: 9 }, (_, i) => `192.0.2.${i + 1}`).join(" ")}`,
		])
			expect(
				parseLendingSettings(`LEND=on\nPASSWORD=secret\n${line}\n`),
			).toMatchObject({ ...kept, invalid: true });
		expect(
			parseLendingSettings(`LEND=on\nPASSWORD=${"x".repeat(129)}`),
		).toMatchObject({ enabled: true, password: undefined, invalid: true });
	});

	test("a list without anything usable never becomes everything", () => {
		for (const modems of ["", "../etc", "eth0/1 a;b"])
			expect(
				parseLendingSettings(`LEND=on\nPASSWORD=secret\nMODEMS=${modems}\n`),
			).toMatchObject({ modems: [], streams: "auto", invalid: true });
		for (const streams of ["", "phone.local"])
			expect(
				parseLendingSettings(`LEND=on\nPASSWORD=secret\nSTREAMS=${streams}\n`),
			).toMatchObject({ streams: [], modems: "all", invalid: true });
	});

	test("such a file needs a choice to lend, but none to be turned off", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=kept\nMODEMS=\n");
		expect(await f.lending.status()).toMatchObject({
			state: "error",
			settings: { modems: [] },
		});
		expect(await f.lending.set({ enabled: true })).toEqual({
			success: false,
			error: "failed",
		});
		expect(readFileSync(f.file, "utf8")).toContain("MODEMS=\n");
		expect(f.calls).not.toContain("restart");

		// Off stays off without a choice, and turning on still asks for one. The
		// service takes an empty value while it is off, and refuses to turn it on.
		for (let save = 0; save < 2; save++) {
			expect(await f.lending.set({ enabled: false })).toEqual({
				success: true,
			});
			const text = readFileSync(f.file, "utf8");
			expect(text).toMatch(/^LEND=off$/m);
			expect(text).toMatch(/^MODEMS=$/m);
			const { state, settings, settings_invalid } = await f.lending.status();
			expect(settings_invalid).toBeUndefined();
			expect(state).toBe("off");
			expect(settings).toMatchObject({ modems: [], streams: "auto" });
		}
		expect(await f.lending.set({ enabled: true })).toEqual({
			success: false,
			error: "failed",
		});
		const modems = ["3-1.1"];
		expect(await f.lending.set({ enabled: true, modems })).toEqual({
			success: true,
		});
		expect(parseLendingSettings(readFileSync(f.file, "utf8"))).toEqual({
			enabled: true,
			password: "kept",
			streams: "auto",
			modems,
			invalid: false,
		});
	});

	test("the same for streamers, and only while lending is off", () => {
		const text = formatLendingSettings({
			enabled: false,
			password: "kept",
			streams: [],
			modems: "all",
		});
		expect(text).toMatch(/^STREAMS=$/m);
		expect(parseLendingSettings(text)).toMatchObject({
			streams: [],
			modems: "all",
			invalid: false,
		});
		expect(
			parseLendingSettings(text.replace("LEND=off", "LEND=on")),
		).toMatchObject({ streams: [], invalid: true });
	});

	test("an empty password field keeps the stored password, also in a damaged file", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=kept\nCOLOUR=red\n");
		expect((await f.lending.status()).settings_invalid).toBe(true);
		expect(await f.lending.set({ enabled: true, ...AUTO })).toEqual({
			success: true,
		});
		expect(parseLendingSettings(readFileSync(f.file, "utf8"))).toMatchObject({
			password: "kept",
			invalid: false,
		});
	});

	test("turning on without any password is refused before anything is written", async () => {
		const f = fixture();
		expect(await f.lending.set({ enabled: true, ...AUTO })).toEqual({
			success: false,
			error: "password-required",
		});
		expect(existsSync(f.directory)).toBe(false);
		expect(f.calls).toEqual([]);
	});

	test("turning off keeps the password for the next time", async () => {
		const f = fixture();
		const chosen = { streams: ["192.0.2.10"], modems: ["3-1.1"] };
		await f.lending.set({ enabled: true, password: "kept", ...chosen });
		await f.lending.set({ enabled: false });
		expect((await f.lending.status()).settings).toEqual({
			enabled: false,
			password_set: true,
			...chosen,
		});
		expect(readFileSync(f.file, "utf8")).toContain("LEND=off");
	});

	test("a link in place of the file or directory is never followed", async () => {
		const f = fixture();
		const elsewhere = join(f.directory, "..", "elsewhere");
		writeFileSync(elsewhere, "LEND=on\nPASSWORD=other\n");
		mkdirSync(f.directory, { mode: 0o700 });
		symlinkSync(elsewhere, f.file);
		const view = await f.lending.status();
		expect(view).toMatchObject({ settings_invalid: true, state: "error" });
		expect(view.settings?.password_set).toBe(false);
		expect(
			await f.lending.set({ enabled: true, password: "secret", ...AUTO }),
		).toEqual({ success: false, error: "failed" });
		expect(readFileSync(elsewhere, "utf8")).toContain("other");

		rmSync(f.directory, { recursive: true });
		symlinkSync(tmpdir(), f.directory);
		expect(
			await f.lending.set({ enabled: true, password: "secret", ...AUTO }),
		).toEqual({ success: false, error: "failed" });
		expect(f.calls).not.toContain("restart");
	});

	test("a directory open to others is closed on saving", async () => {
		const f = fixture();
		mkdirSync(f.directory);
		chmodSync(f.directory, 0o755);
		await f.lending.set({ enabled: true, password: "secret", ...AUTO });
		expect(statSync(f.directory).mode & 0o7777).toBe(0o700);
	});

	test("turned off but not restarted stays visible until a restart succeeds", async () => {
		const f = fixture();
		await f.lending.set({ enabled: true, password: "secret", ...AUTO });
		f.state.report = report({ modems: [modem(0, "carrying")] });
		expect((await f.lending.status()).not_applied).toBeUndefined();

		f.state.restartFails = true;
		expect(await f.lending.set({ enabled: false })).toEqual({
			success: false,
			error: "restart-failed",
		});
		expect(readFileSync(f.file, "utf8")).toContain("LEND=off");
		expect(f.calls.at(-1)).toBe("degraded");
		// The service still lends by the settings before.
		expect(await f.lending.status()).toMatchObject({
			not_applied: true,
			state: "lending",
			settings: { enabled: false },
		});

		f.state.restartFails = false;
		expect(await f.lending.set({ enabled: false })).toEqual({ success: true });
		expect((await f.lending.status()).not_applied).toBeUndefined();
		expect(readdirSync(f.directory)).toEqual(["settings"]);
	});

	test("settings the service turns down are told apart from a failed restart", async () => {
		const f = fixture();
		f.state.refusal = 'settings line 5: MODEMS: "eth0" is not a modem';
		expect(
			await f.lending.set({
				enabled: true,
				password: "secret",
				streams: "auto",
				modems: ["eth0"],
			}),
		).toEqual({ success: false, error: "refused" });
		expect(f.calls.at(-1)).toBe("degraded");
		const view = await f.lending.status();
		expect(view).toMatchObject({ state: "error", message: f.state.refusal });
		// It has read them: trying again would not help.
		expect(view.not_applied).toBeUndefined();

		// An earlier refusal says nothing about a restart that fails later.
		f.state.refusal = undefined;
		f.state.restartFails = true;
		f.state.report = report({ state: "error", message: "earlier" });
		expect(await f.lending.set({ enabled: false })).toEqual({
			success: false,
			error: "restart-failed",
		});
		expect((await f.lending.status()).not_applied).toBe(true);
	});

	test("a change cut off before the restart is finished at the next start", async () => {
		const f = fixture();
		f.byHand("LEND=off\nPASSWORD=secret\n");
		writeFileSync(f.marker, "");
		expect((await f.lending.status()).not_applied).toBe(true);
		await f.lending.adopt();
		expect(f.calls).toEqual(["list", "restart", "healthy"]);
		expect(existsSync(f.marker)).toBe(false);
		await f.lending.adopt();
		expect(f.calls).toHaveLength(3);
	});

	test("a change under way is not called unfinished", async () => {
		let restarted = () => {};
		const f = fixture({
			restart: () => new Promise((resolve) => (restarted = resolve)),
		});
		const saving = f.lending.set({
			enabled: true,
			password: "secret",
			...AUTO,
		});
		while (!existsSync(f.file)) await Bun.sleep(1);
		expect(existsSync(f.marker)).toBe(true);
		expect((await f.lending.status()).not_applied).toBeUndefined();
		restarted();
		expect(await saving).toEqual({ success: true });
	});

	test("settings that could not be written leave nothing to finish", async () => {
		const f = fixture();
		mkdirSync(f.file, { recursive: true });
		expect(
			await f.lending.set({ enabled: true, password: "secret", ...AUTO }),
		).toEqual({ success: false, error: "failed" });
		expect(existsSync(f.marker)).toBe(false);
		expect(f.calls).not.toContain("restart");
	});

	test("saves run one after the other", async () => {
		const f = fixture();
		const [first, second] = await Promise.all([
			f.lending.set({ enabled: true, password: "first", ...AUTO }),
			f.lending.set({ enabled: true, ...AUTO, modems: ["3-1.2"] }),
		]);
		expect([first.success, second.success]).toEqual([true, true]);
		expect(readFileSync(f.file, "utf8")).toContain(
			"PASSWORD=first\nSTREAMS=auto\nMODEMS=3-1.2",
		);
	});
});

describe("status", () => {
	test("an image without the service answers that and nothing else", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.installed = false;
		expect(await f.lending.status()).toEqual({ installed: false });
		expect(
			await f.lending.set({ enabled: true, password: "secret", ...AUTO }),
		).toEqual({ success: false, error: "unavailable" });
		expect(f.calls).toEqual([]);
	});

	test("without a settings file lending is off, and the modems are offered", async () => {
		const f = fixture();
		expect(await f.lending.status()).toEqual({
			installed: true,
			settings: { enabled: false, password_set: false, ...AUTO },
			state: "off",
			modems: USB.map((entry) => ({ ...entry, absent: false })),
			streams: [],
		});
	});

	test("the password is in no answer and no log line", async () => {
		const logged: unknown[] = [];
		const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
			spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
				logged.push(args);
				return logger;
			}) as never),
		);
		try {
			const f = fixture();
			f.state.restartFails = true;
			const secret = "lending-sentinel";
			const answers = [
				await f.lending.set({ enabled: true, password: secret, ...AUTO }),
				await f.lending.status(),
			];
			rmSync(f.directory, { recursive: true });
			writeFileSync(f.directory, "in the way");
			answers.push(
				await f.lending.set({ enabled: true, password: secret, ...AUTO }),
			);
			expect(logged.length).toBeGreaterThan(0);
			expect(JSON.stringify([answers, logged])).not.toContain(secret);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	test("a connection alone is not reported as data", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.report = report({
			modems: [
				modem(0, "connected"),
				modem(1, "carrying", { up_kbps: 4200, down_kbps: 80 }),
			],
		});
		const view = await f.lending.status();
		expect(view.state).toBe("lending");
		expect(row(view, "3-1.1")).toMatchObject({
			state: "connected",
			silent_seconds: 90,
		});
		expect(row(view, "3-1.2")).toMatchObject({
			state: "carrying",
			up_kbps: 4200,
			down_kbps: 80,
		});
		expect(row(view, "3-1.2")?.silent_seconds).toBeUndefined();
		expect(view.streams).toEqual([
			{ address: "192.0.2.10", state: "carrying", no_local_route: false },
		]);
	});

	test("without a reply nothing is called working, whatever the word for it", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		for (const state of ["carrying", "standby"]) {
			const claimed = modem(0, state, { up_kbps: 4200 });
			const links = claimed.links.map(({ last_reply: _, ...link }) => link);
			f.state.report = report({
				modems: [{ ...claimed, last_reply: undefined, links }],
			});
			const view = await f.lending.status();
			expect(row(view, "3-1.1")?.state).toBe("unknown");
			expect(view.streams?.[0]?.state).toBe("unknown");
		}
	});

	test("a refused password on one stream shows beside a working other one", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nSTREAMS=192.0.2.10 192.0.2.11\n");
		const links = [
			{
				stream: "192.0.2.10",
				state: "standby",
				connected_since: NOW - 9,
				last_reply: NOW - 1,
			},
			{ stream: "192.0.2.11", state: "wrong-password", connected_since: null },
		];
		f.state.report = report({
			streams: [
				{ address: "192.0.2.10", problem: null },
				{ address: "192.0.2.11", problem: null },
				{ address: "198.51.100.7", problem: "no-local-route" },
			],
			modems: [modem(0, "standby", { links })],
		});
		expect((await f.lending.status()).streams).toEqual([
			{ address: "192.0.2.10", state: "standby", no_local_route: false },
			{ address: "192.0.2.11", state: "wrong-password", no_local_route: false },
			{ address: "198.51.100.7", no_local_route: true },
		]);
	});

	test("a chosen modem that is not plugged in stays in the list", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=3-1.1 3-1.4\n");
		const gone = { name: "3-1.4", port: "3-1.4", interface: null };
		f.state.report = report({
			modems: [
				modem(0, "standby"),
				{ ...gone, label: "modem", state: "absent" },
			],
		});
		expect(row(await f.lending.status(), "3-1.4")).toMatchObject({
			label: null,
			absent: true,
			state: "absent",
		});
		f.state.report = undefined;
		expect(row(await f.lending.status(), "3-1.4")).toEqual({
			...gone,
			label: null,
			absent: true,
		});
	});

	test("a device without a USB port goes by its interface, and hides no other", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=3-1.1 wwan9\n");
		f.state.modems = [...USB, { label: "no name" }, "odd"];
		const inside = { name: "wwan9", port: null, interface: "wwan9" };
		f.state.report = report({
			modems: [
				{ ...inside, label: "modem", state: "absent" },
				{ ...inside, name: undefined, state: "absent" },
				"odd",
				modem(0, "standby"),
			],
		});
		const view = await f.lending.status();
		expect(view.modems).toHaveLength(3);
		expect(row(view, "3-1.1")?.state).toBe("standby");
		expect(row(view, "wwan9")).toMatchObject({ port: "wwan9", absent: true });
	});

	describe("the stored choice", () => {
		/** What the page would send back without touching the list. */
		async function saved(
			names: string,
			change: { modems?: unknown; report?: unknown } = {},
		) {
			const f = fixture();
			f.byHand(`LEND=on\nPASSWORD=secret\nMODEMS=${names}\n`);
			Object.assign(f.state, change);
			const view = await f.lending.status();
			const modems = view.settings?.modems;
			expect(await f.lending.set({ enabled: true, modems })).toEqual({
				success: true,
			});
			expect(readFileSync(f.file, "utf8")).toContain(`MODEMS=${names}\n`);
			return view.modems?.map(({ name, port, absent }) => [name, port, absent]);
		}

		test("finds a modem that came back on the hub's other bus", async () => {
			const moved = { ...USB[0], name: "4-1.1", port: "4-1.1" };
			const rows = [
				["3-1.2", "3-1.2", false],
				["3-1.1", "4-1.1", false],
			];
			const modems = [moved, USB[1]];
			expect(await saved("3-1.1 3-1.2", { modems })).toEqual(rows);
			// Whichever of the list and the report is the older one.
			const standby = { ...modem(0, "standby"), ...moved };
			const later = report({ modems: [standby] });
			expect(await saved("3-1.1 3-1.2", { report: later })).toEqual(rows);
			const earlier = report({
				modems: [{ name: "3-1.1", state: "absent" }],
			});
			expect(await saved("3-1.1 3-1.2", { modems, report: earlier })).toEqual(
				expect.arrayContaining(rows),
			);
		});

		test("finds a phone, however its model was typed", async () => {
			for (const name of [PHONE.name, "3-1.3@04E8:6863", "4-1.3@04E8:6863"])
				expect(await saved(name, { modems: [PHONE] })).toEqual([
					[name, "3-1.3", false],
				]);
		});

		test("is never exchanged for what is in that port now", async () => {
			expect(await saved("3-1.3", { modems: [PHONE] })).toEqual([
				[PHONE.name, "3-1.3", false],
				["3-1.3", "3-1.3", true],
			]);
			const other = "3-1.3@18d1:4eeb";
			expect(await saved(other, { modems: [PHONE] })).toEqual([
				[PHONE.name, "3-1.3", false],
				[other, "3-1.3", true],
			]);
			const modem = { ...PHONE, name: "3-1.3" };
			expect(await saved(PHONE.name, { modems: [modem] })).toEqual([
				["3-1.3", "3-1.3", false],
				[PHONE.name, "3-1.3", true],
			]);
		});

		test("keeps names that nothing answers to", async () => {
			expect(await saved("usb1 3-1.2 3-1.9")).toEqual([
				["3-1.1", "3-1.1", false],
				["3-1.2", "3-1.2", false],
				["usb1", "usb1", true],
				["3-1.9", "3-1.9", true],
			]);
		});

		test("keeps two names of one socket apart", async () => {
			expect(await saved("3-1.1 4-1.1", { modems: [USB[0]] })).toEqual([
				["3-1.1", "3-1.1", false],
				["4-1.1", "4-1.1", true],
			]);
		});
	});

	test("a device that may be no modem is marked, whether it is lent or not", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.modems = [
			{ ...USB[0], in_all: true },
			{ ...PHONE, in_all: false },
		];
		const marks = async () =>
			(await f.lending.status()).modems?.map((entry) => entry.uncertain);
		expect(await marks()).toEqual([undefined, true]);
		f.state.report = report({ modems: [{ ...PHONE, state: "connecting" }] });
		expect(await marks()).toEqual([undefined, true]);
	});

	test("a device with two interfaces is one row, with the better state", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		const second = { name: "3-1.1", port: "3-1.1", interface: "usb9" };
		f.state.modems = [USB[0], { ...second, label: "second" }];
		const reported = [
			modem(0, "standby"),
			{ ...second, state: "no-address", links: [] },
		];
		for (const modems of [reported, reported.toReversed()]) {
			f.state.report = report({ modems });
			const view = await f.lending.status();
			expect(view.modems).toHaveLength(1);
			expect(view.modems?.[0]).toMatchObject({
				interface: "usb0",
				state: "standby",
			});
		}
	});

	test("an unreadable modem list claims nothing about a chosen modem", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=3-1.1\n");
		f.state.modems = new Error("command failed");
		const view = await f.lending.status();
		expect(view.modems).toEqual([
			{
				name: "3-1.1",
				port: "3-1.1",
				interface: null,
				label: null,
				absent: false,
			},
		]);
		expect(view.settings?.modems).toEqual(["3-1.1"]);
	});

	test("a save reads the modem list again", async () => {
		const f = fixture();
		await f.lending.status();
		await f.lending.set({ enabled: true, password: "secret" });
		await f.lending.status();
		expect(f.calls.filter((call) => call === "list")).toHaveLength(2);
	});

	test("the modem list is asked for at most every ten seconds", async () => {
		const f = fixture();
		await Promise.all([f.lending.status(), f.lending.status()]);
		f.state.now += 9_999;
		await f.lending.status();
		expect(f.calls).toEqual(["list"]);
		f.state.now += 1;
		await f.lending.status();
		expect(f.calls).toEqual(["list", "list"]);
	});

	test("an old report is not passed off as the present", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.report = report({
			updated: NOW - 11,
			modems: [modem(0, "carrying")],
		});
		const view = await f.lending.status();
		expect(view.state).toBe("not-reporting");
		expect(row(view, "3-1.1")?.state).toBeUndefined();
		expect(view.streams).toEqual([]);
	});

	test("the box is in use while a lent modem carries a stream, and only then", () => {
		const f = fixture();
		const carries = (change: Record<string, unknown>) => {
			f.state.report = report(change);
			return f.lending.carrying();
		};
		const carrying = [modem(0, "standby"), modem(1, "carrying")];
		expect(f.lending.carrying()).toBe(false);
		expect(carries({ modems: carrying })).toBe(true);
		for (const idle of ["standby", "connected", "no-reply", "connecting"])
			expect(carries({ modems: [modem(0, idle), modem(1, idle)] })).toBe(false);
		for (const state of ["paused", "waiting", "off", "error"])
			expect(carries({ state, modems: carrying })).toBe(false);
		// A service that has stopped reporting must not hold the box for good.
		expect(carries({ updated: NOW - 11, modems: carrying })).toBe(false);
		expect(carries({ updated: "soon", modems: carrying })).toBe(false);
		f.state.installed = false;
		expect(carries({ modems: carrying })).toBe(false);
	});

	test("updates and restarts wait for the lent stream, and two minutes longer", () => {
		const f = fixture();
		const tracker = new CarryingTracker();
		const decide = (seconds: number) => {
			tracker.session("modem-lending", f.lending.carrying(), seconds * 1000);
			return decideDisruptiveAction({
				streamLiveness: deriveStreamLiveness({
					reconciled: true,
					live: false,
					lifecycle: "idle",
					sentinel: "absent",
					carrying: tracker.read(seconds * 1000),
				}),
				updateBusy: [],
			});
		};
		f.state.report = report({ modems: [modem(0, "standby")] });
		expect(decide(0)).toEqual({ allowed: true });
		f.state.report = report({ modems: [modem(0, "carrying")] });
		expect(decide(5)).toEqual({ allowed: false, reason: "streaming" });
		// The service is gone, for instance killed in the middle of the cut.
		f.state.report = undefined;
		expect(decide(10)).toEqual({ allowed: false, reason: "streaming" });
		expect(decide(129)).toEqual({ allowed: false, reason: "streaming" });
		expect(decide(130)).toEqual({ allowed: true });
	});

	test("paused is passed on, and off is off whatever was reported before", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.report = report({ state: "paused", message: "own stream" });
		expect(await f.lending.status()).toMatchObject({ state: "paused" });
		expect((await f.lending.status()).message).toBeUndefined();
		f.byHand("LEND=off\nPASSWORD=secret\n");
		f.state.report = report({ state: "off" });
		expect((await f.lending.status()).state).toBe("off");
	});

	test("the service's reason shows until the settings are replaced", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.report = report({
			state: "error",
			updated: NOW - 500,
			message: "MODEMS: eth0 is not a modem",
		});
		expect(await f.lending.status()).toMatchObject({
			state: "error",
			message: "MODEMS: eth0 is not a modem",
		});
		utimesSync(f.file, NOW - 400, NOW - 400);
		const view = await f.lending.status();
		expect(view.state).toBe("not-reporting");
		expect(view.message).toBeUndefined();
	});

	test("unknown words and missing fields in a newer report do no harm", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.report = report({
			extra: true,
			modems: [{ name: "3-1.1", state: "brand-new", links: "later" }],
		});
		const later = row(await f.lending.status(), "3-1.1");
		expect(later).toMatchObject({ port: "3-1.1", state: "unknown" });
		// Not reported is not the same as nothing sent.
		expect(later?.up_kbps).toBeUndefined();
		for (const broken of ["text", { state: "lending" }, null]) {
			f.state.report = broken;
			expect((await f.lending.status()).state).toBe("not-reporting");
		}
	});
});

describe("a stream that keeps logging the modem out", () => {
	const STREAM = "ws://192.0.2.10:7777";
	/** Logged in for 30 s, then out for 10 s, over and over, from NOW on. */
	function at(second: number, { sends = false }: { sends?: boolean }) {
		const phase = second % 40;
		const login = NOW + second - phase;
		const online = phase < 30;
		// With each login it starts to send after 5 s. The service then waits 10 s
		// before it calls that unanswered, each time anew.
		const sent = !sends
			? null
			: online && phase >= 5
				? NOW + second
				: phase >= 30
					? login + 29
					: second >= 40
						? login - 11
						: null;
		const state = !online
			? "connecting"
			: sent === NOW + second && phase >= 15
				? "no-reply"
				: "connected";
		return report({
			updated: NOW + second,
			modems: [
				{
					...USB[0],
					state,
					last_reply: null,
					links: [
						{
							stream: STREAM,
							state,
							connected_since: online ? login : null,
							last_sent: sent,
							last_reply: null,
						},
					],
				},
			],
		});
	}
	async function watch(every: number, story: Parameters<typeof at>[1]) {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		const seen: { second: number; state?: string; silent?: number }[] = [];
		for (let second = 1; second < 200; second += every) {
			f.state.now = (NOW + second) * 1000;
			f.state.report = at(second, story);
			const view = await f.lending.status();
			const modem = row(view, "3-1.1");
			expect(view.streams?.[0]?.state).toBe(modem?.state as never);
			seen.push({ second, state: modem?.state, silent: modem?.silent_seconds });
		}
		return { f, seen };
	}

	test("is one steady fault while nothing is answered", async () => {
		for (const every of [1, 2, 30]) {
			const { seen } = await watch(every, { sends: true });
			const states = seen.map(({ state }) => state);
			const first = states.indexOf("no-reply");
			expect(seen[first]?.second).toBeLessThanOrEqual(31);
			expect(new Set(states.slice(0, first))).toEqual(
				new Set(first > 0 ? ["connected"] : []),
			);
			expect(new Set(states.slice(first))).toEqual(new Set(["no-reply"]));
		}
	});

	test("is at fault until a reply comes or the stream stops trying", async () => {
		const after = async (
			second: number,
			link: { last_sent: number; last_reply: number | null },
		) => {
			const { f } = await watch(1, { sends: true });
			f.state.now = (NOW + second) * 1000;
			f.state.report = report({
				updated: NOW + second,
				modems: [
					{
						...USB[0],
						state: "connected",
						last_reply: link.last_reply,
						links: [
							{
								...link,
								stream: STREAM,
								state: "connected",
								connected_since: NOW + 200,
							},
						],
					},
				],
			});
			return row(await f.lending.status(), "3-1.1")?.state;
		};
		const sent = NOW + 206;
		expect(await after(207, { last_sent: sent, last_reply: null })).toBe(
			"no-reply",
		);
		expect(await after(207, { last_sent: sent, last_reply: NOW + 150 })).toBe(
			"no-reply",
		);
		expect(await after(207, { last_sent: sent, last_reply: sent })).toBe(
			"connected",
		);
		expect(await after(236, { last_sent: sent, last_reply: null })).toBe(
			"no-reply",
		);
		expect(await after(237, { last_sent: sent, last_reply: null })).toBe(
			"connected",
		);
	});

	test("is one growing silence while nothing is sent", async () => {
		for (const every of [1, 2, 30]) {
			const { seen } = await watch(every, {});
			for (const { second, state, silent } of seen) {
				expect(state).toBe("connected");
				expect(silent).toBe(second);
			}
		}
	});

	test("starts a new silence after a real break, a restart or a stale report", async () => {
		const silentAt = async (
			second: number,
			before: (f: ReturnType<typeof fixture>) => unknown = () => undefined,
		) => {
			const { f } = await watch(1, {});
			await before(f);
			f.state.now = (NOW + second) * 1000;
			f.state.report = at(second, {});
			return row(await f.lending.status(), "3-1.1")?.silent_seconds;
		};
		expect(await silentAt(229)).toBe(229);
		// Nobody has asked for 46 s, so only this login counts.
		expect(await silentAt(245)).toBe(5);
		expect(await silentAt(229, (f) => f.lending.set({ enabled: true }))).toBe(
			29,
		);
		expect(
			await silentAt(229, (f) => {
				f.state.now = (NOW + 215) * 1000;
				return f.lending.status();
			}),
		).toBe(29);
	});

	test("a stream that is gone is not called connected for long", async () => {
		const { f } = await watch(1, {});
		const gone = async (second: number) => {
			f.state.now = (NOW + second) * 1000;
			f.state.report = { ...at(190, {}), updated: NOW + second };
			return row(await f.lending.status(), "3-1.1")?.state;
		};
		expect(await gone(210)).toBe("connected");
		expect(await gone(211)).toBe("connecting");
		expect(await gone(213)).toBe("connecting");
	});

	test("a stream that has ended is quiet, not unanswered", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		for (const [second, state, silent] of [
			[45, "connected", 5],
			[70, "connecting", 30],
		] as const) {
			const link = {
				stream: STREAM,
				last_sent: NOW + 40,
				last_reply: NOW + 39,
			};
			f.state.now = (NOW + second) * 1000;
			f.state.report = report({
				updated: NOW + second,
				modems: [
					{
						...USB[0],
						state,
						last_reply: NOW + 39,
						links: [{ ...link, state, connected_since: NOW }],
					},
				],
			});
			const view = row(await f.lending.status(), "3-1.1");
			expect(view?.state).toBe("connected");
			// Counted from the last thing it sent, not from the login.
			expect(view?.silent_seconds).toBe(silent);
		}
	});

	test("a refused password is never covered up", async () => {
		const { f } = await watch(1, {});
		f.state.now = (NOW + 205) * 1000;
		f.state.report = report({
			updated: NOW + 205,
			modems: [modem(0, "wrong-password")],
		});
		expect(row(await f.lending.status(), "3-1.1")?.state).toBe(
			"wrong-password",
		);
	});
});

test("the other name of a USB socket is read from the hub's port", () => {
	const devices = mkdtempSync(join(tmpdir(), "modem-lending-usb-"));
	roots.push(devices);
	for (const [socket, peer] of [
		["3-1.1/3-1.1:1.0/3-1.1-port3", "4-1.1/4-1.1:1.0/4-1.1-port3"],
		["usb3/3-0:1.0/usb3-port1", "usb4/4-0:1.0/usb4-port2"],
	] as const) {
		mkdirSync(join(devices, socket), { recursive: true });
		symlinkSync(join("../../..", peer), join(devices, socket, "peer"));
	}
	expect(otherUsbName("3-1.1.3", devices)).toBe("4-1.1.3");
	expect(otherUsbName("3-1", devices)).toBe("4-2");
	for (const name of ["3-1.1.4", "3-2", "usb0", "../3-1.1.3", ""])
		expect(otherUsbName(name, devices)).toBeUndefined();
});

describe("the credential saved before the service existed", () => {
	test("moves into the settings once, turned on, and is then gone", async () => {
		const f = fixture();
		await f.old.set("earlier-secret");
		await f.lending.adopt();
		expect(parseLendingSettings(readFileSync(f.file, "utf8"))).toEqual({
			enabled: true,
			password: "earlier-secret",
			...AUTO,
			invalid: false,
		});
		expect(existsSync(f.oldFile)).toBe(false);
		expect(f.calls).toEqual(["restart", "healthy"]);
		await f.lending.adopt();
		expect(f.calls).toEqual(["restart", "healthy"]);
	});

	test("is kept when the new settings cannot be written", async () => {
		const f = fixture();
		await f.old.set("earlier-secret");
		writeFileSync(f.directory, "in the way");
		await f.lending.adopt();
		expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
		expect(f.calls).toEqual([]);
	});

	test("is finished off when the power went between the two steps", async () => {
		const f = fixture();
		await f.old.set("earlier-secret");
		f.byHand("LEND=on\nPASSWORD=earlier-secret\n");
		await f.lending.adopt();
		expect(existsSync(f.oldFile)).toBe(false);
		expect(f.calls).toEqual([]);
	});

	test("is kept when the same password is only in a file that is not ours", async () => {
		const f = fixture();
		await f.old.set("earlier-secret");
		const elsewhere = join(f.directory, "..", "elsewhere");
		mkdirSync(elsewhere);
		writeFileSync(
			join(elsewhere, "settings"),
			"LEND=on\nPASSWORD=earlier-secret\n",
		);
		symlinkSync(elsewhere, f.directory);
		await f.lending.adopt();
		expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
	});

	test("is kept while others could read or replace the settings", async () => {
		for (const [directory, file] of [
			[0o777, 0o600],
			[0o700, 0o644],
		] as const) {
			const f = fixture();
			await f.old.set("earlier-secret");
			f.byHand("LEND=on\nPASSWORD=earlier-secret\n");
			chmodSync(f.directory, directory);
			chmodSync(f.file, file);
			await f.lending.adopt();
			expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
			// Saving closes both, and only then the earlier file goes.
			expect((await f.lending.set({ enabled: true })).success).toBe(true);
			expect(statSync(f.directory).mode & 0o777).toBe(0o700);
			expect(statSync(f.file).mode & 0o777).toBe(0o600);
			expect(existsSync(f.oldFile)).toBe(false);
		}
	});

	test("is kept when the new settings might not survive a power cut", async () => {
		const sync = fs.fsyncSync;
		for (const stored of [false, true]) {
			const f = fixture();
			await f.old.set("earlier-secret");
			if (stored) f.byHand("LEND=on\nPASSWORD=earlier-secret\n");
			const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
				if (fs.fstatSync(fd).isDirectory()) throw new Error("EIO");
				sync(fd);
			});
			try {
				await f.lending.adopt();
			} finally {
				spy.mockRestore();
			}
			expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
			// The next start can tell the directory is safe, and finishes it.
			await f.lending.adopt();
			expect(existsSync(f.oldFile)).toBe(false);
			expect(heldLendingPassword(f.directory)).toBe("earlier-secret");
		}
	});

	test("never replaces settings that exist", async () => {
		const f = fixture();
		await f.old.set("earlier-secret");
		f.byHand("LEND=off\nPASSWORD=other\n");
		await f.lending.adopt();
		expect(readFileSync(f.file, "utf8")).toBe("LEND=off\nPASSWORD=other\n");
		expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
		// Nothing else holds it, so a save without a password leaves it alone too.
		for (const enabled of [false, true]) {
			await f.lending.set({ enabled });
			expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
			expect(heldLendingPassword(f.directory)).toBe("other");
		}
		// A new password takes the place of both.
		await f.lending.set({ enabled: true, password: "new" });
		expect(existsSync(f.oldFile)).toBe(false);
		expect(heldLendingPassword(f.directory)).toBe("new");
	});

	test("doesn't bring lending back after the service moved its settings away", async () => {
		for (const name of ["settings.unusable", "settings.unusable.2"]) {
			const f = fixture();
			await f.old.set("earlier-secret");
			f.byHand("LEND=on\nPASSWORD=other\n");
			renameSync(f.file, join(f.directory, name));
			await f.lending.adopt();
			expect(existsSync(f.file)).toBe(false);
			expect(readFileSync(f.oldFile, "utf8")).toBe("earlier-secret");
			expect(f.calls).toEqual([]);
			// Setting it up again is a choice.
			const chosen = { enabled: true, password: "new" };
			expect((await f.lending.set(chosen)).success).toBe(true);
			expect(heldLendingPassword(f.directory)).toBe("new");
		}
	});

	test("stays where it is when the service could not take it as it is", async () => {
		for (const password of ["x".repeat(129), " padded ", "tab\there"]) {
			const f = fixture();
			await f.old.set(password);
			await f.lending.adopt();
			expect(existsSync(f.file)).toBe(false);
			expect(readFileSync(f.oldFile, "utf8")).toBe(password);
			expect(f.calls).toEqual([]);
		}
	});
});

describe("the one relay of a device without an encoder", () => {
	const LENDS = "LEND=on\nPASSWORD=secret\n";
	async function start(
		settings: string | undefined,
		{ present = true, offFails = "", stopFails = false } = {},
	) {
		const f = fixture();
		f.state.installed = false;
		if (settings !== undefined) f.byHand(settings);
		const calls: string[] = [];
		await restoreRelay({
			lending: f.lending,
			owner: { restore: async () => void calls.push("restore") },
			hidden: {
				present: () => present,
				switchedOn: () => lendingSwitchedOn(f.directory),
				switchOff: async () => {
					calls.push("off");
					if (offFails !== "nothing changed") rmSync(f.file);
					if (offFails) throw new Error(offFails);
				},
				stop: async () => {
					calls.push("stop");
					if (stopFails) throw new Error("did not stop");
				},
			},
			health: (bad) => void calls.push(bad ? "degraded" : "healthy"),
		});
		return calls;
	}

	test("starts as before where the service is missing", async () => {
		expect(await start(undefined, { present: false })).toEqual(["restore"]);
		// Its settings outlive an image without it.
		expect(await start(LENDS, { present: false })).toEqual(["restore"]);
	});

	test("starts only after the service has ended, whatever its settings say", async () => {
		// Off in the settings is also what a switch-off leaves that was cut short
		// before the service stopped.
		for (const settings of [undefined, "", "LEND=off\nPASSWORD=secret\n"]) {
			expect(await start(settings)).toEqual(["stop", "restore"]);
			expect(await start(settings, { stopFails: true })).toEqual([
				"stop",
				"degraded",
			]);
		}
		expect(await start(LENDS)).toEqual(["off", "stop", "restore"]);
		expect(await start(LENDS, { stopFails: true })).toEqual([
			"off",
			"stop",
			"degraded",
		]);
	});

	test("starts when only the lending's settings were lost, not while they say on", async () => {
		expect(await start(LENDS, { offFails: "settings moved away" })).toEqual([
			"off",
			"stop",
			"restore",
		]);
		expect(await start(LENDS, { offFails: "nothing changed" })).toEqual([
			"off",
			"stop",
			"degraded",
		]);
	});

	test("is not this backend's where the service has its page", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		writeFileSync(f.marker, "");
		const never = () => {
			throw new Error("not its turn");
		};
		await restoreRelay({
			lending: f.lending,
			owner: { restore: never },
			hidden: {
				present: never,
				switchedOn: never,
				switchOff: never,
				stop: never,
			},
			health: never,
		});
		expect(f.calls).toContain("restart");
	});
});

test("the stored password is held for redacting exports, unless it is too short to match", async () => {
	const f = fixture();
	const stored = heldLendingPassword;
	const spy = spyOn(lendingModule, "heldLendingPassword").mockImplementation(
		() => stored(f.directory),
	);
	try {
		const held = () =>
			collectHeldSecrets().filter((secret) => secret.kind === "lending");
		expect(held()).toEqual([]);
		await f.lending.set({ enabled: true, password: "long-enough", ...AUTO });
		expect(held()).toEqual([{ kind: "lending", value: "long-enough" }]);
		await f.lending.set({ enabled: true, password: "1234", ...AUTO });
		expect(held()).toEqual([]);
	} finally {
		spy.mockRestore();
	}
});

test("an oversized settings file is not read", async () => {
	const f = fixture();
	f.byHand(`LEND=on\nPASSWORD=secret\n#${"x".repeat(64 * 1024)}`);
	const read = spyOn(fs, "readFileSync");
	try {
		expect((await f.lending.status()).settings_invalid).toBe(true);
		expect(read).not.toHaveBeenCalled();
	} finally {
		read.mockRestore();
	}
});
