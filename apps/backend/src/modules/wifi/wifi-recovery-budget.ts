import { constants, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import type { RecoveryScanBudget } from "./wifi-recovery-scan.ts";

const budgetSchema = z.object({
	nextAttempt: z.number().int().nonnegative(),
	pending: z
		.object({
			owner: z.string().regex(/^:[0-9]+\.[0-9]+$/),
			path: z
				.string()
				.regex(/^\/org\/freedesktop\/NetworkManager\/Devices\/\d+$/),
			incarnation: z.string().min(1).max(128),
			lastScan: z.number().int().min(-1),
			awaitingDispatchTime: z.boolean().optional(),
		})
		.optional(),
});

/** Use the same boot-relative clock as NM's LastScan across backend restarts. */
export function wifiRecoveryBootMs(): number {
	return Math.round(
		Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000,
	);
}

/** The private systemd runtime directory survives service restarts and clears on boot. */
export function wifiRecoveryBudget(
	file = "/run/ceralive/wifi-recovery-scan.json",
	now = wifiRecoveryBootMs,
	clockTickMs = 10,
): RecoveryScanBudget {
	return {
		now,
		// /proc/uptime truncates to centiseconds. Round the deadline outward.
		clockTickMs,
		read() {
			try {
				return budgetSchema.parse(
					JSON.parse(
						readFileSync(file, {
							encoding: "utf8",
							flag:
								constants.O_RDONLY |
								constants.O_NOFOLLOW |
								constants.O_NONBLOCK,
						}),
					),
				);
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ENOENT"
				)
					return;
				throw error;
			}
		},
		write(nextAttempt, pending) {
			const record = budgetSchema.parse({ nextAttempt, pending });
			writeFileAtomicSync(file, JSON.stringify(record), {
				mode: 0o600,
				durable: false,
			});
		},
	};
}
