/**
 * What the Radio health panel says, derived from one cached `RadioHealth`
 * record. Pure so the wording rules are testable without rendering.
 *
 * The backend reports one of three findings or `unknown`. `unknown` is not a
 * verdict on its own: only a registered modem whose row is connected reads OK,
 * a registered one without a data connection reads as registered, and a
 * missing or unknown registration says the check could not run. A missing SIM
 * outranks any cached finding. Signal is never a diagnosis here.
 */
import type { RadioHealth, RadioMetric } from "@ceraui/rpc/schemas";

export type RadioStatusKind =
	| "ok"
	| "registered"
	| "sim-account"
	| "data-path"
	| "disturbed"
	| "no-sim"
	| "not-registered"
	| "unchecked";

export type RadioTone = "success" | "warning" | "error" | "neutral";

export const RADIO_STATUS_TONE: Readonly<Record<RadioStatusKind, RadioTone>> = {
	ok: "success",
	registered: "neutral",
	"sim-account": "error",
	"data-path": "error",
	disturbed: "warning",
	"no-sim": "warning",
	"not-registered": "warning",
	unchecked: "neutral",
};

/** Exactly the states the backend's own data-path rule treats as registered. */
const REGISTERED = new Set(["home", "roaming", "registered", "connected"]);

export function isRegistered(value: RadioMetric["value"]): boolean {
	return typeof value === "string" && REGISTERED.has(value);
}

/**
 * Registered, but outside the backend's data-path rule: SMS-only service, or a
 * registration where the network prefers no circuit-switched fallback.
 * ModemManager reports these as registered; they never read OK here.
 */
const LIMITED = new Set([
	"home-sms-only",
	"roaming-sms-only",
	"home-csfb-not-preferred",
	"roaming-csfb-not-preferred",
]);

export function isLimitedRegistration(value: RadioMetric["value"]): boolean {
	return typeof value === "string" && LIMITED.has(value);
}

export type RegistrationWord =
	| "home"
	| "roaming"
	| "registered"
	| "sms-only"
	| "searching"
	| "idle"
	| "denied"
	| "other";

export function registrationWord(
	value: RadioMetric["value"],
): RegistrationWord {
	if (typeof value !== "string") return "other";
	if (value === "home") return "home";
	if (value === "roaming") return "roaming";
	if (value.endsWith("-sms-only")) return "sms-only";
	if (value.endsWith("-csfb-not-preferred")) return "registered";
	if (value === "registered" || value === "connected") return "registered";
	if (value === "searching") return "searching";
	if (value === "idle") return "idle";
	if (value === "denied") return "denied";
	return "other";
}

export function radioStatus(
	radio: RadioHealth,
	row: { noSim: boolean; connected: boolean },
): RadioStatusKind {
	if (row.noSim) return "no-sim";
	const kind = radio.finding.kind;
	if (kind !== "unknown") return kind;
	const reg = radio.registration.value;
	if (reg === null || reg === "unknown") return "unchecked";
	if (isRegistered(reg)) return row.connected ? "ok" : "registered";
	if (isLimitedRegistration(reg)) return "registered";
	return "not-registered";
}

/** "LTE + NR (NSA)" → "5G NSA"; unrecognised values pass through. */
export function networkType(value: RadioMetric["value"]): string | null {
	if (value === null) return null;
	const text = String(value);
	if (/NR \(SA\)|NR5G-SA/i.test(text)) return "5G SA";
	if (/NSA/i.test(text)) return "5G NSA";
	if (/^lte$/i.test(text)) return "LTE";
	if (/^(5gnr|nr)$/i.test(text)) return "5G";
	return text;
}

/** "LTE B3 + NR n78" → "B3 + n78": the band letter already names the layer. */
export function bandLabel(value: RadioMetric["value"]): string | null {
	if (value === null) return null;
	return String(value)
		.replace(/\bLTE\s+(?=B\d)/g, "")
		.replace(/\bNR\s+(?=n\d)/g, "");
}

/** One word for a reading: the same three steps for signal and quality. */
export type Grade = "good" | "fair" | "poor";

