/**
 * What the modem lending service's report means for its owner, in the few
 * cases the settings row and the dialog tell apart.
 *
 * The service's own `lending` only says that a modem is logged in to a stream.
 * Nothing here reads as lending until data went out and came back: `lending`
 * and `ready` need a modem in `carrying` or `standby`.
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	LendingModem,
	LendingModemState,
	MoblinkLending,
} from "@ceraui/rpc/schemas";

export type LendingHeadline =
	| "off"
	| "error"
	| "paused"
	| "not-reporting"
	| "no-modem"
	| "waiting"
	| "wrong-password"
	| "connected"
	| "no-reply"
	| "ready"
	| "lending"
	| "unknown";

/** Logged in for this long without any data is worth a word about the cause. */
export const SILENT_AFTER_S = 60;

const UNUSABLE: ReadonlySet<LendingModemState> = new Set([
	"absent",
	"no-address",
	"no-route",
]);
/** Best first; the headline says what the best modem does. */
const BY_STATE: readonly [LendingModemState, LendingHeadline][] = [
	["carrying", "lending"],
	["standby", "ready"],
	["no-reply", "no-reply"],
	["connected", "connected"],
	["wrong-password", "wrong-password"],
	["unknown", "unknown"],
];

export function lendingHeadline(lending: MoblinkLending): LendingHeadline {
	const state = lending.state ?? "off";
	if (state !== "waiting" && state !== "lending") return state;
	const modems = lending.modems ?? [];
	const states = modems.flatMap((modem) => modem.state ?? []);
	const best = BY_STATE.find(([candidate]) => states.includes(candidate));
	if (best) return best[1];
	const usable =
		states.length > 0
			? states.some((candidate) => !UNUSABLE.has(candidate))
			: modems.some((modem) => !modem.absent);
	return usable ? "waiting" : "no-modem";
}

const LABELS: Record<LendingHeadline, () => string> = {
	off: () => m["settings.lending.state.off"](),
	error: () => m["settings.lending.state.error"](),
	paused: () => m["settings.lending.state.paused"](),
	"not-reporting": () => m["settings.lending.state.notReporting"](),
	"no-modem": () => m["settings.lending.state.noModem"](),
	waiting: () => m["settings.lending.state.waiting"](),
	"wrong-password": () => m["settings.lending.state.wrongPassword"](),
	connected: () => m["settings.lending.state.connected"](),
	"no-reply": () => m["settings.lending.state.noReply"](),
	ready: () => m["settings.lending.state.ready"](),
	lending: () => m["settings.lending.state.lending"](),
	unknown: () => m["settings.lending.state.unknown"](),
};

export function lendingLabel(headline: LendingHeadline): string {
	return LABELS[headline]();
}

export function isSilent(modem: LendingModem): boolean {
	return (
		modem.state === "connected" && (modem.silent_seconds ?? 0) >= SILENT_AFTER_S
	);
}

/** Something the owner can check or fix; `address` names the stream it is about. */
export type LendingHint =
	| { kind: "not-applied" | "silent" | "no-reply" | "none-found" }
	| {
			kind: "wrong-password" | "no-answer" | "no-local-route";
			address: string;
	  };

export function lendingHints(lending: MoblinkLending): LendingHint[] {
	const hints: LendingHint[] = lending.not_applied
		? [{ kind: "not-applied" }]
		: [];
	if (lending.state !== "waiting" && lending.state !== "lending") return hints;
	const modems = lending.modems ?? [];
	const streams = lending.streams ?? [];
	const anyModem = lendingHeadline(lending) !== "no-modem";
	for (const { address, state, no_local_route } of streams) {
		if (no_local_route) hints.push({ kind: "no-local-route", address });
		else if (state === "wrong-password")
			hints.push({ kind: "wrong-password", address });
		else if (anyModem && (state === undefined || state === "connecting"))
			hints.push({ kind: "no-answer", address });
	}
	if (streams.length === 0 && lending.settings?.streams === "auto")
		hints.push({ kind: "none-found" });
	if (modems.some(isSilent)) hints.push({ kind: "silent" });
	if (modems.some((modem) => modem.state === "no-reply"))
		hints.push({ kind: "no-reply" });
	return hints;
}
