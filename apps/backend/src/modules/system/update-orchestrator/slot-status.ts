import { z } from "zod";
import { spawnWithTimeout } from "../../../helpers/spawn-policy.ts";
import { OS_UPDATE_STATE_DIR } from "./os-manifest.ts";
import { SYNC_RECEIPT_FILE, syncReceiptSchema } from "./slot-sync-state.ts";
import {
	readStoredStateFile,
	readStoredStateJson,
	STORED_STATE_LIMITS,
} from "./stored-state-file.ts";
import { parseAuthorityJson } from "./strict-authority-json.ts";

const slotContentSchema = {
	bundle: z.object({ version: z.string().nullish() }).nullish(),
	installed: z
		.object({ timestamp: z.string().nullish(), count: z.unknown().optional() })
		.nullish(),
	activated: z.object({ timestamp: z.string().nullish() }).nullish(),
};
// RAUC 1.15 reports a non-bootable slot (certs.0) with null bootname and
// boot_status, and nests bundle/installed under slot_status. A strict string
// or a top-level-only read rejects or empties every real document.
const raucSlotSchema = z.object({
	class: z.string(),
	bootname: z.string().nullish(),
	state: z.string(),
	boot_status: z.string().nullish(),
	...slotContentSchema,
	slot_status: z.object(slotContentSchema).nullish(),
});
const raucStatusSchema = z.object({
	boot_primary: z.string().nullish(),
	slots: z.array(z.record(z.string(), raucSlotSchema)),
});

export type RootSlotStatus = {
	readonly name: string;
	readonly bootname: string | null;
	readonly state: string;
	readonly bootStatus: string | null;
	readonly version: string | null;
	readonly lastSyncedAt: string | null;
	/**
	 * Whether RAUC's `boot_primary` names this slot: the slot the bootloader
	 * tries first on the next boot. Null when the document names no primary.
	 * Absent in hand-built fixtures, which every reader treats as unknown.
	 */
	readonly primary?: boolean | null;
};

/** Internal read seam for Todo 41. Never widens the S1-locked raucSlot scalar. */
export function parseBothSlotStatus(
	stdout: string,
	receipt: unknown,
): RootSlotStatus[] {
	const parsed = raucStatusSchema.parse(parseAuthorityJson(stdout));
	const validReceipt = syncReceiptSchema.safeParse(receipt);
	return parsed.slots.flatMap((item) =>
		Object.entries(item).flatMap(([name, slot]) => {
			if (slot.class !== "rootfs") return [];
			const installedAt =
				slot.slot_status?.installed?.timestamp ?? slot.installed?.timestamp;
			const bundleVersion =
				slot.slot_status?.bundle?.version ?? slot.bundle?.version;
			const mirror =
				validReceipt.success &&
				(validReceipt.data.target_slot === name ||
					validReceipt.data.target_slot === slot.bootname) &&
				(!installedAt ||
					(Number.isFinite(Date.parse(installedAt)) &&
						Date.parse(installedAt) <=
							Date.parse(validReceipt.data.completed_at)))
					? validReceipt.data
					: null;
			return [
				{
					name,
					bootname: slot.bootname ?? null,
					state: slot.state,
					bootStatus: slot.boot_status ?? null,
					version: mirror?.image_version || bundleVersion || null,
					lastSyncedAt: mirror?.completed_at ?? null,
					primary:
						typeof parsed.boot_primary === "string"
							? parsed.boot_primary === name
							: null,
				},
			];
		}),
	);
}

/**
 * Whether an armed OS activation has happened, in the terms the image's
 * `ceralive-rauc-activate` uses to decide whether to run `mark-active other`.
 *
 * - `pending`: that hook would still activate: the booted slot is RAUC's
 *   primary and the other slot holds a usable install stamp newer than its
 *   last activation, or has none (RAUC drops the `activated` stamp when it
 *   installs). Nothing was activated, so a reboot in this state (crash,
 *   watchdog, power loss) is not a rollback.
 * - `taken-back`: the install is still pending in RAUC, but the image helper
 *   cancelled this exact slot, install timestamp and count under its lock.
 * - `other-primary`: the other rootfs is the next boot target. It is protected
 *   from mirroring even when a factory slot has no install stamp.
 * - `consumed`: the other slot's activation stamp is at or after its install
 *   stamp. The reboot can be judged against the staged version.
 * - `unknown`: the document cannot answer, including a primary that names
 *   neither rootfs slot and absent or unusable install evidence; the caller
 *   must not reach a verdict. A hook that did nothing because metadata was
 *   missing is not evidence that activation ran.
 */
export type StagedActivation =
	| "pending"
	| "taken-back"
	| "other-primary"
	| "consumed"
	| "unknown";

type Stamp =
	| { readonly kind: "absent" }
	| { readonly kind: "at"; readonly ms: number }
	| { readonly kind: "unusable" };

function readStamp(value: string | null | undefined): Stamp {
	if (value === null || value === undefined) return { kind: "absent" };
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? { kind: "at", ms } : { kind: "unusable" };
}

