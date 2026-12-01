/**
 * The roaming coordinator's actuator: the caller's contract for keeping a
 * Wi-Fi station on one access point, apart from how NetworkManager exposes
 * it. Nothing in CeraUI loads this file yet; the `steer` level wires it in.
 *
 * The daemon side is still being shaped, so everything that speaks to the
 * daemon lives in one backend module (`nm-bssid-lock-r7.ts` for the current
 * patch design). This file holds what does not depend on that shape:
 *
 * - **The request rules.** A request locks the radio where it is, moves it
 *   to another BSS and locks it there, or clears a lock. It always changes
 *   the lock. It always carries the expectation (the BSSID the radio was
 *   read on) and `not-after` (CLOCK_BOOTTIME ms, send time + 1 s), so a
 *   radio that roamed after the read, or a request that arrives late,
 *   changes nothing. A clear goes only to a locked radio that the
 *   supplicant reports `COMPLETED` on that BSS. An operator's lock (no
 *   marker of any coordinator) is never touched; another instance's lock
 *   may only be cleared. The caller's last checks run in the same
 *   synchronous step as the send.
 * - **One request at a time per radio, latest wins.** While a radio has an
 *   unsettled request, a newer intent waits in a slot of depth one and
 *   replaces any older waiting intent. The slot holds intent only, never a
 *   built request: after the running request settles, the caller takes the
 *   newest intent, reads the radio again and sends a fresh request.
 * - **Settlement.** A request is settled by a received refusal; by a
 *   received success and then the backend's matching outcome; by an
 *   observation that the daemon is quiet on that radio, made after the
 *   request on the same bus connection (or, after a reconnect, sent at
 *   least 1 s past the request's `not-after`); or by the daemon or the
 *   radio's activation changing. An outcome is taken as this request's own
 *   only after its success reply was received, because another writer can
 *   win from the same state. Settled without an outcome means: read the
 *   radio again. Unsettled for 14 s is reported stuck and stays pending.
 */

// ─── Constants ───────────────────────────────────────────────────────────────

/** `not-after` is the send time plus this, the window a send decision holds for. */
export const NOT_AFTER_MS = 1_000;
/** Past `not-after`, an observation on any connection orders after the request. */
export const FENCE_MARGIN_MS = 1_000;
/** The daemon's 9 s operation bound plus 5 s: past this a request is reported stuck. */
export const SETTLE_BOUND_MS = 14_000;

const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;

/** Upper-case, colon-separated, or null when not a MAC. */
export function normalizeBssid(text: string | null | undefined): string | null {
	if (typeof text !== "string") return null;
	const up = text.trim().toUpperCase();
	return MAC_RE.test(up) ? up : null;
}

// ─── The radio as a backend reads it ────────────────────────────────────────

/** The admitted radio: its name, sysfs ifindex and permanent MAC. */
export interface RadioIdentity {
	readonly ifname: string;
	readonly ifindex: number;
	readonly permMac: string;
}

/** Whose lock the radio carries, read from the daemon on every read. */
export type Ownership = "free" | "own" | "foreign" | "operator";

/** One read of a radio before a request. Backends add their own fields. */
export interface RadioState {
	readonly identity: RadioIdentity;
	/** The daemon instance (its unique bus name); a restart changes it. */
	readonly daemon: string;
	/** The radio's device object at that daemon. */
	readonly device: string;
	/** The radio's current activation; a reconnect changes it. */
	readonly activation: string;
	/** The BSS the daemon has the radio on, or null. */
	readonly apBssid: string | null;
	/** The BSSID the radio is locked to, or null. */
	readonly lock: string | null;
	readonly ownership: Ownership;
	readonly readAtMs: number;
}

export type ReadFailure =
	| "nm-absent"
	| "ifindex-changed"
	| "no-device"
	| "identity-mismatch"
	| "not-wifi"
	| "not-activated"
	| "activation-changed"
	| "state-unreadable"
	| "expect-mismatch"
	| "bus-error";

export type ReadResult<S extends RadioState> =
	| { readonly ok: true; readonly read: S }
	| {
			readonly ok: false;
			readonly reason: ReadFailure;
			readonly detail?: string;
	  };

export type Probe = "patched" | "supplicant-unpatched" | "unsupported";

export interface AccessPointRead {
	readonly path: string;
	readonly bssid: string;
	readonly ssid: Uint8Array;
	readonly strength: number;
	readonly frequency: number;
	/** CLOCK_BOOTTIME seconds; -1 never seen. */
	readonly lastSeen: number;
	readonly flags: number;
	readonly wpaFlags: number;
	readonly rsnFlags: number;
}

