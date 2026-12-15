import { describe, expect, test } from "bun:test";

import {
	BACKOFF_MAX_MS,
	createStreamReconnect,
	EDGE_SPACING_MS,
	INPUT_PROBE_MS,
	INPUT_WAIT_MAX_MS,
	LINK_WAIT_MAX_S,
	LINK_WAIT_MIN_S,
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
		readonly linkWaitMs?: number;
		readonly links?: string[];
		readonly start?: () => Promise<StartResult>;
		readonly newestTimerFirst?: boolean;
		readonly windowOpenDelayMs?: number;
		readonly beginRestartDelayMs?: number;
	} = {},
) {
	let clock = 1_000;
	let timers: Array<{ at: number; run: () => void; live: boolean }> = [];
	let links = [...(options.links ?? [])];
	let enabled = options.enabled ?? true;
	let linkWaitMs = options.linkWaitMs ?? 0;
	let streaming = false;
	/** Where the saved settings send, and where the stopped stream sent. */
	let savedDestination = "a";
	let streamedDestination: string | undefined = "a";
	let networkInput: NetworkInputKind | undefined;
	let away: "empty" | "unsure" | undefined;
	let likelyEmpty = false;
	let tokens = 0;
	const linkListeners = new Set<() => void>();
	const stopListeners = new Set<() => void>();
	const calls: string[] = [];
	const published: Array<StreamReconnectStatus | null> = [];
	const wanted: Array<() => boolean> = [];
	/** What kind of window each announcement was made for. */
	const backWindows: unknown[] = [];
	const endedWindows: unknown[] = [];
	let restarting = 0;
	let nextStart: (() => Promise<StartResult>) | undefined = options.start;
	/** Restoration's marker, by name: the session's own until something arms another. */
	const markers: { armed: string | undefined } = { armed: "session" };
	let nextMarker = "rearmed";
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
		settings: () => ({
			enabled,
			maxMs: options.maxMs ?? 120_000,
			linkWaitMs,
		}),
		linkSources: () => links,
		onLinkChange: (listener) => {
			linkListeners.add(listener);
			return () => linkListeners.delete(listener);
		},
		onOperatorStop: (listener) => {
			stopListeners.add(listener);
			clock += options.windowOpenDelayMs ?? 0;
			return () => stopListeners.delete(listener);
		},
		isStreaming: () => streaming,
		beginRestart: () => {
			restarting++;
			calls.push("restarting");
			clock += options.beginRestartDelayMs ?? 0;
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
		announceReconnected: (window) => {
			backWindows.push(window);
			calls.push("announce:reconnected");
		},
		announceExpired: (reason, token, input, resumes, window) => {
			endedWindows.push(window);
			calls.push(
				`announce:expired:${reason}:${token}${input ? `:${input}` : ""}${resumes ? ":resumes" : ""}`,
			);
		},
		savedDestination: () => savedDestination,
		streamedDestination: () => streamedDestination,
		networkInput: () => networkInput,
		publisherAway: () => away,
		inputLikelyEmpty: () => likelyEmpty,
		clearExpired: () => calls.push("clear-expired"),
		disarmRestoration: () => {
			markers.armed = undefined;
			calls.push("disarm-restoration");
		},
		rearmRestoration: () => {
			markers.armed = nextMarker;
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
			const queue = timers.filter((timer) => timer.live && timer.at <= until);
			if (options.newestTimerFirst) queue.reverse();
			const [due] = queue.sort((a, b) => a.at - b.at);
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
		setNextMarker: (marker: string) => {
			nextMarker = marker;
		},
		wanted,
		backWindows,
		endedWindows,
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
		setLinkWait: (ms: number) => {
			linkWaitMs = ms;
		},
		/** Saves settings that send to `destination`. */
		saveDestination: (destination: string) => {
			savedDestination = destination;
			reconnect.savedLaunchChanged();
		},
		setStreamedDestination: (destination: string) => {
			streamedDestination = destination;
		},
		/** The saved pipeline reads `input`, and nothing publishes to it. */
		setMissingInput: (input: NetworkInputKind | undefined) => {
			networkInput = input;
			away = input === undefined ? undefined : "empty";
		},
		setNetworkInput: (input: NetworkInputKind | undefined) => {
			networkInput = input;
		},
		setAway: (next: "empty" | "unsure" | undefined) => {
			away = next;
		},
		/** The log lost lines; the last one it showed said the input is empty. */
		setUnsure: (lastSaidEmpty: boolean) => {
			away = "unsure";
			likelyEmpty = lastSaidEmpty;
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

	test("a restart's launch check rides every attempt of the window it opened", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		await f.advance(5_000);
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		const wanted = f.wanted.at(-1);
		expect(wanted?.()).toBe(true);
		// A save or a live mute since the restart: no attempt may launch it.
		current = false;
		expect(wanted?.()).toBe(false);
	});

	test("Keep trying is the streamer's own Start: the restart's launch check no longer applies", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		await f.advance(120_000);
		expect(f.reconnect.status()?.state).toBe("expired");
		current = false;
		await f.setLinks(["10.0.0.2"]);
		let asked: boolean | undefined;
		f.nextStart(async () => {
			asked = f.wanted.at(-1)?.();
			return { result: "started" };
		});
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.flush();
		expect(asked).toBe(true);
	});

	test("Keep trying during an attempt the restart's check would refuse lets that attempt start", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		await f.advance(5_000);
		const pending = Promise.withResolvers<StartResult>();
		f.nextStart(() => pending.promise);
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		const wanted = f.wanted.at(-1);
		// A USB microphone saved while the attempt waits, then Keep trying.
		current = false;
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		// The attempt now launches for the streamer, with what is saved now.
		expect(wanted?.()).toBe(true);
		pending.resolve({ result: "started" });
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.some((call) => call.startsWith("spend-restoration"))).toBe(
			false,
		);
	});

	test("an attempt the restart's check refused just before Keep trying leaves the new window to try again", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		await f.advance(5_000);
		const pending = Promise.withResolvers<StartResult>();
		f.nextStart(() => pending.promise);
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		// The check refused the launch; Keep trying lands before the result.
		current = false;
		expect(f.wanted.at(-1)?.()).toBe(false);
		pending.resolve({ result: "cancelled" });
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.flush();
		expect(f.reconnect.status()).toMatchObject({
			state: "reconnecting",
			token: "tok-2",
		});
		expect(f.calls.some((call) => call.startsWith("spend-restoration"))).toBe(
			false,
		);
		f.nextStart(async () => ({ result: "started" }));
		await f.advance(60_000);
		expect(f.attempts()).toBe(2);
		expect(f.reconnect.status()).toBeNull();
	});

	test("an attempt Keep trying let through that the engine then cancelled is final", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		await f.advance(5_000);
		const pending = Promise.withResolvers<StartResult>();
		f.nextStart(() => pending.promise);
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(1);
		// The saved settings changed, then Keep trying made the attempt the
		// streamer's own: its launch goes ahead, and the engine cancels it.
		current = false;
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		expect(f.wanted.at(-1)?.()).toBe(true);
		pending.resolve({ result: "cancelled" });
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.some((call) => call.startsWith("spend-restoration"))).toBe(
			true,
		);
		f.nextStart(async () => ({ result: "started" }));
		await f.advance(60_000);
		expect(f.attempts()).toBe(1);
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
		expect(f.calls).toContain("spend-restoration:rearmed");
		expect(f.markers.armed).toBeUndefined();
	});

	test("the deadline clears the latest marker after saves rearm the window", async () => {
		const f = fixture({ maxMs: 30_000 });
		f.lose();
		expect(f.markers.armed).toBe("rearmed");
		f.setNextMarker("receiver B");
		f.reconnect.savedLaunchChanged();
		f.setNextMarker("receiver C");
		f.reconnect.savedLaunchChanged();
		expect(f.markers.armed).toBe("receiver C");
		await f.advance(30_000);
		expect(f.reconnect.status()?.state).toBe("expired");
		expect(f.markers.armed).toBeUndefined();
	});

	test("a save the restart's check refuses spends the marker and arms nothing until Keep trying", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		expect(f.markers.armed).toBe("rearmed");
		// Another receiver saved: the check keeps the saved settings off air,
		// so restoration may bring back neither them nor the old stream.
		current = false;
		f.setNextMarker("receiver B");
		f.reconnect.savedLaunchChanged();
		expect(f.markers.armed).toBeUndefined();
		expect(f.calls).toContain("spend-restoration:rearmed");
		// Keep trying launches the saved settings as the streamer's own Start.
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		expect(f.markers.armed).toBe("receiver B");
	});

	test("a save the restart's check refuses spends the marker with automatic reconnect turned off", async () => {
		let current = true;
		const f = fixture();
		f.reconnect.afterRestartStartFailed({
			totalLoss: true,
			launchCurrent: () => current,
		});
		expect(f.markers.armed).toBe("rearmed");
		f.setEnabled(false);
		current = false;
		f.setNextMarker("receiver B");
		f.reconnect.savedLaunchChanged();
		expect(f.markers.armed).toBeUndefined();
		expect(f.calls).toContain("spend-restoration:rearmed");
	});

	test("a cancelled retry spends the newest marker after a save", async () => {
		const f = fixture({
			links: ["10.0.0.2"],
			start: async () => ({ result: "cancelled" }),
		});
		f.lose();
		f.setNextMarker("receiver B");
		f.reconnect.savedLaunchChanged();
		expect(f.markers.armed).toBe("receiver B");
		await f.advance(2_000);
		expect(f.calls).toContain("spend-restoration:receiver B");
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

	test("a Start pressed while it waits takes the window over: its launch from then on, never restoration's again", async () => {
		// The stream that ran before read SRT and went to another receiver; its
		// restoration waits for that camera. The streamer saves RTMP and a new
		// receiver and presses Start, with no camera there yet.
		const f = fixture({ links: ["10.0.0.2"], maxMs: 60_000 });
		const r = restoration([], () => ["192.0.2.9"]);
		f.setAway("empty");
		f.reconnect.afterRestorationFailed(
			{ ...r.episode, networkInput: () => "srt" },
			REMOTE,
		);
		expect(f.reconnect.status()).toMatchObject({ input: "srt" });
		await f.advance(INPUT_PROBE_MS);
		const before = r.count();
		expect(before).toBe(1);
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 60_000,
			input: "rtmp",
			token: "tok-1",
		});
		// Restoration is armed with this Start's stream, not the older one.
		expect(f.calls).toContain("rearm-restoration");
		expect(r.rearmed()).toBe(0);
		// The camera arrives: the Start that was pressed runs.
		f.setAway(undefined);
		expect(f.reconnect.inputReturned()).not.toBe("ignored");
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(1);
		expect(r.count()).toBe(before);
		// Through the rest of the window, its end and Keep trying: the same.
		await f.advance(60_000);
		expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		expect(f.attempts()).toBeGreaterThan(1);
		const token = f.reconnect.status()?.token ?? "";
		expect(f.reconnect.keepTrying(token)).toBe("reconnecting");
		await f.advance(10_000);
		expect(r.count()).toBe(before);
		expect(r.rearmed()).toBe(0);
	});

	test("a cancelled attempt after a Start took the window over spends the marker armed for that Start", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 60_000 });
		const r = restoration([], () => ["192.0.2.9"]);
		f.setAway("empty");
		f.reconnect.afterRestorationFailed(
			{ ...r.episode, networkInput: () => "srt" },
			REMOTE,
		);
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		expect(f.markers.armed).toBe("rearmed");
		// The camera arrives, and a Stop or the engine ends the attempt.
		f.setAway(undefined);
		f.nextStart(async () => ({ result: "cancelled" }));
		expect(f.reconnect.inputReturned()).not.toBe("ignored");
		await f.advance(EDGE_SPACING_MS);
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toContain("spend-restoration:rearmed");
		expect(f.markers.armed).toBeUndefined();
	});

	test("a boot Start taking over an expired restoration wait refreshes once and cancellation spends the saved marker", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		const r = restoration([], () => ["192.0.2.9"]);
		f.setAway("empty");
		f.reconnect.afterRestorationFailed(
			{ ...r.episode, networkInput: () => "srt" },
			REMOTE,
		);
		await f.advance(30_000);
		expect(f.reconnect.status()?.state).toBe("expired");

		f.setMissingInput("rtmp");
		f.setNextMarker("boot start");
		expect(f.reconnect.afterStartWithoutInput("boot")).toBe(true);
		expect(f.reconnect.status()).toMatchObject({
			first_start: true,
			input: "rtmp",
		});
		expect(f.markers.armed).toBe("boot start");
		expect(f.calls.filter((call) => call === "rearm-restoration")).toHaveLength(
			1,
		);

		f.nextStart(async () => {
			f.setNextMarker("saved during retry");
			f.reconnect.savedLaunchChanged();
			return { result: "cancelled" };
		});
		f.setAway(undefined);
		expect(f.reconnect.inputReturned()).toBe("pending");
		await f.advance(EDGE_SPACING_MS);
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toContain("spend-restoration:saved during retry");
		expect(f.markers.armed).toBeUndefined();
	});

	test("a cancelled attempt after the camera's return reopened the window spends the marker armed then", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		await f.advance(30_000);
		expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		expect(f.markers.armed).toBeUndefined();
		f.setMissingInput(undefined);
		f.nextStart(async () => ({ result: "cancelled" }));
		expect(f.reconnect.inputReturned()).toBe("reopened");
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toContain("spend-restoration:rearmed");
		expect(f.markers.armed).toBeUndefined();
	});

	test("a Start whose own input is not known empty leaves the window as it was", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		const r = restoration([], () => ["192.0.2.9"]);
		f.setAway("empty");
		f.reconnect.afterRestorationFailed(
			{ ...r.episode, networkInput: () => "srt" },
			REMOTE,
		);
		// The saved pipeline reads no network input: the Start's failure stands.
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		expect(f.calls).not.toContain("rearm-restoration");
		await f.advance(INPUT_PROBE_MS);
		expect(r.count()).toBe(1);
		expect(f.attempts()).toBe(0);
	});
});

