// @vitest-environment jsdom
/**
 * The Live band of the reconnect window, in both of its beginnings.
 *
 * A window after a running stream says that the stream is reconnecting and
 * what the viewers see meanwhile. A window that began with a Start
 * (`first_start`) had no stream before it: the same band, countdown and "Keep
 * trying" then say that the box waits to start, and nothing about a
 * reconnection or about viewers.
 */
import { m } from "@ceraui/i18n/svelte";
import type { StreamReconnectStatus } from "@ceraui/rpc/schemas";
import { render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../notifications/notification-presentation", () => ({
	keepReconnecting: vi.fn(async () => true),
}));

import ReconnectBanner from "./ReconnectBanner.svelte";

const NOW = 1_000_000;

function band(reconnect: StreamReconnectStatus) {
	render(ReconnectBanner, { props: { reconnect, now: () => NOW } });
	const banner = screen.getByTestId("live-reconnect-banner");
	return {
		banner,
		text: banner.textContent?.replace(/\s+/g, " ").trim() ?? "",
		left: screen.queryByTestId("live-reconnect-left")?.textContent?.trim(),
		keepTrying: screen.queryByTestId("live-reconnect-keep-trying"),
	};
}

/** What a band about a reconnection says, in any of its states. */
const RECONNECT_WORDS = [
	m["live.reconnectingTitle"](),
	m["live.reconnectingBody"](),
	m["live.reconnectingInputBody"]({ protocol: "RTMP" }),
	m["live.reconnectExpiredBody"](),
	m["live.reconnectExpiredNoInputBody"](),
	m["live.reconnectExpiredNoInputEndedBody"](),
	m["live.reconnectExpiredNoLinkBody"](),
	"Reconnect",
	"reconnect",
	"viewers",
	"again when",
];

afterEach(() => {
	document.body.innerHTML = "";
});

