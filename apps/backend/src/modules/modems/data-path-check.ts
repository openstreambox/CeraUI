/**
 * Ask for a data-path check of one modem after a change that can leave its
 * bearer up but empty.
 *
 * Measured on an FM350-GL (firmware 29.22.19): a plain network-type write
 * through ModemManager landed and read back correctly, and within 9 s the data
 * session was gone ("PDP context not found") while ModemManager and
 * NetworkManager kept reporting the modem connected. Nothing in the listing
 * changes, so only the data path itself can tell. A module restart can leave
 * a modem registered with no data session as well (a carrier start quirk
 * refused the first call until the radio was cycled).
 *
 * The request is only recorded here; `dead-bearer-recovery.ts` takes it on its
 * next poll, judges the path on probes and bearer state, and recovers in
 * bounded steps. Kept free of imports so the writers can call it without
 * pulling the recovery module into their import graph.
 */

export type DataPathCheckCause = "network-type" | "module-restart";

/** The row's reason while its bearer reads connected and carries nothing. */
export const NO_DATA_AVAILABILITY_REASON = "modem_no_data";

/**
 * The row's reason while the carrier answers every request with its own web
 * page: a used-up or blocked prepaid SIM. Reconnecting does not help there.
 */
export const CARRIER_PAGE_AVAILABILITY_REASON = "modem_carrier_page";

/** The row's reason for what `Modem.data_path_lost` holds. */
export function dataPathLostReason(lost: true | "carrier_page"): string {
	return lost === "carrier_page"
		? CARRIER_PAGE_AVAILABILITY_REASON
		: NO_DATA_AVAILABILITY_REASON;
}

/**
 * The row's reason while the modem is registered and its data connection was
 * refused or never started: a wrong APN, a plan without data, roaming turned
 * off. Without it such a row reads "Registered", which looks healthy.
 */
export const DATA_NOT_STARTED_AVAILABILITY_REASON = "modem_data_not_started";

const requests = new Map<string, DataPathCheckCause>();

/** Check this modem's data path from the next poll on. */
export function requestDataPathCheck(
	stableKey: string | undefined,
	cause: DataPathCheckCause,
): void {
	if (stableKey === undefined || stableKey === "") return;
	requests.set(stableKey, cause);
}

/** The requests since the last call, emptied. */
export function takeDataPathCheckRequests(): ReadonlyMap<
	string,
	DataPathCheckCause
> {
	const taken = new Map(requests);
	requests.clear();
	return taken;
}

/**
 * The ports whose modem last read connected with no data, by stable key, with
 * when that was last seen (monotonic). `dead-bearer-recovery.ts` keeps it; it
 * lives here so the roster can read it without importing the recovery module.
 */
export const dataPathLostSeen = new Map<string, number>();

/**
 * Does the modem on this port still count as without data? A modem that comes
 * back under a new runtime id (after a ModemManager restart) is listed before
 * its stored state carries the answer, and must not read "Connected" in
 * between.
 */
export function dataPathLostOnPort(stableKey: string | undefined): boolean {
	return stableKey !== undefined && dataPathLostSeen.has(stableKey);
}

export function resetDataPathCheckRequestsForTest(): void {
	requests.clear();
	dataPathLostSeen.clear();
}
