/**
 * A page that stayed open while the backend restarted still shows the Start
 * at boot notice the earlier process raised. The replay at sign-in only adds,
 * and this process withdraws only a notice it holds, so the page is told at
 * sign-in to drop the notice unless this process holds it.
 *
 * Driven over a real Bun WebSocket server and the real login procedure.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import type { Server } from "bun";

import { setup } from "../modules/setup.ts";
import {
	evaluateIndicator,
	noticeNetworkCameraAway,
} from "../modules/streaming/lifecycle-indicators.ts";
import { seedStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import {
	AUTOSTART_FAILED_NOTICE,
	clearAutostartFailureNotice,
} from "../modules/streaming/streamloop/autostart-failed-notice.ts";
import {
	resetMockSshState,
	setSshStatusDepsForTest,
} from "../modules/system/ssh.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { initSocketData } from "../rpc/context.ts";
import { issueKioskSessionToken } from "../rpc/procedures/auth.procedure.ts";
import { getPasswordHash, setPasswordHash } from "../rpc/state/password.ts";
import type { SocketData } from "../rpc/types.ts";
import { authTokenDirectory } from "./helpers/auth-token-directory.ts";

type Frame = Record<string, unknown> & { id?: string };
type NotificationFrame = {
	show?: Array<{ name: string; revision?: number }>;
	remove?: unknown[];
	replay?: boolean;
};

const PASSWORD = "autostart-notice-fixture";
const SSH_USER = "fixture";
let server: Server<SocketData>;
let savedHash: string | undefined;
let savedSshUser: string | undefined;
let tokenStore: Disposable;
type Page = Awaited<ReturnType<typeof connect>>;
const pages = new Set<Page>();

/** A signed-out page on the real server, recording every frame in order. */
async function connect() {
	const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
	const frames: Frame[] = [];
	const waiting: Array<{ id: string; resolve: () => void }> = [];
	client.addEventListener("message", ({ data }) => {
		const frame: Frame = JSON.parse(String(data));
		frames.push(frame);
		for (const entry of waiting) if (entry.id === frame.id) entry.resolve();
	});
	const closed = Promise.withResolvers<void>();
	client.addEventListener(
		"close",
		() => {
			// No answer comes on a closed socket: nobody waits for one.
			for (const entry of waiting) entry.resolve();
			closed.resolve();
		},
		{ once: true },
	);
	const opened = Promise.withResolvers<void>();
	client.addEventListener("open", () => opened.resolve(), { once: true });
	await opened.promise;
	function call(id: string, path: string[], input?: unknown): Promise<void> {
		if (client.readyState !== WebSocket.OPEN) return Promise.resolve();
		const reply = Promise.withResolvers<void>();
		waiting.push({ id, resolve: reply.resolve });
		client.send(JSON.stringify({ id, path, input }));
		return reply.promise;
	}
	const page = {
		frames,
		call,
		/** Ends when the server answers a later request: every push is in. */
		drain: () => call("drain", ["no", "such", "procedure"]),
		/** The tab goes away; its sign-in stays valid. Ends when the server has let go. */
		leave: () => {
			client.close();
			return closed.promise;
		},
	};
	pages.add(page);
	return page;
}

/** Signs in and returns the page with its notification frames, in the order they came. */
async function signInPage(
	credentials: Record<string, unknown> = {
		password: PASSWORD,
		persistent_token: false,
	},
) {
	const page = await connect();
	await page.call("login", ["auth", "login"], credentials);
	await page.drain();
	expect(page.frames[0]).toMatchObject({
		id: "login",
		result: { success: true },
	});
	return {
		notifications: page.frames
			.filter((frame) => "notification" in frame)
			.map((frame) => frame.notification as NotificationFrame),
		leave: page.leave,
	};
}

/** Signs in and returns the notification frames, in the order they came. */
const signIn = async (credentials?: Record<string, unknown>) =>
	(await signInPage(credentials)).notifications;

/** What the frames say about the Start at boot notice, in order. */
const aboutTheNotice = (
	frames: NotificationFrame[],
	name = AUTOSTART_FAILED_NOTICE,
) =>
	frames.flatMap((frame) => [
		...(frame.show ?? [])
			.filter((shown) => shown.name === name)
			.map(() => (frame.replay === true ? "replayed" : "shown")),
		...(frame.remove ?? []).flatMap((entry) =>
			entry === name
				? ["removed for a page before typed removals"]
				: typeof entry === "object" &&
						entry !== null &&
						(entry as { id?: unknown }).id === name
					? ["removed"]
					: [],
		),
	]);

/** The Start at boot of this process ended without a stream. */
const raise = () =>
	notificationBroadcast(
		AUTOSTART_FAILED_NOTICE,
		"error",
		"Automatic stream start failed.",
		0,
		true,
		true,
		true,
		"notifications.streamAutostartFailed",
	);

