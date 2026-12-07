/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
  WHAT wpa_supplicant SAYS ABOUT EACH WI-FI STATION, READ-ONLY.

  The carrier watch (`wifi-carrier-watch.ts`) needs one fact the kernel's link
  line cannot give: whether a station whose carrier just dropped is roaming to
  the next access point or has lost its access point. wpa_supplicant's
  `fi.w1.wpa_supplicant1.Interface.State` answers it, and NetworkManager drives
  the supplicant over the same system bus, so the property is there on every
  box that has Wi-Fi.

  This follows that property and the `DisconnectReason` signalled with it,
  and nothing else. It calls only `GetNameOwner` and `Properties.Get`
  (`Interfaces`, `Ifname`, `State`; never `DisconnectReason`, whose stored
  value may belong to an old disconnection); it never calls a
  supplicant method, so it cannot change what the supplicant or
  NetworkManager does. Signals are taken only from the bus name's current
  owner, a restarted supplicant (new owner) starts over from a fresh census,
  and a lost bus, a lost supplicant or a stop tells the sink that nothing is
  known, so the watch falls back to its plain carrier hold.

  ORDER. A `Get` reply can overtake a change the supplicant has not flushed as
  a signal yet (it batches property signals for a few milliseconds), and a
  signal can land before the reply to a `Get` sent earlier. A state taken from
  a signal therefore always wins over a `Get` reply for the same path that was
  asked for before the signal arrived; every change is signalled eventually.
*/

import {
	createDbusTransport,
	type DbusTransport,
	type DbusValue,
	isVariant,
	type MethodCall,
	type Subscription,
} from "@ceralive/modem-control/transport";

import { logger } from "../../helpers/logger.ts";
import { isSafeIfname } from "./safe-ifname.ts";

const SERVICE = "fi.w1.wpa_supplicant1";
const ROOT = "/fi/w1/wpa_supplicant1";
const IFACE = `${SERVICE}.Interface`;
const PROPS = "org.freedesktop.DBus.Properties";
const DBUS = "org.freedesktop.DBus";
const DBUS_PATH = "/org/freedesktop/DBus";
const INTERFACE_PATH_RE = /^\/fi\/w1\/wpa_supplicant1\/Interfaces\/\d{1,9}$/;
const UNIQUE_NAME_RE = /^:\d+\.\d+$/;
const STATE_RE = /^[a-z0-9_]{1,32}$/;
/** More interfaces than any box has: a census beyond it is not trusted. */
const MAX_INTERFACES = 64;

export const CALL_TIMEOUT_MS = 2_000;
export const RESTART_MIN_MS = 1_000;
export const RESTART_MAX_MS = 60_000;
/** First and longest wait before `GetNameOwner` is asked again. */
export const OWNER_RETRY_MIN_MS = 5_000;
export const OWNER_RETRY_MAX_MS = 60_000;
/** A connection that lived this long resets the restart delay. */
export const HEALTHY_FEED_MS = 30_000;

export type SupplicantStateSink = {
	/** The supplicant's `State` for `ifname`; `undefined`: it dropped the interface. */
	readonly state: (ifname: string, state: string | undefined) => void;
	/**
	 * A `DisconnectReason` the supplicant signalled for `ifname` (negative:
	 * generated locally), always after the `State` that came with it.
	 * Never read with `Get`: a stored value may belong to an old disconnection.
	 */
	readonly reason: (ifname: string, reason: number) => void;
	/** Nothing the feed said before is known to hold any more. */
	readonly reset: () => void;
};

type Timer = ReturnType<typeof setTimeout> | number;

export type WifiSupplicantStateDeps = {
	readonly createTransport: () => DbusTransport;
	readonly sink: SupplicantStateSink;
	readonly now: () => number;
	readonly setTimeout: (callback: () => void, ms: number) => Timer;
	readonly clearTimeout: (timer: Timer) => void;
};

type PathEntry = {
	ifname: string | undefined;
	/** Bumped by every signalled state; a `Get` asked before it is stale. */
	signals: number;
	state: string | undefined;
	/** A signalled reason not yet handed on (the name was still unknown). */
	reason: number | undefined;
	resolving: boolean;
};

/** One connection's life: its owner, its paths, its subscriptions. */
type Session = {
	readonly transport: DbusTransport;
	owner: string | undefined;
	/** Bumped when the owner changes: work for an older owner is dropped. */
	epoch: number;
	readonly paths: Map<string, PathEntry>;
	ownerSubs: Subscription[];
	readonly subs: Subscription[];
	readonly startedAt: number;
	closed: boolean;
	/** Asks `GetNameOwner` again after a failed answer. */
	ownerRetry: Timer | undefined;
	ownerRetryMs: number;
};

