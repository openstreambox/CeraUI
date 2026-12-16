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
import { otherUsbName } from "../modules/moblink/lending-service";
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
		encoder: () => state.encoder,
		idle: () => state.idle,
		later: (work) => void waiting.push(work),
		readReport: () => state.report,
		listModems: async () => {
			calls.push("list");
			if (state.modems instanceof Error) throw state.modems;
			return state.modems;
		},
		otherName: (port) =>
			port.startsWith("3-1.") ? port.replace("3-", "4-") : undefined,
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
		expect(await f.lending.setCredential("secret")).toEqual({
			success: false,
			error: "failed",
		});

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

	test("a device without a USB port goes by its interface, and hides no other", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=3-1.1 wwan9\n");
		f.state.modems = [...USB, { label: "no name" }, "odd"];
		f.state.report = report({
			modems: [
				{ port: null, interface: "wwan9", label: "modem", state: "absent" },
				{ port: null, interface: null, label: "modem", state: "absent" },
				"odd",
				modem(0, "standby"),
			],
		});
		const view = await f.lending.status();
		expect(view.modems).toHaveLength(3);
		expect(row(view, "3-1.1")?.state).toBe("standby");
		expect(row(view, "wwan9")).toMatchObject({ absent: true, state: "absent" });
		expect(view.settings?.modems).toEqual(["3-1.1", "wwan9"]);
	});

	test("a chosen modem that came back on the hub's other bus is still that modem", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\nMODEMS=3-1.1 3-1.2\n");
		f.state.modems = [{ ...USB[0], port: "4-1.1" }, USB[1]];
		const view = await f.lending.status();
		expect(view.settings?.modems).toEqual(["4-1.1", "3-1.2"]);
		expect(view.modems?.map(({ port, absent }) => [port, absent])).toEqual([
			["4-1.1", false],
			["3-1.2", false],
		]);
	});

	test("a device that may be no modem is marked, whether it is lent or not", async () => {
		const f = fixture();
		const phone = { port: "3-1.3", interface: "usb2", label: "phone" };
		f.byHand("LEND=on\nPASSWORD=secret\n");
		f.state.modems = [
			{ ...USB[0], in_all: true },
			{ ...phone, in_all: false },
		];
		const marks = async () =>
			(await f.lending.status()).modems?.map((entry) => entry.uncertain);
		expect(await marks()).toEqual([undefined, true]);
		f.state.report = report({ modems: [{ ...phone, state: "connecting" }] });
		expect(await marks()).toEqual([undefined, true]);
	});

	test("a device with two interfaces is one row, with the better state", async () => {
		const f = fixture();
		f.byHand("LEND=on\nPASSWORD=secret\n");
		const second = { port: "3-1.1", interface: "usb9" };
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

describe("a stream that keeps logging the modem out", () => {
	const STREAM = "ws://192.0.2.10:7777";
	/** Logged in for 30 s, then out for 10 s, over and over, from NOW on. */
	function at(
		second: number,
		{
			sends = false,
			replyUntil = -1,
		}: { sends?: boolean; replyUntil?: number },
	) {
		const phase = second % 40;
		const login = NOW + second - phase;
		const online = phase < 30;
		// With each login it starts to send after 5 s.
		const sent = !sends
			? null
			: online && phase >= 5
				? NOW + second
				: phase >= 30
					? login + 29
					: second >= 40
						? login - 11
						: null;
		const reply = replyUntil < 0 ? null : NOW + replyUntil;
		const state = !online
			? "connecting"
			: sent !== null && sent === NOW + second && (second >= 40 || phase >= 15)
				? "no-reply"
				: "connected";
		return report({
			updated: NOW + second,
			modems: [
				{
					...USB[0],
					state,
					last_reply: reply,
					links: [
						{
							stream: STREAM,
							state,
							connected_since: online ? login : null,
							last_sent: sent,
							last_reply: reply,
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
