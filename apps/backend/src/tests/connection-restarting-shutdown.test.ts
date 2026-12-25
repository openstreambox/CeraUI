/*
  A box that brings a lost stream back must not restart in between. The stream's
  own hold ends when the engine is idle, which it is between two attempts, and
  the retry of an unconfirmed update waits for just that.
*/

import { afterEach, beforeEach, expect, test } from "bun:test";

import {
	beginConnectionRestart,
	isConnectionRestarting,
	keepBoxUp,
	resetConnectionRestartingForTest,
} from "../modules/streaming/connection-restarting.ts";
import {
	initShutdownProtection,
	resetShutdownProtectionForTest,
	setShutdownProtection,
} from "../modules/system/shutdown-protection.ts";

let held = 0;
const quiet = () => undefined;

beforeEach(() => {
	resetShutdownProtectionForTest();
	held = 0;
	initShutdownProtection(() => {
		held++;
		return () => {
			held--;
		};
	});
});
afterEach(() => {
	resetConnectionRestartingForTest();
	resetShutdownProtectionForTest();
});

test("the box stays up between a lost stream and the attempt that brings it back", () => {
	setShutdownProtection("encoder", true);
	const end = beginConnectionRestart(quiet);
	// The lost stream is confirmed idle; the next attempt has not begun.
	setShutdownProtection("encoder", false);
	expect(held).toBe(1);
	// An attempt that failed gives its own hold back as well.
	setShutdownProtection("encoder", true);
	setShutdownProtection("encoder", false);
	expect(held).toBe(1);
	end();
	expect(held).toBe(0);
});

test("overlapping restarts hold the box until the last one ends", () => {
	const first = beginConnectionRestart(quiet);
	const second = beginConnectionRestart(quiet);
	first();
	first();
	expect(held).toBe(1);
	second();
	expect(held).toBe(0);
});

test("the wait for a camera holds the box without saying that a connection restarts", () => {
	const end = beginConnectionRestart(quiet);
	const letGo = keepBoxUp();
	end();
	expect(isConnectionRestarting()).toBe(false);
	expect(held).toBe(1);
	const next = beginConnectionRestart(quiet);
	letGo();
	letGo();
	expect(held).toBe(1);
	next();
	expect(held).toBe(0);
});