function stringOf(value: DbusValue | undefined): string | undefined {
	if (value !== undefined && isVariant(value)) return stringOf(value.value);
	return typeof value === "string" ? value : undefined;
}

/** `a{sv}` as decoded by the transport: `[key, variant]` pairs. */
function dictEntry(
	dict: DbusValue | undefined,
	key: string,
): DbusValue | undefined {
	if (!Array.isArray(dict)) return undefined;
	for (const item of dict) {
		if (Array.isArray(item) && item.length === 2 && item[0] === key)
			return item[1];
	}
	return undefined;
}

/** An IEEE 802.11 reason code as the supplicant reports it, or nothing. */
function reasonOf(value: DbusValue | undefined): number | undefined {
	if (value !== undefined && isVariant(value)) return reasonOf(value.value);
	return typeof value === "number" &&
		Number.isInteger(value) &&
		Math.abs(value) <= 0xffff
		? value
		: undefined;
}

function validState(value: string | undefined): string | undefined {
	return value !== undefined && STATE_RE.test(value) ? value : undefined;
}

export class WifiSupplicantStateFeed {
	#wanted = false;
	#session: Session | undefined;
	#restartTimer: Timer | undefined;
	#restartDelayMs = RESTART_MIN_MS;

	constructor(private readonly deps: WifiSupplicantStateDeps) {}

	get connected(): boolean {
		return this.#session !== undefined && !this.#session.closed;
	}

