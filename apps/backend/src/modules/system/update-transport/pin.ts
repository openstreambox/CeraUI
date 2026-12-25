import {
	type EffectOwner,
	OwnerEndedError,
} from "../../../helpers/effect-owner.ts";
import { RunAbortError, RunTimeoutError, run } from "../../../helpers/run.ts";
import type {
	AptRoutingLease,
	AptRoutingOwnership,
} from "../apt-routing-ownership.ts";
import { readUpdateCapabilityFile } from "../update-capabilities.ts";
import type { Family, RankedTransport, TransportSelection } from "./core.ts";
import {
	type RoutingCleanup,
	runPinnedStep,
	sweepUpdateRules,
	type UpdateJob,
	UpdatePinError,
} from "./pin-rules.ts";

export {
	UPDATE_TRANSPORT_RULE_PRIORITY,
	UPDATE_TRANSPORT_TABLE_BASE,
	UpdatePinError,
} from "./pin-rules.ts";
export const UPDATE_TRANSPORT_HOLD_MS = 15 * 60_000;
const MAX_ATTEMPTS = 3;
type CapabilityFile = NonNullable<
	Awaited<ReturnType<typeof readUpdateCapabilityFile>>
>;
type PinDeps = {
	readonly readCapabilities: () => Promise<CapabilityFile | undefined>;
	readonly run: typeof run;
	readonly now: () => number;
};

export class UpdateTransferError extends Error {
	constructor(
		readonly reason: "dns-failed" | "no-route" | "blocked" | "tls-error",
		cause?: unknown,
		readonly attemptedPairs: readonly string[] = [],
	) {
		super(`update transfer: ${reason}`, { cause });
		this.name = "UpdateTransferError";
	}
}

export function classifyUpdateTransferError(
	error: unknown,
): UpdateTransferError | undefined {
	if (error instanceof UpdateTransferError) return error;
	if (error instanceof RunAbortError) return undefined;
	if (error instanceof RunTimeoutError)
		return new UpdateTransferError("blocked", error);
	if (!(error instanceof Error)) return undefined;
	const code: unknown = "code" in error ? error.code : undefined;
	switch (code) {
		case 6:
		case "ENOTFOUND":
		case "EAI_AGAIN":
			return new UpdateTransferError("dns-failed", error);
		case 7:
		case "ENETUNREACH":
		case "EHOSTUNREACH":
		case "ECONNREFUSED":
			return new UpdateTransferError("no-route", error);
		case 28:
		case "ETIMEDOUT":
		case "ECONNRESET":
			return new UpdateTransferError("blocked", error);
		case 35:
		case 60:
			return new UpdateTransferError("tls-error", error);
		default:
			return undefined;
	}
}

function uidFor(job: UpdateJob, file: CapabilityFile): number {
	const uid = job === "apt" ? file.apt_uid : file.ota_uid;
	// UID 0 would route the backend's own control sockets as well as the job.
	if (
		uid === 0 ||
		file.apt_uid === file.ota_uid ||
		!file.features.includes("transport-uidrange")
	)
		throw new UpdatePinError("capabilities-unavailable");
	return uid;
}

type Step<T> = (
	transport: RankedTransport,
	aptFlags: readonly string[],
	/** `last`: no other transport would be tried if this one fails. */
	attempt: { readonly last: boolean },
) => Promise<T>;

export type UpdateStepControl = {
	readonly aptOwnership?: AptRoutingOwnership;
	readonly cleanup?: () => RoutingCleanup;
	readonly refreshSelection?: () => Promise<TransportSelection>;
	readonly checkCancelled?: () => void;
	/**
	 * Whom the step is run for. Every routing command of it, and its routing
	 * lease, carry that owner: once it has ended nothing more is set up, and
	 * what was set up is still torn down (effect-owner.ts).
	 */
	readonly owner?: EffectOwner;
	readonly approveMetered?: (transport: RankedTransport) => boolean;
};