describe("reconnect settings", () => {
	test("default on, two minutes, and bounded", () => {
		expect(reconnectSettings({})).toEqual({
			enabled: true,
			maxMs: 120_000,
			linkWaitMs: 0,
		});
		expect(reconnectSettings({ auto_reconnect: false })).toEqual({
			enabled: false,
			maxMs: 120_000,
			linkWaitMs: 0,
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

	test("the wait for a link after a no-link end is off unless set, and bounded", () => {
		expect(
			reconnectSettings({ auto_reconnect_link_wait_s: 0 }).linkWaitMs,
		).toBe(0);
		expect(
			reconnectSettings({ auto_reconnect_link_wait_s: 1800 }).linkWaitMs,
		).toBe(1_800_000);
		expect(
			reconnectSettings({ auto_reconnect_link_wait_s: 5 }).linkWaitMs,
		).toBe(LINK_WAIT_MIN_S * 1000);
		expect(
			reconnectSettings({ auto_reconnect_link_wait_s: 10_000_000 }).linkWaitMs,
		).toBe(LINK_WAIT_MAX_S * 1000);
		expect(
			reconnectSettings({ auto_reconnect_link_wait_s: Number.NaN }).linkWaitMs,
		).toBe(0);
		expect(
			reconnectSettings({ auto_reconnect_link_wait_s: -1 }).linkWaitMs,
		).toBe(0);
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
		expect(f.calls).toContain("announce:expired:no_input:tok-1:rtmp:resumes");
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			resumes: true,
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

	test("the off switch keeps an ended window ended, and the end state stops promising", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		restoration(f);
		await f.advance(30_000);
		expect(f.reconnect.status()).toMatchObject({ resumes: true });
		expect(f.calls).toContain("announce:expired:no_input:tok-1:rtmp:resumes");
		f.setEnabled(false);
		// The window is told when the setting is saved. From then on nobody
		// reads the gateway's log for it, so no return would correct the notice.
		f.reconnect.settingsChanged();
		expect(f.reconnect.networkInput()).toBeUndefined();
		expect(f.calls.at(-2)).toBe("announce:expired:no_input:tok-1:rtmp");
		expect(f.published.at(-1)).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "tok-1",
		});
		expect(f.liveTimers()).toBe(0);
		// Saying it once is enough.
		const calls = f.calls.length;
		f.reconnect.settingsChanged();
		expect(f.calls.length).toBe(calls);
		// Switching it on again later does not bring the promise back.
		f.setEnabled(true);
		f.reconnect.settingsChanged();
		f.setMissingInput(undefined);
		expect(f.reconnect.inputReturned()).toBe("ignored");
		expect(f.reconnect.status()).not.toHaveProperty("resumes");
	});

	test("the wait for the camera is bounded: after it, nothing resumes and the end state says so", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		restoration(f);
		await f.advance(30_000);
		expect(f.reconnect.networkInput()).toBe("rtmp");
		await f.advance(INPUT_WAIT_MAX_MS - 1);
		expect(f.reconnect.status()).toMatchObject({ resumes: true });
		await f.advance(1);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "tok-1",
		});
		expect(f.calls.at(-2)).toBe("announce:expired:no_input:tok-1:rtmp");
		expect(f.reconnect.networkInput()).toBeUndefined();
		const attempts = f.attempts();
		f.setMissingInput(undefined);
		expect(f.reconnect.inputReturned()).toBe("ignored");
		await f.flush();
		expect(f.attempts()).toBe(attempts);
		expect(f.liveTimers()).toBe(0);
	});

	test("with the automatic window off, the end state names the input and promises nothing, also after Keep trying", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000, enabled: false });
		f.setMissingInput("rtmp");
		expect(restoration(f)).toBe(true);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "tok-1",
		});
		expect(f.calls).toContain("announce:expired:no_input:tok-1:rtmp");
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		await f.advance(30_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "tok-2",
		});
		const attempts = f.attempts();
		f.setMissingInput(undefined);
		expect(f.reconnect.inputReturned()).toBe("ignored");
		await f.flush();
		expect(f.attempts()).toBe(attempts);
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

	test("a return inside the spacing just before the deadline gets one last attempt", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		// The fourth attempt starts at 16 s and fails at 29 s.
		await f.advance(8_000);
		expect(f.attempts()).toBe(4);
		await f.advance(13_000);
		await w.settle("start_failed");
		// The camera is back, one second before the window runs out.
		expect(f.reconnect.inputReturned()).toBe("pending");
		// The deadline comes inside the spacing: the last attempt keeps it.
		await f.advance(1_000);
		expect(f.attempts()).toBe(4);
		expect(f.reconnect.status()).toMatchObject({
			state: "reconnecting",
			remaining_ms: 0,
		});
		await f.advance(EDGE_SPACING_MS - 1_001);
		expect(f.attempts()).toBe(4);
		await f.advance(1);
		expect(f.attempts()).toBe(5);
		expect(f.reconnect.status()).toMatchObject({ state: "reconnecting" });
		// It decides: its failure ends the window, with the camera there.
		await w.settle("start_failed");
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "start_failed",
		});
		expect(f.attempts()).toBe(5);
	});

	test("a return during the attempt that runs at the deadline gets one last attempt, and only one", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		await f.advance(8_000);
		expect(f.attempts()).toBe(4);
		await f.advance(4_000);
		expect(f.reconnect.inputReturned()).toBe("pending");
		// The deadline passes with the fourth attempt still running.
		await f.advance(12_000);
		await w.settle("start_failed");
		// The last attempt is not within the spacing of the one that just ended.
		expect(f.attempts()).toBe(4);
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(5);
		// A further return during the last attempt buys no other.
		expect(f.reconnect.inputReturned()).toBe("pending");
		await w.settle("start_failed");
		expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		expect(f.attempts()).toBe(5);
		expect(f.liveTimers()).toBe(0);
	});

	test("the last attempt can bring the stream back", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		await f.advance(8_000);
		await f.advance(13_000);
		await w.settle("start_failed");
		f.reconnect.inputReturned();
		await f.advance(EDGE_SPACING_MS);
		await w.settle("started");
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("a camera that left again before the last attempt gets none", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setNetworkInput("rtmp");
		const w = slowRestoration(f);
		await failThrice(f, w);
		await f.advance(8_000);
		await f.advance(13_000);
		await w.settle("start_failed");
		expect(f.reconnect.inputReturned()).toBe("pending");
		// The deadline: the last attempt waits for the spacing.
		await f.advance(1_000);
		expect(f.attempts()).toBe(4);
		// The camera is gone again before it ran.
		f.setAway("empty");
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(4);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
		});
		expect(f.liveTimers()).toBe(1);
	});

	test("a Stop while the last attempt waits for the spacing ends it", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		const w = slowRestoration(f);
		await failThrice(f, w);
		await f.advance(8_000);
		await f.advance(13_000);
		await w.settle("start_failed");
		f.reconnect.inputReturned();
		await f.advance(1_000);
		await f.operatorStop();
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(4);
		expect(f.reconnect.status()).toBeNull();
		expect(f.liveTimers()).toBe(0);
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

describe("the window waits for the camera instead of starting the engine", () => {
	/** The stream was stopped because its RTMP input is empty. */
	const lost = (f: ReturnType<typeof fixture>) => {
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
	};

	test("a stop for the empty input opens it, names the input, and starts nothing", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		lost(f);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			input: "rtmp",
			token: "tok-1",
		});
		expect(f.reconnect.networkInput()).toBe("rtmp");
		await f.advance(INPUT_PROBE_MS - 1);
		expect(f.attempts()).toBe(0);
	});

	test("while the input is empty, attempts run at the probe interval, not the backoff", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 300_000 });
		lost(f);
		await f.advance(INPUT_PROBE_MS);
		expect(f.attempts()).toBe(1);
		await f.advance(INPUT_PROBE_MS - 1);
		expect(f.attempts()).toBe(1);
		await f.advance(1);
		expect(f.attempts()).toBe(2);
		await f.advance(4 * INPUT_PROBE_MS);
		expect(f.attempts()).toBe(6);
	});

	test("a log that cannot say paces the same, and names no input", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 300_000 });
		lost(f);
		f.setAway("unsure");
		expect(f.reconnect.status()).not.toHaveProperty("input");
		await f.advance(INPUT_PROBE_MS - 1);
		expect(f.attempts()).toBe(0);
		await f.advance(1);
		expect(f.attempts()).toBe(1);
	});

	test("the probe is not shortened for a short window", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		lost(f);
		await f.advance(29_999);
		expect(f.attempts()).toBe(0);
		await f.advance(1);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			resumes: true,
		});
	});

	test("the camera's return starts an attempt at once, and the stream comes back", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		lost(f);
		await f.advance(10_000);
		f.setAway(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		expect(f.reconnect.inputReturned()).toBe("attempt");
		await f.flush();
		expect(f.attempts()).toBe(1);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		expect(f.reconnect.status()).toBeNull();
	});

	test("a return right after the stop waits for the spacing only", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		lost(f);
		await f.advance(500);
		f.setAway(undefined);
		expect(f.reconnect.inputReturned()).toBe("pending");
		await f.advance(EDGE_SPACING_MS - 501);
		expect(f.attempts()).toBe(0);
		await f.advance(1);
		expect(f.attempts()).toBe(1);
	});

	test("a return that waits for the spacing is dropped when the log can no longer say", async () => {
		for (const next of ["unsure", "empty"] as const) {
			const f = fixture({ links: ["10.0.0.2"] });
			lost(f);
			await f.advance(500);
			f.setAway(undefined);
			expect(f.reconnect.inputReturned()).toBe("pending");
			// journald's notice arrives, or the camera leaves again.
			f.setAway(next);
			await f.advance(EDGE_SPACING_MS);
			expect([next, f.attempts()]).toEqual([next, 0]);
			// The probe keeps its pace from the stop.
			await f.advance(INPUT_PROBE_MS - EDGE_SPACING_MS - 501);
			expect([next, f.attempts()]).toEqual([next, 0]);
			await f.advance(1);
			expect([next, f.attempts()]).toEqual([next, 1]);
		}
	});

	test("a return during an attempt is dropped the same way when that attempt ends", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 300_000 });
		lost(f);
		let settle: (result: StartResult) => void = () => {};
		f.nextStart(
			() =>
				new Promise<StartResult>((resolve) => {
					settle = resolve;
				}),
		);
		await f.advance(INPUT_PROBE_MS);
		expect(f.attempts()).toBe(1);
		f.setAway(undefined);
		expect(f.reconnect.inputReturned()).toBe("pending");
		f.setAway("unsure");
		await f.advance(5_000);
		settle({ result: "failed" });
		await f.flush();
		await f.advance(EDGE_SPACING_MS);
		expect(f.attempts()).toBe(1);
		await f.advance(INPUT_PROBE_MS - 5_000 - EDGE_SPACING_MS);
		expect(f.attempts()).toBe(2);
	});

	test("a link coming back brings no camera: the probe keeps its pace", async () => {
		for (const answer of ["empty", "unsure"] as const) {
			const f = fixture({ links: ["10.0.0.2"], maxMs: 300_000 });
			lost(f);
			f.setAway(answer);
			await f.advance(10_000);
			// A second link, then a third: neither starts the engine.
			await f.setLinks(["10.0.0.2", "10.0.1.2"]);
			await f.advance(5_000);
			await f.setLinks(["10.0.0.2", "10.0.1.2", "10.0.2.2"]);
			expect([answer, f.attempts()]).toEqual([answer, 0]);
			await f.advance(INPUT_PROBE_MS - 15_001);
			expect([answer, f.attempts()]).toEqual([answer, 0]);
			await f.advance(1);
			expect([answer, f.attempts()]).toEqual([answer, 1]);
			// And another link right after that probe still waits for the next.
			await f.advance(3_000);
			await f.setLinks(["10.0.0.2", "10.0.1.2", "10.0.2.2", "10.0.3.2"]);
			await f.advance(INPUT_PROBE_MS - 3_001);
			expect([answer, f.attempts()]).toEqual([answer, 1]);
			await f.advance(1);
			expect([answer, f.attempts()]).toEqual([answer, 2]);
		}
	});

	test("with a publisher there, a link coming back is tried at once as before", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 300_000 });
		lost(f);
		f.setAway(undefined);
		await f.advance(10_000);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.2", "10.0.1.2"]);
		expect(f.attempts()).toBe(attempts + 1);
	});

	test("a window that runs out while the log cannot say still names the input the log last showed empty", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		lost(f);
		// journald dropped lines after the stop; the last one read said empty.
		f.setUnsure(true);
		await f.advance(30_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			resumes: true,
			token: "tok-1",
		});
		expect(f.calls).toContain("announce:expired:no_input:tok-1:rtmp:resumes");
		// So the camera's return is not ignored.
		expect(f.reconnect.networkInput()).toBe("rtmp");
		f.setAway(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		expect(f.reconnect.inputReturned()).toBe("reopened");
	});

	test("a log that cannot say and last showed a publisher blames no input", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		lost(f);
		f.setUnsure(false);
		await f.advance(30_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "start_failed",
			token: "tok-1",
		});
	});

	test("with the automatic window off, a log that cannot say still names the empty input", () => {
		const f = fixture({ links: ["10.0.0.2"], enabled: false });
		f.setNetworkInput("srt");
		f.setUnsure(true);
		f.reconnect.afterRestartStartFailed({ totalLoss: false });
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "srt",
			token: "tok-1",
		});
		expect(f.calls).toContain("announce:expired:no_input:tok-1:srt");
	});

	test("the answer changing is published, and a probe wait that no longer applies ends", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		lost(f);
		f.setAway("unsure");
		await f.advance(5_000);
		const published = f.published.length;
		// The log is whole again and shows no empty input: the backoff's pace.
		f.setAway(undefined);
		f.reconnect.republish();
		expect(f.published.length).toBe(published + 1);
		await f.advance(0);
		expect(f.attempts()).toBe(1);
	});

	test("with the automatic window off, a stop for the empty input retries nothing", () => {
		const f = fixture({ links: ["10.0.0.2"], enabled: false });
		lost(f);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_input",
			input: "rtmp",
			token: "tok-1",
		});
		expect(f.attempts()).toBe(0);
		expect(f.liveTimers()).toBe(0);
	});

	test("Stop ends the wait at once", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		lost(f);
		await f.advance(5_000);
		await f.operatorStop();
		expect(f.reconnect.status()).toBeNull();
		expect(f.liveTimers()).toBe(0);
		expect(f.reconnect.inputReturned()).toBe("ignored");
		await f.advance(INPUT_PROBE_MS * 2);
		expect(f.attempts()).toBe(0);
	});

	test("a Start by the streamer during the wait ends the window, and no probe follows", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		lost(f);
		await f.advance(5_000);
		// The streamer's own Start does not go through the window.
		f.setStreaming(true);
		f.reconnect.noteStreamStarted();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		await f.advance(INPUT_PROBE_MS * 2);
		expect(f.attempts()).toBe(0);
	});

	test("a window for a restoration reads the input its own launch reads", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		// The saved pick is another source; the snapshot launches the SRT input.
		f.setAway("empty");
		f.reconnect.afterRestorationFailed(
			{
				start: () => Promise.resolve({ result: "start_failed" }),
				linkSources: () => ["10.0.0.2"],
				rearm: () => {},
				networkInput: () => "srt",
			},
			{ cause: "remote" },
		);
		expect(f.reconnect.status()).toMatchObject({ input: "srt" });
		expect(f.reconnect.networkInput()).toBe("srt");
	});

	test("an empty input matters only to a window that reads one", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setAway("empty");
		f.reconnect.afterRestartStartFailed({ totalLoss: true });
		expect(f.reconnect.status()).not.toHaveProperty("input");
		expect(f.reconnect.networkInput()).toBeUndefined();
		// The backoff's pace, not the probe's.
		await f.advance(2_000);
		expect(f.attempts()).toBe(1);
	});
});

