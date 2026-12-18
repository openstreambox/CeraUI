import fs from "node:fs";
import { shouldUseMocks } from "../../mocks/mock-service";
import { getIsStreaming } from "../streaming/streaming";
import { carryingTracker, getCarryingLiveness } from "../system/carrying";
import { clearBootDegraded, markBootDegraded } from "../system/readiness";
import { isStreamConfirmedIdle } from "../system/stream-liveness-source";
import { lendingSwitchedOn, ModemLending, restoreRelay } from "./lending";
import { createMockLendingDeps } from "./lending-mock";
import {
	hasEncoder,
	lendingInstalled,
	lendingService,
	stopLending,
	switchLendingOff,
} from "./lending-service";
import { MoblinkOwner } from "./owner";
import { createRelayRunner } from "./relay-runner";

/**
 * The lending service passes on modems only. A device without an encoder is
 * there to pass on every link, so it keeps the relay this backend runs.
 */
const lendingOwnsRelay = () =>
	!shouldUseMocks() && hasEncoder() && lendingInstalled();

const hiddenLending = () =>
	!shouldUseMocks() && !hasEncoder() && lendingInstalled();
let hiddenLendingEnded = false;

/** The service lends, or may still lend, although no page here shows it. */
const strayLending = () =>
	hiddenLending() && (!hiddenLendingEnded || lendingSwitchedOn());

/**
 * Provisioning asserts this backend is the sole relay supervisor. Where the
 * lending service lends, this never starts a relay: the stream would get the
 * same modems twice.
 */
function available() {
	if (shouldUseMocks() || lendingOwnsRelay() || strayLending()) return false;
	try {
		for (const file of [
			"/etc/ceralive/moblink-managed",
			"/usr/local/bin/moblink-relay-service",
		]) {
			const s = fs.lstatSync(file);
			if (
				!s.isFile() ||
				s.isSymbolicLink() ||
				s.uid !== 0 ||
				(s.mode & 0o022) !== 0
			)
				return false;
		}
		fs.accessSync("/usr/local/bin/moblink-relay-service", fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}
const health = (bad: boolean) =>
	bad ? markBootDegraded("moblink") : clearBootDegraded("moblink");
const idle = () => getCarryingLiveness() === "idle" && isStreamConfirmedIdle();
const relay = createRelayRunner(
	(args, options) => Bun.spawn(args, options),
	health,
);
export const moblinkOwner = new MoblinkOwner({
	directory: "/data/moblink",
	available,
	running: relay.running,
	idle,
	health,
	start: relay.start,
	stop: relay.stop,
});
export const stopMoblinkRelay = () => relay.stop().catch(() => undefined);

function createLending(): ModemLending {
	if (shouldUseMocks() && process.env.CERAUI_MOCK_MODEM_LENDING === "1")
		return new ModemLending({
			...createMockLendingDeps(getIsStreaming),
			installed: hasEncoder,
			health,
		});
	return new ModemLending({
		...lendingService,
		installed: lendingOwnsRelay,
		old: {
			handOver: (keep) => moblinkOwner.handOver(keep),
			stop: () => relay.stop(),
		},
		health,
		now: Date.now,
	});
}

let lending: ModemLending | undefined;
/** Created on first use: whether mocks are on is only known after boot. */
export const modemLending = (): ModemLending => {
	lending ??= createLending();
	return lending;
};

/**
 * A stream that runs through this box's modems is as much in use as one of its
 * own: updates, restarts and power-off wait for it. Asked on the heartbeat,
 * since the service only writes down what it does.
 */
export const noteLendingUse = (): void =>
	carryingTracker.session(
		"modem-lending",
		modemLending().carrying(),
		performance.now(),
	);

export const restoreMoblink = (): Promise<void> =>
	restoreRelay({
		lending: modemLending(),
		owner: moblinkOwner,
		hidden: {
			present: hiddenLending,
			switchedOn: lendingSwitchedOn,
			switchOff: switchLendingOff,
			stop: async () => {
				await stopLending();
				hiddenLendingEnded = true;
			},
		},
		health,
	});
