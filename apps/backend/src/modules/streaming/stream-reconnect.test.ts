import { describe, expect, test } from "bun:test";

import {
	BACKOFF_MAX_MS,
	createStreamReconnect,
	EDGE_SPACING_MS,
	type NetworkInputKind,
	NO_LINK_PROBE_MS,
	reconnectSettings,
	type StreamReconnectDeps,
	type StreamReconnectStatus,
} from "./stream-reconnect.ts";

type StartResult = { result: string };

/** A fake clock and timer queue, a link list, and a recording of every call. */
function fixture(
	options: {
		readonly enabled?: boolean;
		readonly maxMs?: number;
		readonly links?: string[];
		readonly start?: () => Promise<StartResult>;
	} = {},
) {
	let clock = 1_000;
	let timers: Array<{ at: number; run: () => void; live: boolean }> = [];
	let links = [...(options.links ?? [])];
	let enabled = options.enabled ?? true;
	let streaming = false;
	let missing: NetworkInputKind | undefined;
	let tokens = 0;
	const linkListeners = new Set<() => void>();
	const stopListeners = new Set<() => void>();
	const calls: string[] = [];
	const published: Array<StreamReconnectStatus | null> = [];
	const wanted: Array<() => boolean> = [];
	let restarting = 0;
	let nextStart: (() => Promise<StartResult>) | undefined = options.start;
	/** Restoration's marker, by name: the session's own until something arms another. */
	const markers: { armed: string | undefined } = { armed: "session" };
	const deps: StreamReconnectDeps = {
		now: () => clock,
		schedule: (run, ms) => {
			const timer = { at: clock + ms, run, live: true };
			timers.push(timer);
			return () => {
				timer.live = false;
			};
		},
		token: () => `tok-${++tokens}`,
		settings: () => ({ enabled, maxMs: options.maxMs ?? 120_000 }),
		linkSources: () => links,
		onLinkChange: (listener) => {
			linkListeners.add(listener);
			return () => linkListeners.delete(listener);
		},
		onOperatorStop: (listener) => {
			stopListeners.add(listener);
			return () => stopListeners.delete(listener);
		},
		isStreaming: () => streaming,
		beginRestart: () => {
			restarting++;
			calls.push("restarting");
			let ended = false;
			return () => {
				if (ended) return;
				ended = true;
				restarting--;
				calls.push("restarted");
			};
		},
		start: (stillWanted) => {
			wanted.push(stillWanted);
			calls.push("start");
			return nextStart?.() ?? Promise.resolve({ result: "failed" });
		},
		publish: (status) => {
			published.push(status);
			calls.push(`publish:${status?.state ?? "none"}`);
		},
		announceReconnected: () => calls.push("announce:reconnected"),
		announceExpired: (reason, token, input) =>
			calls.push(
				`announce:expired:${reason}:${token}${input ? `:${input}` : ""}`,
			),
		missingInput: () => missing,
		clearExpired: () => calls.push("clear-expired"),
		disarmRestoration: () => {
			markers.armed = undefined;
			calls.push("disarm-restoration");
		},
		rearmRestoration: () => {
			markers.armed = "rearmed";
			calls.push("rearm-restoration");
		},
		holdRestoration: () => {
			const held = markers.armed;
			return () => {
				if (markers.armed === held) {
					markers.armed = undefined;
					calls.push(`spend-restoration:${held}`);
				}
			};
		},
		log: () => {},
	};
	const reconnect = createStreamReconnect(deps);
	const flush = async () => {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	};
	/** Moves the clock, running every timer that falls due, in order. */
	const advance = async (ms: number) => {
		const until = clock + ms;
		for (;;) {
			const due = timers
				.filter((timer) => timer.live && timer.at <= until)
				.sort((a, b) => a.at - b.at)[0];
			if (due === undefined) break;
			clock = due.at;
			due.live = false;
			due.run();
			await flush();
		}
		clock = until;
		timers = timers.filter((timer) => timer.live);
		await flush();
	};
	return {
		reconnect,
		calls,
		markers,
		published,
		wanted,
		advance,
		flush,
		liveTimers: () => timers.filter((timer) => timer.live).length,
		restarting: () => restarting,
		linkListeners: () => linkListeners.size,
		setLinks: async (next: string[]) => {
			links = next;
			for (const listener of [...linkListeners]) listener();
			await flush();
		},
		operatorStop: async () => {
			for (const listener of [...stopListeners]) listener();
			await flush();
		},
		setStreaming: (on: boolean) => {
			streaming = on;
		},
		setEnabled: (on: boolean) => {
			enabled = on;
		},
		setMissingInput: (input: NetworkInputKind | undefined) => {
			missing = input;
		},
		nextStart: (run: () => Promise<StartResult>) => {
			nextStart = run;
		},
		attempts: () => calls.filter((call) => call === "start").length,
		/** The window opened after a restart for every link lost. */
		lose: () => reconnect.afterRestartStartFailed({ totalLoss: true }),
	};
}

