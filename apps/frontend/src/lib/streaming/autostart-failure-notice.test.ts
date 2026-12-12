// @vitest-environment jsdom
/**
 * The standing notice of a Start at boot that failed says the box tried by
 * itself, then names the failure in the Live page's own words where it has
 * some, and points to the device log where it has none.
 *
 * Driven with the wire shape `streamloop/autostart.ts` sends (key + the
 * failure's class and capture cause), resolved against the REAL message
 * registry the page uses, so a class that lost its sentence would show here.
 */
import { m } from "@ceraui/i18n/svelte";
import type { Notification } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";
import { readMergedCatalog } from "../../../../../packages/i18n/scripts/catalog-overlay.js";

import {
	LOG_POINTER_KEYS,
	notificationLogKey,
} from "../device-logs/log-pointer-keys";
import { resolveNotificationText } from "../stores/notifications.svelte";
import {
	AUTOSTART_ATTEMPT_CAPACITY_KEY,
	AUTOSTART_FAILED_GENERIC_KEY,
	AUTOSTART_FAILED_NOTICE_KEY,
	AUTOSTART_FAILURE_REASON_KEYS,
	AUTOSTART_SRT_ENCRYPTION_KEY,
	AUTOSTART_WAIT_ENDED_KEYS,
	autostartFailureReasonKey,
} from "./autostart-failure-notice";

const enCatalog: Record<string, unknown> = readMergedCatalog("en");
const FALLBACK = "the device's own English text";
const LEAD = "Automatic stream start failed.";

function failedNotice(params?: Record<string, unknown>): Notification {
	return {
		name: "stream_autostart_failed",
		type: "error",
		msg: FALLBACK,
		is_dismissable: true,
		is_persistent: true,
		duration: 0,
		key: AUTOSTART_FAILED_NOTICE_KEY,
		...(params === undefined ? {} : { params }),
	};
}

/** `class` and, after a dot, the capture cause, as the device sends them. */
function paramsOf(reasonKey: string): Record<string, unknown> {
	const [failed, captureCause] = reasonKey
		.slice("live.startFailure.class.".length)
		.split(".");
	return {
		phase: "start-rpc",
		class: failed,
		...(captureCause === undefined ? {} : { captureCause }),
		retryState: "not_retriable",
	};
}