// ─── Requests ────────────────────────────────────────────────────────────────

export type ActuatorRequest =
	/** Lock the radio where it is (the target is the expectation). */
	| { readonly kind: "lock" }
	/** Move the radio to `target` and lock it there. */
	| { readonly kind: "move"; readonly target: string }
	/**
	 * Clear a lock. `completed` is the supplicant feed's word that the radio
	 * is `COMPLETED` on the BSS it was read on; a clear goes only then.
	 */
	| { readonly kind: "clear"; readonly completed: boolean };

export type RequestKind = ActuatorRequest["kind"];

/** What a backend sends, already checked against the rules above. */
export interface WireRequest {
	readonly kind: RequestKind;
	/** The new lock; null clears. */
	readonly target: string | null;
	/** The BSSID the radio was read on; the daemon must still see it there. */
	readonly expect: string;
	/** CLOCK_BOOTTIME ms; the daemon must not act after it. */
	readonly notAfterMs: number;
}

/** Where a call left in the backend's one bus connection. */
export interface SendStamp {
	/** Increases with every call the backend sends. */
	readonly seq: number;
	/** Changes when the bus connection is replaced. */
	readonly epoch: number;
	/** CLOCK_BOOTTIME ms at the send, the lower end of the reading. */
	readonly sentAtMs: number;
}

/** What a refusal asks of the caller. */
export type RefusalClass =
	| "hold-target"
	| "retry"
	| "reserved"
	| "reread"
	| "bug"
	| "nm-gone";

export interface Refusal {
	readonly class: RefusalClass;
	readonly reason: string;
	readonly error: string;
}

export type ReplyOutcome =
	| { readonly kind: "success" }
	| { readonly kind: "refused"; readonly refusal: Refusal }
	| { readonly kind: "lost"; readonly detail: string };

/** What a request's outcome means for the caller. */
export type Verdict =
	| "done"
	| "not-moved"
	| "target-failed"
	| "reserved"
	| "reread";

export interface MatchedOutcome {
	readonly verdict: Verdict;
	/** The backend's own record, for status and journal. */
	readonly detail: Readonly<Record<string, unknown>>;
}

/** A backend's look at one radio, stamped with its send. */
export interface Observation {
	readonly daemon: string;
	readonly device: string;
	/** No request of any caller is open on the radio. */
	readonly quiet: boolean;
	readonly stamp: SendStamp;
}

/** A request on the wire. */
export interface PendingRequest {
	readonly kind: RequestKind;
	readonly daemon: string;
	readonly device: string;
	readonly activation: string;
	readonly target: string | null;
	readonly expect: string;
	readonly notAfterMs: number;
	readonly stamp: SendStamp;
	/** The backend's key for finding this request's outcome. */
	readonly correlation: unknown;
	/** Resolves when the reply is in; never rejects. */
	readonly reply: Promise<ReplyOutcome>;
	/** The reply, or null while it is awaited. */
	replyOutcome(): ReplyOutcome | null;
}

/** One sent request, as a backend reports it. */
export interface Submitted {
	readonly stamp: SendStamp;
	readonly correlation: unknown;
	/** Never rejects. */
	readonly reply: Promise<ReplyOutcome>;
}

/**
 * Everything that speaks to the daemon. One module implements it per daemon
 * design; nothing else in CeraUI calls the daemon for a lock.
 */
