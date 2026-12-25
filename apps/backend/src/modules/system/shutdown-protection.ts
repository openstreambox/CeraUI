import { logger } from "../../helpers/logger.ts";
import { acquireLogindInhibitor } from "./logind-inhibitor.ts";
import {
	createShutdownInhibitor,
	type InhibitorOwner,
} from "./shutdown-inhibitor.ts";

let protection: ReturnType<typeof createShutdownInhibitor> | undefined;
let exitHookInstalled = false;
let encoder = false;
let carrying = false;
let reconnecting = false;
export function setShutdownProtection(
	owner: InhibitorOwner,
	active: boolean,
): boolean {
	if (owner === "encoder") encoder = active;
	else if (owner === "carrying") carrying = active;
	else reconnecting = active;
	const ok = protection?.set(owner, active) ?? true;
	// Letting an owner go asks for nothing new, so it has no failure to report.
	if (!ok && active) {
		reportUnlessGranted(() =>
			logger.warn(
				"Shutdown protection unavailable: the system did not grant it. A restart or power-off would not be held back, and a new stream start is refused until it is granted",
			),
		);
	}
	return ok;
}

let awaitingAnswer: Promise<void> | undefined;
let reportedRefusal = 0;

/**
 * An active owner starts an asynchronous logind request, so set() reports
 * false until it answers, which is every normal Start. Only a request that
 * fails while an owner still needs it is worth a warning, and only one, however
 * often an owner is published before the next request.
 */
function reportUnlessGranted(log: () => void): void {
	const installed = protection;
	const warn = () => {
		const refusal = installed?.refusals() ?? 0;
		if (refusal === reportedRefusal) return;
		reportedRefusal = refusal;
		log();
	};
	const pending = installed?.pending();
	if (!pending) {
		warn();
		return;
	}
	if (pending === awaitingAnswer) return;
	awaitingAnswer = pending;
	void pending.then(() => {
		if (awaitingAnswer === pending) awaitingAnswer = undefined;
		if (protection !== installed || installed?.confirmed()) return;
		if (encoder || carrying || reconnecting) warn();
	});
}

/** Admission owns only the lease it introduces; retained startup/cleanup owners survive. */
export function ensureEncoderShutdownProtection(
	current: () => boolean = () => true,
	signal?: AbortSignal,
): boolean | Promise<boolean> {
	const retainedEncoder = encoder;
	let released = false;
	const releaseFreshOwner = () => {
		if (released) return;
		released = true;
		if (!retainedEncoder) setShutdownProtection("encoder", false);
	};
	signal?.addEventListener("abort", releaseFreshOwner, { once: true });
	if (signal?.aborted) return false;
	if (setShutdownProtection("encoder", true)) return true;
	const finish = () => {
		if (protection?.confirmed() && current() && !signal?.aborted) return true;
		releaseFreshOwner();
		return false;
	};
	const pending = protection?.pending();
	return pending ? pending.then(finish) : finish();
}

export function initShutdownProtection(
	acquire: Parameters<
		typeof createShutdownInhibitor
	>[0] = acquireLogindInhibitor,
): void {
	if (protection) return;
	protection = createShutdownInhibitor(acquire);
	if (!exitHookInstalled) {
		exitHookInstalled = true;
		process.once("exit", () => protection?.dispose());
	}
	// Seed every owner even when logind is not ready. Later publication retries.
	const installed = protection;
	const encoderReady = installed.set("encoder", encoder);
	const carryingReady = installed.set("carrying", carrying);
	const reconnectingReady = installed.set("reconnecting", reconnecting);
	if (encoderReady && carryingReady && reconnectingReady) return;
	reportUnlessGranted(() =>
		logger.warn(
			"Shutdown protection unavailable at startup; retaining owners for retry",
		),
	);
}

/** Test seam: drop the installed inhibitor and every owner. */
export function resetShutdownProtectionForTest(): void {
	protection?.dispose();
	protection = undefined;
	awaitingAnswer = undefined;
	reportedRefusal = 0;
	encoder = false;
	carrying = false;
	reconnecting = false;
}