/**
 * A rough guide on RSRP in dBm, the same for LTE and NR. It picks the bars and
 * the word; it never produces a finding.
 */
export function signalGrade(dbm: number): Grade {
	if (dbm >= -90) return "good";
	if (dbm >= -105) return "fair";
	return "poor";
}

/** SINR or SNR in dB: 13 dB and up is good, below 0 dB is poor. */
export function sinrGrade(db: number): Grade {
	if (db >= 13) return "good";
	if (db >= 0) return "fair";
	return "poor";
}

/** RSRQ in dB: -10 dB and up is good, below -15 dB is poor. */
export function rsrqGrade(db: number): Grade {
	if (db >= -10) return "good";
	if (db >= -15) return "fair";
	return "poor";
}

export type Layer = "lte" | "nr" | "other";

export interface SignalReading {
	tech: Layer;
	dbm: number;
	level: Grade;
}

function numberIn(
	radio: RadioHealth,
	unit: string,
	...keys: string[]
): { key: string; value: number } | undefined {
	for (const key of keys) {
		const metric = radio.metrics[key];
		if (metric && typeof metric.value === "number" && metric.unit === unit)
			return { key, value: metric.value };
	}
	return undefined;
}

/** Keys without an LTE or NR prefix: ModemManager's, QMI's headerless ones. */
function genericKeys(radio: RadioHealth, name: string): string[] {
	return Object.keys(radio.metrics).filter((key) => {
		const [prefix, rest] = key.includes(".") ? key.split(".", 2) : ["", key];
		return rest === name && prefix !== "lte" && prefix !== "nr";
	});
}

/** RSRP per layer, preferring the serving-cell read over ModemManager's. */
export function signalReadings(radio: RadioHealth): SignalReading[] {
	const out: SignalReading[] = [];
	for (const tech of ["lte", "nr"] as const) {
		const hit = numberIn(radio, "dBm", `${tech}.rsrp`);
		if (hit) out.push({ tech, dbm: hit.value, level: signalGrade(hit.value) });
	}
	if (out.length === 0) {
		const hit = numberIn(radio, "dBm", ...genericKeys(radio, "rsrp"));
		if (hit)
			out.push({
				tech: "other",
				dbm: hit.value,
				level: signalGrade(hit.value),
			});
	}
	return out;
}

export interface QualityReading {
	tech: Layer;
	db: number;
	level: Grade;
	/** The metric behind the word, for the readings list. */
	key: string;
}

/**
 * One quality figure per layer: SINR (or SNR) in dB when the modem gives it,
 * else RSRQ. A raw, unscaled value never gets a word; it stays in the readings.
 */
export function qualityReadings(radio: RadioHealth): QualityReading[] {
	const pick = (keys: {
		sinr: string[];
		rsrq: string[];
	}): Omit<QualityReading, "tech"> | undefined => {
		const sinr = numberIn(radio, "dB", ...keys.sinr);
		if (sinr)
			return { db: sinr.value, level: sinrGrade(sinr.value), key: sinr.key };
		const rsrq = numberIn(radio, "dB", ...keys.rsrq);
		if (rsrq)
			return { db: rsrq.value, level: rsrqGrade(rsrq.value), key: rsrq.key };
		return undefined;
	};
	const out: QualityReading[] = [];
	for (const tech of ["lte", "nr"] as const) {
		const hit = pick({
			sinr: [`${tech}.sinr`, `${tech}.snr`],
			rsrq: [`${tech}.rsrq`],
		});
		if (hit) out.push({ tech, ...hit });
	}
	if (out.length === 0) {
		const hit = pick({
			sinr: [...genericKeys(radio, "sinr"), ...genericKeys(radio, "snr")],
			rsrq: genericKeys(radio, "rsrq"),
		});
		if (hit) out.push({ tech: "other", ...hit });
	}
	return out;
}

/** The modem's LTE transmit power in dBm, when it reports one. */
export function transmitPower(radio: RadioHealth): number | null {
	return numberIn(radio, "dBm", "lteTxPower")?.value ?? null;
}