describe("the reconnect window after every link was lost", () => {
	test("a link coming back mid-window starts the stream again, and it says so", async () => {
		const f = fixture();
		f.lose();
		expect(f.restarting()).toBe(1);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			token: "tok-1",
		});
		// No link: nothing to try yet.
		await f.advance(5_000);
		expect(f.attempts()).toBe(0);
		f.nextStart(async () => ({ result: "started" }));
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		expect(f.calls.slice(-4)).toEqual([
			"start",
			"restarted",
			"publish:none",
			"announce:reconnected",
		]);
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		expect(f.linkListeners()).toBe(0);
	});

	test("a link back within the spacing after the restart's own failed Start waits the spacing out", async () => {
		const f = fixture();
		f.lose();
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(0);
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(1);
	});

	test("an operator Stop during the window ends it at once, and nothing retries after", async () => {
		const f = fixture();
		f.lose();
		await f.advance(10_000);
		await f.operatorStop();
		expect(f.reconnect.status()).toBeNull();
		expect(f.published.at(-1)).toBeNull();
		expect(f.restarting()).toBe(0);
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		await f.setLinks(["10.0.0.2"]);
		await f.advance(300_000);
		expect(f.attempts()).toBe(0);
		// The streamer chose the Stop: no expiry notice, no "reconnected".
		expect(f.calls.some((call) => call.startsWith("announce"))).toBe(false);
	});

	test("an operator Stop during an attempt tells that Start not to start, and wins over its late result", async () => {
		const release = Promise.withResolvers<StartResult>();
		const f = fixture({ start: () => release.promise });
		f.lose();
		await f.advance(EDGE_SPACING_MS);
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		expect(f.wanted[0]?.()).toBe(true);
		await f.operatorStop();
		// The Start checks this after its last await, before the supervisor.
		expect(f.wanted[0]?.()).toBe(false);
		expect(f.reconnect.status()).toBeNull();
		release.resolve({ result: "started" });
		await f.flush();
		expect(f.calls).not.toContain("announce:reconnected");
		await f.advance(300_000);
		expect(f.attempts()).toBe(1);
	});

	test("the window runs out after the maximum retry time: the end state is published before the restarting flag drops, restoration is disarmed, nothing retries", async () => {
		const f = fixture({ maxMs: 120_000 });
		f.lose();
		await f.advance(119_999);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		await f.advance(1);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			token: "tok-1",
		});
		expect(f.calls.slice(-4)).toEqual([
			"disarm-restoration",
			"announce:expired:no_link:tok-1",
			"publish:expired",
			"restarted",
		]);
		expect(f.restarting()).toBe(0);
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		const before = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		await f.advance(600_000);
		expect(f.attempts()).toBe(before);
		expect(f.reconnect.status()?.state).toBe("expired");
	});

	test("an expiry with links up says the start failed, and keeps saying it", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.lose();
		await f.advance(120_000);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "start_failed",
		});
		await f.setLinks([]);
		expect(f.reconnect.status()).toMatchObject({ reason: "start_failed" });
	});

	test("an attempt running at the deadline may finish: no new attempt starts, its failure ends the window", async () => {
		const release = Promise.withResolvers<StartResult>();
		const f = fixture({ maxMs: 60_000, links: ["10.0.0.2"] });
		f.lose();
		await f.advance(58_000);
		const before = f.attempts();
		f.nextStart(() => release.promise);
		await f.advance(1_999);
		await f.setLinks(["10.0.0.2", "10.0.1.2"]);
		await f.advance(10);
		// Deadline passed with an attempt in flight: still reconnecting, 0 left.
		expect(f.reconnect.status()).toMatchObject({
			state: "reconnecting",
			remaining_ms: 0,
		});
		const running = f.attempts();
		expect(running).toBeGreaterThan(before);
		// A new link after the deadline starts nothing.
		await f.setLinks(["10.0.0.2", "10.0.1.2", "10.0.2.2"]);
		await f.advance(60_000);
		expect(f.attempts()).toBe(running);
		release.resolve({ result: "failed" });
		await f.flush();
		expect(f.reconnect.status()?.state).toBe("expired");
		expect(f.attempts()).toBe(running);
	});

	test("an attempt running at the deadline that starts the stream brings it back", async () => {
		const release = Promise.withResolvers<StartResult>();
		const f = fixture({ maxMs: 30_000, links: ["10.0.0.2"] });
		f.lose();
		await f.advance(28_000);
		f.nextStart(() => release.promise);
		const before = f.attempts();
		await f.setLinks(["10.0.0.2", "10.0.1.2"]);
		expect(f.attempts()).toBe(before + 1);
		await f.advance(2_000);
		expect(f.reconnect.status()).toMatchObject({ remaining_ms: 0 });
		release.resolve({ result: "started" });
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("Keep trying after the window ran out opens another full window under a new token, rearms restoration and tries at once", async () => {
		const f = fixture();
		f.lose();
		await f.advance(120_000);
		expect(f.reconnect.status()?.state).toBe("expired");
		const probes = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(probes);
		f.nextStart(async () => ({ result: "started" }));
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		expect(f.calls).toContain("clear-expired");
		expect(f.calls).toContain("rearm-restoration");
		await f.flush();
		expect(f.attempts()).toBe(probes + 1);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		expect(f.reconnect.status()).toBeNull();
	});

	test("Keep trying after expiry with no link waits a full window for one", async () => {
		const f = fixture({ maxMs: 60_000 });
		f.lose();
		await f.advance(60_000);
		await f.advance(30_000);
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		expect(f.reconnect.status()).toMatchObject({
			state: "reconnecting",
			remaining_ms: 60_000,
			token: "tok-2",
		});
		expect(f.restarting()).toBe(1);
		await f.advance(59_999);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		await f.advance(1);
		expect(f.reconnect.status()?.state).toBe("expired");
	});

	test("Keep trying while reconnecting restarts the full window with a new token, so every client sees the new countdown", async () => {
		const f = fixture({ maxMs: 120_000 });
		f.lose();
		expect(f.published.at(-1)).toMatchObject({ remaining_ms: 120_000 });
		// Pressed before any time passed: same remaining time, still a new frame.
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		expect(f.published.at(-1)).toMatchObject({
			remaining_ms: 120_000,
			token: "tok-2",
		});
		await f.advance(100_000);
		expect(f.reconnect.keepTrying("tok-1")).toBe("refused");
		expect(f.reconnect.keepTrying("tok-2")).toBe("reconnecting");
		expect(f.reconnect.status()).toMatchObject({ remaining_ms: 120_000 });
		await f.advance(119_999);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		await f.advance(1);
		expect(f.reconnect.status()?.state).toBe("expired");
		// One restarting status for the whole episode.
		expect(f.calls.filter((call) => call === "restarting")).toHaveLength(1);
	});

	test("Keep trying is refused without a current window, after Stop, or with an old token", async () => {
		const f = fixture();
		expect(f.reconnect.keepTrying("tok-1")).toBe("refused");
		f.lose();
		expect(f.reconnect.keepTrying("tok-0")).toBe("refused");
		await f.advance(120_000);
		await f.operatorStop();
		expect(f.calls.at(-2)).toBe("clear-expired");
		expect(f.reconnect.status()).toBeNull();
		expect(f.reconnect.keepTrying("tok-1")).toBe("refused");
		const before = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		await f.advance(300_000);
		expect(f.attempts()).toBe(before);
	});

	test("an attempt whose Start was cancelled ends the window quietly, and nothing retries", async () => {
		// A Stop from elsewhere, another Start, or the engine's own cancellation.
		const f = fixture({
			links: ["10.0.0.2"],
			start: async () => ({ result: "cancelled" }),
		});
		f.lose();
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(1);
		expect(f.reconnect.status()).toBeNull();
		expect(f.published.at(-1)).toBeNull();
		expect(f.restarting()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		expect(f.linkListeners()).toBe(0);
		await f.setLinks(["10.0.0.2", "10.0.0.3"]);
		await f.advance(300_000);
		expect(f.attempts()).toBe(1);
		// Nothing failed: no end state and no notice.
		expect(
			f.calls.some(
				(call) => call.startsWith("announce") || call === "disarm-restoration",
			),
		).toBe(false);
	});

	test("a cancelled attempt spends the marker of the stream the window held, so a later heal does not start it", async () => {
		const f = fixture({
			links: ["10.0.0.2"],
			start: async () => ({ result: "cancelled" }),
		});
		f.lose();
		await f.advance(EDGE_SPACING_MS);
		expect(f.calls).toContain("spend-restoration:session");
		expect(f.markers.armed).toBeUndefined();
	});

	test("a cancelled attempt keeps a newer session's marker", async () => {
		// Another Start took the session over and armed its own marker.
		const f = fixture({ links: ["10.0.0.2"] });
		f.nextStart(async () => {
			f.markers.armed = "newer";
			return { result: "cancelled" };
		});
		f.lose();
		await f.advance(EDGE_SPACING_MS);
		expect(f.reconnect.status()).toBeNull();
		expect(f.markers.armed).toBe("newer");
		expect(f.calls.some((call) => call.startsWith("spend-restoration"))).toBe(
			false,
		);
	});

	test("a cancelled attempt after Keep trying spends the marker Keep trying rearmed", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 60_000 });
		f.lose();
		await f.advance(60_000);
		expect(f.reconnect.status()?.state).toBe("expired");
		expect(f.markers.armed).toBeUndefined();
		f.nextStart(async () => ({ result: "cancelled" }));
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toContain("spend-restoration:rearmed");
		expect(f.markers.armed).toBeUndefined();
	});

	test("links up but the start failing backs off, bounded, with one retry timer and the deadline", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 600_000 });
		f.lose();
		// Edges that bring no new link change nothing.
		for (let i = 0; i < 50; i++) await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(0);
		await f.advance(2_000);
		expect(f.attempts()).toBe(1);
		await f.advance(2_000);
		expect(f.attempts()).toBe(2);
		await f.advance(4_000);
		expect(f.attempts()).toBe(3);
		await f.advance(8_000);
		expect(f.attempts()).toBe(4);
		expect(f.liveTimers()).toBe(2);
		// 2+2+4+8+16 s, then every 30 s: about 24 attempts in ten minutes.
		await f.advance(600_000);
		expect(f.attempts()).toBeLessThanOrEqual(
			5 + Math.ceil(600_000 / BACKOFF_MAX_MS),
		);
		expect(f.reconnect.status()?.state).toBe("expired");
	});

	test("a new link skips the backoff but not the spacing", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 600_000 });
		f.lose();
		await f.advance(2_000);
		await f.advance(2_000);
		await f.advance(4_000);
		expect(f.attempts()).toBe(3);
		await f.setLinks(["10.0.0.2", "10.0.1.2"]);
		expect(f.attempts()).toBe(3);
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(4);
	});

	test("with no link, a quiet attempt runs at most once per probe interval, a third of a short window", async () => {
		const f = fixture({ maxMs: 120_000 });
		f.lose();
		await f.advance(NO_LINK_PROBE_MS - 1);
		expect(f.attempts()).toBe(0);
		await f.advance(1);
		expect(f.attempts()).toBe(1);
		await f.advance(90_000);
		expect(f.attempts()).toBeLessThanOrEqual(4);
		const short = fixture({ maxMs: 30_000 });
		short.lose();
		await short.advance(10_000);
		expect(short.attempts()).toBe(1);
	});

	test("an edge during an attempt is not lost", async () => {
		const release = Promise.withResolvers<StartResult>();
		const f = fixture({ start: () => release.promise });
		f.lose();
		await f.advance(EDGE_SPACING_MS);
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		await f.setLinks(["10.0.0.2", "10.0.1.2"]);
		expect(f.attempts()).toBe(1);
		f.nextStart(async () => ({ result: "started" }));
		release.resolve({ result: "failed" });
		await f.flush();
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(2);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("with reconnecting off, nothing retries, and the end state with Keep trying stands at once", async () => {
		const f = fixture({ enabled: false });
		f.lose();
		expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		expect(f.restarting()).toBe(0);
		expect(f.calls).toContain("disarm-restoration");
		await f.setLinks(["10.0.0.2"]);
		await f.advance(600_000);
		expect(f.attempts()).toBe(0);
	});

	test("Keep trying is the streamer's own window: with reconnecting off it still runs the full time", async () => {
		const f = fixture({ enabled: false, maxMs: 120_000 });
		f.lose();
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.advance(NO_LINK_PROBE_MS);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		f.nextStart(async () => ({ result: "started" }));
		await f.advance(EDGE_SPACING_MS);
		await f.setLinks(["10.0.0.2"]);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("turning reconnecting off during an automatic window ends it at its next step, a link edge included", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.lose();
		f.setEnabled(false);
		await f.advance(2_000);
		expect(f.attempts()).toBe(0);
		expect(f.reconnect.status()?.state).toBe("expired");
		const g = fixture();
		g.lose();
		await g.advance(EDGE_SPACING_MS);
		g.setEnabled(false);
		await g.setLinks(["10.0.0.2"]);
		expect(g.attempts()).toBe(0);
		expect(g.reconnect.status()?.state).toBe("expired");
	});

	test("a restart that failed for another reason while links are up does not retry on its own", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.reconnect.afterRestartStartFailed({ totalLoss: false });
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "start_failed",
		});
		await f.advance(600_000);
		expect(f.attempts()).toBe(0);
		// The streamer can still choose to keep trying.
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.flush();
		expect(f.attempts()).toBe(1);
	});

	test("a restart whose Start found no link left opens the window, whatever started it", async () => {
		const f = fixture();
		f.reconnect.afterRestartStartFailed({ totalLoss: false });
		expect(f.reconnect.status()?.state).toBe("reconnecting");
	});

	test("a session started any other way ends the window", async () => {
		const f = fixture();
		f.lose();
		f.setStreaming(true);
		f.reconnect.noteStreamStarted();
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		// A start after the window ran out is the streamer's: no word.
		const g = fixture();
		g.lose();
		await g.advance(120_000);
		g.reconnect.noteStreamStarted();
		expect(g.calls).not.toContain("announce:reconnected");
		expect(g.reconnect.status()).toBeNull();
	});

	test("no window opens for a stream that already runs, nor a second one", async () => {
		const f = fixture();
		f.setStreaming(true);
		f.lose();
		expect(f.reconnect.status()).toBeNull();
		f.setStreaming(false);
		f.lose();
		f.lose();
		expect(f.reconnect.status()).toMatchObject({ token: "tok-1" });
		expect(f.restarting()).toBe(1);
	});
});

