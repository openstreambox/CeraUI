import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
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
	ModemLending,
	parseLendingSettings,
} from "../modules/moblink/lending";
import { MoblinkOwner } from "../modules/moblink/owner";

const NOW = 1_700_000_000;
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

const USB = [
	{ port: "3-1.1", interface: "usb0", label: "Quectel RM520N-GL" },
	{ port: "3-1.2", interface: "usb1", label: "Quectel RM520N-GL" },
];
const AUTO = { streams: "auto", modems: "all" } as const;

function fixture(overrides: Partial<LendingDeps> = {}) {
	const root = mkdtempSync(join(tmpdir(), "modem-lending-"));
	roots.push(root);
	const calls: string[] = [];
	const waiting: (() => void)[] = [];
	const state = {
		installed: true,
		encoder: true,
		idle: true,
		report: undefined as unknown,
		modems: USB as unknown,
		restartFails: false,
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
		encoder: () => state.encoder,
		idle: () => state.idle,
		later: (work) => void waiting.push(work),
		readReport: () => state.report,
		listModems: async () => {
			calls.push("list");
			if (state.modems instanceof Error) throw state.modems;
			return state.modems;
		},
		restart: async () => {
			calls.push("restart");
			if (state.restartFails) throw new Error("unit failed");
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
		waiting,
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
const row = (view: MoblinkLending, port: string) =>
	view.modems?.find((entry) => entry.port === port);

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
			modems: ["3-1.1", "wwan0"],
		};
		expect(parseLendingSettings(formatLendingSettings(settings))).toEqual({
			...settings,
			invalid: false,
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
		// service itself only sees values that it takes.
		for (let save = 0; save < 2; save++) {
			expect(await f.lending.set({ enabled: false })).toEqual({
				success: true,
			});
			const text = readFileSync(f.file, "utf8");
			expect(text).toMatch(/^LEND=off$/m);
			expect(text).toMatch(/^MODEMS=all$/m);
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
		expect(text).toMatch(/^STREAMS=auto$/m);
		expect(parseLendingSettings(text)).toMatchObject({
			streams: [],
			modems: "all",
			invalid: false,
		});
		// Turned on by hand, the service goes by the value, so the page does too.
		expect(
			parseLendingSettings(text.replace("LEND=off", "LEND=on")),
		).toMatchObject({ streams: "auto", invalid: false });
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

	test("without an encoder that waits until no stream may depend on it", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		writeFileSync(f.marker, "");
		f.state.encoder = false;
		f.state.idle = false;
		const turn = async () => {
			f.waiting.shift()?.();
			await Bun.sleep(1);
		};
		await f.lending.adopt();
		await turn();
		expect(f.calls).toEqual([]);
		expect(existsSync(f.marker)).toBe(true);
		f.state.idle = true;
		await turn();
		expect(f.calls).toEqual(["restart", "healthy"]);
		expect(existsSync(f.marker)).toBe(false);
		expect(f.waiting).toEqual([]);
	});

	test("a credential taken over is put to use at once, as nothing lends yet", async () => {
		const f = fixture();
		await f.old.set("earlier-secret");
		f.state.encoder = false;
		f.state.idle = false;
		await f.lending.adopt();
		expect(f.calls).toEqual(["restart", "healthy"]);
		expect(f.waiting).toEqual([]);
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

	test("a device without an encoder has no such settings to change", async () => {
		const f = fixture();
		f.state.encoder = false;
		expect(
			await f.lending.set({ enabled: true, password: "secret", ...AUTO }),
		).toEqual({ success: false, error: "unavailable" });
		expect(existsSync(f.directory)).toBe(false);
		expect(await f.lending.setCredential("secret")).toEqual({ success: true });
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
				f.lending.credentialStatus(),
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
		f.state.report = report({
			modems: [
				modem(0, "standby"),
				{ port: "3-1.4", interface: null, label: null, state: "absent" },
			],
		});
		expect(row(await f.lending.status(), "3-1.4")).toMatchObject({
			absent: true,
			state: "absent",
		});
		f.state.report = undefined;
		expect(row(await f.lending.status(), "3-1.4")).toEqual({
			port: "3-1.4",
			interface: null,
			label: null,
			absent: true,
		});
	});

	test("an interface written by hand is shown as the modem it is", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=usb1 3-1.2\n");
		const view = await f.lending.status();
		expect(view.settings?.modems).toEqual(["3-1.2"]);
		expect(view.modems).toHaveLength(2);
	});

	test("an unreadable modem list claims nothing about a chosen modem", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=3-1.1\n");
		f.state.modems = new Error("command failed");
		const view = await f.lending.status();
		expect(view.modems).toEqual([
			{ port: "3-1.1", interface: null, label: null, absent: false },
		]);
		expect(view.settings?.modems).toEqual(["3-1.1"]);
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
			modems: [{ port: "3-1.1", state: "brand-new", links: "later" }],
		});
		const later = row(await f.lending.status(), "3-1.1");
		expect(later?.state).toBe("unknown");
		// Not reported is not the same as nothing sent.
		expect(later?.up_kbps).toBeUndefined();
		for (const broken of ["text", { state: "lending" }, null]) {
			f.state.report = broken;
			expect((await f.lending.status()).state).toBe("not-reporting");
		}
	});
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
		expect(existsSync(f.oldFile)).toBe(true);
		// Saving on the page decides it.
		await f.lending.set({ enabled: true, ...AUTO });
		expect(existsSync(f.oldFile)).toBe(false);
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

describe("the single-password screen", () => {
	test("sets, shows and clears through the same settings", async () => {
		const f = fixture();
		expect(f.lending.credentialStatus()).toEqual({
			available: true,
			configured: false,
		});
		expect(await f.lending.setCredential(" ")).toEqual({
			success: false,
			error: "invalid",
		});
		f.byHand("LEND=off\nSTREAMS=192.0.2.10\nMODEMS=3-1.1\n");
		expect(await f.lending.setCredential(" secret ")).toEqual({
			success: true,
		});
		expect(parseLendingSettings(readFileSync(f.file, "utf8"))).toEqual({
			enabled: true,
			password: "secret",
			streams: ["192.0.2.10"],
			modems: ["3-1.1"],
			invalid: false,
		});
		expect(f.lending.credentialStatus().configured).toBe(true);
		await f.old.set("left-over");
		expect(await f.lending.clearCredential()).toEqual({ success: true });
		expect(readFileSync(f.file, "utf8")).not.toContain("secret");
		expect(existsSync(f.oldFile)).toBe(false);
		expect(f.lending.credentialStatus().configured).toBe(false);
	});

	test("leaves the service alone while a stream may depend on it", async () => {
		const f = fixture();
		await f.lending.setCredential("secret");
		const before = [...f.calls];
		f.state.idle = false;
		const busy = { success: false, error: "busy" } as const;
		expect(await f.lending.setCredential("other")).toEqual(busy);
		expect(await f.lending.clearCredential()).toEqual(busy);
		expect(heldLendingPassword(f.directory)).toBe("secret");
		expect(f.calls).toEqual(before);
	});

	test("also when the stream starts while the change waits its turn", async () => {
		const f = fixture({
			restart: async () => {
				f.state.idle = false;
			},
		});
		const first = f.lending.setCredential("secret");
		const second = f.lending.clearCredential();
		expect(await first).toEqual({ success: true });
		expect(await second).toEqual({ success: false, error: "busy" });
		expect(heldLendingPassword(f.directory)).toBe("secret");
	});

	test("clearing leaves no choice open that this screen cannot offer", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=\n");
		expect(await f.lending.clearCredential()).toEqual({ success: true });
		expect(await f.lending.setCredential("other")).toEqual({ success: true });
		expect(parseLendingSettings(readFileSync(f.file, "utf8"))).toEqual({
			enabled: true,
			password: "other",
			...AUTO,
			invalid: false,
		});
	});

	test("a refused restart or write is a plain failure there", async () => {
		const f = fixture();
		f.state.restartFails = true;
		expect(await f.lending.setCredential("secret")).toEqual({
			success: false,
			error: "failed",
		});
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
