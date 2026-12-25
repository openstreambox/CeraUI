/*
 * Someone on the same network tries passwords while the owner wants to sign in.
 *
 * Every password try used to start its own bcrypt check at once: 5000 tries sent
 * in half a second kept every core busy for a minute after their sender had
 * left, and the owner's right password waited behind them.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
	createServerWebSocketHandler,
	createWebSocketHandler,
} from "../rpc/adapter.ts";
import { removeClient } from "../rpc/context.ts";
import { visitorAddress } from "../rpc/peer-address.ts";
import { setPasswordHash } from "../rpc/procedures/auth.procedure.ts";
import { upgradeTcpRequest } from "../rpc/server.ts";
import {
	FORGET_MISSES_MS,
	FREE_MISSES,
	MAX_ADDRESSES,
	MAX_PACE_WAIT_MS,
	MAX_WAITING_PER_SOCKET,
	PACE_MS,
	PasswordChecks,
	passwordChecks,
} from "../rpc/state/password-checks.ts";
import type { AppWebSocket, ServerSocketData } from "../rpc/types.ts";

const GUESSER = "192.0.2.66";
const OWNER = "192.0.2.10";
const CHECK_MS = 150;

/** A clock the test moves, with one check taking CHECK_MS of it. */
function rig() {
	let now = 1_000_000;
	let timers: { at: number; run: () => void }[] = [];
	const checks = new PasswordChecks(
		() => now,
		(run, ms) => {
			const timer = { at: now + ms, run };
			timers = [timer];
			return timer as never;
		},
	);
	const pending: { at: number; done: () => void }[] = [];
	let most = 0;
	let started = 0;
	const flush = async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};
	const advance = async (ms: number) => {
		const end = now + ms;
		await flush();
		for (;;) {
			const at = Math.min(
				...pending.map((entry) => entry.at),
				...timers.map((entry) => entry.at),
			);
			if (at > end) break;
			now = Math.max(now, at);
			const check = pending.findIndex((entry) => entry.at <= now);
			if (check >= 0) pending.splice(check, 1)[0]?.done();
			else timers.shift()?.run();
			await flush();
		}
		now = end;
	};
	const ask = (socket: object, address: string | undefined, right = false) => {
		const answer: { result?: string; after?: number } = {};
		const asked = now;
		void checks
			.run(
				socket,
				address,
				() =>
					new Promise<boolean>((resolve) => {
						started += 1;
						pending.push({ at: now + CHECK_MS, done: () => resolve(right) });
						most = Math.max(most, pending.length);
					}),
			)
			.then((result) => {
				answer.result = result;
				answer.after = now - asked;
			});
		return answer;
	};
	return {
		checks,
		ask,
		advance,
		most: () => most,
		started: () => started,
	};
}

