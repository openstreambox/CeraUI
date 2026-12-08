import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_SOURCES, updateSettingsSchema } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import { SpawnTimeoutError } from "../helpers/bounded-spawn.ts";
import { redactArgv } from "../helpers/exec.ts";
import {
	clearRecentLogLines,
	getRecentLogLines,
	logger,
} from "../helpers/logger.ts";
import * as run from "../helpers/run.ts";
import { spawnWithTimeout } from "../helpers/spawn-policy.ts";
import * as mocks from "../mocks/mock-service.ts";
import * as config from "../modules/config.ts";
import * as identity from "../modules/device-logs/boot-id.ts";
import {
	abortLogBundles,
	createBundle,
	handleLogBundleRequest,
} from "../modules/device-logs/bundle.ts";
import { collectHeldSecrets } from "../modules/device-logs/bundle-data.ts";
import {
	abortLogExports,
	createExport,
	handleLogExportRequest,
} from "../modules/device-logs/export.ts";
import { exportCredentialPolicy } from "../modules/device-logs/export-redaction.ts";
import {
	appendFollowRecord,
	emptyFollowBatch,
} from "../modules/device-logs/follow-batch.ts";
import { toViewerEntry } from "../modules/device-logs/parse.ts";
import { locateAround, queryLogs } from "../modules/device-logs/query.ts";
import { buildRedactor } from "../modules/device-logs/redaction.ts";
import * as stored from "../modules/events/store.ts";
import {
	carriesImageAptSecret,
	IMAGE_APT_ORIGIN,
	IMAGE_APT_SOURCE_POLICY,
	redactImageAptSecret,
	setImageAptSourceReaderForTest,
} from "../modules/system/image-apt-source.ts";
import { getLog } from "../modules/system/logs.ts";
import { forgetHeldAddressesForTest } from "../modules/system/update-address-secret.ts";
import { updateChannelUrl } from "../modules/system/update-channel-url.ts";
import {
	clearUpdateNotice,
	notifyUpdate,
} from "../modules/system/update-orchestrator/notifications.ts";
import { fetchAsOta } from "../modules/system/update-orchestrator/os-agent.ts";
import {
	checkOsManifestResult,
	getOrchestratorWireState,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import * as updates from "../modules/system/update-settings.ts";
import * as versions from "../modules/system/version-context.ts";
import { getPersistentNotifications } from "../modules/ui/notifications.ts";
import { listEventsProcedure } from "../rpc/procedures/events.procedure.ts";
import {
	bootId,
	journal,
	queryFixture,
	record,
	socket,
} from "./helpers/device-query.ts";

// Every spelling of an update address a device writes, through every way a log
// line leaves it. One test per spelling and way out, so a missing one shows in
// the list of names. All values are made up.
const HOST = "updates.example.test";
const PART = "Zq3_made-up_part_0042x";
const REPLACED = "old_made-up_part_9917yy";
const PKG_HOST = "packages.example.test";
const TOKEN = "pkg_made-up_token_000731";
const REPLACED_TOKEN = "old_made-up_token_448812";
const PASSWORD = "made-up-password-551";
const SUITE = "board-2026.1.1";

const spelled = (value: string, underscore: string) =>
	value.replaceAll("_", underscore);
const alone = (part: string) => `GET /${part}/stable/update.manifest 404`;

type Spelling = readonly [
	name: string,
	kind: "update_address" | "package_source",
	/** The part as the line carries it. */
	part: string,
	line: (part: string) => string,
	maskedLine?: (marker: string) => string,
];
const SPELLINGS: readonly Spelling[] = [
	[
		"the address as it is",
		"update_address",
		PART,
		(part) =>
			`fetching https://${HOST}/images/v1/${part}/stable/update.manifest`,
		(marker) => `fetching https://${HOST}/${marker}`,
	],
	[
		"the address inside JSON",
		"update_address",
		PART,
		(part) => `{"from":"https:\\/\\/${HOST}\\/images\\/${part}\\/stable"}`,
		(marker) => `{"from":"https:\\/\\/${HOST}\\/${marker}"}`,
	],
	[
		"the address percent-encoded",
		"update_address",
		PART,
		(part) => `opened https%3A%2F%2F${HOST}%2Fimages%2F${part}%2Fstable`,
		(marker) => `opened https%3A%2F%2F${HOST}%2F${marker}`,
	],
	[
		"the part in an apt list file name",
		"update_address",
		spelled(PART, "%5f"),
		(part) => `reading /var/lib/apt/lists/${HOST}_${part}_dists_main_InRelease`,
	],
	["the part alone", "update_address", PART, alone],
	[
		"the part alone with a percent escape",
		"update_address",
		spelled(PART, "%5F"),
		alone,
	],
	[
		"the part alone escaped twice",
		"update_address",
		spelled(PART, "%255f"),
		alone,
	],
	[
		"the part alone with a JSON escape",
		"update_address",
		spelled(PART, "\\u005f"),
		alone,
	],
	[
		"a replaced part behind the same host",
		"update_address",
		REPLACED,
		(part) =>
			`fetching https://${HOST}/images/v1/${part}/stable/update.manifest`,
		(marker) => `fetching https://${HOST}/${marker}`,
	],
	[
		"the package source in a line apt writes",
		"package_source",
		TOKEN,
		(part) => `Err:3 https://${PKG_HOST}/${part}/apt ${SUITE} InRelease`,
	],
	[
		"the package source in an apt list file name",
		"package_source",
		spelled(TOKEN, "%5f"),
		(part) =>
			`E: Failed to fetch store:/var/lib/apt/lists/partial/${PKG_HOST}_${part}_apt_dists_${SUITE}_InRelease`,
	],
	[
		"the package source's part alone",
		"package_source",
		TOKEN,
		(part) => `apt: request for /${part}/apt/dists refused`,
	],
	[
		"the package source's part alone with a percent escape",
		"package_source",
		spelled(TOKEN, "%5f"),
		(part) => `apt: request for /${part}/apt/dists refused`,
	],
	[
		"the package source's part alone with a JSON escape",
		"package_source",
		spelled(TOKEN, "\\u005f"),
		(part) => `apt: request for /${part}/apt/dists refused`,
	],
	[
		"a replaced part behind the package source's host",
		"package_source",
		REPLACED_TOKEN,
		(part) => `Err:3 https://${PKG_HOST}/${part}/apt ${SUITE} InRelease`,
	],
];
const NAMES = SPELLINGS.map(([name], index) => [name, index] as const);
const spelling = (index: number) => {
	const found = SPELLINGS[index];
	if (!found) throw new Error("unknown spelling");
	const [, kind, part, line, maskedLine = line] = found;
	return {
		kind,
		written: `r${index} ${line(part)}`,
		cut: (marker: string) => `r${index} ${maskedLine(marker)}`,
	};
};

/** `text` with the escapes of `_` undone, so one search finds every spelling. */
const plain = (text: string) =>
	text.replace(/\\+u005f/gi, "_").replace(/%(?:25)*5f/gi, "_");
function expectNoPart(text: string): void {
	const read = plain(text);
	for (const part of [PART, REPLACED, TOKEN, REPLACED_TOKEN])
		expect(read.includes(part)).toBe(false);
}

const SOURCES_FILE = "/etc/apt/sources.list.d/made-up.sources";
const APT_FILES: Record<string, string> = {
	[IMAGE_APT_SOURCE_POLICY]: JSON.stringify({
		schema: 1,
		sourcesFile: SOURCES_FILE,
		host: PKG_HOST,
		origin: IMAGE_APT_ORIGIN,
		label: IMAGE_APT_ORIGIN,
		suites: [SUITE, `${SUITE}-emergency`],
	}),
	[SOURCES_FILE]: `Types: deb\nURIs: https://${PKG_HOST}/${TOKEN}/apt/\nSuites: ${SUITE} ${SUITE}-emergency\nComponents: main\nSigned-By: /usr/share/keyrings/made-up.pgp\n`,
};

const event = (seq: number, params: Record<string, string>) => ({
	id: `event-${seq}`,
	seq,
	at: seq,
	bootId,
	code: "future_code",
	family: "network" as const,
	severity: "info" as const,
	params,
});

let dir: string;
let fixture: ReturnType<typeof queryFixture>;
let events: ReturnType<typeof spyOn<typeof stored, "readEvents">>;
const restores: Array<() => void> = [];
const restore = (spy: { mockRestore(): void }) =>
	restores.push(() => spy.mockRestore());

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "address-ways-out-"));
	updates.setUpdateSettingsFilePathForTest(join(dir, "settings.json"));
	writeFileSync(
		join(dir, updates.UPDATE_IMAGE_CHANNEL_FILE),
		JSON.stringify({
			schema: 1,
			channel: "stable",
			channelUrl: `https://${HOST}/images/v1/${PART}`,
		}),
	);
	setImageAptSourceReaderForTest((file) => APT_FILES[file] ?? null);
	forgetHeldAddressesForTest();
	fixture = queryFixture();
	restore(spyOn(identity, "currentBootId").mockReturnValue(bootId));
	restore(
		spyOn(versions, "collectVersionContext").mockResolvedValue({
			bootId,
			osImage: null,
			slot: null,
			board: null,
			boardModel: null,
			ceraui: "ui",
			engine: null,
			senderVersion: null,
			kernel: null,
			bun: null,
		}),
	);
	restore(
		spyOn(updates, "readUpdateChannel").mockResolvedValue(
			updateSettingsSchema.parse({ channel: "stable" }).channel,
		),
	);
	events = spyOn(stored, "readEvents").mockReturnValue([]);
	restore(events);
	restore(spyOn(stored, "readBoots").mockReturnValue([]));
	restore(spyOn(config, "getConfig").mockReturnValue({ password: PASSWORD }));
	fixture.scan.mockImplementation(journal(lines()));
});
afterAll(async () => {
	await abortLogBundles();
	await abortLogExports();
	for (const reset of restores.splice(0)) reset();
	fixture.restore();
	setImageAptSourceReaderForTest(null);
	updates.setUpdateSettingsFilePathForTest(null);
	forgetHeldAddressesForTest();
	rmSync(dir, { recursive: true, force: true });
});