beforeAll(() => {
	// A sign-out writes the remembered sign-ins: not into the checkout.
	tokenStore = authTokenDirectory();
	savedHash = getPasswordHash();
	// The status snapshot reads the SSH state. It rejects on a malformed
	// setup.ssh_user a sibling test file may have left in the shared setup
	// object, and by default it asks this host's systemctl and /etc/shadow.
	savedSshUser = setup.ssh_user;
	setup.ssh_user = SSH_USER;
	setSshStatusDepsForTest({
		systemctlIsActive: async () => ({ stdout: "inactive\n", stderr: "" }),
		systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
		readShadow: () => `${SSH_USER}:!:19000:0:99999:7:::\n`,
	});
	server = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) =>
			self.upgrade(request, { data: initSocketData() })
				? undefined
				: new Response("no upgrade", { status: 400 }),
		websocket: createWebSocketHandler(),
	});
});

afterAll(async () => {
	await server.stop(true);
	setPasswordHash(savedHash);
	setup.ssh_user = savedSshUser;
	setSshStatusDepsForTest({});
	// The status read with them is cached: a later file reads its own.
	resetMockSshState();
	tokenStore[Symbol.dispose]();
});

beforeEach(() => {
	setPasswordHash(
		Bun.password.hashSync(PASSWORD, { algorithm: "bcrypt", cost: 4 }),
	);
	if (notificationExists(AUTOSTART_FAILED_NOTICE))
		notificationRemove(AUTOSTART_FAILED_NOTICE);
});

afterEach(async () => {
	// Signing out revokes the page's sign-in, so none outlives its case in this
	// process. A page that shares one is closed by the first sign-out.
	for (const page of pages) {
		await page.call("logout", ["auth", "logout"]);
		await page.leave();
	}
	pages.clear();
	updateStatus(false);
	seedStreamLifecycleState("idle");
	if (notificationExists(AUTOSTART_FAILED_NOTICE))
		notificationRemove(AUTOSTART_FAILED_NOTICE);
});

describe("the Start at boot notice at sign-in", () => {
	test("a process that never raised it tells the page to drop it while its own Start at boot streams", async () => {
		updateStatus(true);
		seedStreamLifecycleState("streaming");

		const frames = await signIn();

		expect(aboutTheNotice(frames)).toEqual([
			"removed",
			"removed for a page before typed removals",
		]);
	});

	test("and while its Start at boot has not run yet", async () => {
		const frames = await signIn();

		expect(aboutTheNotice(frames)).toEqual([
			"removed",
			"removed for a page before typed removals",
		]);
	});

	test("the removal follows the replay, typed first, each form in a frame of its own", async () => {
		const frames = await signIn();

		const replay = frames.findIndex((frame) => frame.replay === true);
		expect(replay).toBeGreaterThanOrEqual(0);
		const typed = frames[replay + 1];
		expect(typed).toEqual({
			remove: [{ id: AUTOSTART_FAILED_NOTICE, revision: expect.any(Number) }],
		});
		// A page before typed removals reads names only, and skips a frame it
		// cannot read: its frame carries nothing else.
		expect(frames[replay + 2]).toEqual({ remove: [AUTOSTART_FAILED_NOTICE] });
	});

	test("a process that holds the notice replays it and removes nothing", async () => {
		raise();

		const frames = await signIn();

		expect(aboutTheNotice(frames)).toEqual(["replayed"]);
	});

	test("a sign-in by token is told the same", async () => {
		const credentials = {
			token: issueKioskSessionToken(),
			persistent_token: true,
		};
		expect(aboutTheNotice(await signIn(credentials))).toEqual([
			"removed",
			"removed for a page before typed removals",
		]);

		raise();
		expect(aboutTheNotice(await signIn(credentials))).toEqual(["replayed"]);
	});

	test("a page that was away while a stream took the notice is told to drop it when it comes back", async () => {
		const credentials = {
			token: issueKioskSessionToken(),
			persistent_token: true,
		};
		raise();
		const before = await signInPage(credentials);
		expect(aboutTheNotice(before.notifications)).toEqual(["replayed"]);

		await before.leave();
		clearAutostartFailureNotice();

		// The same sign-in again, on a new socket.
		expect(aboutTheNotice(await signIn(credentials))).toEqual([
			"removed",
			"removed for a page before typed removals",
		]);
	});
});

describe("what stream notices of an earlier process a sign-in takes back", () => {
	const raised: readonly (readonly [string, (up: boolean) => void])[] = [
		["network-camera-away", noticeNetworkCameraAway],
		...(
			[
				"active-source-lost",
				"active-audio-lost",
				"all-links-down",
				"engine-crashed",
			] as const
		).map(
			(name) =>
				[name, (up: boolean) => void evaluateIndicator(name, up, up)] as const,
		),
	];

	test.each(raised)(
		"%s: a process that does not hold it tells the page to drop it",
		async (name) => {
			expect(aboutTheNotice(await signIn(), name)).toEqual(["removed"]);
		},
	);

	test.each(raised)(
		"%s: a process that holds it replays it and removes nothing",
		async (name, set) => {
			set(true);
			try {
				expect(aboutTheNotice(await signIn(), name)).toEqual(["replayed"]);
			} finally {
				set(false);
			}
		},
	);
});