describe("the order and pace of password checks", () => {
	test("the right password from another device waits for one running check", async () => {
		const { ask, advance, most } = rig();
		const sockets = Array.from({ length: 30 }, () => ({}));
		for (const socket of sockets)
			for (let i = 0; i < MAX_WAITING_PER_SOCKET; i++) ask(socket, GUESSER);
		await advance(20_000);
		// Mid-check of the guesser's, so the owner sees the worst case.
		const owner = ask({}, OWNER, true);
		await advance(2 * CHECK_MS);
		expect(owner.result).toBe("match");
		expect(owner.after).toBeLessThanOrEqual(2 * CHECK_MS);
		expect(most()).toBe(1);
	});

	test("without a known address the owner still gets a turn after one per socket", async () => {
		const { ask, advance } = rig();
		const sockets = Array.from({ length: 10 }, () => ({}));
		for (const socket of sockets)
			for (let i = 0; i < MAX_WAITING_PER_SOCKET; i++) ask(socket, undefined);
		const owner = ask({}, undefined, true);
		await advance(11 * CHECK_MS);
		expect(owner.result).toBe("match");
	});

	test("sockets that keep arriving do not push an owner's second try back", async () => {
		const { ask, advance } = rig();
		const phone = {};
		const typo = ask(phone, undefined);
		await advance(CHECK_MS);
		expect(typo.result).toBe("miss");
		for (let i = 0; i < 5; i++) ask({}, undefined);
		const retry = ask(phone, undefined, true);
		for (let i = 0; i < 8; i++) {
			ask({}, undefined);
			ask({}, undefined);
			await advance(CHECK_MS);
		}
		expect(retry.result).toBe("match");
	});

	test("one address gets a few tries at full speed, then about one a second", async () => {
		const { ask, advance, started } = rig();
		const socket = {};
		let answer = ask(socket, GUESSER);
		for (let passed = 0; passed < 60_000; passed += 50) {
			await advance(50);
			if (answer.result) answer = ask(socket, GUESSER);
		}
		expect(started()).toBeGreaterThan(50);
		expect(started()).toBeLessThanOrEqual(60 + FREE_MISSES + 1);
	});

	test("an owner who mistypes many times waits a second at most each time", async () => {
		const { ask, advance } = rig();
		const phone = {};
		for (let i = 0; i < 12; i++) {
			const answer = ask(phone, OWNER);
			await advance(PACE_MS + CHECK_MS);
			expect(answer.result).toBe("miss");
			if (i < FREE_MISSES) expect(answer.after).toBe(CHECK_MS);
		}
		const right = ask(phone, OWNER, true);
		while (!right.result) await advance(10);
		expect(right.result).toBe("match");
		// The right password clears the count: the next check has no wait.
		const later = ask({}, OWNER);
		await advance(CHECK_MS);
		expect(later.result).toBe("miss");
	});

	test("an owner behind the guesser's own address waits seconds, not for the backlog", async () => {
		const { ask, advance } = rig();
		const guessers = Array.from({ length: 8 }, () => ({}));
		const refill = () => {
			for (const socket of guessers)
				for (let i = 0; i < MAX_WAITING_PER_SOCKET; i++) ask(socket, GUESSER);
		};
		for (let i = 0; i < 20; i++) {
			refill();
			await advance(1000);
		}
		const owner = ask({}, GUESSER, true);
		await advance(MAX_PACE_WAIT_MS + (guessers.length + 2) * CHECK_MS);
		expect(owner.result).toBe("match");
	});

	test("a closed socket's waiting checks never run", async () => {
		const { checks, ask, advance, started } = rig();
		const socket = {};
		const answers = Array.from({ length: 5 }, () => ask(socket, undefined));
		checks.drop(socket);
		await advance(5000);
		expect(started()).toBe(1);
		expect(answers.map((answer) => answer.result)).toEqual([
			"miss",
			"dropped",
			"dropped",
			"dropped",
			"dropped",
		]);
	});

	test("one socket may only have a few checks waiting", async () => {
		const { ask, advance } = rig();
		const socket = {};
		const answers = Array.from({ length: 7 }, () => ask(socket, undefined));
		await advance(0);
		expect(answers.map((answer) => answer.result)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"busy",
			"busy",
		]);
	});

	test("remembers a bounded number of addresses, and forgets a quiet one", async () => {
		const { checks, ask, advance } = rig();
		for (let i = 0; i < MAX_ADDRESSES + 50; i++) {
			ask({}, `2001:db8::${i.toString(16)}`);
			await advance(CHECK_MS);
		}
		expect(checks.addresses).toBe(MAX_ADDRESSES);
		for (let i = 0; i < 2 * FREE_MISSES; i++) {
			ask({}, GUESSER);
			await advance(PACE_MS);
		}
		await advance(FORGET_MISSES_MS);
		ask({}, GUESSER);
		await advance(CHECK_MS);
		const next = ask({}, GUESSER);
		await advance(CHECK_MS);
		expect(next.result).toBe("miss");
	});
});

describe("the visitor's address", () => {
	const headers = (value?: string) =>
		new Headers(value === undefined ? {} : { "x-ceralive-peer": value });
	test("the front door's word counts only from loopback", () => {
		expect(visitorAddress(headers(GUESSER), "127.0.0.1")).toBe(GUESSER);
		expect(visitorAddress(headers("::ffff:192.0.2.66"), "::1")).toBe(GUESSER);
		expect(visitorAddress(headers("FE80::1"), "::ffff:127.0.0.1")).toBe(
			"fe80::1",
		);
		expect(visitorAddress(headers(OWNER), GUESSER)).toBe(GUESSER);
	});
	test("a missing or unusable header leaves the TCP peer", () => {
		for (const value of [undefined, "", "owner", "192.0.2.66:80", "::1, ::2"])
			expect(visitorAddress(headers(value), "127.0.0.1")).toBe("127.0.0.1");
		expect(visitorAddress(headers(), undefined)).toBeUndefined();
	});
});