describe("a Start with nothing publishing to the network input", () => {
	test.each(["deadline", "probe"] as const)(
		"at 30 s, only the deadline is armed with %s-first tie breaking",
		async (firstTimer) => {
			const f = fixture({
				links: ["10.0.0.2"],
				maxMs: 30_000,
				newestTimerFirst: firstTimer === "probe",
			});
			f.setMissingInput("rtmp");
			expect(f.reconnect.afterStartWithoutInput()).toBe(true);
			await f.advance(29_999);
			expect(f.reconnect.status()).toMatchObject({ remaining_ms: 1 });
			const timersBeforeDeadline = f.liveTimers();
			await f.advance(1);
			expect(f.attempts()).toBe(0);
			expect(f.published.at(-1)).toEqual({
				state: "expired",
				reason: "no_input",
				input: "rtmp",
				resumes: true,
				first_start: true,
				token: "tok-1",
			});
			expect(f.endedWindows).toHaveLength(1);
			expect(timersBeforeDeadline).toBe(1);
		},
	);

	test("a clock tick while opening the wait cannot leave room for a probe", async () => {
		const f = fixture({
			links: ["10.0.0.2"],
			maxMs: 30_000,
			windowOpenDelayMs: 1,
		});
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		const opened = f.published.at(-1);
		await f.advance(29_999);
		expect(f.attempts()).toBe(0);
		expect(f.reconnect.status()).toMatchObject({ remaining_ms: 1 });
		await f.advance(1);
		expect(f.published.at(-1)).toMatchObject({
			state: "expired",
			reason: "no_input",
			first_start: true,
		});
		expect(opened).toMatchObject({ remaining_ms: 30_000 });
	});

	test("time spent raising the restarting flag counts toward the deadline", async () => {
		const f = fixture({
			links: ["10.0.0.2"],
			maxMs: 30_000,
			beginRestartDelayMs: 1,
		});
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		expect(f.published.at(-1)).toMatchObject({ remaining_ms: 29_999 });
		await f.advance(29_998);
		expect(f.reconnect.status()).toMatchObject({ remaining_ms: 1 });
		await f.advance(1);
		expect(f.published.at(-1)).toMatchObject({
			state: "expired",
			reason: "no_input",
		});
		expect(f.attempts()).toBe(0);
	});

	test("opens the window, which waits for the camera and starts the stream when it arrives", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			input: "rtmp",
			first_start: true,
			token: "tok-1",
		});
		expect(f.restarting()).toBe(1);
		await f.advance(20_000);
		expect(f.attempts()).toBe(0);
		f.setAway(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		expect(f.reconnect.inputReturned()).toBe("attempt");
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
	});

	test("opens nothing with the automatic window off", () => {
		const f = fixture({ links: ["10.0.0.2"], enabled: false });
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toEqual([]);
	});

	test("opens nothing unless the log is sure the input is empty", () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setNetworkInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		f.setAway("unsure");
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		// Another source: an empty network input is not why its Start failed.
		f.setNetworkInput(undefined);
		f.setAway("empty");
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		expect(f.reconnect.status()).toBeNull();
	});

	test("opens nothing over a running stream, or over a window that waits for something else", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.setStreaming(true);
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		f.setStreaming(false);
		// Every link is gone: that window waits for a link, not for the camera.
		await f.setLinks([]);
		f.lose();
		await f.advance(30_000);
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 90_000,
			token: "tok-1",
		});
		// The log cannot say: the Start's own failure stands.
		await f.setLinks(["10.0.0.2"]);
		f.setAway("unsure");
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
	});

	test("a window that already waits for the camera takes the Start: a full window, the next try a probe later", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(INPUT_PROBE_MS + 20_000);
		expect(f.attempts()).toBe(1);
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			input: "rtmp",
			token: "tok-1",
		});
		expect(f.restarting()).toBe(1);
		// The timed try that was 10 s away now comes a probe after the Start.
		await f.advance(INPUT_PROBE_MS - 1);
		expect(f.attempts()).toBe(1);
		await f.advance(1);
		expect(f.attempts()).toBe(2);
	});

	test("after the window ended for the empty input, a Start opens it again", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(120_000);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "no_input",
		});
		const attempts = f.attempts();
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		// The stream that window reconnected is given up: this Start starts one.
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			input: "rtmp",
			first_start: true,
			token: "tok-2",
		});
		expect(f.calls).toContain("clear-expired");
		expect(f.restarting()).toBe(1);
		await f.advance(INPUT_PROBE_MS - 1);
		expect(f.attempts()).toBe(attempts);
		// And the camera's return starts the stream.
		f.setAway(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		expect(f.reconnect.inputReturned()).toBe("attempt");
		await f.flush();
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
	});

	test("with the automatic window off, a Start into an end state changes nothing", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(120_000);
		f.setEnabled(false);
		const before = f.reconnect.status();
		expect(f.reconnect.afterStartWithoutInput()).toBe(false);
		expect(f.reconnect.status()).toEqual(before);
	});
});