/** Lines of another program, which the backend's logger never saw. */
const lines = (source?: (typeof LOG_SOURCES)[number]) =>
	SPELLINGS.map((_, index) => {
		const line = record(index + 1, {
			_SYSTEMD_UNIT: "rauc.service",
			MESSAGE: spelling(index).written,
		});
		return source ? { ...line, source } : line;
	});
const row = (messages: readonly string[], index: number) =>
	messages.filter((message) => message.startsWith(`r${index} `));

describe("the backend's own log line", () => {
	test.each(NAMES)("cuts %s", (_name, index) => {
		const { written, cut } = spelling(index);
		clearRecentLogLines();
		// The shape of the line that reports what the install client printed.
		logger.info(`client settled: ${written}`, {
			exitCode: 1,
			stdout: written,
			stderr: new Error(written).message,
		});
		const lines = getRecentLogLines();
		expect(lines).toHaveLength(1);
		expectNoPart(lines.join("\n"));
		const logged = JSON.parse(lines[0] ?? "");
		expect(logged.msg).toBe(`client settled: ${cut("[REDACTED]")}`);
		expect(logged.meta).toMatchObject({
			stdout: cut("[REDACTED]"),
			stderr: cut("[REDACTED]"),
		});
	});
});

describe("the log viewer", () => {
	const pages: string[][] = [];
	beforeAll(async () => {
		// Raw logs, then each source with the same lines filed under it: all
		// are read through one projection.
		for (const source of [undefined, ...LOG_SOURCES]) {
			fixture.scan.mockImplementation(journal(lines(source)));
			const page = await queryLogs(socket(), {
				boot: bootId,
				sources: source ? [source] : [],
			});
			if (!page.ok) throw new Error(page.error);
			pages.push(page.entries.map((entry) => entry.message));
		}
		fixture.scan.mockImplementation(journal(lines()));
		const around = await locateAround(socket(), { bootId, at: 5 });
		if (!around.ok) throw new Error(around.error);
		pages.push(
			[...around.older.entries, ...around.newer.entries].map(
				(entry) => entry.message,
			),
		);
		let batch = emptyFollowBatch(null);
		SPELLINGS.forEach((_, index) => {
			batch = appendFollowRecord(
				batch,
				record(index + 1, { MESSAGE: spelling(index).written }),
				true,
			);
		});
		pages.push(batch.entries.map((entry) => entry.message));
	});

	test("was asked for Raw logs, every source, the lines around a time, and live lines", () => {
		expect(pages).toHaveLength(1 + LOG_SOURCES.length + 2);
		for (const page of pages) expectNoPart(page.join("\n"));
	});

	test.each(NAMES)("cuts %s", (_name, index) => {
		const expected = spelling(index).cut("[REDACTED]");
		for (const page of pages) expect(row(page, index)).toEqual([expected]);
	});
});