describe("the band while a first start waits", () => {
	it("replaces the first Start countdown when the device reports expiry", async () => {
		vi.useFakeTimers({ now: NOW });
		try {
			const { rerender } = render(ReconnectBanner, {
				props: {
					reconnect: {
						state: "reconnecting",
						remaining_ms: 30_000,
						first_start: true,
						input: "rtmp",
						token: "w1",
					},
				},
			});
			expect(screen.getByTestId("live-reconnect-left").textContent).toContain(
				"0:30 left",
			);
			vi.advanceTimersByTime(29_000);
			flushSync();
			expect(screen.getByTestId("live-reconnect-left").textContent).toContain(
				"0:01 left",
			);

			vi.advanceTimersByTime(1_000);
			await rerender({
				reconnect: {
					state: "expired",
					reason: "no_input",
					first_start: true,
					input: "rtmp",
					resumes: true,
					token: "w1",
				},
			});
			expect(screen.queryByTestId("live-reconnect-left")).toBeNull();
			expect(screen.getByTestId("live-reconnect-banner").textContent).toContain(
				"No video arrived on the RTMP input.",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("says it waits for video, for how long and on which input", () => {
		const { banner, text, left, keepTrying } = band({
			state: "reconnecting",
			remaining_ms: 84_000,
			token: "w1",
			first_start: true,
			input: "rtmp",
		});

		expect(text).toContain("Waiting for video · 1:24 left");
		expect(left).toBe("1:24 left");
		expect(text).toContain(
			"The stream starts as soon as video arrives on the RTMP input.",
		);
		for (const words of RECONNECT_WORDS) expect(text).not.toContain(words);
		expect(banner.getAttribute("data-first-start")).toBe("true");
		// Keep trying as in every window; Stop is the Live bar's.
		expect(keepTrying?.textContent?.trim()).toBe(
			m["notifications.keepTrying"](),
		);
	});

	it("names the SRT input the same way", () => {
		const { text } = band({
			state: "reconnecting",
			remaining_ms: 5_000,
			token: "w1",
			first_start: true,
			input: "srt",
		});
		expect(text).toContain("Waiting for video · 0:05 left");
		expect(text).toContain(
			"The stream starts as soon as video arrives on the SRT input.",
		);
	});

	// The status names an input only when video is what is missing. Without
	// one a link may be down, or an attempt may be running on links that are up.
	it("says it is starting when the status names no input, and blames no link", () => {
		const { text } = band({
			state: "reconnecting",
			remaining_ms: 60_000,
			token: "w1",
			first_start: true,
		});
		expect(text).toContain("Starting the stream · 1:00 left");
		expect(text).toContain("Trying again until the stream starts.");
		expect(text).not.toMatch(/link/i);
		for (const words of RECONNECT_WORDS) expect(text).not.toContain(words);
	});
});

describe("the band after a first start's wait ran out", () => {
	it.each([
		[
			"video that may still come",
			{ reason: "no_input", input: "rtmp", resumes: true },
			"No video arrived on the RTMP input.",
			"The stream starts when your camera or encoder sends to it. Keep trying tries now; Stop cancels the start.",
		],
		[
			"video that no longer starts it",
			{ reason: "no_input", input: "rtmp" },
			"No video arrived on the RTMP input.",
			"Nothing is retrying now. Keep trying waits for the video again; Stop cancels the start.",
		],
		[
			"no link",
			{ reason: "no_link" },
			"Couldn't start the stream: no network link came back.",
			"Nothing is retrying now. Keep trying tries again; Stop cancels the start.",
		],
		[
			"a start that failed",
			{ reason: "start_failed" },
			"Couldn't start the stream on the links that are up.",
			"Nothing is retrying now. Keep trying tries again; Stop cancels the start.",
		],
	] as const)("names %s", (_case, end, title, body) => {
		const { text, left, keepTrying } = band({
			state: "expired",
			token: "w1",
			first_start: true,
			...end,
		});
		expect(text).toContain(title);
		expect(text).toContain(body);
		for (const words of RECONNECT_WORDS) expect(text).not.toContain(words);
		expect(left).toBeUndefined();
		expect(keepTrying).not.toBeNull();
	});
});

describe("the band of a window after a running stream", () => {
	it("keeps its words while it reconnects", () => {
		const { banner, text } = band({
			state: "reconnecting",
			remaining_ms: 84_000,
			token: "w1",
			input: "rtmp",
		});
		expect(text).toContain(`${m["live.reconnectingTitle"]()} · 1:24 left`);
		expect(text).toContain(
			m["live.reconnectingInputBody"]({ protocol: "RTMP" }),
		);
		expect(text).not.toContain("Waiting for video");
		expect(banner.hasAttribute("data-first-start")).toBe(false);
	});

	it("keeps its words after it ran out", () => {
		const { text } = band({
			state: "expired",
			token: "w1",
			reason: "no_input",
			input: "rtmp",
			resumes: true,
		});
		expect(text).toContain(
			m["live.reconnectExpiredNoInput"]({ protocol: "RTMP" }),
		);
		expect(text).toContain(m["live.reconnectExpiredNoInputBody"]());
		expect(text).not.toContain("No video arrived");
	});

	it("after no link came back, promises the stream back only while the device says it resumes", () => {
		const waits = band({
			state: "expired",
			token: "w1",
			reason: "no_link",
			resumes: true,
		});
		expect(waits.text).toContain(m["live.reconnectExpiredNoLink"]());
		expect(waits.text).toContain(m["live.reconnectExpiredNoLinkBody"]());
		expect(waits.text).not.toContain(m["live.reconnectExpiredBody"]());
		expect(waits.keepTrying).not.toBeNull();
		document.body.innerHTML = "";
		const ended = band({ state: "expired", token: "w1", reason: "no_link" });
		expect(ended.text).toContain(m["live.reconnectExpiredBody"]());
		expect(ended.text).not.toContain(m["live.reconnectExpiredNoLinkBody"]());
	});
});
