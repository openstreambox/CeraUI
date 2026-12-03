import { successResponseSchema } from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { logger } from "../../helpers/logger.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import type { RPCContext } from "../types.ts";

type Level = Pick<RuntimeConfig, "wifi_roaming">;
interface RoamingDeps {
	settings(): Promise<{ getConfig(): Level; saveConfig(): void }>;
	turnOff(): Promise<void>;
}

/**
 * Off only. It answers once the setting is saved; a radio that is in the
 * middle of something keeps its lock for up to 40 s more.
 */
export function createTurnOffWifiRoamingProcedure(deps: RoamingDeps) {
	return os
		.$context<RPCContext>()
		.use(authMiddleware)
		.output(successResponseSchema)
		.handler(async () => {
			const settings = await deps.settings();
			const config = settings.getConfig();
			const previous = config.wifi_roaming;
			if (previous === undefined || previous.level === "off")
				return { success: true };
			config.wifi_roaming = { ...previous, level: "off" };
			try {
				settings.saveConfig();
			} catch (error) {
				config.wifi_roaming = previous;
				throw error;
			}
			deps.turnOff().catch((error: unknown) => {
				logger.warn(`wifi-roaming: switching off failed: ${error}`);
			});
			return { success: true };
		});
}

export const turnOffWifiRoamingProcedure = createTurnOffWifiRoamingProcedure({
	settings: () => import("../../modules/config.ts"),
	turnOff: async () =>
		(
			await import("../../modules/network/wifi-roaming/runtime.ts")
		).turnOffWifiRoaming(),
});