/** The best signal across layers: the one word the status line uses. */
export function bestSignal(radio: RadioHealth): Grade | null {
	const order: Grade[] = ["good", "fair", "poor"];
	const levels = signalReadings(radio).map((reading) => reading.level);
	return order.find((grade) => levels.includes(grade)) ?? null;
}

/**
 * The status poll that refreshes these readings runs about every 30 s, with
 * up to 10 % jitter (the backend's STATUS_POLL_INTERVAL_MS). The countdown is
 * an estimate from the last reading; at zero the panel says it is checking.
 */
export const RADIO_POLL_MS = 30_000;

/** Whole seconds until the next reading is expected, or null without a reading. */
export function secondsToNextReading(
	capturedAt: number,
	now: number,
): number | null {
	if (!(capturedAt > 0) || now < capturedAt) return null;
	return Math.max(0, Math.ceil((capturedAt + RADIO_POLL_MS - now) / 1000));
}

/** "lte.rsrp" → "LTE RSRP", "nr.sinr" → "5G SINR", "lteTxPower" → "LTE TX". */
export function metricLabel(key: string): string {
	if (key === "lteTxPower") return "LTE TX";
	const [prefix, name] = key.includes(".") ? key.split(".", 2) : ["", key];
	const layer = prefix === "lte" ? "LTE " : prefix === "nr" ? "5G " : "";
	return `${layer}${(name ?? key).toUpperCase()}`;
}

/** The technology a reading names: "lte" → "LTE", "nr" → "5G"; else none. */
const TECHNOLOGY_LABEL: ReadonlyMap<string, string> = new Map([
	["lte", "LTE"],
	["nr", "5G"],
	["5gnr", "5G"],
]);

/**
 * A reading's name in "Readings and sources". A key that names no layer
 * ("mm.rsrp", ModemManager's) carries the technology its source reported:
 * "RSRP · LTE". "LTE RSRP" stays the serving-cell read's own name, and a
 * technology nobody reported adds nothing.
 */
export function readingLabel(key: string, metric: RadioMetric): string {
	const label = metricLabel(key);
	if (key === "lteTxPower" || /^(lte|nr)\./.test(key)) return label;
	const technology = TECHNOLOGY_LABEL.get(metric.technology.toLowerCase());
	return technology ? `${label} · ${technology}` : label;
}

/**
 * A serving-cell field the AT lease could not read carries a fixed reason in
 * its source: "QENG servingcell · not available: not-released". Split it so
 * the panel can show the reason in words; the token stays for support.
 */
export function splitSourceReason(source: string): {
	source: string;
	reason: string | null;
} {
	const match = source.match(
		/^(.*) · (?:not available|no reading): ([a-z-]+)$/,
	);
	return match?.[1] && match[2]
		? { source: match[1], reason: match[2] }
		: { source, reason: null };
}

export function formatValue(metric: RadioMetric): string | null {
	if (metric.value === null) return null;
	if (metric.unit === "raw") return `${metric.value} (raw)`;
	if (typeof metric.value === "number" && metric.unit && metric.unit !== "band")
		return `${metric.value} ${metric.unit}`;
	return String(metric.value);
}

/**
 * A source string as the readings list shows it: anything after ";" is a note
 * for whoever reads the backend code ("interface tx_bytes delta; zero payload
 * is not radio silence"), not part of where the value came from.
 */
export function plainSource(source: string): string {
	return source.split(";", 1)[0]?.trim() ?? source;
}

/**
 * What became of one reading slot: a value; a read that failed for a stated
 * reason; a read that ran and returned nothing (its source and time still say
 * so); or a slot nothing reported at all (`not-observed`).
 */
export type ReadingState = "value" | "refused" | "attempted" | "not-observed";

export function readingState(metric: RadioMetric): ReadingState {
	if (metric.value !== null) return "value";
	if (splitSourceReason(metric.source).reason !== null) return "refused";
	if (metric.source === "not-observed" || metric.reason === "not-observed")
		return "not-observed";
	return "attempted";
}

/**
 * A reading worth a row under Readings and sources: everything but a slot
 * nothing reported, which is only named in the "not reported" line.
 */
export function isObserved(metric: RadioMetric): boolean {
	return readingState(metric) !== "not-observed";
}