export interface BssidLockBackend<S extends RadioState, O extends Observation> {
	/** The daemon instance as last read; null when absent or unread. */
	daemon(): string | null;
	read(
		identity: RadioIdentity,
		opts?: { expectAp?: string },
	): Promise<ReadResult<S>>;
	probe(state: S): Promise<Probe>;
	accessPoints(state: S): Promise<AccessPointRead[] | null>;
	requestScan(
		state: S,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused">;
	/** Build and send one request, synchronously; null when it cannot be built. */
	submit(state: S, wire: WireRequest): Submitted | null;
	observe(state: Pick<S, "daemon" | "device">): Promise<O | null>;
	/**
	 * This request's outcome in the observation, if the backend finds it.
	 * The actuator asks only after the request's success reply was received.
	 */
	match(
		observation: O,
		request: PendingRequest,
	): MatchedOutcome | "mismatch" | null;
	dispose(): void;
}

export type SendRefusal =
	| "daemon-changed"
	| "queued"
	| "guarded"
	| "operator-lock"
	| "foreign-lock"
	| "not-locked"
	| "no-access-point"
	| "not-completed"
	| "no-change"
	| "bad-target"
	| "unbuildable"
	| "clock-unreadable";

export type SendResult =
	| { readonly ok: true; readonly pending: PendingRequest }
	| {
			readonly ok: false;
			readonly reason: SendRefusal;
			/** For `queued`: an older waiting intent was replaced. */
			readonly replaced?: boolean;
	  };

export type Settlement =
	| { readonly state: "pending"; readonly stuck: boolean }
	| { readonly state: "refused"; readonly refusal: Refusal }
	| { readonly state: "outcome"; readonly outcome: MatchedOutcome }
	| {
			readonly state: "unknown";
			readonly why: "reply-lost" | "outcome-missing" | "outcome-mismatch";
	  }
	| {
			readonly state: "ended";
			readonly why: "nm-restarted" | "activation-changed";
	  };

/** What settles a request, besides its reply. */
export interface SettlementEvidence {
	/** The daemon instance now, as last read. */
	readonly daemon: string | null;
	readonly observation?: Observation;
	/** The backend's match, computed only after a received success. */
	readonly matched?: MatchedOutcome | "mismatch" | null;
	/** The radio's activation, if read at the request's daemon. */
	readonly activation?: string;
	readonly nowMs: number;
}

/** The settlement predicate; pure. */
export function settlementOf(
	req: PendingRequest,
	ev: SettlementEvidence,
): Settlement {
	const reply = req.replyOutcome();
	if (reply?.kind === "refused")
		return { state: "refused", refusal: reply.refusal };
	if (ev.daemon !== req.daemon) return { state: "ended", why: "nm-restarted" };
	const obs = ev.observation;
	if (obs && obs.daemon === req.daemon && obs.device === req.device) {
		const after = obs.stamp.seq > req.stamp.seq;
		if (reply?.kind === "success" && after) {
			if (ev.matched === "mismatch")
				return { state: "unknown", why: "outcome-mismatch" };
			if (ev.matched) return { state: "outcome", outcome: ev.matched };
		}
		const ordered = after && obs.stamp.epoch === req.stamp.epoch;
		const fenced =
			after && obs.stamp.sentAtMs >= req.notAfterMs + FENCE_MARGIN_MS;
		if (obs.quiet && (ordered || fenced))
			return {
				state: "unknown",
				why: reply?.kind === "success" ? "outcome-missing" : "reply-lost",
			};
	}
	if (ev.activation !== undefined && ev.activation !== req.activation)
		return { state: "ended", why: "activation-changed" };
	return {
		state: "pending",
		stuck: ev.nowMs - req.stamp.sentAtMs > SETTLE_BOUND_MS,
	};
}

/** The request rules on one read; pure. The wire request, or why there is none. */
export function wireRequestFor(
	state: RadioState,
	request: ActuatorRequest,
	nowMs: number,
):
	| { readonly ok: true; readonly wire: WireRequest }
	| { readonly ok: false; readonly reason: SendRefusal } {
	const no = (reason: SendRefusal) => ({ ok: false as const, reason });
	if (state.ownership === "operator") return no("operator-lock");
	if (state.apBssid === null) return no("no-access-point");
	let target: string | null;
	if (request.kind === "clear") {
		if (state.lock === null) return no("not-locked");
		if (!request.completed) return no("not-completed");
		target = null;
	} else {
		if (state.ownership === "foreign") return no("foreign-lock");
		target =
			request.kind === "lock" ? state.apBssid : normalizeBssid(request.target);
		if (target === null) return no("bad-target");
		if (request.kind === "move" && target === state.apBssid)
			return no("bad-target");
		if (target === state.lock) return no("no-change");
	}
	return {
		ok: true,
		wire: {
			kind: request.kind,
			target,
			expect: state.apBssid,
			notAfterMs: nowMs + NOT_AFTER_MS,
		},
	};
}

// ─── The actuator ────────────────────────────────────────────────────────────

export interface NmActuator<S extends RadioState, O extends Observation> {
	readonly backend: BssidLockBackend<S, O>;
	read(
		identity: RadioIdentity,
		opts?: { expectAp?: string },
	): Promise<ReadResult<S>>;
	probe(state: S): Promise<Probe>;
	accessPoints(state: S): Promise<AccessPointRead[] | null>;
	requestScan(
		state: S,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused">;
	observe(state: Pick<S, "daemon" | "device">): Promise<O | null>;
	/**
	 * Check the rules and send one request, synchronously. `guard` runs last,
	 * just before the send. A radio with an unsettled request takes the
	 * intent into its slot instead (`queued`).
	 */
	send(state: S, request: ActuatorRequest, guard?: () => boolean): SendResult;
	/** Evaluate the predicate; a settled request frees its radio. */
	settle(
		req: PendingRequest,
		evidence?: { observation?: O; activation?: string },
	): Settlement;
	/** This instance's unsettled request on a radio, if any. */
	unsettled(
		radio: Pick<RadioState, "daemon" | "device">,
	): PendingRequest | null;
	/** The newest waiting intent, once the radio's request has settled; taken. */
	takeQueued(
		radio: Pick<RadioState, "daemon" | "device">,
	): ActuatorRequest | null;
	/** Drop a waiting intent (stop, a user command). */
	dropQueued(radio: Pick<RadioState, "daemon" | "device">): void;
	dispose(): void;
}

export interface NmActuatorDeps<S extends RadioState, O extends Observation> {
	readonly backend: BssidLockBackend<S, O>;
	/** CLOCK_BOOTTIME ms, the lower end of its reading; undefined if unreadable. */
	readonly boottimeMs: () => number | undefined;
}

export function createNmActuator<S extends RadioState, O extends Observation>(
	deps: NmActuatorDeps<S, O>,
): NmActuator<S, O> {
	const { backend } = deps;
	/** Radio → this instance's unsettled request (the local barrier). */
	const inflight = new Map<string, PendingRequest>();
	/** Radio → the newest waiting intent (depth one, latest wins). */
	const slot = new Map<string, ActuatorRequest>();
	const key = (r: Pick<RadioState, "daemon" | "device">) =>
		`${r.daemon}\n${r.device}`;

	function send(
		state: S,
		request: ActuatorRequest,
		guard?: () => boolean,
	): SendResult {
		if (state.daemon !== backend.daemon())
			return { ok: false, reason: "daemon-changed" };
		const k = key(state);
		if (inflight.has(k)) {
			const replaced = slot.has(k);
			slot.set(k, request);
			return { ok: false, reason: "queued", replaced };
		}
		const now = deps.boottimeMs();
		if (now === undefined) return { ok: false, reason: "clock-unreadable" };
		const rule = wireRequestFor(state, request, now);
		if (!rule.ok) return rule;
		// The caller's last checks, in this synchronous step, then the send.
		if (guard && !guard()) return { ok: false, reason: "guarded" };
		const sent = backend.submit(state, rule.wire);
		if (sent === null) return { ok: false, reason: "unbuildable" };
		let outcome: ReplyOutcome | null = null;
		const reply = sent.reply.then((o) => {
			outcome = o;
			return o;
		});
		const pending: PendingRequest = {
			kind: rule.wire.kind,
			daemon: state.daemon,
			device: state.device,
			activation: state.activation,
			target: rule.wire.target,
			expect: rule.wire.expect,
			notAfterMs: rule.wire.notAfterMs,
			stamp: sent.stamp,
			correlation: sent.correlation,
			reply,
			replyOutcome: () => outcome,
		};
		inflight.set(k, pending);
		return { ok: true, pending };
	}

	function settle(
		req: PendingRequest,
		evidence: { observation?: O; activation?: string } = {},
	): Settlement {
		const obs = evidence.observation;
		// An outcome is looked for only after a received success.
		const matched =
			obs !== undefined &&
			obs.stamp.seq > req.stamp.seq &&
			req.replyOutcome()?.kind === "success"
				? backend.match(obs, req)
				: null;
		const s = settlementOf(req, {
			...evidence,
			daemon: backend.daemon(),
			matched,
			nowMs: deps.boottimeMs() ?? req.stamp.sentAtMs,
		});
		const k = key(req);
		if (s.state !== "pending" && inflight.get(k) === req) inflight.delete(k);
		return s;
	}

	return {
		backend,
		read: (identity, opts) => backend.read(identity, opts),
		probe: (state) => backend.probe(state),
		accessPoints: (state) => backend.accessPoints(state),
		requestScan: (state, ssid) => backend.requestScan(state, ssid),
		observe: (state) => backend.observe(state),
		send,
		settle,
		unsettled: (r) => inflight.get(key(r)) ?? null,
		takeQueued(r) {
			const k = key(r);
			if (inflight.has(k)) return null;
			const next = slot.get(k) ?? null;
			slot.delete(k);
			return next;
		},
		dropQueued(r) {
			slot.delete(key(r));
		},
		dispose() {
			inflight.clear();
			slot.clear();
			backend.dispose();
		},
	};
}