export function createUpdatePinController(overrides: Partial<PinDeps> = {}) {
	const deps: PinDeps = {
		readCapabilities: readUpdateCapabilityFile,
		run,
		now: Date.now,
		...overrides,
	};
	const unhealthy = new Map<string, number>();
	const active = new Set<UpdateJob>();
	let swept = false;
	const key = (ifname: string, family: Family) => `${ifname}\0${family}`;
	const unhealthyUntil = (
		ifname: string,
		family: Family,
	): number | undefined => {
		const until = unhealthy.get(key(ifname, family));
		return until !== undefined && until > deps.now() ? until : undefined;
	};

	async function runStep<T>(
		job: UpdateJob,
		selection: TransportSelection,
		step: Step<T>,
		control: UpdateStepControl = {},
	): Promise<T> {
		if (!swept) throw new UpdatePinError("sweep-required");
		if (active.has(job)) throw new UpdatePinError("busy");
		active.add(job);
		let aptLease: AptRoutingLease | undefined;
		try {
			const file = await deps.readCapabilities();
			if (!file) throw new UpdatePinError("capabilities-unavailable");
			const uid = uidFor(job, file);
			const owner = control.owner;
			const runner: typeof run = owner
				? (bin, args, opts) => deps.run(bin, args, { ...opts, owner })
				: deps.run;
			if (job === "apt")
				aptLease = await control.aptOwnership?.acquire(runner, uid, owner);
			const attempted = new Set<string>();
			let ranking = selection;
			let lastFailure: UpdateTransferError | undefined;
			while (attempted.size < MAX_ATTEMPTS) {
				control.checkCancelled?.();
				if (lastFailure && control.refreshSelection) {
					ranking = await control.refreshSelection();
					control.checkCancelled?.();
				}
				const approved = (row: RankedTransport) =>
					row.candidate.metered === false ||
					!control.approveMetered ||
					control.approveMetered(row);
				const eligible = (row: RankedTransport) =>
					row.healthy &&
					!attempted.has(key(row.candidate.ifname, row.family)) &&
					approved(row);
				// A pair on hold is the last choice, not a refusal: it may be the
				// only link, and the notice of a cut install asks for a new press.
				const next = () =>
					ranking.ranked.find(
						(row) =>
							!unhealthyUntil(row.candidate.ifname, row.family) &&
							eligible(row),
					) ?? ranking.ranked.find(eligible);
				const candidate = next();
				if (!candidate) break;
				control.checkCancelled?.();
				attempted.add(key(candidate.candidate.ifname, candidate.family));
				// Whether a failure of this transport is the transfer's last word.
				const last =
					!control.refreshSelection &&
					(attempted.size >= MAX_ATTEMPTS || !next());
				try {
					return await runPinnedStep({
						job,
						uid,
						transport: candidate,
						step: (transport, flags) => {
							control.checkCancelled?.();
							// Routing setup awaited several commands after selection.
							if (!approved(transport))
								throw new UpdatePinError("no-transport");
							return step(transport, flags, { last });
						},
						runner: aptLease?.runner ?? runner,
						...(job === "os" && control.cleanup
							? { cleanup: control.cleanup }
							: {}),
					});
				} catch (error) {
					const transfer = classifyUpdateTransferError(error);
					if (!transfer) throw error;
					// runPinnedStep has already cleaned up; an AggregateError is never classified.
					control.checkCancelled?.();
					// The cooldown is shared with every later transfer: a failure
					// of an owner that has ended does not put the uplink on it.
					if (control.owner?.ended())
						throw new OwnerEndedError("the uplink's cooldown");
					unhealthy.set(
						key(candidate.candidate.ifname, candidate.family),
						deps.now() + UPDATE_TRANSPORT_HOLD_MS,
					);
					lastFailure = transfer;
				}
			}
			if (lastFailure)
				throw new UpdateTransferError(
					lastFailure.reason,
					lastFailure,
					[...attempted].map((pair) => pair.replace("\0", "/")),
				);
			throw new UpdatePinError("no-transport");
		} finally {
			active.delete(job);
			aptLease?.release();
		}
	}

	async function sweep(cleanup?: RoutingCleanup): Promise<void> {
		if (active.size) throw new UpdatePinError("busy");
		swept = false;
		await sweepUpdateRules(deps.run, cleanup);
		swept = true;
	}

	return { run: runStep, sweep, unhealthyUntil };
}

export const updatePinController = createUpdatePinController();