describe("a window that began with a Start, with no stream before it", () => {
	const STARTED = { firstStart: true, atBoot: false };

	test("says so in its first status, which goes out before the restarting flag", () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		// A page that had the flag alone would say a connection is restarting.
		expect(f.calls.slice(0, 3)).toEqual([
			"rearm-restoration",
			"publish:reconnecting",
			"restarting",
		]);
		expect(f.published[0]).toMatchObject({
			state: "reconnecting",
			first_start: true,
			input: "rtmp",
		});
	});

	test("a window for a stream that ran says nothing of the kind, and raises the flag first", () => {
		const f = fixture({ links: [] });
		f.lose();
		expect(f.calls.slice(0, 3)).toEqual([
			"rearm-restoration",
			"restarting",
			"publish:reconnecting",
		]);
		for (const status of f.published)
			expect(status).not.toHaveProperty("first_start");
	});

	test("the stream that then starts is announced as started, not as back", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput();
		f.setAway(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		f.reconnect.inputReturned();
		await f.advance(EDGE_SPACING_MS);
		expect(f.reconnect.status()).toBeNull();
		expect(f.backWindows).toEqual([STARTED]);
	});

	test("a stream that comes back after every link was lost is announced as back", async () => {
		const f = fixture({ links: [] });
		f.lose();
		f.nextStart(() => Promise.resolve({ result: "started" }));
		await f.setLinks(["10.0.0.2"]);
		await f.advance(EDGE_SPACING_MS);
		expect(f.backWindows).toEqual([{ firstStart: false, atBoot: false }]);
	});

	test("running out, it ends as a start that did not happen, and the end state says so too", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput();
		await f.advance(120_000);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "no_input",
			first_start: true,
		});
		expect(f.endedWindows).toEqual([{ ...STARTED, toldBefore: false }]);
		// The wait for the camera ends: the same ending, said again, not another.
		await f.advance(INPUT_WAIT_MAX_MS);
		expect(f.endedWindows).toEqual([
			{ ...STARTED, toldBefore: false },
			{ ...STARTED, toldBefore: true },
		]);
		expect(f.reconnect.status()).toMatchObject({ first_start: true });
	});

	test("Keep trying keeps it a start", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput();
		await f.advance(120_000);
		const token = f.reconnect.status()?.token ?? "";
		expect(f.reconnect.keepTrying(token)).toBe("reconnecting");
		expect(f.reconnect.status()).toMatchObject({
			state: "reconnecting",
			first_start: true,
		});
	});

	test("a window still reconnecting a stream that ran keeps saying that when it takes a Start", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(INPUT_PROBE_MS);
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		// Its viewers still wait for that stream.
		expect(f.reconnect.status()).not.toHaveProperty("first_start");
		await f.advance(120_000);
		expect(f.endedWindows).toEqual([
			{ firstStart: false, atBoot: false, toldBefore: false },
		]);
	});

	test("a window for a stream that ran ends as before", async () => {
		const f = fixture({ links: [] });
		f.lose();
		await f.advance(120_000);
		expect(f.reconnect.status()).not.toHaveProperty("first_start");
		expect(f.endedWindows).toEqual([
			{ firstStart: false, atBoot: false, toldBefore: false },
		]);
	});
});