	start(): void {
		if (this.#wanted) return;
		this.#wanted = true;
		this.#restartDelayMs = RESTART_MIN_MS;
		void this.#open();
	}

	async stop(): Promise<void> {
		this.#wanted = false;
		if (this.#restartTimer !== undefined) {
			this.deps.clearTimeout(this.#restartTimer);
			this.#restartTimer = undefined;
		}
		const session = this.#session;
		this.#session = undefined;
		if (session) await this.#close(session);
		this.deps.sink.reset();
	}

	async #open(): Promise<void> {
		if (!this.#wanted || this.#session !== undefined) return;
		let transport: DbusTransport;
		try {
			transport = this.deps.createTransport();
		} catch (err) {
			logger.debug(`wifi supplicant feed: no transport: ${err}`);
			this.#scheduleRestart(false);
			return;
		}
		const session: Session = {
			transport,
			owner: undefined,
			epoch: 0,
			paths: new Map(),
			ownerSubs: [],
			subs: [],
			startedAt: this.deps.now(),
			closed: false,
			ownerRetry: undefined,
			ownerRetryMs: OWNER_RETRY_MIN_MS,
		};
		this.#session = session;
		const onDisconnected = () => {
			transport.off("disconnected", onDisconnected);
			void this.#lost(session, "bus connection lost");
		};
		try {
			await transport.connect();
			if (!this.#live(session)) return;
			transport.on("disconnected", onDisconnected);
			session.subs.push(
				await transport.subscribeSignal(
					{
						path: DBUS_PATH,
						interface: DBUS,
						member: "NameOwnerChanged",
						sender: DBUS,
					},
					(event) => {
						if (!this.#live(session) || event.body[0] !== SERVICE) return;
						const owner = stringOf(event.body[2]);
						if (owner === session.owner) return;
						void this.#adopt(session, owner === "" ? undefined : owner);
					},
				),
			);
			if (!this.#live(session)) return;
			await this.#queryOwner(session);
		} catch (err) {
			logger.debug(`wifi supplicant feed: connect failed: ${err}`);
			await this.#lost(session, "connect failed");
		}
	}

	/**
	 * Ask who owns the supplicant's name. No answer (no owner: NetworkManager
	 * starts the supplicant on demand; or a call that failed on a busy bus) is
	 * asked again with a growing delay until an owner is known, besides
	 * NameOwnerChanged announcing one.
	 */
	async #queryOwner(session: Session): Promise<void> {
		if (!this.#live(session)) return;
		const epoch = session.epoch;
		const reply = await this.#call(session, {
			destination: DBUS,
			path: DBUS_PATH,
			interface: DBUS,
			member: "GetNameOwner",
			signature: "s",
			args: [SERVICE],
		}).catch(() => undefined);
		// NameOwnerChanged said something newer meanwhile.
		if (!this.#current(session, epoch)) return;
		const owner =
			reply?.signature === "s" ? stringOf(reply.body[0]) : undefined;
		if (owner !== undefined && UNIQUE_NAME_RE.test(owner)) {
			session.ownerRetryMs = OWNER_RETRY_MIN_MS;
			if (owner !== session.owner) await this.#adopt(session, owner);
			return;
		}
		if (session.owner !== undefined) await this.#adopt(session, undefined);
		if (!this.#live(session) || session.ownerRetry !== undefined) return;
		const delay = session.ownerRetryMs;
		session.ownerRetryMs = Math.min(delay * 2, OWNER_RETRY_MAX_MS);
		session.ownerRetry = this.deps.setTimeout(() => {
			session.ownerRetry = undefined;
			if (session.owner === undefined) void this.#queryOwner(session);
		}, delay);
	}

	/** The supplicant has a new owner (or none): start over for it. */
	async #adopt(session: Session, owner: string | undefined): Promise<void> {
		if (!this.#live(session)) return;
		const valid = owner !== undefined && UNIQUE_NAME_RE.test(owner);
		session.epoch++;
		const epoch = session.epoch;
		session.owner = valid ? owner : undefined;
		const old = session.ownerSubs;
		session.ownerSubs = [];
		session.paths.clear();
		this.deps.sink.reset();
		await Promise.all(
			old.map((sub) => sub.unsubscribe().catch(() => undefined)),
		);
		if (!valid || !this.#current(session, epoch)) return;
		const sender = owner;
		try {
			const subscribe = async (
				path: string | undefined,
				iface: string,
				member: string,
				listener: (path: string, body: DbusValue[]) => void,
			) => {
				const sub = await session.transport.subscribeSignal(
					{ ...(path ? { path } : {}), interface: iface, member, sender },
					(event) => {
						if (!this.#current(session, epoch)) return;
						if (event.sender !== sender) return;
						listener(event.path, event.body);
					},
				);
				if (this.#current(session, epoch)) session.ownerSubs.push(sub);
				else await sub.unsubscribe().catch(() => undefined);
			};
			await subscribe(undefined, PROPS, "PropertiesChanged", (path, body) => {
				if (body[0] !== IFACE || !INTERFACE_PATH_RE.test(path)) return;
				const state = validState(stringOf(dictEntry(body[1], "State")));
				const ifname = stringOf(dictEntry(body[1], "Ifname"));
				const reason = reasonOf(dictEntry(body[1], "DisconnectReason"));
				if (state === undefined && ifname === undefined && reason === undefined)
					return;
				this.#signalled(session, epoch, path, state, ifname, reason);
			});
			await subscribe(ROOT, SERVICE, "InterfaceAdded", (_path, body) => {
				const path = stringOf(body[0]);
				if (path === undefined || !INTERFACE_PATH_RE.test(path)) return;
				const state = validState(stringOf(dictEntry(body[1], "State")));
				this.#signalled(
					session,
					epoch,
					path,
					state,
					stringOf(dictEntry(body[1], "Ifname")),
					undefined,
				);
			});
			await subscribe(ROOT, SERVICE, "InterfaceRemoved", (_path, body) => {
				const path = stringOf(body[0]);
				const entry = path === undefined ? undefined : session.paths.get(path);
				if (path === undefined || !entry) return;
				session.paths.delete(path);
				if (entry.ifname !== undefined)
					this.deps.sink.state(entry.ifname, undefined);
			});
			if (!this.#current(session, epoch)) return;
			const census = await this.#call(session, {
				destination: sender,
				path: ROOT,
				interface: PROPS,
				member: "Get",
				signature: "ss",
				args: [SERVICE, "Interfaces"],
			});
			if (!this.#current(session, epoch)) return;
			const list =
				census.body[0] !== undefined && isVariant(census.body[0])
					? census.body[0].value
					: undefined;
			if (!Array.isArray(list) || list.length > MAX_INTERFACES) return;
			for (const path of list) {
				if (typeof path !== "string" || !INTERFACE_PATH_RE.test(path)) continue;
				this.#entry(session, path);
				void this.#resolve(session, epoch, path);
			}
		} catch (err) {
			logger.debug(`wifi supplicant feed: census failed: ${err}`);
			if (this.#current(session, epoch))
				await this.#lost(session, "census failed");
		}
	}

	#entry(session: Session, path: string): PathEntry {
		let entry = session.paths.get(path);
		if (!entry) {
			entry = {
				ifname: undefined,
				signals: 0,
				state: undefined,
				reason: undefined,
				resolving: false,
			};
			session.paths.set(path, entry);
		}
		return entry;
	}

	#signalled(
		session: Session,
		epoch: number,
		path: string,
		state: string | undefined,
		ifname: string | undefined,
		reason: number | undefined,
	): void {
		const entry = this.#entry(session, path);
		if (reason !== undefined) entry.reason = reason;
		if (
			ifname !== undefined &&
			isSafeIfname(ifname) &&
			entry.ifname === undefined
		)
			entry.ifname = ifname;
		if (state !== undefined) {
			entry.signals++;
			entry.state = state;
		}
		if (entry.ifname === undefined) {
			void this.#resolve(session, epoch, path);
			return;
		}
		this.#handOn(entry.ifname, entry, state !== undefined);
	}

	/**
	 * The state, if this signal carried one, then the pending reason. The
	 * supplicant sets the reason before it leaves the association, and a
	 * batch can still carry the `completed` state queued just before: that
	 * state must not clear the reason that ends it.
	 */
	#handOn(ifname: string, entry: PathEntry, withState: boolean): void {
		if (withState && entry.state !== undefined)
			this.deps.sink.state(ifname, entry.state);
		if (entry.reason !== undefined) {
			const reason = entry.reason;
			entry.reason = undefined;
			this.deps.sink.reason(ifname, reason);
		}
	}

	/** Learn a path's interface name and, unless a signal said it, its state. */
	async #resolve(session: Session, epoch: number, path: string): Promise<void> {
		const entry = session.paths.get(path);
		const owner = session.owner;
		if (!entry || entry.resolving || owner === undefined) return;
		entry.resolving = true;
		const get = (property: string) =>
			this.#call(session, {
				destination: owner,
				path,
				interface: PROPS,
				member: "Get",
				signature: "ss",
				args: [IFACE, property],
			});
		try {
			if (entry.ifname === undefined) {
				const reply = await get("Ifname");
				if (!this.#current(session, epoch) || session.paths.get(path) !== entry)
					return;
				const ifname = stringOf(reply.body[0]);
				if (ifname === undefined || !isSafeIfname(ifname)) return;
				entry.ifname = ifname;
			}
			const askedAt = entry.signals;
			const reply = await get("State");
			if (!this.#current(session, epoch) || session.paths.get(path) !== entry)
				return;
			if (entry.signals === askedAt) {
				const state = validState(stringOf(reply.body[0]));
				if (state !== undefined) entry.state = state;
			}
			// A reason signalled before the name was known follows the state
			// read here. Should the station have completed a new association
			// within that round trip, the reason outlives it until its next
			// disconnection signals its own: a window of milliseconds, and an
			// early mark still needs the kernel's carrier down and sysfs.
			if (entry.ifname !== undefined) this.#handOn(entry.ifname, entry, true);
		} catch (err) {
			logger.debug(`wifi supplicant feed: ${path}: ${err}`);
		} finally {
			entry.resolving = false;
		}
	}

	#call(session: Session, call: MethodCall) {
		return session.transport.callMethod({
			...call,
			timeoutMs: CALL_TIMEOUT_MS,
		});
	}

	#live(session: Session): boolean {
		return this.#wanted && this.#session === session && !session.closed;
	}

	#current(session: Session, epoch: number): boolean {
		return this.#live(session) && session.epoch === epoch;
	}

	async #lost(session: Session, why: string): Promise<void> {
		if (this.#session !== session) return;
		this.#session = undefined;
		logger.debug(`wifi supplicant feed: ${why}`);
		this.deps.sink.reset();
		await this.#close(session);
		this.#scheduleRestart(
			this.deps.now() - session.startedAt >= HEALTHY_FEED_MS,
		);
	}

