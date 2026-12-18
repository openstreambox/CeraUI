import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { logger } from "../helpers/logger.ts";
import {
	ensureEncoderShutdownProtection,
	initShutdownProtection,
	resetShutdownProtectionForTest,
	setShutdownProtection,
} from "../modules/system/shutdown-protection.ts";

let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;

beforeEach(() => {
	warn = spyOn(logger, "warn").mockImplementation(() => logger);
});

afterEach(() => {
	warn.mockRestore();
	resetShutdownProtectionForTest();
});

test("a normal Start logs no warning while logind is answering", async () => {
	initShutdownProtection(async () => () => {});

	const admitted = ensureEncoderShutdownProtection();
	// The encoder is published again while the first request is still open.
	setShutdownProtection("encoder", true);

	expect(await admitted).toBe(true);
	expect(warn).not.toHaveBeenCalled();
});

test("a Start that logind refuses is reported once, with what it means", async () => {
	initShutdownProtection(async () => {
		throw Error("logind not answering");
	});

	const admitted = ensureEncoderShutdownProtection();
	setShutdownProtection("carrying", true);

	expect(await admitted).toBe(false);
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn.mock.calls[0]?.[0]).toContain("a new stream start is refused");
});

test("one refusal is reported once, however often the owner is published", async () => {
	let requests = 0;
	initShutdownProtection(async () => {
		requests += 1;
		throw Error("logind not answering");
	});

	setShutdownProtection("carrying", true);
	await Bun.sleep(0);
	expect(warn).toHaveBeenCalledTimes(1);

	// Published again before the next request may be made.
	setShutdownProtection("carrying", true);
	setShutdownProtection("encoder", true);
	await Bun.sleep(0);

	expect(requests).toBe(1);
	expect(warn).toHaveBeenCalledTimes(1);
});

test("a Start cancelled before logind refuses is not reported", async () => {
	initShutdownProtection(async () => {
		throw Error("logind not answering");
	});
	const cancel = new AbortController();

	const admitted = ensureEncoderShutdownProtection(() => true, cancel.signal);
	cancel.abort();

	expect(await admitted).toBe(false);
	expect(warn).not.toHaveBeenCalled();
});

test("a failure without an open request is reported at once", () => {
	initShutdownProtection(() => {
		throw Error("logind starting");
	});

	expect(setShutdownProtection("carrying", true)).toBe(false);
	expect(warn).toHaveBeenCalledTimes(1);
});
