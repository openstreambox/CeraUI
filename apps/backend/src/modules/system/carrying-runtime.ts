import { closeSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isSharedLanPort } from "../network/ethernet-role.ts";
import {
	getNetworkInterfaces,
	NETIF_ERR_HOTSPOT,
	NETIF_ERR_SHAREDLAN,
} from "../network/network-interfaces.ts";
import { setup } from "../setup.ts";
import { setCarryingOtaProtection } from "../streaming/ota-streaming-marker.ts";
import { notificationRemove, notificationSend } from "../ui/notifications.ts";
import { broadcastMsg } from "../ui/websocket-server.ts";
import { isConcurrentApIfname } from "../wifi/wifi-concurrent-interface.ts";
import { carryingTracker, getCarryingStatus } from "./carrying.ts";
import { isHeldOnlyByCarryingStartup } from "./stream-liveness-source.ts";

/** RX on client-facing ports excludes the box's own uplink traffic. It also
 * works before a streaming shaper root exists and with NM's sharing floor. */
export async function readClientUploadCounters(
	ifnames: readonly string[],
	read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<Record<string, number>> {
	const counters: Record<string, number> = {};
	for (const ifname of ifnames) {
		if (!/^[a-zA-Z0-9_.:-]+$/.test(ifname))
			throw new Error("Invalid client interface");
		const raw = (
			await read(`/sys/class/net/${ifname}/statistics/rx_bytes`)
		).trim();
		if (!/^\d+$/.test(raw)) throw new Error("Unreadable client counter");
		const bytes = Number(raw);
		if (!Number.isSafeInteger(bytes) || bytes < 0)
			throw new Error("Unreadable client counter");
		counters[ifname] = bytes;
	}
	return counters;
}

/**
 * The startup hold after this backend restarted within a boot: nothing was
 * seen yet, the box only waits out the evidence the previous process lost.
 * The same line answers a Software Updates check the hold refuses.
 */
export const CARRYING_RESTART_HOLD = {
	key: "notifications.clientCarryingRestartHold",
	msg: "CeraUI just restarted; updates, restarts and power-off resume in about 2 minutes.",
} as const;

let published: string | undefined;
let markerProtected: boolean | undefined;
function publishCarrying(): void {
	const carrying = getCarryingStatus();
	const { state, startup } = carrying;
	// The restart line only while the hold is all there is: unreadable
	// counters, traffic still qualifying, or the box's own stream live or
	// unconfirmed keep the generic line.
	const restartHold = isHeldOnlyByCarryingStartup();
	const protect = state !== "idle";
	if (markerProtected !== protect && setCarryingOtaProtection(protect))
		markerProtected = protect;
	const signature = `${state}:${startup}:${restartHold}`;
	if (signature === published) return;
	published = signature;
	broadcastMsg("status", { carrying });
	if (state === "idle") {
		notificationRemove("client-carrying");
		return;
	}
	// A phone-only box can power off during the startup check and restart after
	// it, both after a confirmation, so its notice doesn't say that they wait.
	const phoneOnly = setup.engine === "none";
	const key = phoneOnly
		? startup
			? "live.phone.carryingChecking"
			: "live.phone.carryingNotice"
		: state === "streaming"
			? "notifications.clientCarrying"
			: restartHold
				? CARRYING_RESTART_HOLD.key
				: "notifications.clientCarryingUnknown";
	const message = phoneOnly
		? startup
			? "The box is checking whether a device is sending through it. Updates and restarts wait; you can power off after confirming the interruption."
			: "A device may be sending through the box. Updates, power-off and idle link changes wait; you can restart after confirming the interruption."
		: state === "streaming"
			? "Client traffic through the box is active. Updates, restarts, power-off and idle link changes will wait."
			: restartHold
				? CARRYING_RESTART_HOLD.msg
				: "The box is checking client activity. Updates, restarts, power-off and idle link changes will wait.";
	// `notificationSend` says whether anything went out; a persistent notice
	// changed within a second of its last send is stored but not sent.
	const delivered = notificationSend(
		undefined,
		"client-carrying",
		"info",
		message,
		0,
		true,
		false,
		true,
		key,
	);
	// Held back by the once-a-second limit: connected clients still show the
	// previous line (the restart line's "about 2 minutes", say). Forget the
	// signature so the next tick sends it again.
	if (delivered !== true) published = undefined;
}
let enabled = false;
let sampling = false;
export async function tickCarrying(): Promise<void> {
	if (!enabled || sampling) return;
	sampling = true;
	try {
		const ifnames = Object.entries(getNetworkInterfaces())
			.filter(
				([name, entry]) =>
					entry &&
					(isSharedLanPort(name) ||
						isConcurrentApIfname(name) ||
						(entry.error & (NETIF_ERR_HOTSPOT | NETIF_ERR_SHAREDLAN)) !== 0),
			)
			.map(([name]) => name);
		carryingTracker.upload(
			performance.now(),
			await readClientUploadCounters(ifnames),
		);
	} catch {
		carryingTracker.upload(performance.now(), null);
	} finally {
		publishCarrying();
		sampling = false;
	}
}

/** /run starts empty on every boot, and the service keeps /run/ceralive across
 * its own restarts (RuntimeDirectoryPreserve=yes), so this file tells a restart
 * from the first start of a boot. */
export function carryingBootClaimPath(): string {
	return (
		process.env.CERALIVE_CARRYING_BOOT_CLAIM ??
		"/run/ceralive/carrying-boot-claim"
	);
}

/** Only creating the claim proves a first start; an existing or unwritable
 * claim counts as a restart, which keeps the startup hold. */
export function claimFirstStartThisBoot(
	path: string = carryingBootClaimPath(),
): boolean {
	try {
		closeSync(openSync(path, "wx", 0o600));
		return true;
	} catch {
		return false;
	}
}

/**
 * The startup hold stands in for client evidence an earlier backend process
 * held and lost with its memory. The first start after a boot has no such
 * predecessor: anything carried before the reboot was already cut, and new
 * client traffic is measured by the sampler from its first interval. Holding
 * there only refused restarts, power-off and SSH for two minutes after every
 * boot.
 */
export function initCarrying(
	firstStartThisBoot: boolean = claimFirstStartThisBoot(),
): void {
	enabled = true;
	carryingTracker.bind(publishCarrying);
	if (!firstStartThisBoot) carryingTracker.start(performance.now());
	carryingTracker.upload(performance.now(), null);
	publishCarrying();
}