describe("the window a Start at boot opened", () => {
	const BOOT = { firstStart: true, atBoot: true };

	test("is the box's own: its end is told as that Start's ending", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput("boot")).toBe(true);
		expect(f.reconnect.status()).toMatchObject({ first_start: true });
		await f.advance(120_000);
		expect(f.endedWindows).toEqual([{ ...BOOT, toldBefore: false }]);
	});

	test("a stream that starts in it is announced as started", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput("boot");
		f.setAway(undefined);
		f.nextStart(() => Promise.resolve({ result: "started" }));
		f.reconnect.inputReturned();
		await f.advance(EDGE_SPACING_MS);
		expect(f.backWindows).toEqual([BOOT]);
	});

	test("Keep trying makes it the person's: a second end is theirs, not the boot's", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput("boot");
		await f.advance(120_000);
		const token = f.reconnect.status()?.token ?? "";
		expect(f.reconnect.keepTrying(token)).toBe("reconnecting");
		await f.advance(120_000);
		expect(f.endedWindows.at(-1)).toEqual({
			firstStart: true,
			atBoot: false,
			toldBefore: false,
		});
	});

	test("a Start a person presses while it waits makes it theirs as well", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput("boot");
		await f.advance(INPUT_PROBE_MS);
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		await f.advance(120_000);
		expect(f.endedWindows).toEqual([
			{ firstStart: true, atBoot: false, toldBefore: false },
		]);
	});

	test("a Start at boot that joins a window still reconnecting a stream that ran leaves it that stream's", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(INPUT_PROBE_MS);
		expect(f.reconnect.afterStartWithoutInput("boot")).toBe(true);
		// The page keeps saying "Reconnecting", so the ending is the window's.
		expect(f.reconnect.status()).not.toHaveProperty("first_start");
		await f.advance(120_000);
		expect(f.endedWindows).toEqual([
			{ firstStart: false, atBoot: false, toldBefore: false },
		]);
	});

	test("the camera's return reopens it, and running out again is no second ending of that Start", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput("boot");
		await f.advance(30_000);
		expect(f.endedWindows).toEqual([{ ...BOOT, toldBefore: false }]);
		// The camera publishes, the window opens again, and no attempt starts it.
		f.setMissingInput(undefined);
		f.nextStart(() => Promise.resolve({ result: "failed" }));
		expect(f.reconnect.inputReturned()).toBe("reopened");
		await f.advance(30_000);
		expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		expect(f.endedWindows).toEqual([
			{ ...BOOT, toldBefore: false },
			{ ...BOOT, toldBefore: true },
		]);
	});

	test("a Start that takes the window after an ending begins a new one", async () => {
		const f = fixture({ links: ["10.0.0.2"], maxMs: 30_000 });
		f.setMissingInput("rtmp");
		f.reconnect.afterStartWithoutInput("boot");
		await f.advance(30_000);
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		await f.advance(30_000);
		expect(f.endedWindows.at(-1)).toEqual({
			firstStart: true,
			atBoot: false,
			toldBefore: false,
		});
	});

	test("a Start at boot that takes a window which ran out makes it the box's own", async () => {
		const f = fixture({ links: ["10.0.0.2"] });
		f.setMissingInput("rtmp");
		f.reconnect.afterRestartStartFailed({ totalLoss: false, inputLost: true });
		await f.advance(120_000);
		expect(f.reconnect.afterStartWithoutInput("boot")).toBe(true);
		await f.advance(120_000);
		expect(f.endedWindows.at(-1)).toEqual({ ...BOOT, toldBefore: false });
	});
});

