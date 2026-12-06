import { os } from "@orpc/server";
import {
	noteWifiMutation,
	type WifiMutationSource,
} from "../../modules/wifi/wifi-mutation-tokens.ts";
import type { RPCContext } from "../types.ts";

/**
 * Hold a Wi-Fi mutation token (`modules/wifi/wifi-mutation-tokens.ts`) from
 * the moment the request enters, before any admission probe or handler await,
 * until the handler has returned. A handler whose NetworkManager work runs on
 * after it answered extends the hold with `noteWifiMutationUntil` before it
 * returns, so the two holds overlap and nothing is left uncovered.
 *
 * It never refuses or delays the request.
 */
export function wifiMutation(source: WifiMutationSource) {
	return os.$context<RPCContext>().middleware(async ({ next }) => {
		const release = noteWifiMutation(source);
		try {
			return await next();
		} finally {
			release();
		}
	});
}
