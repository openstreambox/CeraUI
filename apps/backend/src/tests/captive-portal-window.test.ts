import { expect, mock, spyOn, test } from "bun:test";
import { createSignInWindow } from "../modules/wifi/captive-portal-window.ts";

const venue = { conn: "venue-profile" };
/** A sign-in where nothing happens; each test says what differs. */
const quiet = {
	open: async () => venue,
	close: async () => undefined,
	check: async () => false,
	captive: () => false,
	relay: async () => undefined,
	unchanged: async () => true,
	letIn: async () => false,
	arm: () => () => undefined,
};

test("only the owning phone can cancel; timeout closes before checking", async () => {
	const events: string[] = [];
	let expire: () => void = () => undefined;
	const window = createSignInWindow({
		...quiet,
		open: async (_peer, radio, incarnation) => {
			events.push("open");
			expect([radio, incarnation]).toEqual(["wifi", "venue-incarnation"]);
			return venue;
		},
		close: async () => {
			events.push("close");
		},
		check: async () => {
			events.push("check");
			return false;
		},
		arm: (fn) => {
			expire = fn;
			return () => undefined;
		},
	});
	expect((await window.start("phone", "wifi", "venue-incarnation")).phase).toBe(
		"signing_in",
	);
	await expect(
		window.start("other", "wifi", "venue-incarnation"),
	).rejects.toThrow();
	await expect(window.finish("other")).rejects.toThrow();
	expire();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(events).toEqual(["open", "close", "check"]);
	expect(window.status("phone").phase).toBe("needs_sign_in");
});

test("cleanup failure never reports a completed window or runs checks", async () => {
	const window = createSignInWindow({
		...quiet,
		close: async () => {
			throw Error();
		},
		check: async () => {
			throw Error("must not check");
		},
	});
	await window.start("phone", "wifi", "venue-incarnation");
	await window.finish("phone");
	expect(window.status("phone").phase).toBe("cleanup_unknown");
	await expect(
		window.start("phone", "wifi", "venue-incarnation"),
	).rejects.toThrow();
});

test("a changed radio closes the window before any internet claim", async () => {
	const calls: string[] = [];
	const window = createSignInWindow({
		...quiet,
		close: async () => {
			calls.push("close");
		},
		check: async () => {
			calls.push("check");
			return false;
		},
		unchanged: async () => false,
	});
	await window.start("phone", "wifi", "venue-incarnation");
	expect((await window.refresh("phone")).phase).toBe("needs_sign_in");
	expect(calls).toEqual(["close", "check"]);
});

test("only the venue health probe is held, including an already pending probe", async () => {
	const { holdPortalInterface, portalHealthProbe } = await import(
		"../modules/wifi/captive-portal-health.ts"
	);
	let resolve: (value: string) => void = () => undefined;
	const pending = portalHealthProbe(
		"venue",
		() =>
			new Promise<string>((r) => {
				resolve = r;
			}),
	);
	const release = holdPortalInterface("venue");
	resolve("success");
	expect(await pending).toBe("captive_portal");
	expect(await portalHealthProbe("healthy", async () => "success")).toBe(
		"success",
	);
	expect(await portalHealthProbe("venue", async () => "success")).toBe(
		"captive_portal",
	);
	release();
	expect(await portalHealthProbe("venue", async () => "success")).toBe(
		"success",
	);
});

test("a late identity read from an older window cannot cancel its successor", async () => {
	let resolve: (value: boolean) => void = () => undefined;
	let closes = 0;
	const window = createSignInWindow({
		...quiet,
		close: async () => {
			closes++;
		},
		unchanged: () =>
			new Promise<boolean>((r) => {
				resolve = r;
			}),
	});
	await window.start("phone", "wifi", "venue-incarnation");
	const oldRead = window.refresh("phone");
	await window.finish("phone");
	await window.start("phone", "wifi", "venue-incarnation");
	resolve(false);
	await oldRead;
	expect(closes).toBe(1);
	expect(window.status("phone").phase).toBe("signing_in");
});

test("an uncertain open is closed before failure and remains closable if cleanup fails", async () => {
	const close = mock(async (): Promise<void> => {
		throw Error("cleanup");
	});
	const owner = createSignInWindow({
		...quiet,
		open: async () => {
			throw Error("timeout");
		},
		close,
	});
	expect(
		(await owner.start("phone", "2", "venue-incarnation")).secondsLeft,
	).toBe(600);
	expect(close).toHaveBeenCalledTimes(1);
	expect(owner.status("phone").phase).toBe("cleanup_unknown");
	close.mockImplementation(async () => {});
	expect((await owner.finish("phone")).phase).toBe("needs_sign_in");
});

test("retry timers receive the current owner even if open failed before config", async () => {
	let armedPeer = "";
	const window = createSignInWindow({
		...quiet,
		open: async () => {
			throw Error("unavailable");
		},
		close: async () => {
			throw Error("cleanup");
		},
		arm: (_expire, peer) => {
			armedPeer = peer;
			return () => {};
		},
	});
	await window.start("10.42.0.3", "2", "venue-incarnation");
	expect(armedPeer).toBe("10.42.0.3");
});

test("only the signing-in device is told the way in, and only until the end", async () => {
	const page = "https://portal.example/login";
	const proxy = {
		host: "10.42.0.1",
		port: 4321,
		username: "box",
		password: "abcdefghij",
	};
	const paths: unknown[] = [];
	const window = createSignInWindow({
		...quiet,
		open: async (...args) => {
			paths.push(args.at(5));
			return { ...venue, page, proxy };
		},
	});
	const open = await window.start(
		"laptop",
		"2",
		"venue-incarnation",
		undefined,
		undefined,
		"proxy",
	);
	expect(paths).toEqual(["proxy"]);
	expect(open).toMatchObject({ phase: "signing_in", ...venue, page, proxy });
	for (const [peer, via] of [["other"], ["laptop", "eth0"]] as const) {
		expect(window.status(peer, via)).toEqual({ phase: "idle" });
		expect(await window.refresh(peer, via)).toEqual({ phase: "idle" });
	}
	const done = await window.finish("laptop");
	expect(done).toEqual({ phase: "needs_sign_in", ...venue });
});

