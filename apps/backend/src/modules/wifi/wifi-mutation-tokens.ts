/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2026 CeraLive project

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
  Wi-Fi work in flight, as a count of open tokens.

  A token says "Wi-Fi state is being changed on purpose right now". It is taken
  synchronously before the first await of every Wi-Fi command (Connect, the
  password and open joins, Disconnect, Forget, hotspot start, prepare, stop and
  configure, the adapter mode change and the regulatory country), and by the
  automated actors at the step where they act: the diversity check's move, its
  restore and its priority marks, the hotspot reconciler's profile actions,
  pending teardowns and roam stop, the mode restore's dispatched start, and a
  hotspot activation that is still waiting for NetworkManager's confirmation.
  A pass that only reads, or a restore that waits, takes none.

  A token is released when the work it covers has settled, not when the RPC
  handler returns: a join that the handler answered early holds its token until
  the join's NetworkManager work has ended. Switching Wi-Fi roaming off holds
  one until its locks are off the radios, those an earlier start left included,
  or until it has given up on them.

  Nothing here changes what a command does, and nothing refuses or delays one.
  The tokens are read by code that must not act on a radio while a person or
  another actor is changing Wi-Fi: it can see that work is open
  (`outstanding`), when the last one ended (`lastReleaseMs`), and whether any
  was taken since it last looked (`generation`), even one already released.
*/

import { getms } from "../../helpers/time.ts";

/** Who is changing Wi-Fi. Labels only; every source counts the same. */
export type WifiMutationSource =
	| "wifi-connect"
	| "wifi-connect-new"
	| "wifi-disconnect"
	| "wifi-forget"
	| "hotspot-start"
	| "hotspot-prepare"
	| "hotspot-stop"
	| "hotspot-configure"
	| "adapter-mode"
	| "wifi-country"
	| "diversity-move"
	| "diversity-restore"
	| "diversity-mark"
	| "hotspot-reconcile"
	| "mode-restore"
	| "hotspot-activation"
	| "roaming-off";

/** Ends one token. Idempotent: a second call does nothing. */
export type WifiMutationRelease = () => void;

export type WifiMutationToken = {
	readonly source: WifiMutationSource;
	/** When it was taken, on the monotonic `getms()` clock. */
	readonly sinceMs: number;
};

export type WifiMutationSnapshot = {
	/** Tokens open now, oldest first. */
	readonly outstanding: readonly WifiMutationToken[];
	/**
	 * Advances by one for every token taken. A reader that saw a lower value
	 * knows Wi-Fi work began since then, even if it has already ended.
	 */
	readonly generation: number;
	/** When the last token was released (`getms()`); undefined before any. */
	readonly lastReleaseMs: number | undefined;
};

export class WifiMutationTokens {
	private readonly open = new Map<number, WifiMutationToken>();
	private taken = 0;
	private readonly takenBy = new Map<WifiMutationSource, number>();
	private readonly lastReleaseOf = new Map<WifiMutationSource, number>();

	constructor(private readonly now: () => number = getms) {}

	note(source: WifiMutationSource): WifiMutationRelease {
		const id = ++this.taken;
		this.takenBy.set(source, (this.takenBy.get(source) ?? 0) + 1);
		this.open.set(id, { source, sinceMs: this.now() });
		return () => {
			if (!this.open.delete(id)) return;
			this.lastReleaseOf.set(source, this.now());
		};
	}

	/**
	 * Hold a token from now until `work` settles, either way. No work (a
	 * command that returned nothing to wait for) releases at once.
	 */
	until(
		source: WifiMutationSource,
		work: PromiseLike<unknown> | undefined,
	): void {
		const release = this.note(source);
		if (!work) {
			release();
			return;
		}
		Promise.resolve(work).then(release, release);
	}

	/** `except`: a reader's own source, which it does not have to wait for. */
	snapshot(except?: WifiMutationSource): WifiMutationSnapshot {
		const own = except === undefined ? 0 : (this.takenBy.get(except) ?? 0);
		const ended = [...this.lastReleaseOf].flatMap(([source, ms]) =>
			source === except ? [] : [ms],
		);
		return {
			outstanding: [...this.open.values()].filter((t) => t.source !== except),
			generation: this.taken - own,
			lastReleaseMs: ended.length === 0 ? undefined : Math.max(...ended),
		};
	}
}

let live = new WifiMutationTokens();

/**
 * Wi-Fi state is about to be changed by `source`. Call it synchronously before
 * the first await of the work, and call the release once that work's
 * NetworkManager effects have settled.
 */
export function noteWifiMutation(
	source: WifiMutationSource,
): WifiMutationRelease {
	return live.note(source);
}

/** {@link noteWifiMutation}, released when `work` settles. */
export function noteWifiMutationUntil(
	source: WifiMutationSource,
	work: PromiseLike<unknown> | undefined,
): void {
	live.until(source, work);
}

export function wifiMutationSnapshot(
	except?: WifiMutationSource,
): WifiMutationSnapshot {
	return live.snapshot(except);
}

/** Tests only: a fresh registry, optionally on a fake clock. */
export function resetWifiMutationTokensForTests(now?: () => number): void {
	live = new WifiMutationTokens(now);
}