function stagedStatus(stdout: string) {
	let document: unknown;
	try {
		document = parseAuthorityJson(stdout);
	} catch {
		return undefined;
	}
	const parsed = raucStatusSchema.safeParse(document);
	if (!parsed.success) return undefined;
	const rootfs = parsed.data.slots
		.flatMap((item) => Object.entries(item))
		.filter(([, slot]) => slot.class === "rootfs");
	const booted = rootfs.filter(([, slot]) => slot.state === "booted");
	const other = rootfs.find(([, slot]) => slot.state === "inactive");
	const [bootedName] = booted[0] ?? [];
	if (rootfs.length !== 2 || booted.length !== 1 || !bootedName || !other)
		return undefined;
	return { bootedName, other, primary: parsed.data.boot_primary };
}

export function parseStagedActivation(
	stdout: string,
	cancellation?: string | null,
): StagedActivation {
	const status = stagedStatus(stdout);
	if (!status) return "unknown";
	const { bootedName, other, primary } = status;
	const [otherName, slot] = other;
	// RAUC reports boot_primary by slot name (every capture: "rootfs.1").
	if (primary === otherName) return "other-primary";
	if (primary !== bootedName) return "unknown";
	const nested = slot.slot_status?.installed;
	const install = nested?.timestamp != null ? nested : slot.installed;
	const installed = readStamp(install?.timestamp);
	const activated = readStamp(
		slot.slot_status?.activated?.timestamp ?? slot.activated?.timestamp,
	);
	if (installed.kind !== "at" || activated.kind === "unusable")
		return "unknown";
	if (activated.kind === "at" && installed.ms <= activated.ms)
		return "consumed";
	const count = install?.count;
	if (
		typeof count === "number" &&
		Number.isSafeInteger(count) &&
		count > 0 &&
		cancellation === `${otherName} ${install?.timestamp} ${count}\n`
	)
		return "taken-back";
	return "pending";
}

/** Recover a witness for an older or partially populated staged receipt. */
export function parseWaitingOsInstall(
	stdout: string,
	version: string,
	stagedAt: number,
): string | undefined {
	if (parseStagedActivation(stdout) !== "pending") return undefined;
	const other = stagedStatus(stdout)?.other;
	if (!other) return undefined;
	const [name, slot] = other;
	if ((slot.slot_status?.bundle?.version ?? slot.bundle?.version) !== version)
		return undefined;
	const nested = slot.slot_status?.installed;
	const install = nested?.timestamp != null ? nested : slot.installed;
	const { timestamp, count } = install ?? {};
	if (
		!timestamp ||
		typeof count !== "number" ||
		!Number.isSafeInteger(count) ||
		count < 1
	)
		return undefined;
	const installedAt = Date.parse(timestamp);
	// RAUC's second-resolution stamp must precede the receipt, even at the
	// end of that second. Otherwise a replacement could look like its install.
	if (!Number.isFinite(installedAt) || installedAt + 999 > stagedAt)
		return undefined;
	return `${name} ${timestamp} ${count}`;
}

export async function readWaitingOsInstall(
	version: string,
	stagedAt: number,
): Promise<string | undefined> {
	return parseWaitingOsInstall(
		await readRaucStatusDetailed(spawnWithTimeout),
		version,
		stagedAt,
	);
}

async function readRaucStatusDetailed(
	run: typeof spawnWithTimeout,
): Promise<string> {
	const result = await run(
		["rauc", "status", "--detailed", "--output-format=json"],
		{ timeoutMs: 10_000 },
	);
	if (result.exitCode !== 0) throw new Error("rauc status failed");
	return result.stdout;
}

export async function readBothSlotStatus(
	run: typeof spawnWithTimeout = spawnWithTimeout,
): Promise<RootSlotStatus[]> {
	const stdout = await readRaucStatusDetailed(run);
	const receipt = await readStoredStateJson(
		SYNC_RECEIPT_FILE,
		STORED_STATE_LIMITS.receipt,
	);
	return parseBothSlotStatus(stdout, receipt);
}

/** Rootfs slot facts only; the settle check must not see the receipt overlay. */
export async function readRootSlots(
	run: typeof spawnWithTimeout = spawnWithTimeout,
): Promise<RootSlotStatus[]> {
	return parseBothSlotStatus(await readRaucStatusDetailed(run), null);
}

export async function readStagedActivation(
	run: typeof spawnWithTimeout = spawnWithTimeout,
): Promise<StagedActivation> {
	const stdout = await readRaucStatusDetailed(run);
	const activation = parseStagedActivation(stdout);
	if (activation !== "pending") return activation;
	const cancellation = await readStoredStateFile(
		`${OS_UPDATE_STATE_DIR}/activation-taken-back`,
		STORED_STATE_LIMITS.scalar,
	);
	if (
		cancellation !== null &&
		!/^rootfs\.[0-9]+ [0-9TZ:.-]+ [1-9][0-9]*\n$/.test(cancellation)
	)
		return "unknown";
	return cancellation === null
		? activation
		: parseStagedActivation(stdout, cancellation);
}
