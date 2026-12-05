// Device events reach the support download as typed lines, and the kernel's
// thermal throttling lines match their shape. Every value here is synthetic.
import { afterEach, describe, expect, test } from "bun:test";
import {
	EVENT_REGISTRY,
	type EventCode,
	type EventParams,
} from "@ceraui/rpc/events";
import { formatProdEntry, redact } from "../helpers/logger.ts";
import { emitEvent, resetEventEmitterForTest } from "../modules/events/emit.ts";
import { matchLineShape } from "../modules/system/support-line-shapes.ts";
import { WITHHELD } from "../modules/system/support-log-filter.ts";
import { event, exported, kernel } from "./support/journal-records.ts";

/** Every numeric event param, by key. Extend only for a count or size. */
const NUMERIC_PARAMS = [
	"attempt",
	"days",
	"downSec",
	"durationSec",
	"freeBytes",
	"linkCount",
	"maxAttempts",
];

const BOOT = "66d8d1808694489b8c3a3fb4795cab24";

/** The journal line the real emitter writes for one event, as the download renders it. */
function download<C extends EventCode>(
	code: C,
	params: EventParams<C>,
): string {
	const lines: string[] = [];
	resetEventEmitterForTest({
		now: () => 1_000,
		bootId: () => BOOT,
		tailSeq: () => 0,
		appendEvent: () => {},
		readEvents: () => [],
		// The production transports run redact() before formatProdEntry.
		log: (level, message, meta) =>
			lines.push(
				formatProdEntry(
					redact().transform({ level, message, ...meta }, {}) as never,
				),
			),
		warn: () => {},
		schedule: () => ({ unref: () => {}, cancel: () => {} }),
	});
	emitEvent(code, params);
	expect(lines).toHaveLength(1);
	return exported(event(JSON.parse(lines[0] as string)));
}

const rendered = (text: string) =>
	JSON.parse(text.slice(text.indexOf("{"))) as {
		msg: string;
		level?: string;
		module?: string;
		meta?: { code: string; params?: Record<string, unknown> };
	};

afterEach(() => resetEventEmitterForTest());

describe("device event lines in the support download", () => {
	test("a stream stop keeps its code, cause and duration", () => {
		const text = download("stream_stopped", {
			cause: "engine_loss",
			durationSec: 61.4,
		});
		expect(text).not.toContain(WITHHELD);
		expect(rendered(text)).toEqual({
			msg: "event",
			level: "warn",
			module: "events",
			meta: {
				code: "stream_stopped",
				params: { cause: "engine_loss", durationSec: 61 },
			},
		});
	});

	test("list members, booleans and interface names are kept; other text is [value]", () => {
		const link = rendered(
			download("link_down", {
				iface: "wwan0",
				kind: "cellular",
				displayName: "Audit: Janes Phone",
				reason: "probe_failed",
				downSec: 12,
			}),
		);
		// The display name reaches the event redaction, not the raw audit guard.
		expect(link.meta?.params).toEqual({
			iface: "wwan0",
			kind: "cellular",
			displayName: "[value]",
			reason: "probe_failed",
			downSec: 12,
		});
		const modem = download("modem_connected", {
			modemKey: "usb-3-1.2:867530912345678",
			networkType: "LTE",
			roaming: true,
		});
		expect(modem).not.toContain("867530912345678");
		expect(rendered(modem).meta?.params).toEqual({
			modemKey: "[value]",
			networkType: "[value]",
			roaming: true,
		});
		const autostart = download("stream_autostart_failed", {
			reason: "call +49 151 23456789",
		});
		expect(autostart).not.toContain("23456789");
		const wifi = download("interface_added", {
			iface: "wlx3ca62f112233",
			kind: "wifi",
		});
		expect(rendered(wifi).meta?.params?.iface).toBe("wlx[address]");
	});

	test("large numbers keep two significant digits", () => {
		const text = download("disk_low", { freeBytes: 123_456_789_012 });
		expect(rendered(text).meta?.params).toEqual({ freeBytes: 120_000_000_000 });
	});

	test("unknown codes and untyped params are not copied", () => {
		const forged = (meta: unknown) =>
			exported(event({ level: "info", msg: "event", module: "events", meta }));
		expect(forged({ code: "private_note", params: {} })).toContain(WITHHELD);
		// A known code whose params are missing or invalid is withheld whole.
		const bad = forged({
			code: "link_down",
			params: { iface: "wwan0", kind: "jane", note: "private" },
		});
		expect(bad).toContain(WITHHELD);
		expect(bad).not.toContain("link_down");
		expect(bad).not.toContain("jane");
		expect(bad).not.toContain("private");
		expect(forged({ code: "stream_stopped" })).toContain(WITHHELD);
		// Only the emitter's own module may use the event line.
		expect(
			exported(
				event({
					level: "info",
					msg: "event",
					module: "streaming",
					meta: { code: "stream_started", params: {} },
				}),
			),
		).toContain(WITHHELD);
		// Other backend lines keep the audit guard.
		expect(
			exported(
				event({ level: "info", msg: "audit: synthetic", module: "events" }),
			),
		).toContain(WITHHELD);
	});

	test("numeric params are only the reviewed counts and sizes", () => {
		// Numbers are copied out rounded, so a new numeric param (a PID, a cell
		// id) must be reviewed here before it reaches the download.
		type Def = {
			type?: string;
			innerType?: unknown;
			options?: unknown[];
			values?: unknown[];
		};
		// Whether a value of this schema can be a number (literals and unions too).
		const canBeNumber = (schema: unknown): boolean => {
			const def = (schema as { def?: Def }).def;
			if (["optional", "nullable", "default"].includes(def?.type ?? ""))
				return canBeNumber(def?.innerType);
			if (def?.type === "union") return (def.options ?? []).some(canBeNumber);
			if (def?.type === "literal")
				return (def.values ?? []).some((value) => typeof value === "number");
			return def?.type === "number";
		};
		const numeric = new Set<string>();
		for (const definition of Object.values(EVENT_REGISTRY)) {
			const shape = (
				definition.params as unknown as {
					shape: Record<string, unknown>;
				}
			).shape;
			for (const [key, schema] of Object.entries(shape))
				if (canBeNumber(schema)) numeric.add(key);
		}
		expect([...numeric].sort()).toEqual(NUMERIC_PARAMS);
	});
});

describe("kernel thermal throttling lines", () => {
	test.each([
		"CPU3: Core temperature/speed normal",
		"CPU3: Package temperature/speed normal (total events = 12)",
		"CPU3: Core temperature above threshold, cpu clock throttled (total events = 12)",
		"CPU3: Package temperature is above threshold, cpu clock is throttled (total events = 7)",
		"CPU3: Core temperature/speed normal (total events = 18446744073709551615)",
	])("%s", (line) => {
		expect(matchLineShape("kernel", line)).toBe(line);
		expect(exported(kernel(line))).toContain(line);
	});
	test.each([
		"CPU3: Core temperature /speed normal",
		"CPU3: Core temperature above threshold, cpu clock is throttled",
		"CPU3: Core temperature is above threshold, cpu clock throttled",
		"CPU3: Core temperature/speed normal (total events = 184467440737095516150)",
	])("not invented: %s", (line) => {
		expect(matchLineShape("kernel", line)).toBeUndefined();
	});
});
