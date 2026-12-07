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
import { seedStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import {
	AUTOSTART_FAILED_NOTICE,
	clearAutostartFailureNotice,
} from "../modules/streaming/streamloop/autostart-failed-notice.ts";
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

type Frame = Record<string, unknown> & { id?: string };
type NotificationFrame = {
	show?: Array<{ name: string; revision?: number }>;
	remove?: unknown[];
	replay?: boolean;
};

const PASSWORD = "autostart-notice-fixture";
let server: Server<SocketData>;
let savedHash: string | undefined;
let savedSshUser: string | undefined;
const open = new Set<WebSocket>();

/** A signed-out page on the real server, recording every frame in order. */
async function connect() {
	const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
	open.add(client);
	const frames: Frame[] = [];
	const waiting: Array<{ id: string; resolve: () => void }> = [];
	client.addEventListener("message", ({ data }) => {
		const frame: Frame = JSON.parse(String(data));
		frames.push(frame);
		for (const entry of waiting) if (entry.id === frame.id) entry.resolve();
	});
	const opened = Promise.withResolvers<void>();
	client.addEventListener("open", () => opened.resolve(), { once: true });
	await opened.promise;
	function call(id: string, path: string[], input?: unknown): Promise<void> {
		const reply = Promise.withResolvers<void>();
		waiting.push({ id, resolve: reply.resolve });
		client.send(JSON.stringify({ id, path, input }));
		return reply.promise;
	}
	return {
		frames,
		call,
		/** Ends when the server answers a later request: every push is in. */
		drain: () => call("drain", ["no", "such", "procedure"]),
	};
}

/** Signs in and returns the notification frames, in the order they came. */
async function signIn(
	credentials: Record<string, unknown> = {
		password: PASSWORD,
		persistent_token: false,
	},
): Promise<NotificationFrame[]> {
	const page = await connect();
	await page.call("login", ["auth", "login"], credentials);
	await page.drain();
	expect(page.frames[0]).toMatchObject({
		id: "login",
		result: { success: true },
	});
	return page.frames
		.filter((frame) => "notification" in frame)
		.map((frame) => frame.notification as NotificationFrame);
}

/** What the frames say about the Start at boot notice, in order. */
const aboutTheNotice = (frames: NotificationFrame[]) =>
	frames.flatMap((frame) => [
		...(frame.show ?? [])
			.filter(({ name }) => name === AUTOSTART_FAILED_NOTICE)
			.map(() => (frame.replay === true ? "replayed" : "shown")),
		...(frame.remove ?? []).flatMap((entry) =>
			entry === AUTOSTART_FAILED_NOTICE
				? ["removed for a page before typed removals"]
				: typeof entry === "object" &&
						entry !== null &&
						(entry as { id?: unknown }).id === AUTOSTART_FAILED_NOTICE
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
	savedHash = getPasswordHash();
	// The status snapshot reads the SSH state, which rejects on a malformed
	// setup.ssh_user a sibling test file may have left in the shared setup object.
	savedSshUser = setup.ssh_user;
	setup.ssh_user = undefined;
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
});

beforeEach(() => {
	setPasswordHash(
		Bun.password.hashSync(PASSWORD, { algorithm: "bcrypt", cost: 4 }),
	);
	if (notificationExists(AUTOSTART_FAILED_NOTICE))
		notificationRemove(AUTOSTART_FAILED_NOTICE);
});

afterEach(() => {
	for (const client of open) client.close();
	open.clear();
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

	test("a page that was away while a stream took the notice is told to drop it too", async () => {
		raise();
		clearAutostartFailureNotice();

		const frames = await signIn();

		expect(aboutTheNotice(frames)).toEqual([
			"removed",
			"removed for a page before typed removals",
		]);
	});
});