describe("the reconnect window after a failed stream restoration", () => {
	const REMOTE = { cause: "remote" } as const;
	type Result = { result: string; local?: boolean };

	/**
	 * Restoration's hand-over, recorded apart from the restart's Start: its
	 * launch, the links for the snapshot's receiver, and its own rearm.
	 */
	function restoration(
		results: Result[] = [],
		links?: () => readonly string[],
	) {
		const wanted: Array<() => boolean> = [];
		let rearmed = 0;
		const episode = {
			start: (stillWanted: () => boolean) => {
				wanted.push(stillWanted);
				return Promise.resolve(results.shift() ?? { result: "start_failed" });
			},
			linkSources: links ?? (() => ["10.0.0.9"]),
			rearm: () => {
				rearmed++;
			},
		};
		return {
			episode,
			wanted,
			count: () => wanted.length,
			rearmed: () => rearmed,
			/** Replaces the queued results: the next launch answers `result`. */
			push: (result: Result) => {
				results.length = 0;
				results.push(result);
			},
		};
	}

	test("it opens with links up, retries restoration's launch with backoff, and says when the stream is back", async () => {
		// The engine restarted because the receiver stopped taking data: every
		// link is up, and only a later attempt meets the receiver again.
		const f = fixture({ links: ["10.0.0.2", "10.0.0.3"] });
		const r = restoration([
			{ result: "start_failed" },
			{ result: "start_failed" },
			{ result: "started" },
		]);
		expect(f.reconnect.afterRestorationFailed(r.episode, REMOTE)).toBe(true);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			token: "tok-1",
		});
		expect(f.restarting()).toBe(1);
		await f.advance(2_000);
		expect(r.count()).toBe(1);
		await f.advance(2_000);
		expect(r.count()).toBe(2);
		// Backing off: 2 s, then 4 s.
		await f.advance(3_999);
		expect(r.count()).toBe(2);
		await f.advance(1);
		expect(r.count()).toBe(3);
		expect(f.attempts()).toBe(0);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
	});

	test("a cancelled launch after Keep trying spends the snapshot Keep trying rearmed", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 60_000 });
		const r = restoration([
			{ result: "start_failed" },
			{ result: "start_failed" },
			{ result: "start_failed" },
		]);
		const episode = {
			...r.episode,
			rearm: () => {
				r.episode.rearm();
				f.markers.armed = "snapshot";
			},
		};
		f.reconnect.afterRestorationFailed(episode, REMOTE);
		await f.advance(60_000);
		expect(f.reconnect.status()?.state).toBe("expired");
		const tried = r.count();
		r.push({ result: "start_cancelled" });
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.flush();
		expect(r.count()).toBe(tried + 1);
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toContain("spend-restoration:snapshot");
		expect(f.markers.armed).toBeUndefined();
	});

	test("a cancelled launch ends it quietly: no retry, no end state", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		const r = restoration([{ result: "start_cancelled" }]);
		expect(f.reconnect.afterRestorationFailed(r.episode, REMOTE)).toBe(true);
		await f.advance(2_000);
		expect(r.count()).toBe(1);
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
		await f.advance(300_000);
		expect(r.count()).toBe(1);
		expect(f.calls.some((call) => call.startsWith("announce"))).toBe(false);
	});

	test("it uses the same maximum retry time; Keep trying reruns restoration's launch and rearms its snapshot", async () => {
		const f = fixture({ maxMs: 60_000 });
		const r = restoration();
		f.reconnect.afterRestorationFailed(r.episode, REMOTE);
		await f.advance(60_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "start_failed",
			token: "tok-1",
		});
		expect(f.calls).toContain("disarm-restoration");
		expect(f.calls).toContain("announce:expired:start_failed:tok-1");
		const tried = r.count();
		await f.advance(600_000);
		expect(r.count()).toBe(tried);
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.flush();
		// The episode's own rearm, never the saved-config one.
		expect(r.rearmed()).toBe(1);
		expect(f.calls).not.toContain("rearm-restoration");
		expect(r.count()).toBe(tried + 1);
		expect(f.attempts()).toBe(0);
	});

	test("it judges links for the snapshot's receiver, not the saved one", async () => {
		// The saved config has no link for its receiver; the snapshot's does.
		const f = fixture({ links: [] });
		let snapshotLinks: string[] = [];
		const r = restoration([{ result: "started" }], () => snapshotLinks);
		f.reconnect.afterRestorationFailed(r.episode, { cause: "no_link" });
		await f.advance(EDGE_SPACING_MS);
		expect(r.count()).toBe(0);
		snapshotLinks = ["192.168.1.20"];
		// Any link change is an edge; the episode reads its own list.
		await f.setLinks([]);
		expect(r.count()).toBe(1);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("no link left opens the window even when a link is back by the time it opens", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		const r = restoration([{ result: "started" }]);
		expect(
			f.reconnect.afterRestorationFailed(r.episode, { cause: "no_link" }),
		).toBe(true);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		await f.advance(2_000);
		expect(r.count()).toBe(1);
	});

	test("an operator Stop ends it, and an attempt in flight is told not to start", async () => {
		const release = Promise.withResolvers<Result>();
		const f = fixture({ links: ["10.0.0.2"] });
		const wanted: Array<() => boolean> = [];
		f.reconnect.afterRestorationFailed(
			{
				...restoration().episode,
				start: (stillWanted) => {
					wanted.push(stillWanted);
					return release.promise;
				},
			},
			REMOTE,
		);
		await f.advance(2_000);
		expect(wanted).toHaveLength(1);
		expect(wanted[0]?.()).toBe(true);
		await f.operatorStop();
		expect(wanted[0]?.()).toBe(false);
		expect(f.reconnect.status()).toBeNull();
		release.resolve({ result: "started" });
		await f.flush();
		expect(f.calls).not.toContain("announce:reconnected");
		await f.advance(600_000);
		expect(wanted).toHaveLength(1);
	});

	test("with reconnecting off, the end state with Keep trying stands at once", async () => {
		const f = fixture({ enabled: false });
		const r = restoration();
		expect(f.reconnect.afterRestorationFailed(r.episode, REMOTE)).toBe(true);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "start_failed",
		});
		expect(f.restarting()).toBe(0);
		await f.advance(600_000);
		expect(r.count()).toBe(0);
	});

	test("a cause on the box opens nothing: restoration keeps its own notice", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		const r = restoration();
		expect(
			f.reconnect.afterRestorationFailed(r.episode, { cause: "local" }),
		).toBe(false);
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
		await f.advance(600_000);
		expect(r.count()).toBe(0);
	});

	test("a box-side failure on a later attempt ends an automatic window, not the streamer's", async () => {
		const f = fixture();
		const results: Result[] = [
			{ result: "start_failed" },
			{ result: "start_failed", local: true },
		];
		const r = restoration(results);
		f.reconnect.afterRestorationFailed(r.episode, REMOTE);
		await f.advance(2_000);
		expect(r.count()).toBe(1);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		await f.advance(2_000);
		expect(r.count()).toBe(2);
		expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		expect(f.calls).toContain("disarm-restoration");
		await f.advance(600_000);
		expect(r.count()).toBe(2);
		// Keep trying is the streamer's own: a box-side failure keeps backing off.
		const token = f.reconnect.status()?.token ?? "";
		for (let i = 0; i < 5; i++)
			results.push({ result: "start_failed", local: true });
		expect(f.reconnect.keepTrying(token)).toBe("reconnecting");
		await f.flush();
		await f.advance(10_000);
		expect(r.count()).toBeGreaterThan(3);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
	});

	test("a stream that runs again opens nothing; a window already open stays as it is", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setStreaming(true);
		expect(
			f.reconnect.afterRestorationFailed(restoration().episode, REMOTE),
		).toBe(false);
		expect(f.reconnect.status()).toBeNull();
		f.setStreaming(false);
		f.lose();
		const r = restoration();
		expect(f.reconnect.afterRestorationFailed(r.episode, REMOTE)).toBe(true);
		expect(f.reconnect.status()).toMatchObject({ token: "tok-1" });
		await f.advance(4_000);
		expect(r.count()).toBe(0);
		expect(f.attempts()).toBeGreaterThan(0);
	});
});