describe("the notice of a Start at boot that failed", () => {
	it("knows every failure the Live page has a sentence for, and no other", () => {
		const derived = Object.keys(enCatalog)
			.filter((key) => key.startsWith("live.startFailure.class."))
			.sort();

		expect(derived.length).toBeGreaterThan(0);
		expect([...AUTOSTART_FAILURE_REASON_KEYS].sort()).toEqual(derived);
	});

	it.each([...AUTOSTART_FAILURE_REASON_KEYS])(
		"says the box tried by itself and names the failure: %s",
		(reasonKey) => {
			const notice = failedNotice(paramsOf(reasonKey));
			const sentence = enCatalog[reasonKey];

			expect(resolveNotificationText(notice, m)).toBe(`${LEAD} ${sentence}`);
			// The failure is named, so the notice does not send to the logs.
			expect(notificationLogKey(notice)).toBe(AUTOSTART_FAILED_NOTICE_KEY);
			expect(LOG_POINTER_KEYS.has(notificationLogKey(notice))).toBe(false);
		},
	);

	it.each([
		[
			"unsupported SRT encryption settings, by the failure's code",
			{ class: "start_invalid", code: "srt_encryption_unavailable" },
			AUTOSTART_SRT_ENCRYPTION_KEY,
		],
		[
			"too many pending starts",
			{ class: "attempt_capacity" },
			AUTOSTART_ATTEMPT_CAPACITY_KEY,
		],
		[
			"an invalid configuration with another code, in the class's words",
			{ class: "start_invalid", code: "unheard_of" },
			"live.startFailure.class.start_invalid",
		],
	])("names %s", (_case, params, key) => {
		const notice = failedNotice({ phase: "start-rpc", ...params });

		expect(typeof enCatalog[key]).toBe("string");
		expect(resolveNotificationText(notice, m)).toBe(
			`${LEAD} ${enCatalog[key]}`,
		);
		expect(LOG_POINTER_KEYS.has(notificationLogKey(notice))).toBe(false);
	});

	it.each([
		[
			"a capture failure with no cause",
			{ class: "capture_source_unavailable" },
		],
		[
			"a cause the page has no sentence for",
			{ class: "capture_source_unavailable", captureCause: "unheard_of" },
		],
		["a class the page has no sentence for", { class: "unheard_of" }],
		["an object's own properties", { class: "constructor" }],
		["a class that is no text", { class: 42 }],
		["no class", {}],
		["no params", undefined],
	])("points to the device log for %s", (_case, params) => {
		const notice = failedNotice(params);

		const text = resolveNotificationText(notice, m);
		expect(text).toBe(enCatalog[AUTOSTART_FAILED_GENERIC_KEY]);
		expect(text.startsWith(LEAD)).toBe(true);
		expect(text).not.toContain("unheard_of");
		expect(autostartFailureReasonKey(params)).toBeUndefined();
		// That copy earns the View logs action.
		expect(notificationLogKey(notice)).toBe(AUTOSTART_FAILED_GENERIC_KEY);
		expect(LOG_POINTER_KEYS.has(notificationLogKey(notice))).toBe(true);
	});

	it.each([
		[
			"video that may still come",
			{ wait: "no_input", protocol: "RTMP", resumes: true },
			"No video arrived on the RTMP input. The stream starts when your camera or encoder sends to it.",
		],
		[
			"video that no longer starts it",
			{ wait: "no_input", protocol: "SRT" },
			"No video arrived on the SRT input. Nothing is retrying now.",
		],
		[
			"no link",
			{ wait: "no_link" },
			"Couldn't start the stream: no network link came back. Nothing is retrying now.",
		],
		[
			"a start that failed",
			{ wait: "start_failed" },
			"Couldn't start the stream on the links that are up. Nothing is retrying now.",
		],
	])(
		"says how the wait for the camera ran out: %s",
		(_case, params, sentence) => {
			const notice = failedNotice(params);
			const key = autostartFailureReasonKey(params);

			expect(key !== undefined && AUTOSTART_WAIT_ENDED_KEYS.has(key)).toBe(
				true,
			);
			expect(typeof enCatalog[key as string]).toBe("string");
			expect(resolveNotificationText(notice, m)).toBe(`${LEAD} ${sentence}`);
			expect(resolveNotificationText(notice, m)).not.toContain("{protocol}");
			// It says what to do itself: no pointer to the device log.
			expect(LOG_POINTER_KEYS.has(notificationLogKey(notice))).toBe(false);
		},
	);

	it("knows a sentence for every wait ending it names, and for no other", () => {
		for (const key of AUTOSTART_WAIT_ENDED_KEYS)
			expect(typeof enCatalog[key]).toBe("string");
		expect([...AUTOSTART_WAIT_ENDED_KEYS].sort()).toEqual(
			Object.keys(enCatalog)
				.filter((key) => key.startsWith("notifications.startWaitExpired"))
				.sort(),
		);
	});

	it.each([
		["a wait ending the page does not know", { wait: "unheard_of" }],
		["an object's own property", { wait: "constructor" }],
		["a missing input without its name", { wait: "no_input", resumes: true }],
		["an input name that is no text", { wait: "no_input", protocol: 7 }],
	])("points to the device log for %s", (_case, params) => {
		const notice = failedNotice(params);
		expect(autostartFailureReasonKey(params)).toBeUndefined();
		expect(resolveNotificationText(notice, m)).toBe(
			enCatalog[AUTOSTART_FAILED_GENERIC_KEY],
		);
		expect(resolveNotificationText(notice, m)).not.toContain("unheard_of");
	});

	it("never shows the machine tokens", () => {
		for (const reasonKey of AUTOSTART_FAILURE_REASON_KEYS) {
			const params = paramsOf(reasonKey);
			const text = resolveNotificationText(failedNotice(params), m);
			expect(text).not.toContain(String(params.class));
			expect(text).not.toContain("{reason}");
		}
	});

	it("falls back to the device's text when the page has no copy at all", () => {
		expect(
			resolveNotificationText(failedNotice({ class: "start_timeout" }), {}),
		).toBe(FALLBACK);
	});

	it("leaves every other automatic start notice to its own key", () => {
		const busy: Notification = {
			...failedNotice({ class: "session_busy" }),
			key: "notifications.streamAutostartBusyFailed",
		};
		expect(resolveNotificationText(busy, m)).toBe(
			"Automatic stream start failed because the device was busy. Try Start Stream when the device is ready. If it stays busy, open Settings → System Logs.",
		);
		expect(notificationLogKey(busy)).toBe(
			"notifications.streamAutostartBusyFailed",
		);
	});

	it("tells the operator how to start once video is available", () => {
		const notice = {
			...failedNotice({ protocol: "SRT" }),
			key: "notifications.streamAutostartNoInput",
		};
		expect(resolveNotificationText(notice, m)).toBe(
			"Automatic stream start failed. No video arrived on the SRT input. Start your camera or encoder, then press Start Stream.",
		);
	});
});
