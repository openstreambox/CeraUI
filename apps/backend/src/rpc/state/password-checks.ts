/**
 * The order and pace of password checks.
 *
 * One check costs a tenth of a second or more of a core, and the runtime's
 * thread pool, which file reads share, runs as many at once as it has threads.
 * Anyone who can open the page can ask for checks, so an unbounded number of
 * them would starve the stream and keep the owner's own sign-in waiting.
 *
 * Rules:
 * - One check runs at a time.
 * - Waiting checks take turns by address, then by socket, so a sign-in from
 *   another device waits for one running check, not for a guesser's backlog.
 * - An address may miss FREE_MISSES times at full speed, then starts one check
 *   per PACE_MS. No check waits longer than MAX_PACE_WAIT_MS for that pace:
 *   an owner who shares the address with a guesser waits seconds, never more.
 * - A closed socket's waiting checks are dropped, and one socket may only have
 *   MAX_WAITING_PER_SOCKET of them.
 *
 * Nothing here refuses a right password, and token sign-ins never come here.
 * The counters live in memory only: a restart forgets them.
 */
import { getms } from "../../helpers/time.ts";

export const FREE_MISSES = 4;
export const PACE_MS = 1000;
export const MAX_PACE_WAIT_MS = 5000;
export const MAX_WAITING_PER_SOCKET = 4;
/** An address with no miss for this long starts over. */
export const FORGET_MISSES_MS = 10 * 60 * 1000;
/** Addresses remembered at most; the one that missed longest ago goes first. */
export const MAX_ADDRESSES = 512;

/** `dropped`: the socket closed first. `busy`: it already has enough waiting. */
export type PasswordCheckResult = "match" | "miss" | "dropped" | "busy";

interface Waiting {
	readonly socket: object;
	/** The address, or the socket itself while its address is unknown. */
	readonly source: string | object;
	readonly since: number;
	/** The turn it arrived in, so a newcomer never overtakes those before it. */
	readonly turn: number;
	readonly check: () => Promise<boolean>;
	readonly settle: (result: PasswordCheckResult) => void;
}

interface Misses {
	count: number;
	last: number;
	nextAt: number;
}

export class PasswordChecks {
	private waiting: Waiting[] = [];
	private running = false;
	private turn = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** The turn an address or a socket was last served in, latest last. */
	private readonly served = new Map<string | object, number>();
	private readonly byAddress = new Map<string, Misses>();
	private readonly bySocket = new WeakMap<object, Misses>();

	constructor(
		private readonly now: () => number = getms,
		private readonly later: (
			run: () => void,
			ms: number,
		) => ReturnType<typeof setTimeout> = setTimeout,
	) {}

	run(
		socket: object,
		address: string | undefined,
		check: () => Promise<boolean>,
	): Promise<PasswordCheckResult> {
		const mine = this.waiting.filter((entry) => entry.socket === socket);
		if (mine.length >= MAX_WAITING_PER_SOCKET) return Promise.resolve("busy");
		return new Promise((settle) => {
			this.waiting.push({
				socket,
				source: address ?? socket,
				since: this.now(),
				turn: this.turn,
				check,
				settle,
			});
			this.next();
		});
	}

	/** The socket closed: nobody is left to read these answers. */
	drop(socket: object): void {
		const gone = this.waiting.filter((entry) => entry.socket === socket);
		if (gone.length === 0) return;
		this.waiting = this.waiting.filter((entry) => entry.socket !== socket);
		for (const entry of gone) entry.settle("dropped");
		this.next();
	}

	/** Remembered addresses, for the bound's test. */
	get addresses(): number {
		return this.byAddress.size;
	}

	private missesOf(source: string | object): Misses | undefined {
		const misses =
			typeof source === "string"
				? this.byAddress.get(source)
				: this.bySocket.get(source);
		return misses && this.now() - misses.last < FORGET_MISSES_MS
			? misses
			: undefined;
	}

	private readyAt(entry: Waiting): number {
		const misses = this.missesOf(entry.source);
		if (!misses || misses.count < FREE_MISSES) return entry.since;
		return Math.min(misses.nextAt, entry.since + MAX_PACE_WAIT_MS);
	}

	private next(): void {
		clearTimeout(this.timer);
		if (this.running) return;
		if (this.waiting.length === 0) {
			this.served.clear();
			return;
		}
		const now = this.now();
		let chosen: Waiting | undefined;
		let wait = Number.POSITIVE_INFINITY;
		for (const entry of this.waiting) {
			const ready = this.readyAt(entry);
			if (ready > now) wait = Math.min(wait, ready - now);
			// The list is in order of arrival, so a tie goes to the one that came first.
			else if (chosen === undefined || this.isBefore(entry, chosen))
				chosen = entry;
		}
		if (chosen) void this.start(chosen);
		else this.timer = this.later(() => this.next(), wait);
	}

	private isBefore(a: Waiting, b: Waiting): boolean {
		const turnOf = (entry: Waiting, key: string | object) =>
			Math.max(this.served.get(key) ?? 0, entry.turn);
		const bySource = turnOf(a, a.source) - turnOf(b, b.source);
		if (bySource !== 0) return bySource < 0;
		return turnOf(a, a.socket) < turnOf(b, b.socket);
	}

	/** Behind everyone who arrives while this check runs. */
	private markServed(key: string | object): void {
		this.served.delete(key);
		this.served.set(key, this.turn + 1);
		if (this.served.size > 2 * MAX_ADDRESSES) {
			const [oldest] = this.served.keys();
			if (oldest !== undefined) this.served.delete(oldest);
		}
	}

	private async start(entry: Waiting): Promise<void> {
		this.running = true;
		this.waiting = this.waiting.filter((other) => other !== entry);
		this.turn += 1;
		this.markServed(entry.source);
		this.markServed(entry.socket);
		const started = this.now();
		let match = false;
		try {
			match = await entry.check();
		} catch {
			// A check that could not run proves nothing: not signed in.
		}
		this.record(entry.source, match, started);
		this.running = false;
		entry.settle(match ? "match" : "miss");
		this.next();
	}

	private record(
		source: string | object,
		match: boolean,
		started: number,
	): void {
		const count = match ? 0 : (this.missesOf(source)?.count ?? 0) + 1;
		const misses = { count, last: this.now(), nextAt: started + PACE_MS };
		if (typeof source !== "string") {
			this.bySocket.set(source, misses);
			return;
		}
		// Re-inserted, so the map stays ordered by the latest miss.
		this.byAddress.delete(source);
		if (match) return;
		this.byAddress.set(source, misses);
		if (this.byAddress.size > MAX_ADDRESSES) {
			const [oldest] = this.byAddress.keys();
			if (oldest !== undefined) this.byAddress.delete(oldest);
		}
	}
}

/** Every password sign-in of this process goes through this one. */
export const passwordChecks = new PasswordChecks();
