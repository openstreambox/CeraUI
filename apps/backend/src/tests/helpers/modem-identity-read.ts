import { spyOn } from "bun:test";
import type { ModemInfo } from "../../modules/modems/mmcli.ts";
import { defaultModemApplyDeps } from "../../modules/modems/modems.ts";
import { getModem } from "../../modules/modems/modems-state.ts";

/**
 * A save reads the modem before it writes, to confirm the index still names
 * the row's modem (`modemReadConfirmsModem`). For a suite that sets rows
 * directly and is not about that check, the read answers with the row's own
 * net interface. `mock.restore()` undoes it.
 */
export function confirmModemIdentityReads() {
	return spyOn(defaultModemApplyDeps, "readModemInfo").mockImplementation(
		async (device) => {
			const ifname = getModem(device)?.ifname;
			return ifname
				? ({
						"modem.generic.ports": [`${ifname} (net)`],
					} as unknown as ModemInfo)
				: undefined;
		},
	);
}
