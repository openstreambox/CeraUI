import fs from "node:fs";
import { shouldUseMocks } from "../../mocks/mock-service";
import { getCarryingLiveness } from "../system/carrying";
import { clearBootDegraded, markBootDegraded } from "../system/readiness";
import {
	getStreamLiveness,
	isStreamConfirmedIdle,
} from "../system/stream-liveness-source";
import { ModemLending } from "./lending";
import { createMockLendingDeps } from "./lending-mock";
import {
	hasEncoder,
	lendingInstalled,
	lendingService,
} from "./lending-service";
import { MoblinkOwner } from "./owner";
import { createRelayRunner } from "./relay-runner";

const lendingOwnsRelay = () => !shouldUseMocks() && lendingInstalled();

/**
 * Provisioning asserts this backend is the sole relay supervisor. With the
 * lending service installed that one lends, and this never starts a relay.
 */
function available() {
	if (shouldUseMocks() || lendingInstalled()) return false;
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
const later = (work: () => void) => void setTimeout(work, 15_000).unref();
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
			...createMockLendingDeps(() => getStreamLiveness() === "streaming"),
			encoder: hasEncoder,
			idle,
			later,
			health,
		});
	return new ModemLending({
		...lendingService,
		installed: lendingOwnsRelay,
		encoder: hasEncoder,
		idle,
		later,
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

/** One owner: the lending service where it is installed, else this backend. */
export async function restoreMoblink(): Promise<void> {
	if (modemLending().installed()) await modemLending().adopt();
	else await moblinkOwner.restore();
}