test("the time left counts down by a clock that a time sync cannot move", async () => {
	let now = 5000;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	const wall = spyOn(Date, "now").mockImplementation(() => 0);
	try {
		const window = createSignInWindow(quiet);
		const open = await window.start("phone", "2", "venue-incarnation");
		expect(open.secondsLeft).toBe(600);
		wall.mockImplementation(() => 1_800_000_000_000);
		now += 60_000;
		expect(window.status("phone").secondsLeft).toBe(540);
		now += 600_000;
		expect(window.status("phone").secondsLeft).toBe(0);
		expect((await window.finish("phone")).secondsLeft).toBeUndefined();
	} finally {
		clock.mockRestore();
		wall.mockRestore();
	}
});

test("Cancel while the end is already under way tells its state instead of refusing", async () => {
	let closed: () => void = () => undefined;
	const close = mock(
		() =>
			new Promise<void>((resolve) => {
				closed = resolve;
			}),
	);
	const window = createSignInWindow({ ...quiet, close });
	await window.start("phone", "2", "venue-incarnation");
	const ending = window.finish("phone");
	expect((await window.finish("phone")).phase).toBe("checking");
	await expect(window.finish("other")).rejects.toThrow("busy_other_phone");
	closed();
	expect((await ending).phase).toBe("needs_sign_in");
	expect(close).toHaveBeenCalledTimes(1);
});

test("the relay is asked once the web works, and not knowing stays apart from no", async () => {
	const answers = [
		[true, async () => true, true],
		[true, async () => false, false],
		[true, async () => undefined, undefined],
		[
			true,
			async () => {
				throw Error("no address for the relay");
			},
			undefined,
		],
		[false, async () => true, undefined],
	] as const;
	for (const [web, relay, expected] of answers) {
		const asked = mock(relay);
		const window = createSignInWindow({
			...quiet,
			check: async () => web,
			relay: asked,
		});
		await window.start("phone", "2", "venue-incarnation");
		const done = await window.finish("phone");
		expect(done.phase).toBe(web ? "web_available" : "needs_sign_in");
		expect(done.relay).toBe(expected);
		expect(asked).toHaveBeenCalledTimes(web ? 1 : 0);
	}
});

test("an outcome is not repeated once the link's own health says more", async () => {
	let now = 1_000_000;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		const window = createSignInWindow({
			...quiet,
			check: async () => true,
			relay: async () => false,
		});
		await window.start("phone", "2", "venue-incarnation");
		await window.finish("phone");
		now += 59_999;
		expect(window.status("phone")).toMatchObject({
			phase: "web_available",
			relay: false,
			...venue,
		});
		now += 1;
		expect(window.status("phone")).toEqual({ phase: "idle" });
	} finally {
		clock.mockRestore();
	}
});

test("a venue that asks again soon after letting the box in gets a new sign-in", async () => {
	let now = 1_000_000;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		for (const web of [true, false]) {
			let captive = true;
			const window = createSignInWindow({
				...quiet,
				check: async () => web,
				captive: () => captive,
			});
			await window.start("phone", "2", "venue-incarnation");
			const { phase } = await window.finish("phone");
			// The link's health may not have looked again yet.
			now += 14_999;
			expect(window.status("phone").phase).toBe(phase);
			now += 1;
			captive = false;
			expect(window.status("phone").phase).toBe(phase);
			captive = true;
			// Only a success is overtaken; the advice after a failure still holds.
			expect(window.status("phone").phase).toBe(web ? "idle" : phase);
		}
	} finally {
		clock.mockRestore();
	}
});

test("a check that learned nothing is not the venue still asking", async () => {
	for (const check of [
		async () => undefined,
		async () => {
			throw Error("certificate");
		},
	]) {
		const relay = mock(async () => true);
		const window = createSignInWindow({ ...quiet, check, relay });
		await window.start("phone", "2", "venue-incarnation");
		expect(await window.finish("phone")).toEqual({
			phase: "unconfirmed",
			...venue,
		});
		expect(relay).not.toHaveBeenCalled();
	}
});

test("a sign-in ends by itself after the venue's last page had time to load", async () => {
	let now = 1_000_000;
	let letIn = false;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		const window = createSignInWindow({
			...quiet,
			check: async () => true,
			letIn: async () => {
				if (now === 1_002_000) throw Error("the look itself failed");
				return letIn;
			},
		});
		await window.start("phone", "2", "venue-incarnation");
		const at = async (time: number, open: boolean) => {
			now = 1_000_000 + time;
			letIn = open;
			return (await window.refresh("phone")).phase;
		};
		expect(await at(0, false)).toBe("signing_in");
		expect(await at(1000, true)).toBe("signing_in");
		// Neither a failed look nor a page that comes back counts towards it.
		expect(await at(2000, true)).toBe("signing_in");
		expect(await at(3000, true)).toBe("signing_in");
		expect(await at(6000, true)).toBe("signing_in");
		expect(await at(6500, false)).toBe("signing_in");
		expect(await at(7000, true)).toBe("signing_in");
		expect(await at(10_999, true)).toBe("signing_in");
		expect(await at(11_000, true)).toBe("web_available");
	} finally {
		clock.mockRestore();
	}
});
