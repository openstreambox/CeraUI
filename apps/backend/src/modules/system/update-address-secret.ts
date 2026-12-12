import { updateChannelUrlSchema } from "@ceraui/rpc/schemas";
import {
	type HeldAddress,
	heldAddress,
	redactRetainedAddressParts,
	setAddressPartRedactionSource,
} from "../../helpers/address-part-redaction.ts";
import { heldImageAptAddress } from "./image-apt-source.ts";
import {
	readStoredStateFileSync,
	STORED_STATE_LIMITS,
} from "./update-orchestrator/stored-state-file.ts";
import { updateSettingsFiles } from "./update-settings.ts";

/**
 * The addresses this device fetches updates from, as redaction input: the
 * system update channel and the image's package source. The channel's full
 * path can contain access credentials (see `address-part-redaction.ts`).
 */
export type HeldAddressSecret = HeldAddress & {
	readonly kind: "update_address" | "package_source";
};

/** A saved channel address is read again at most this often. */
const REREAD_MS = 3000;
/** Addresses replaced while this process runs stay held, up to this many. */
const EARLIER_MAX = 8;

let channel:
	| {
			readonly key: string;
			readonly at: number;
			readonly addresses: readonly HeldAddress[];
			readonly unreadable: boolean;
	  }
	| undefined;
const earlier: HeldAddress[] = [];

function sameAddress(a: HeldAddress, b: HeldAddress): boolean {
	const aParts = a.additionalParts ?? [];
	const bParts = b.additionalParts ?? [];
	return (
		a.host === b.host &&
		a.part === b.part &&
		a.verbatim === b.verbatim &&
		aParts.length === bParts.length &&
		aParts.every((part, index) => part === bParts[index])
	);
}

/**
 * The channel address as saved, from both settings files, without the
 * settings loader: that one is asynchronous, migrates and logs, and this runs
 * inside the logger. A file that is there but cannot be read, or whose
 * `channelUrl` is not an address the settings accept, leaves the address
 * unknown. Hold whatever can still be read from it so live diagnostics can
 * filter those paths too.
 */
function channelAddresses(now: number) {
	const { paths, revision } = updateSettingsFiles();
	const key = JSON.stringify([paths, revision]);
	if (channel?.key === key && now >= channel.at && now - channel.at < REREAD_MS)
		return channel;
	const addresses: HeldAddress[] = [];
	let unreadable = false;
	for (const path of paths) {
		try {
			const text = readStoredStateFileSync(path, STORED_STATE_LIMITS.settings);
			if (text === null) continue;
			const saved: unknown = JSON.parse(text);
			const url =
				typeof saved === "object" && saved !== null && "channelUrl" in saved
					? saved.channelUrl
					: undefined;
			if (url === undefined) continue;
			if (typeof url !== "string") {
				unreadable = true;
				continue;
			}
			if (!updateChannelUrlSchema.safeParse(url).success) unreadable = true;
			const address = heldAddress(url);
			if (address && !addresses.some((held) => sameAddress(held, address)))
				addresses.push(address);
		} catch {
			unreadable = true;
		}
	}
	// What was held before stays held: old journal lines still carry it.
	for (const previous of channel?.addresses ?? [])
		if (
			!addresses.some((held) => sameAddress(held, previous)) &&
			!earlier.some((held) => sameAddress(held, previous))
		) {
			earlier.unshift(previous);
			earlier.length = Math.min(earlier.length, EARLIER_MAX);
		}
	channel = { key, at: now, addresses, unreadable };
	return channel;
}

function held(now: number): {
	readonly secrets: HeldAddressSecret[];
	readonly unreadable: boolean;
} {
	const saved = channelAddresses(now);
	const source = heldImageAptAddress();
	return {
		secrets: [
			...[...saved.addresses, ...earlier].map((address) => ({
				kind: "update_address" as const,
				...address,
			})),
			...(source ? [{ kind: "package_source" as const, ...source }] : []),
		],
		unreadable: saved.unreadable || source === null,
	};
}

/** The held addresses could not all be read; a download refuses on this. */
export class HeldAddressUnreadableError extends Error {
	override readonly name = "HeldAddressUnreadableError";
}

/**
 * The addresses held now, for the log export and the support bundle. Throws
 * when one of them cannot be read: a file that might then leave with the part
 * in it is not written.
 */
export function heldAddressSecrets(now = Date.now()): HeldAddressSecret[] {
	const { secrets, unreadable } = held(now);
	if (unreadable) throw new HeldAddressUnreadableError();
	return secrets;
}

/** Test seam: forget what was read and what was held earlier. */
export function forgetHeldAddressesForTest(): void {
	channel = undefined;
	earlier.length = 0;
}

/**
 * A stored event without the access part of a held address in its params
 * (texts and lists of texts). New
 * events are cut when they are written; one stored earlier, or while its
 * address was not held, is cut where it is read.
 */
export function withoutHeldAddressParts<
	T extends { readonly params: Readonly<Record<string, unknown>> },
>(event: T): T {
	let changed = false;
	const cut = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(cut);
		if (typeof value !== "string") return value;
		const text = redactRetainedAddressParts(value);
		if (text !== value) changed = true;
		return text;
	};
	const params = Object.fromEntries(
		Object.entries(event.params).map(([key, value]) => [key, cut(value)]),
	);
	return changed ? { ...event, params } : event;
}

// The logger and the log viewer cut with whatever is known: they cannot refuse.
setAddressPartRedactionSource(() => held(Date.now()).secrets);
