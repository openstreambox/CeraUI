/** The arrival interface's lifetime when the front door's evidence was accepted. */
export interface ArrivalLifetime {
	readonly ifindex: number | undefined;
	readonly incarnation: number | undefined;
}
/**
 * How the signing-in device reaches the venue's page. `window` lets that
 * phone's own web traffic out through the venue radio. `proxy` is for an app or
 * browser that can be told to use one; it leaves through the same radio only.
 */
export type SignInPath = "window" | "proxy";
/** What the signing-in device needs. No other device is told. */
export interface SignInOffer {
	/** The saved Wi-Fi (NetworkManager profile) being signed in. */
	readonly conn: string;
	/** The page the venue's own redirect named. */
	readonly page?: string | undefined;
	readonly proxy?:
		| {
				readonly host: string;
				readonly port: number;
				readonly username: string;
				readonly password: string;
		  }
		| undefined;
}
export interface WindowDeps {
	/**
	 * `incarnation` is the published token the phone chose `radio` by; `via` is
	 * the proven receiving interface when the front door named one, and
	 * `viaLifetime` that interface's lifetime when the evidence was accepted.
	 */
	open(
		peer: string,
		radio: string,
		incarnation: string,
		via?: string,
		viaLifetime?: ArrivalLifetime,
		path?: SignInPath,
	): Promise<SignInOffer>;
	close(): Promise<void>;
	check(): Promise<boolean>;
	/** Asks the stream's relay through the link; undefined when that says nothing. */
	relay(): Promise<boolean | undefined>;
	unchanged(): Promise<boolean>;
	/** Whether the link already reaches the internet while the sign-in is open. */
	letIn(): Promise<boolean>;
	arm(expire: () => void, peer: string, via?: string): () => void;
}
type Phase =
	| "idle"
	| "signing_in"
	| "checking"
	| "web_available"
	| "needs_sign_in"
	| "cleanup_unknown";
export interface SignInStatus extends Partial<SignInOffer> {
	readonly phase: Phase;
	/** Time left: a box that is not online yet may not know the time of day. */
	readonly secondsLeft?: number | undefined;
	/** Whether the stream's relay answered through the link; absent when unknown. */
	readonly relay?: boolean | undefined;
}
/** The venue's own last page gets this long to load once the box is let in. */
const LAST_PAGE_MS = 4000;
/** The helper's own limit in the kernel is as long. */
const SIGN_IN_MS = 600000;
/** By then the link's own health has settled and says more than an old outcome. */
const OUTCOME_MS = 60000;

/**
 * One owner; kernel expiry remains authoritative if this process disappears.
 * The owner is the phone's address plus, behind the front door, the interface
 * it was proven to arrive on, so the same address seen on another link cannot
 * drive the window.
 */
const ownerKey = (peer: string, via?: string) =>
	via === undefined ? peer : `${peer}%${via}`;

export function createSignInWindow(deps: WindowDeps) {
	let owner: string | undefined;
	let phase: Phase = "idle";
	let busy = false;
	let refreshing = false;
	let generation = 0;
	let deadline: number | undefined;
	let offer: Partial<SignInOffer> = {};
	let relay: boolean | undefined;
	let letInSince: number | undefined;
	let settledAt = 0;
	let disarm: () => void = () => undefined;
	const settled = () => phase === "web_available" || phase === "needs_sign_in";
	const status = (peer: string, via?: string): SignInStatus => {
		if (owner !== undefined && ownerKey(peer, via) !== owner)
			return { phase: "idle" };
		if (settled() && performance.now() - settledAt >= OUTCOME_MS) {
			phase = "idle";
			offer = {};
			relay = undefined;
		}
		const left =
			deadline === undefined ? undefined : deadline - performance.now();
		return {
			...offer,
			phase,
			secondsLeft:
				left === undefined ? undefined : Math.max(0, Math.round(left / 1000)),
			relay,
		};
	};
	const finish = async (peer: string, via?: string) => {
		if (ownerKey(peer, via) !== owner) throw Error("busy_other_phone");
		// Cancel can meet the end that is already under way.
		if (busy || (phase !== "signing_in" && phase !== "cleanup_unknown"))
			return status(peer, via);
		busy = true;
		phase = "checking";
		// The way in ends here; only the name of the Wi-Fi outlives it.
		offer = offer.conn === undefined ? {} : { conn: offer.conn };
		try {
			await deps.close();
		} catch {
			phase = "cleanup_unknown";
			busy = false;
			return status(peer, via);
		}
		disarm();
		deadline = undefined;
		const web = await deps.check().catch(() => false);
		relay = web ? await deps.relay().catch(() => undefined) : undefined;
		phase = web ? "web_available" : "needs_sign_in";
		settledAt = performance.now();
		busy = false;
		return status(peer, via);
	};
	return {
		status,
		finish,
		async start(
			peer: string,
			radio: string,
			incarnation: string,
			via?: string,
			viaLifetime?: ArrivalLifetime,
			path?: SignInPath,
		) {
			if (busy || phase === "signing_in" || phase === "cleanup_unknown")
				throw Error("busy_other_phone");
			busy = true;
			owner = ownerKey(peer, via);
			phase = "idle";
			offer = {};
			relay = undefined;
			letInSince = undefined;
			const ticket = ++generation;
			deadline = performance.now() + SIGN_IN_MS;
			try {
				offer = await deps.open(
					peer,
					radio,
					incarnation,
					via,
					viaLifetime,
					path,
				);
				deadline = performance.now() + SIGN_IN_MS;
				phase = "signing_in";
				disarm = deps.arm(
					() => {
						if (generation === ticket)
							void finish(peer, via).catch(() => undefined);
					},
					peer,
					via,
				);
			} catch (error) {
				try {
					await deps.close();
				} catch {
					phase = "cleanup_unknown";
					deadline = performance.now() + SIGN_IN_MS;
					disarm = deps.arm(
						() => {
							void finish(peer, via).catch(() => undefined);
						},
						peer,
						via,
					);
					return status(peer, via);
				}
				deadline = undefined;
				throw error;
			} finally {
				busy = false;
			}
			return status(peer, via);
		},
		async refresh(peer: string, via?: string) {
			if (
				ownerKey(peer, via) !== owner ||
				(phase !== "signing_in" && phase !== "cleanup_unknown") ||
				busy ||
				refreshing
			)
				return status(peer, via);
			if (phase === "cleanup_unknown") return finish(peer, via);
			refreshing = true;
			const ticket = generation;
			let unchanged = false;
			let letIn = false;
			try {
				unchanged = await deps.unchanged();
				letIn = unchanged && (await deps.letIn().catch(() => false));
			} catch {
				unchanged = false;
			} finally {
				refreshing = false;
			}
			if (ticket !== generation || busy || phase !== "signing_in")
				return status(peer, via);
			letInSince = letIn ? (letInSince ?? performance.now()) : undefined;
			if (
				!unchanged ||
				(letInSince !== undefined &&
					performance.now() - letInSince >= LAST_PAGE_MS)
			)
				return finish(peer, via);
			return status(peer, via);
		},
	};
}