describe("over the real socket handler", () => {
	const handler = createWebSocketHandler();
	const opened: AppWebSocket[] = [];
	afterEach(() => {
		for (const ws of opened.splice(0)) removeClient(ws);
		setPasswordHash(undefined);
	});

	function page(peer?: string) {
		const answers: Record<string, unknown>[] = [];
		const ws = {
			data: { isAuthenticated: false, lastActive: 0, peer },
			remoteAddress: "127.0.0.1",
			send: (frame: string) => {
				const message = JSON.parse(frame);
				if ("id" in message) answers.push(message);
			},
			close: () => {},
		} as unknown as AppWebSocket;
		handler.open?.(ws);
		opened.push(ws);
		const login = (id: number, input: object) =>
			handler.message(
				ws,
				JSON.stringify({ id, path: ["auth", "login"], input }),
			) as Promise<void> | undefined;
		return { ws, answers, login };
	}

	test("a burst of guesses keeps neither the thread pool nor the owner", async () => {
		setPasswordHash("hash");
		let running = 0;
		let most = 0;
		const verify = spyOn(Bun.password, "verify").mockImplementation(
			async (password) => {
				running += 1;
				most = Math.max(most, running);
				await Bun.sleep(5);
				running -= 1;
				return password === "right-password";
			},
		);
		try {
			const guesser = page(GUESSER);
			const guesses = Array.from({ length: 90 }, (_, id) =>
				guesser.login(id, { password: `guess-${id}` }),
			);
			const owner = page(OWNER);
			await owner.login(1, { password: "right-password" });
			expect(owner.answers).toMatchObject([
				{ id: 1, result: { success: true } },
			]);
			await handler.close?.(guesser.ws, 1001, "");
			await Promise.all(guesses);
			expect(most).toBe(1);
			expect(verify.mock.calls.length).toBeLessThan(8);
			// Too many at once is no verdict: the page must not read "wrong password".
			expect(
				guesser.answers.filter((answer) => "error" in answer).length,
			).toBeGreaterThan(70);

			// A remembered sign-in does not wait for any check.
			const answer = owner.answers[0] as {
				result: { auth_token: string };
			};
			const token = answer.result.auth_token;
			const slow = page(GUESSER);
			const waiting = slow.login(1, { password: "guess" });
			const other = page(GUESSER);
			await other.login(2, { token });
			expect(slow.answers).toEqual([]);
			expect(other.answers).toMatchObject([
				{ id: 2, result: { success: true } },
			]);
			await waiting;
		} finally {
			verify.mockRestore();
		}
	});

	test("a check counts for the address the front door named", async () => {
		setPasswordHash("hash");
		const run = spyOn(passwordChecks, "run").mockResolvedValue("miss");
		const server = Bun.serve<ServerSocketData>({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (request, self) => upgradeTcpRequest(request, self),
			websocket: createServerWebSocketHandler(),
		});
		const guess = async (headers: Record<string, string>) => {
			const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers });
			await new Promise((resolve) => {
				ws.onopen = resolve;
			});
			const answered = new Promise((resolve) => {
				ws.onmessage = resolve;
			});
			ws.send(
				JSON.stringify({
					id: 1,
					path: ["auth", "login"],
					input: { password: "guess" },
				}),
			);
			await answered;
			ws.close();
			return run.mock.lastCall?.[1];
		};
		try {
			expect(await guess({ "X-Ceralive-Peer": GUESSER })).toBe(GUESSER);
			// A tunnel, the device's own screen, an older front door: no address.
			expect(await guess({ "X-Ceralive-Peer": "127.0.0.1" })).toBeUndefined();
			expect(await guess({})).toBeUndefined();
		} finally {
			run.mockRestore();
			await server.stop(true);
		}
	});
});