async function exported(): Promise<string> {
	const created = await createExport({}, { filter: {} });
	if (!created.ok) throw new Error(created.error);
	return (
		await handleLogExportRequest(new Request(`http://device${created.url}`))
	).text();
}

describe("the log export", () => {
	let text = "";
	beforeAll(async () => {
		text = await exported();
	});

	test("is complete and carries no part", () => {
		expectNoPart(text);
		expect(text).toEndWith(`# complete: ${SPELLINGS.length} entries\n`);
	});

	test.each(NAMES)("cuts %s", (_name, index) => {
		const { kind, cut } = spelling(index);
		expect(text).toContain(`: ${cut(`[REDACTED:${kind}]`)}\n`);
	});

	// A held value that reads like the marker leaves a cut nothing to show.
	test("says it is incomplete when a cut could not be marked in its place", async () => {
		const held = spyOn(config, "getConfig").mockReturnValue({
			password: "REDACTED",
		});
		try {
			const unmarked = await exported();
			expectNoPart(unmarked);
			expect(unmarked).not.toContain("REDACTED");
			expect(unmarked).toEndWith("# incomplete: REDACTION_UNMARKED\n");
		} finally {
			held.mockReturnValue({ password: PASSWORD });
		}
		expect(await exported()).toEndWith(
			`# complete: ${SPELLINGS.length} entries\n`,
		);
	});

	// The header tries its own placeholder against the held values. That is
	// no text taken out of an entry.
	test("is complete when such a value is held and no entry was cut", async () => {
		const held = spyOn(config, "getConfig").mockReturnValue({
			password: "REDACTED",
		});
		fixture.scan.mockImplementation(journal([]));
		try {
			expect(await exported()).toEndWith("# complete: 0 entries\n");
		} finally {
			held.mockReturnValue({ password: PASSWORD });
			fixture.scan.mockImplementation(journal(lines()));
		}
	});
});

