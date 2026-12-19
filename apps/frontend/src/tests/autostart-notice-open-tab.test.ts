/**
 * A tab that stayed open while the backend restarted holds the Start at boot
 * notice of the earlier process. The replay at sign-in only adds, so the
 * device follows it with a removal unless it holds the notice itself. These
 * cases feed the page the frames a sign-in sends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers: { message?: (t: string, d: unknown, s?: number) => void } = {};

vi.mock("$lib/rpc/client", () => ({
	rpc: {},
	rpcClient: {
		onMessage: (fn: (t: string, d: unknown, s?: number) => void) => {
			handlers.message = fn;
		},
		onConnectionChange: () => undefined,
		connect: () => undefined,
		getSocket: () => undefined,
		sendLegacy: () => undefined,
	},
}));

import { initSubscriptions, resetState } from "$lib/rpc/subscriptions.svelte";
import {
	clearNotifications,
	getPersistent,
} from "$lib/stores/notifications.svelte";

const NAME = "stream_autostart_failed";
const earlierBoot = {
	name: NAME,
	type: "error",
	msg: "Automatic stream start failed.",
	key: "notifications.streamAutostartBusyFailed",
	is_dismissable: true,
	is_persistent: true,
	duration: 0,
	revision: 41,
	publisher: "earlier-process",
};
const other = {
	...earlierBoot,
	name: "hdmi_error",
	msg: "HDMI input lost.",
	key: undefined,
};
/** What the page shows, by name: the order is the store's own. */
const shown = () =>
	getPersistent()
		.map((n) => [n.name, n.publisher])
		.sort(([a], [b]) => String(a).localeCompare(String(b)));
const send = (frame: unknown) => handlers.message?.("notification", frame);

/** What a process that holds no Start at boot notice sends at sign-in. */
function signInWithoutTheNotice(show: unknown[] = []) {
	send({ replay: true, show });
	// Its revisions began again, so this one is far below the notice's.
	send({ remove: [{ id: NAME, revision: 3 }] });
	send({ remove: [NAME] });
}

describe("a tab that stayed open across a backend restart", () => {
	beforeEach(() => {
		resetState();
		clearNotifications();
		initSubscriptions();
		send({ show: [earlierBoot, other] });
		expect(shown()).toEqual([
			["hdmi_error", "earlier-process"],
			[NAME, "earlier-process"],
		]);
	});

	it("keeps the earlier boot's notice on the replay alone", () => {
		send({ replay: true, show: [] });

		expect(shown().map(([name]) => name)).toContain(NAME);
	});

	it("drops it at sign-in when the new process holds none, and nothing else", () => {
		signInWithoutTheNotice();

		expect(shown()).toEqual([["hdmi_error", "earlier-process"]]);
	});

	it("shows this boot's failure when the new process raises one afterwards", () => {
		signInWithoutTheNotice();
		send({
			show: [{ ...earlierBoot, revision: 4, publisher: "this-process" }],
		});

		expect(shown()).toContainEqual([NAME, "this-process"]);
	});

	it("shows this boot's failure in place of the earlier one when the new process holds it", () => {
		// The device then sends the replay and no removal.
		send({
			replay: true,
			show: [{ ...earlierBoot, revision: 2, publisher: "this-process" }],
		});

		expect(shown()).toContainEqual([NAME, "this-process"]);
		expect(shown()).not.toContainEqual([NAME, "earlier-process"]);
	});
});