describe("the wait for a link after a window that ran out with no link", () => {
	const WAIT_MS = 30 * 60_000;
	/** A window after every link was lost that ran out with none back. */
	const ranOut = async (
		options: { linkWaitMs?: number; maxMs?: number } = {},
	) => {
		const f = fixture({
			links: [],
			maxMs: options.maxMs ?? 120_000,
			linkWaitMs: options.linkWaitMs ?? WAIT_MS,
		});
		f.lose();
		await f.advance(options.maxMs ?? 120_000);
		return f;
	};

	test("the end state promises a resume, restoration stays disarmed, and only a link listener is left", async () => {
		const f = await ranOut();
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			resumes: true,
			token: "tok-1",
		});
		expect(f.calls.slice(-4)).toEqual([
			"disarm-restoration",
			"announce:expired:no_link:tok-1:resumes",
			"publish:expired",
			"restarted",
		]);
		expect(f.markers.armed).toBeUndefined();
		expect(f.restarting()).toBe(0);
		expect(f.linkListeners()).toBe(1);
		// The bound is the only timer: no probe runs while it waits.
		expect(f.liveTimers()).toBe(1);
		const attempts = f.attempts();
		await f.advance(10 * 60_000);
		expect(f.attempts()).toBe(attempts);
	});

	test("a link coming back reopens an automatic window under a new token and the stream comes back", async () => {
		const f = await ranOut();
		const attempts = f.attempts();
		f.nextStart(async () => ({ result: "started" }));
		await f.advance(5 * 60_000);
		const before = f.calls.length;
		await f.setLinks(["10.0.0.2"]);
		const after = f.calls.slice(before);
		expect(after).toContain("clear-expired");
		expect(after).toContain("rearm-restoration");
		expect(after.indexOf("rearm-restoration")).toBeLessThan(
			after.indexOf("start"),
		);
		expect(f.attempts()).toBe(attempts + 1);
		expect(f.calls.at(-1)).toBe("announce:reconnected");
		expect(f.backWindows).toEqual([{ firstStart: false, atBoot: false }]);
		expect(f.reconnect.status()).toBeNull();
		expect(f.restarting()).toBe(0);
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
	});

	test("the reopened window retries like any other, and says reconnecting while it does", async () => {
		const f = await ranOut();
		await f.setLinks(["10.0.0.2"]);
		expect(f.reconnect.status()).toEqual({
			state: "reconnecting",
			remaining_ms: 120_000,
			token: "tok-2",
		});
		expect(f.restarting()).toBe(1);
		expect(f.linkListeners()).toBe(1);
		// The first Start failed with the link up: the backoff runs.
		const attempts = f.attempts();
		f.nextStart(async () => ({ result: "started" }));
		await f.advance(BACKOFF_MAX_MS);
		expect(f.attempts()).toBeGreaterThan(attempts);
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls.at(-1)).toBe("announce:reconnected");
	});

	test("an edge that brings no link changes nothing", async () => {
		const f = await ranOut();
		const calls = f.calls.length;
		await f.setLinks([]);
		expect(f.calls.length).toBe(calls);
		expect(f.reconnect.status()).toMatchObject({ resumes: true });
	});

	test("off by default: the end state promises nothing and a returning link starts nothing", async () => {
		const f = await ranOut({ linkWaitMs: 0 });
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			token: "tok-1",
		});
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		await f.advance(600_000);
		expect(f.attempts()).toBe(attempts);
	});

	test("a Stop ends the wait, and a returning link starts nothing", async () => {
		const f = await ranOut();
		await f.operatorStop();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).toContain("clear-expired");
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		await f.advance(600_000);
		expect(f.attempts()).toBe(attempts);
		expect(f.calls).not.toContain("announce:reconnected");
	});

	test("the wait is bounded: after it, the end state promises nothing and a link starts nothing", async () => {
		const f = await ranOut();
		await f.advance(WAIT_MS - 1);
		expect(f.reconnect.status()).toMatchObject({ resumes: true });
		await f.advance(1);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			token: "tok-1",
		});
		expect(f.calls.at(-2)).toBe("announce:expired:no_link:tok-1");
		expect(f.calls.at(-1)).toBe("publish:expired");
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(attempts);
	});

	test("the bound runs from the first no-link end, across a window it reopened", async () => {
		const f = await ranOut();
		await f.advance(10 * 60_000);
		// A link comes back for a moment and goes again before the stream starts.
		await f.setLinks(["10.0.0.2"]);
		expect(f.reconnect.status()?.state).toBe("reconnecting");
		await f.setLinks([]);
		await f.advance(120_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			resumes: true,
			token: "tok-2",
		});
		expect(f.calls).toContain("announce:expired:no_link:tok-2:resumes");
		// 30 min after the first end, not after the second.
		await f.advance(WAIT_MS - 10 * 60_000 - 120_000);
		expect(f.reconnect.status()).not.toHaveProperty("resumes");
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.3"]);
		expect(f.attempts()).toBe(attempts);
	});

	test("a second no-link end after the bound promises nothing", async () => {
		const f = await ranOut({ linkWaitMs: 60_000 * 3 });
		await f.advance(60_000 * 2);
		await f.setLinks(["10.0.0.2"]);
		await f.setLinks([]);
		await f.advance(120_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			token: "tok-2",
		});
		expect(f.calls.at(-3)).toBe("announce:expired:no_link:tok-2");
		expect(f.linkListeners()).toBe(0);
	});

	test("switching the wait off, or the automatic window, ends the promise when saved", async () => {
		for (const off of ["wait", "window"] as const) {
			const f = await ranOut();
			if (off === "wait") f.setLinkWait(0);
			else f.setEnabled(false);
			f.reconnect.settingsChanged();
			expect(f.reconnect.status()).toEqual({
				state: "expired",
				reason: "no_link",
				token: "tok-1",
			});
			expect(f.calls.at(-2)).toBe("announce:expired:no_link:tok-1");
			expect(f.linkListeners()).toBe(0);
			expect(f.liveTimers()).toBe(0);
			const attempts = f.attempts();
			await f.setLinks(["10.0.0.2"]);
			expect(f.attempts()).toBe(attempts);
		}
	});

	test("a link back after the automatic window went off without a settings hook starts nothing and corrects the end state", async () => {
		const f = await ranOut();
		f.setEnabled(false);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(attempts);
		expect(f.reconnect.status()).not.toHaveProperty("resumes");
		expect(f.calls).toContain("announce:expired:no_link:tok-1");
	});

	test("a stream started any other way during the wait ends it, without saying reconnected", async () => {
		const f = await ranOut();
		f.setStreaming(true);
		f.reconnect.noteStreamStarted();
		expect(f.reconnect.status()).toBeNull();
		expect(f.calls).not.toContain("announce:reconnected");
		expect(f.linkListeners()).toBe(0);
		expect(f.liveTimers()).toBe(0);
	});

	test("a link that comes back while a stream runs starts nothing", async () => {
		const f = await ranOut();
		f.setStreaming(true);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.2"]);
		expect(f.attempts()).toBe(attempts);
	});

	test("Keep trying during the wait opens a full window, and a later no-link end waits a full bound again", async () => {
		const f = await ranOut();
		await f.advance(20 * 60_000);
		expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
		expect(f.linkListeners()).toBe(1);
		await f.advance(120_000);
		expect(f.reconnect.status()).toMatchObject({
			state: "expired",
			reason: "no_link",
			resumes: true,
		});
		await f.advance(WAIT_MS - 1);
		expect(f.reconnect.status()).toMatchObject({ resumes: true });
		await f.advance(1);
		expect(f.reconnect.status()).not.toHaveProperty("resumes");
	});

	test("a camera returning is not the link it waits for, and nobody watches the input meanwhile", async () => {
		const f = await ranOut();
		f.setNetworkInput("rtmp");
		expect(f.reconnect.networkInput()).toBeUndefined();
		const attempts = f.attempts();
		expect(f.reconnect.inputReturned()).toBe("ignored");
		await f.flush();
		expect(f.attempts()).toBe(attempts);
		expect(f.reconnect.status()).toMatchObject({ resumes: true });
	});

	test("an end with links up waits for nothing", async () => {
		const f = fixture({ links: ["10.0.0.2"], linkWaitMs: WAIT_MS });
		f.lose();
		await f.advance(120_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "start_failed",
			token: "tok-1",
		});
		expect(f.linkListeners()).toBe(0);
	});

	test("a window that began with a Start does not wait for a link", async () => {
		const f = fixture({ links: ["10.0.0.2"], linkWaitMs: WAIT_MS });
		f.setMissingInput("rtmp");
		expect(f.reconnect.afterStartWithoutInput()).toBe(true);
		await f.setLinks([]);
		await f.advance(120_000);
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			first_start: true,
			token: "tok-1",
		});
		expect(f.linkListeners()).toBe(0);
		const attempts = f.attempts();
		await f.setLinks(["10.0.0.3"]);
		expect(f.attempts()).toBe(attempts);
	});

	test("with the automatic window off, a restart that found no link promises nothing", () => {
		const f = fixture({ links: [], linkWaitMs: WAIT_MS, enabled: false });
		f.lose();
		expect(f.reconnect.status()).toEqual({
			state: "expired",
			reason: "no_link",
			token: "tok-1",
		});
		expect(f.linkListeners()).toBe(0);
	});

	describe("belongs to the destination that was streaming", () => {
		test("a destination saved during the wait is not started by a returning link", async () => {
			const f = await ranOut();
			const attempts = f.attempts();
			f.saveDestination("b");
			// The page stops promising the resume at the save.
			expect(f.calls.slice(-2)).toEqual([
				"announce:expired:no_link:tok-1",
				"publish:expired",
			]);
			const before = f.calls.length;
			await f.setLinks(["10.0.0.2"]);
			await f.advance(WAIT_MS);
			expect(f.attempts()).toBe(attempts);
			expect(f.calls.slice(before)).not.toContain("rearm-restoration");
			expect(f.markers.armed).toBeUndefined();
			expect(f.reconnect.status()).toEqual({
				state: "expired",
				reason: "no_link",
				token: "tok-1",
			});
			expect(f.linkListeners()).toBe(0);
			expect(f.liveTimers()).toBe(0);
		});

		test("Keep trying still starts the saved destination, and a later wait belongs to it", async () => {
			const f = await ranOut();
			f.saveDestination("b");
			const attempts = f.attempts();
			expect(f.reconnect.keepTrying("tok-1")).toBe("reconnecting");
			await f.advance(120_000);
			expect(f.reconnect.status()).toMatchObject({
				reason: "no_link",
				resumes: true,
			});
			const tried = f.attempts();
			expect(tried).toBeGreaterThanOrEqual(attempts);
			await f.setLinks(["10.0.0.2"]);
			expect(f.attempts()).toBe(tried + 1);
		});

		test("saving the old destination back before a link returns resumes it", async () => {
			const f = await ranOut();
			const attempts = f.attempts();
			f.saveDestination("b");
			f.saveDestination("a");
			expect(f.reconnect.status()).toMatchObject({ resumes: true });
			await f.setLinks(["10.0.0.2"]);
			expect(f.attempts()).toBe(attempts + 1);
		});

		test("a destination saved before the window ended promises nothing", async () => {
			const f = fixture({ links: [], linkWaitMs: WAIT_MS });
			f.lose();
			await f.advance(60_000);
			f.saveDestination("b");
			await f.advance(60_000);
			expect(f.reconnect.status()).toEqual({
				state: "expired",
				reason: "no_link",
				token: "tok-1",
			});
			const attempts = f.attempts();
			await f.setLinks(["10.0.0.2"]);
			expect(f.attempts()).toBe(attempts);
		});

		test("a destination saved while the stream ran is not the one that streamed", async () => {
			const f = fixture({ links: [], linkWaitMs: WAIT_MS });
			f.setStreamedDestination("before");
			f.lose();
			await f.advance(120_000);
			const attempts = f.attempts();
			await f.setLinks(["10.0.0.2"]);
			expect(f.attempts()).toBe(attempts);
		});

		test("a save between two attempts of the reopened window ends it with Keep trying", async () => {
			const f = await ranOut();
			await f.setLinks(["10.0.0.2"]);
			const attempts = f.attempts();
			f.saveDestination("b");
			await f.advance(120_000);
			expect(f.attempts()).toBe(attempts);
			expect(f.markers.armed).toBeUndefined();
			expect(f.reconnect.status()).toEqual({
				state: "expired",
				reason: "start_failed",
				token: "tok-2",
			});
			expect(f.restarting()).toBe(0);
			expect(f.reconnect.keepTrying("tok-2")).toBe("reconnecting");
			expect(f.attempts()).toBe(attempts + 1);
		});

		test("a save while the reopened window's attempt is on its way refuses that Start", async () => {
			const f = await ranOut();
			let settle: (value: StartResult) => void = () => {};
			f.nextStart(
				() =>
					new Promise((resolve) => {
						settle = resolve;
					}),
			);
			await f.setLinks(["10.0.0.2"]);
			const wanted = f.wanted.at(-1);
			expect(wanted?.()).toBe(true);
			f.saveDestination("b");
			expect(wanted?.()).toBe(false);
			expect(f.markers.armed).toBeUndefined();
			settle({ result: "cancelled" });
			await f.flush();
			expect(f.reconnect.status()).toMatchObject({
				state: "expired",
				token: "tok-2",
			});
			expect(f.reconnect.status()).not.toHaveProperty("resumes");
		});

		test("Keep trying takes over an attempt that the save had refused", async () => {
			const f = await ranOut();
			let settle: (value: StartResult) => void = () => {};
			f.nextStart(
				() =>
					new Promise((resolve) => {
						settle = resolve;
					}),
			);
			await f.setLinks(["10.0.0.2"]);
			const attempts = f.attempts();
			f.saveDestination("b");
			expect(f.wanted.at(-1)?.()).toBe(false);
			expect(f.reconnect.keepTrying("tok-2")).toBe("reconnecting");
			settle({ result: "cancelled" });
			await f.flush();
			await f.advance(10_000);
			expect(f.attempts()).toBeGreaterThan(attempts);
		});

		// A returned link, a retry that failed, and then the camera went away.
		const cameraLeft = async () => {
			const f = await ranOut();
			f.setNetworkInput("rtmp");
			await f.setLinks(["10.0.0.2"]);
			f.setAway("empty");
			f.reconnect.republish();
			return f;
		};
		const cameraReturns = async (f: ReturnType<typeof fixture>) => {
			f.setAway(undefined);
			const result = f.reconnect.inputReturned();
			await f.flush();
			return result;
		};

		test("a save between attempts ends the wait for the camera too", async () => {
			const f = await cameraLeft();
			const attempts = f.attempts();
			f.saveDestination("b");
			expect(f.reconnect.status()).toEqual({
				state: "expired",
				reason: "no_input",
				input: "rtmp",
				token: "tok-2",
			});
			// The input watch asks this: nothing waits for the camera now.
			expect(f.reconnect.networkInput()).toBeUndefined();
			expect(await cameraReturns(f)).toBe("ignored");
			await f.advance(INPUT_WAIT_MAX_MS);
			expect(f.attempts()).toBe(attempts);
			expect(f.markers.armed).toBeUndefined();
		});

		test("a save after the wait for the camera began withdraws its promise", async () => {
			const f = await cameraLeft();
			await f.advance(120_000);
			expect(f.reconnect.status()).toMatchObject({
				reason: "no_input",
				resumes: true,
			});
			const attempts = f.attempts();
			f.saveDestination("b");
			expect(f.calls.slice(-2)).toEqual([
				"announce:expired:no_input:tok-2:rtmp",
				"publish:expired",
			]);
			expect(await cameraReturns(f)).toBe("ignored");
			await f.advance(INPUT_WAIT_MAX_MS);
			expect(f.attempts()).toBe(attempts);
			expect(f.markers.armed).toBeUndefined();
			expect(f.reconnect.status()).not.toHaveProperty("resumes");
		});

		test("a save in a window the camera reopened ends that window", async () => {
			const f = await cameraLeft();
			await f.advance(120_000);
			expect(await cameraReturns(f)).toBe("reopened");
			const attempts = f.attempts();
			f.saveDestination("b");
			await f.advance(120_000);
			expect(f.attempts()).toBe(attempts);
			expect(f.markers.armed).toBeUndefined();
			expect(f.reconnect.status()).toMatchObject({ state: "expired" });
		});

		test.each(["between attempts", "after the window ended"])(
			"saving the old destination back resumes it with the camera: saved %s",
			async (when) => {
				const f = await cameraLeft();
				if (when !== "between attempts") await f.advance(120_000);
				f.saveDestination("b");
				f.saveDestination("a");
				expect(f.reconnect.status()).toMatchObject({
					reason: "no_input",
					resumes: true,
				});
				expect(f.reconnect.networkInput()).toBe("rtmp");
				const attempts = f.attempts();
				expect(await cameraReturns(f)).toBe("reopened");
				expect(f.attempts()).toBe(attempts + 1);
			},
		);

		test("Keep trying in the wait for the camera takes the saved destination over", async () => {
			const f = await cameraLeft();
			f.saveDestination("b");
			expect(f.reconnect.keepTrying("tok-2")).toBe("reconnecting");
			expect(f.markers.armed).toBeDefined();
			const attempts = f.attempts();
			await f.advance(EDGE_SPACING_MS);
			expect(await cameraReturns(f)).toBe("attempt");
			expect(f.attempts()).toBe(attempts + 1);
		});

		test("a Start in the wait for the camera takes the saved destination over", async () => {
			const f = await cameraLeft();
			f.saveDestination("b");
			expect(f.reconnect.afterStartWithoutInput()).toBe(true);
			const attempts = f.attempts();
			await f.advance(EDGE_SPACING_MS);
			expect(await cameraReturns(f)).toBe("attempt");
			expect(f.attempts()).toBe(attempts + 1);
		});
	});
});
