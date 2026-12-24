/**
 * A page that stays open while the box restarts still shows what the earlier
 * process said about the power request; the one that waits has no close button.
 * This process never held that notice, so it never takes it away: the page is
 * told at sign-in.
 *
 * Driven over a real Bun WebSocket server and the real login procedure.
 */
import { afterEach, expect, test } from "bun:test";

import { setup } from "../modules/setup.ts";
import {
	publishPowerAdmissionStatus,
	resetPowerAdmissionStatusForTest,
} from "../modules/system/power-admission.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { initSocketData } from "../rpc/context.ts";
import { getPasswordHash, setPasswordHash } from "../rpc/state/password.ts";
import type { SocketData } from "../rpc/types.ts";

const PASSWORD = "power-notice-fixture";
const NOTICE = "power-admission";

type NotificationFrame = {
	show?: Array<{ name: string }>;
	remove?: unknown[];
};

/** Signs in and returns the notification frames, in the order they came. */
async function signIn(): Promise<NotificationFrame[]> {
	const savedHash = getPasswordHash();
	// buildInitialStatus() fires getSshStatus(), which rejects on a malformed
	// setup.ssh_user a sibling test file may have left in the shared setup object.
	const savedSshUser = setup.ssh_user;
	setup.ssh_user = undefined;
	setPasswordHash(
		Bun.password.hashSync(PASSWORD, { algorithm: "bcrypt", cost: 4 }),
	);
	const server = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) =>
			self.upgrade(request, { data: initSocketData() })
				? undefined
				: new Response("no upgrade", { status: 400 }),
		websocket: createWebSocketHandler(),
	});
	const page = new WebSocket(`ws://127.0.0.1:${server.port}`);
	try {
		const frames: Array<Record<string, unknown>> = [];
		const drained = Promise.withResolvers<void>();
		page.addEventListener("message", ({ data }) => {
			const frame = JSON.parse(String(data));
			frames.push(frame);
			if (frame.id === "drain") drained.resolve();
		});
		await new Promise((resolve) =>
			page.addEventListener("open", resolve, { once: true }),
		);
		const login = { password: PASSWORD, persistent_token: false };
		page.send(
			JSON.stringify({ id: "login", path: ["auth", "login"], input: login }),
		);
		while (!frames.some(({ id }) => id === "login")) await Bun.sleep(5);
		// Answered after every frame the sign-in sent.
		page.send(JSON.stringify({ id: "drain", path: ["no", "such", "call"] }));
		await drained.promise;

		expect(frames[0]).toMatchObject({ id: "login", result: { success: true } });
		return frames
			.filter((frame) => "notification" in frame)
			.map((frame) => frame.notification as NotificationFrame);
	} finally {
		page.close();
		await server.stop(true);
		setPasswordHash(savedHash);
		setup.ssh_user = savedSshUser;
	}
}

/** What the frames say about the power notice, in order. */
const aboutTheNotice = (frames: NotificationFrame[]) =>
	frames.flatMap(({ show = [], remove = [] }) => [
		...show.filter(({ name }) => name === NOTICE).map(() => "shown"),
		...remove.flatMap((entry) =>
			entry === NOTICE
				? ["removed by name"]
				: (entry as { id?: unknown } | null)?.id === NOTICE
					? ["removed"]
					: [],
		),
	]);

afterEach(() => {
	resetPowerAdmissionStatusForTest();
	if (notificationExists(NOTICE)) notificationRemove(NOTICE);
});

test("after a restart, a page that stayed open is told to drop the power notice", async () => {
	expect(aboutTheNotice(await signIn())).toEqual([
		"removed",
		"removed by name",
	]);
});

test("a power request that is still waiting is shown and not taken away", async () => {
	publishPowerAdmissionStatus(() => "waiting");

	expect(aboutTheNotice(await signIn())).toEqual(["shown"]);
});
