import { expect, spyOn, test } from "bun:test";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import * as sockets from "../modules/streaming/sender-sockets.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	followNetworkChanges,
	stopFollowingNetworkChanges,
} from "../modules/streaming/streamloop/session.ts";

// Restoration follows the networks without Start's sender adoption check: the
// check's automatic restart would relaunch from the saved settings, not from
// the snapshot the stream was restored with. It checks only a list that
// leaves a link out for a roaming move, and only reports that list's
// adoption (`roaming-move-mark-session.test.ts`).
test("only Start checks that the sender adopts each published link list", async () => {
	let observer: ((delivered: Promise<boolean>) => void) | undefined;
	const observe = spyOn(srtla, "observeSenderReload").mockImplementation(
		(next) => {
			observer = next;
			return () => undefined;
		},
	);
	const published = spyOn(srtla, "getLastPublishedBond").mockImplementation(
		() =>
			({
				entries: [{ ip: "192.0.2.1", iface: "wwan0" }],
				publication: {
					ok: true,
					generation: 3,
					changed: true,
					sidecarPath: "/run/test/map.json",
				} as BindMapPublication,
			}) as unknown as srtla.PublishedBond,
	);
	const read = spyOn(sockets, "senderSocketSources").mockResolvedValue([]);
	try {
		followNetworkChanges("203.0.113.7", 41);
		observer?.(Promise.resolve(true));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(read).not.toHaveBeenCalled();
		stopFollowingNetworkChanges(41);

		followNetworkChanges("203.0.113.7", 42, { checkAdoption: true });
		expect(observe).toHaveBeenCalledTimes(2);
		stopFollowingNetworkChanges(42);
	} finally {
		observe.mockRestore();
		published.mockRestore();
		read.mockRestore();
	}
});
