import { closeSync, lstatSync, openSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isSharedLanPort } from "../network/ethernet-role.ts";
import {
	getNetworkInterfaces,
	NETIF_ERR_HOTSPOT,
	NETIF_ERR_SHAREDLAN,
} from "../network/network-interfaces.ts";
import { setup } from "../setup.ts";
import {
	otaMarkerFoundAtStart,
	setCarryingOtaProtection,
} from "../streaming/ota-streaming-marker.ts";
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
/** Whether this process's idle proof is on disk; undefined after a write or
 * removal failed, so the next publication tries again. */
let idleProofWritten: boolean | undefined;
function updateIdleProof(proven: boolean): void {
	if (idleProofWritten === proven) return;
	const path = carryingIdleProofPath();
	try {
		if (proven) writeFileSync(path, "", { mode: 0o600 });
		else rmSync(path, { force: true });
		idleProofWritten = proven;
	} catch (error) {
		idleProofWritten = undefined;
		console.warn(`carrying: cannot update ${path}: ${error}`);
	}
}
function publishCarrying(): void {
	const carrying = getCarryingStatus();
	const { state, startup } = carrying;
	// The restart line only while the hold is all there is: unreadable
	// counters, traffic still qualifying, or the box's own stream live or
	// unconfirmed keep the generic line.
	const restartHold = isHeldOnlyByCarryingStartup();
	const protect = state !== "idle";
	// The proof goes before the marker rises and appears only after it is
	// gone, so no crash in between leaves the proof without the marker (a
	// restart discards a marker write that was not renamed into place).
	if (protect) updateIdleProof(false);
	if (markerProtected !== protect && setCarryingOtaProtection(protect))
		markerProtected = protect;
	updateIdleProof(
		state === "idle" &&
			markerProtected === false &&
			carryingTracker.measuredRate(),
	);
	const signature = `${state}:${startup}:${restartHold}`;
	if (signature === published) return;
	published = signature;
	broadcastMsg("status", { carrying });
	if (state === "idle") {
		notificationRemove("client-carrying");
		return;
	}
	const key =
		state === "streaming"
			? "notifications.clientCarrying"
			: setup.engine === "none" && startup
				? "live.phone.carryingChecking"
				: restartHold
					? CARRYING_RESTART_HOLD.key
					: "notifications.clientCarryingUnknown";
	const message =
		state === "streaming"
			? "Client traffic through the box is active. Updates, restarts, power-off and idle link changes will wait."
			: setup.engine === "none" && startup
				? "The box is checking whether a device is sending through it. Updates and restarts wait; you can power off after confirming the interruption."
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

/** A backend that measured its clients idle and dropped its carrying line
 * says so here for the next process in this boot. /run starts empty on every
 * boot, so an upgrade from a backend that never wrote it finds none. */
export function carryingIdleProofPath(): string {
	return (
		process.env.CERALIVE_CARRYING_IDLE_PROOF ?? "/run/ceralive/carrying-idle"
	);
}

/** Consumes the previous process's idle proof. Only a regular file that
 * could be removed counts: a proof left standing would speak for this
 * process before it measured anything. */
export function takePredecessorIdleProof(
	path: string = carryingIdleProofPath(),
): boolean {
	let found = false;
	try {
		found = lstatSync(path).isFile();
	} catch {
		// Absent, or unreadable: no proof.
	}
	try {
		rmSync(path, { force: true });
		idleProofWritten = false;
		return found;
	} catch (error) {
		idleProofWritten = undefined;
		console.warn(`carrying: cannot remove ${path}: ${error}`);
		return false;
	}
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
 *
 * A restart whose predecessor proved itself idle has nothing to stand in for
 * either: that process measured a client rate, found it idle and dropped its
 * carrying line before it wrote its idle proof, and it removes the proof
 * before anything else whenever it stops being idle. With the proof and no
 * OTA marker (no stream behind the file either), holding only kept the
 * marker for two minutes after every restart of an idle box, and a shutdown
 * in that window deferred slot activation to the next boot. Anything less
 * keeps the hold: no proof (an upgrade from a backend that never wrote one,
 * a crash before the first measured idle), or a marker present or
 * unreadable. The proof is taken on every start, so it never outlives the
 * process that wrote it.
 */
export function initCarrying(
	firstStartThisBoot: boolean = claimFirstStartThisBoot(),
	predecessorProvedIdle: boolean = takePredecessorIdleProof() &&
		otaMarkerFoundAtStart() === "idle",
): void {
	enabled = true;
	carryingTracker.bind(publishCarrying);
	if (!firstStartThisBoot && !predecessorProvedIdle)
		carryingTracker.start(performance.now());
	carryingTracker.upload(performance.now(), null);
	publishCarrying();
}
