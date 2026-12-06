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

export function resetDataPathCheckRequestsForTest(): void {
	requests.clear();
}