	async #close(session: Session): Promise<void> {
		if (session.closed) return;
		session.closed = true;
		session.epoch++;
		if (session.ownerRetry !== undefined) {
			this.deps.clearTimeout(session.ownerRetry);
			session.ownerRetry = undefined;
		}
		const subs = [...session.ownerSubs, ...session.subs];
		session.ownerSubs = [];
		session.subs.length = 0;
		session.paths.clear();
		await Promise.all(
			subs.map((sub) => sub.unsubscribe().catch(() => undefined)),
		);
		await session.transport.disconnect().catch(() => undefined);
	}

	#scheduleRestart(healthy: boolean): void {
		if (!this.#wanted || this.#restartTimer !== undefined) return;
		if (healthy) this.#restartDelayMs = RESTART_MIN_MS;
		const delay = this.#restartDelayMs;
		this.#restartDelayMs = Math.min(delay * 2, RESTART_MAX_MS);
		this.#restartTimer = this.deps.setTimeout(() => {
			this.#restartTimer = undefined;
			void this.#open();
		}, delay);
	}
}

let feed: WifiSupplicantStateFeed | undefined;

/** Start the feed on a device (main.ts calls it only without mocks). */
export function startWifiSupplicantStateFeed(
	sink: SupplicantStateSink,
	busAddress: string,
): void {
	if (feed) return;
	feed = new WifiSupplicantStateFeed({
		createTransport: () =>
			createDbusTransport({
				busAddress,
				reconnect: { enabled: false },
				callTimeoutMs: CALL_TIMEOUT_MS,
			}),
		sink,
		now: () => Date.now(),
		setTimeout: (callback, ms) => setTimeout(callback, ms),
		clearTimeout: (timer) => clearTimeout(timer),
	});
	feed.start();
}

export async function stopWifiSupplicantStateFeed(): Promise<void> {
	const current = feed;
	feed = undefined;
	await current?.stop();
}