describe("reconnect settings", () => {
	test("default on, two minutes, and bounded", () => {
		expect(reconnectSettings({})).toEqual({ enabled: true, maxMs: 120_000 });
		expect(reconnectSettings({ auto_reconnect: false })).toEqual({
			enabled: false,
			maxMs: 120_000,
		});
		expect(reconnectSettings({ auto_reconnect_max_s: 300 }).maxMs).toBe(
			300_000,
		);
		expect(reconnectSettings({ auto_reconnect_max_s: 1 }).maxMs).toBe(30_000);
		expect(reconnectSettings({ auto_reconnect_max_s: 99_999 }).maxMs).toBe(
			3_600_000,
		);
		expect(reconnectSettings({ auto_reconnect_max_s: Number.NaN }).maxMs).toBe(
			120_000,
		);
	});
});

describe("a network input with nothing publishing to it", () => {
	/** A window after an engine restart under a stream from the RTMP input. */
	const restoration = (f: ReturnType<typeof fixture>) =>
		f.reconnect.afterRestorationFailed(
			{
				start: (stillWanted) => {
					f.wanted.push(stillWanted);
					f.calls.push("start");
					return Promise.resolve({ result: "start_failed" });
				},
				linkSources: () => ["10.0.0.2"],
				rearm: () => f.calls.push("rearm-snapshot"),
			},
			{ cause: "remote" },
		);

	test("the end state names the empty input, not the links that are up", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		expect(restoration(f)).toBe(true);
		await f.advance(30_000);
		expect(f.calls).toContain("announce:expired:no_input:tok-1:rtmp");
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "tok-1",
		});
	});

	test("links down still say no link, even with the input empty", async () => {
		const f = fixture({ links: [], maxMs: 30_000 });
		f.setMissingInput("srt");
		f.lose();
		await f.advance(30_000);
		expect(f.reconnect.status()).toMatchObject({ reason: "no_link" });
		expect(f.reconnect.status()).not.toHaveProperty("input");
	});

	test("a publisher present keeps the old reason", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		restoration(f);
		await f.advance(30_000);
		expect(f.reconnect.status()).toMatchObject({ reason: "start_failed" });
	});

	/** A restoration window whose every Start waits for `settle`. */
	const slowRestoration = (f: ReturnType<typeof fixture>) => {
		const pending: Array<(result: StartResult) => void> = [];
		f.reconnect.afterRestorationFailed(
			{
				start: () => {
					f.calls.push("start");
					return new Promise((resolve) => pending.push(resolve));
				},
				linkSources: () => ["10.0.0.2"],
				rearm: () => {},
			},
			{ cause: "remote" },
		);
		return {
			settle: async (result: string) => {
				pending.shift()?.({ result });
				await f.flush();
			},
		};
	};

	/** Three failed attempts: the next one waits out an 8 s backoff. */
	const failThrice = async (
		f: ReturnType<typeof fixture>,
		w: { settle: (result: string) => Promise<void> },
	) => {
		await f.advance(2_000);
		await w.settle("start_failed");
		await f.advance(2_000);
		await w.settle("start_failed");
		await f.advance(4_000);
		await w.settle("start_failed");
		expect(f.attempts()).toBe(3);
	};

	test("a returning publisher starts an attempt without waiting out the backoff", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 120_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		await f.advance(EDGE_SPACING_MS);
		expect(f.reconnect.inputReturned()).toBe("attempt");
		expect(f.attempts()).toBe(4);
	});

	test("inside the edge spacing it waits for the spacing, not the backoff", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 120_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		expect(f.reconnect.inputReturned()).toBe("pending");
		await f.advance(EDGE_SPACING_MS - 1);
		expect(f.attempts()).toBe(3);
		await f.advance(1);
		expect(f.attempts()).toBe(4);
	});

	test("a publisher returning during an attempt gets the next one after the spacing", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 120_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		await f.advance(8_000);
		expect(f.attempts()).toBe(4);
		expect(f.reconnect.inputReturned()).toBe("pending");
		// The fourth fails; its backoff would be 16 s.
		await w.settle("start_failed");
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(5);
	});

	test("after a window that ran out for the empty input, a return reopens it once", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		restoration(f);
		await f.advance(30_000);
		const attempts = f.attempts();
		f.setMissingInput(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		expect(f.reconnect.inputReturned()).toBe("reopened");
		await f.flush();
		expect(f.calls).toContain("clear-expired");
		expect(f.calls).toContain("rearm-snapshot");
		expect(f.attempts()).toBe(attempts + 1);
		f.setStreaming(true);
		f.reconnect.noteStreamStarted();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("a window that ran out for another reason stays ended", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		restoration(f);
		await f.advance(30_000);
		const attempts = f.attempts();
		expect(f.reconnect.inputReturned()).toBe("ignored");
		await f.flush();
		expect(f.attempts()).toBe(attempts);
	});

	test("the off switch keeps an ended window ended", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		restoration(f);
		await f.advance(30_000);
		f.setEnabled(false);
		expect(f.reconnect.inputReturned()).toBe("ignored");
	});

	test("after a Stop, a returning publisher starts nothing", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		restoration(f);
		await f.advance(30_000);
		await f.operatorStop();
		const attempts = f.attempts();
		expect(f.reconnect.inputReturned()).toBe("ignored");
		await f.flush();
		expect(f.attempts()).toBe(attempts);
	});

	test("a restart for a returning publisher opens the window when its Start fails", () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.reconnect.afterRestartStartFailed({
			totalLoss: false,
			inputReturned: true,
		});
		expect(f.reconnect.status()).toMatchObject({ state: "reconnecting" });
	});
});