async function bundle(): Promise<Array<Record<string, never>>> {
	const created = await createBundle({});
	if (!created.ok) throw new Error(created.error);
	const response = await handleLogBundleRequest(
		new Request(`http://device${created.url}`),
	);
	if (!response.body) throw new Error("missing bundle body");
	const text = await new Response(
		response.body.pipeThrough(new DecompressionStream("gzip")),
	).text();
	expectNoPart(text);
	return text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

describe("the support bundle", () => {
	let messages: string[] = [];
	beforeAll(async () => {
		messages = (await bundle())
			.filter((line) => line.section === "journal" && line.entry)
			.map((line) => (line.entry as { message: string }).message);
	});

	test("carries every line", () => {
		expect(messages).toHaveLength(SPELLINGS.length);
	});

	test.each(NAMES)("cuts %s", (_name, index) => {
		const { kind, cut } = spelling(index);
		expect(row(messages, index)).toEqual([cut(`[REDACTED:${kind}]`)]);
	});
});

describe("an event stored with the address in it", () => {
	const storedEvents = () =>
		SPELLINGS.map((_, index) =>
			event(index + 1, { reason: spelling(index).written, attempt: "a1" }),
		);

	test.each(NAMES)("is listed with %s cut", async (_name, index) => {
		events.mockReturnValue(storedEvents());
		try {
			const listed = await call(
				listEventsProcedure,
				{ limit: 100 },
				{
					context: {
						isAuthenticated: () => true,
						markActive: () => {},
					} as never,
				},
			);
			expectNoPart(JSON.stringify(listed));
			expect(
				listed.events.find((found) => found.seq === index + 1)?.params,
			).toEqual({ reason: spelling(index).cut("[REDACTED]"), attempt: "a1" });
		} finally {
			events.mockReturnValue([]);
		}
	});

	test.each(NAMES)("goes into the bundle with %s cut", async (_name, index) => {
		events.mockReturnValue([event(1, { reason: spelling(index).written })]);
		try {
			const written = (await bundle())
				.filter((line) => line.section === "events" && line.event)
				.map((line) => (line.event as { params: unknown }).params);
			expect(written).toEqual([{ reason: spelling(index).cut("[REDACTED]") }]);
		} finally {
			events.mockReturnValue([]);
		}
	});

	test("still refuses the bundle when another held value stands inside the part that is cut", async () => {
		events.mockReturnValue([
			event(1, { reason: `fetching https://${HOST}/${PASSWORD}/stable` }),
		]);
		try {
			expect(await createBundle({})).toEqual({
				ok: false,
				error: "READ_FAILED",
			});
		} finally {
			events.mockReturnValue([]);
		}
	});

	// Written to the bundle, a line break reads as a backslash and "n". A held
	// value that ends that way stands in the written event, not in the stored
	// one, and would go with the part.
	test("still refuses the bundle when another held value stands in the cut part as the bundle writes it", async () => {
		const held = spyOn(config, "getConfig").mockReturnValue({
			password: `${PART.slice(-6)}\\n`,
		});
		events.mockReturnValue([
			event(1, { reason: `fetching https://${HOST}/${PART}\nfailed` }),
		]);
		try {
			expect(await createBundle({})).toEqual({
				ok: false,
				error: "READ_FAILED",
			});
		} finally {
			events.mockReturnValue([]);
			held.mockReturnValue({ password: PASSWORD });
		}
	});

	test("still refuses the bundle when another held value stands in it", async () => {
		events.mockReturnValue([
			event(1, { reason: `${spelling(0).written} with ${PASSWORD}` }),
		]);
		try {
			expect(await createBundle({})).toEqual({
				ok: false,
				error: "READ_FAILED",
			});
		} finally {
			events.mockReturnValue([]);
		}
	});
});

describe("an address that cannot be read", () => {
	test("leaves the log export without a line and refuses the support bundle", async () => {
		const saved = join(dir, updates.UPDATE_IMAGE_CHANNEL_FILE);
		const before = readFileSync(saved, "utf8");
		writeFileSync(saved, "{");
		forgetHeldAddressesForTest();
		try {
			// The page is refused the export before it asks for the file.
			expect(exportCredentialPolicy()).toEqual({
				ok: false,
				error: "READ_FAILED",
			});
			const text = await exported();
			expect(text).toBe("# incomplete: READ_FAILED\n");
			expect(await createBundle({})).toEqual({
				ok: false,
				error: "READ_FAILED",
			});
		} finally {
			writeFileSync(saved, before);
			forgetHeldAddressesForTest();
		}
		expect(await exported()).toEndWith(
			`# complete: ${SPELLINGS.length} entries\n`,
		);
	});
});

describe("a line that shows the package source by its host already", () => {
	const shown = [
		`Get:2 https://${PKG_HOST}/dists/${SUITE}/InRelease [2384 B]`,
		`E: Failed to fetch https://${PKG_HOST}/pool/main/m/made-up.deb  403`,
		`reading /var/lib/apt/lists/${PKG_HOST}_dists_${SUITE}_InRelease`,
	];

	test.each(shown)("stays as it is: %s", (line) => {
		expect(redactImageAptSecret(line)).toBe(line);
		clearRecentLogLines();
		logger.info(line);
		expect(JSON.parse(getRecentLogLines()[0] ?? "").msg).toBe(line);
		expect(toViewerEntry(record(1, { MESSAGE: line })).message).toBe(line);
		const redactor = buildRedactor(collectHeldSecrets());
		expect(redactor.known(line)).toEqual({ text: line, redactions: 0 });
		expect(() => redactor.structured(line)).not.toThrow();
	});
});

// The download of the page's earlier versions shows a backend line only as
// its known text and known fields, and no line of the updater or of apt.
describe("the older log download", () => {
	const journalOf = (written: string) =>
		[
			// The line that reports what the install client printed.
			JSON.stringify({
				level: "info",
				msg: "update-orchestrator: OS install client settled",
				meta: { exitCode: 1, stdout: written, stderr: written },
			}),
			`update-orchestrator: OS install client settled ${written}`,
			written,
		]
			.map((MESSAGE, index) =>
				JSON.stringify({
					MESSAGE,
					_SYSTEMD_UNIT: "ceralive.service",
					_COMM: "ceralive",
					_PID: "731",
					_BOOT_ID: bootId,
					__REALTIME_TIMESTAMP: String(1_765_000_000_000_000 + index),
				}),
			)
			.join("\n");

	test.each(NAMES)("does not show %s", async (_name, index) => {
		const journalctl = spyOn(run, "run").mockResolvedValue(
			journalOf(spelling(index).written),
		);
		const device = spyOn(mocks, "shouldUseMocks").mockReturnValue(false);
		try {
			for (const service of ["ceralive.service", undefined]) {
				const sent: string[] = [];
				const file = await getLog(
					{ send: (frame: string) => sent.push(frame), data: {} } as never,
					service,
				);
				// The line itself is there; what it carried is not.
				expect(file?.contents).toContain("OS install client settled");
				expectNoPart(file?.contents ?? PART);
				expect(sent).toHaveLength(1);
				expectNoPart(sent.join("\n"));
			}
		} finally {
			journalctl.mockRestore();
			device.mockRestore();
		}
	});
});

// Behind the package source's host a short first part is left alone. Another
// rule's marker, or control characters written as escapes, must not make it
// long enough afterwards for the bundle's own check to refuse the download.
describe("a line with a short first part behind the package source's host", () => {
	const harmless = [
		`GET https://${PKG_HOST}/passphrase=abc 404`,
		`GET https://${PKG_HOST}/\u0001\u0002\u0003\u0004/x 404`,
	];

	test("does not stop the support bundle", async () => {
		fixture.scan.mockImplementation(
			journal(
				harmless.map((MESSAGE, index) =>
					record(index + 1, { _SYSTEMD_UNIT: "rauc.service", MESSAGE }),
				),
			),
		);
		try {
			const messages = (await bundle())
				.filter((line) => line.section === "journal" && line.entry)
				.map((line) => (line.entry as { message: string }).message);
			// Newest first. The masked one is cut whole, the other stays.
			expect(messages).toEqual([
				harmless[1],
				`GET https://${PKG_HOST}/[REDACTED:package_source] 404`,
			]);
		} finally {
			fixture.scan.mockImplementation(journal(lines()));
		}
	});
});

describe("an address that is treated as carrying the package source's secret", () => {
	test.each([
		["the source's address", `https://${PKG_HOST}/${TOKEN}/apt/dists`, true],
		["the token alone", `--header ${TOKEN}`, true],
		[
			"an address on the source's host with a first part as long as a token",
			`https://${PKG_HOST}/${REPLACED_TOKEN}/apt`,
			true,
		],
		["an address on the source's host", `https://${PKG_HOST}/dists/x`, false],
		["an address on another host", `https://${HOST}/dists/x`, false],
	])("%s", (_label, text, carries) => {
		expect(carriesImageAptSecret(text)).toBe(carries);
	});
});

test("a manifest timeout keeps the whole channel path out of diagnostics", async () => {
	const prefix = "images/v1";
	const address = `https://${HOST}/${prefix}/${PART}`;
	const save = (channelUrl: string) =>
		updates.saveUpdateSettings(
			updateSettingsSchema.parse({ channel: "stable", channelUrl }),
		);
	await save(address);
	const initial = initialOrchestratorState(0);
	const id = "synthetic-manifest-timeout";
	try {
		const timeout = new SpawnTimeoutError(
			`curl ${address}/channels/stable/board.json`,
		);
		const result = await checkOsManifestResult("stable", async () => {
			throw timeout;
		});
		const expected = `Spawn timed out: curl https://${HOST}/[REDACTED]`;
		// A reason persisted by an older build can already have a partial mask.
		const earlierReason = `Spawn timed out: curl https://${HOST}/[REDACTED]/v1/${PART}/channels/stable/board.json`;
		clearRecentLogLines();
		notifyUpdate({ kind: "refused", id, reason: earlierReason });
		setOrchestratorStateForTest({ ...initial, failureReason: earlierReason });
		expect(timeout.command).toBe(`curl https://${HOST}/[REDACTED]`);
		expect(result).toMatchObject({ failed: true, reason: expected });
		expect(getOrchestratorWireState().failure_reason).toBe(expected);
		const notice = getPersistentNotifications(true).show.find(
			(entry) => entry.name === `update:refused:${id}`,
		);
		expect(notice?.params?.reason).toBe(expected);
		const logs = getRecentLogLines().join("\n");
		expect(logs).toContain(expected);
		expect(logs).not.toContain(PART);
	} finally {
		clearUpdateNotice("refused", id);
		setOrchestratorStateForTest(initial);
		await save(address);
	}
});

test.each([
	["Unicode hostname", "https://tést.example.invalid/images/short-key"],
	[
		"literal double quote",
		'https://updates.example.invalid/images"prefix/short-key',
	],
	[
		"literal backslash",
		String.raw`https://updates.example.invalid/images\prefix/short-key`,
	],
])(
	"manifest timeout diagnostics conceal the channel with %s",
	async (_label, entered) => {
		const save = (channelUrl: string) =>
			updates.saveUpdateSettings(
				updateSettingsSchema.parse({ channel: "stable", channelUrl }),
			);
		await save(entered);
		const initial = initialOrchestratorState(0);
		const id = "manifest-spelling-timeout";
		try {
			const rawRequest = `${entered}/channels/stable/board.json`;
			const normalizedRequest = `${await updateChannelUrl()}/channels/stable/board.json`;
			expect(normalizedRequest).not.toBe(rawRequest);
			for (const request of [rawRequest, normalizedRequest]) {
				let spawned: string | undefined;
				let timeout: unknown;
				const result = await checkOsManifestResult("stable", async () => {
					await fetchAsOta(request, "/tmp/synthetic-manifest.json", 987, {
						readUid: async () => "987",
						run: async (argv, options) => {
							spawned = argv.at(-1);
							try {
								return await spawnWithTimeout(argv, {
									...options,
									signal: AbortSignal.abort(),
								});
							} catch (error) {
								timeout = error;
								throw error;
							}
						},
					});
					return null;
				});
				expect(spawned).toBe(request);
				expect(timeout).toBeInstanceOf(SpawnTimeoutError);
				expect((timeout as SpawnTimeoutError).command).toEndWith("[REDACTED]");
				expect((timeout as SpawnTimeoutError).command).not.toContain(
					"short-key",
				);
				expect(result).toMatchObject({
					failed: true,
					reason: "manifest_fetch_failed",
				});
			}
			const earlierReason = `Spawn timed out: curl ${entered}/channels/stable/board.json`;
			clearRecentLogLines();
			setOrchestratorStateForTest({ ...initial, failureReason: earlierReason });
			notifyUpdate({ kind: "refused", id, reason: earlierReason });
			const notice = getPersistentNotifications(true).show.find(
				(entry) => entry.name === `update:refused:${id}`,
			);
			const redactor = buildRedactor(collectHeldSecrets());
			expect(getOrchestratorWireState().failure_reason).not.toContain(
				"short-key",
			);
			expect(notice?.params?.reason).toBeDefined();
			expect(notice?.params?.reason).not.toContain("short-key");
			expect(getRecentLogLines().join("\n")).not.toContain("short-key");
			expect(
				redactor.known(JSON.stringify({ reason: earlierReason })).text,
			).not.toContain("short-key");
		} finally {
			clearUpdateNotice("refused", id);
			setOrchestratorStateForTest(initial);
			await save(`https://${HOST}/images/v1/${PART}`);
		}
	},
);

describe("a command shown in an error", () => {
	test.each(NAMES)("cuts %s", (_name, index) => {
		const { written, cut } = spelling(index);
		expect(redactArgv(["install", written])).toBe(`install ${cut("***")}`);
		const timedOut = new SpawnTimeoutError(`rauc install ${written}`);
		expect(timedOut.message).toBe(
			`Spawn timed out: rauc install ${cut("[REDACTED]")}`,
		);
		expect(timedOut.command).toBe(`rauc install ${cut("[REDACTED]")}`);
	});
});

describe("apt output the backend logs itself", () => {
	// The token is replaced where it stands before the first part is looked
	// at, so the rest of a longer part stands beside a marker.
	test.each([
		["ends with", `x${TOKEN}`],
		["begins with", `${TOKEN}x`],
		["holds", `x${TOKEN}y`],
	])("cuts a first part whole that %s the token", (_label, part) => {
		for (const [written, shown] of [
			[
				`Err:5 https://${PKG_HOST}/${part}/apt ${SUITE} InRelease`,
				`Err:5 https://${PKG_HOST}/[redacted]/apt ${SUITE} InRelease`,
			],
			[
				`/var/lib/apt/lists/partial/${PKG_HOST}_${part}_apt_dists`,
				`/var/lib/apt/lists/partial/${PKG_HOST}_[redacted]_apt_dists`,
			],
		] as const)
			expect(redactImageAptSecret(written)).toBe(shown);
	});

	test.each(
		NAMES.filter(([, index]) => spelling(index).kind === "package_source"),
	)("cuts %s", (_name, index) => {
		const { written, cut } = spelling(index);
		const shown = redactImageAptSecret(written);
		expectNoPart(shown);
		// The address as apt prints it is shown as its host alone.
		expect([
			cut("[redacted]"),
			cut("[redacted]").replace(`${PKG_HOST}/[redacted]/apt`, PKG_HOST),
		]).toContain(shown);
	});
});
