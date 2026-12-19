import { notifyDisruptiveActionRefused } from "./disruptive-action-refusal.ts";
import { DisruptiveActionRefusal } from "./disruptive-action-reservation.ts";
import {
	type DisruptiveActionScope,
	getDisruptiveActionDecision,
} from "./disruptive-action-runtime.ts";

export async function sshDisruptiveResponse(
	effect: () => Promise<boolean>,
	options?: {
		readonly scope?: DisruptiveActionScope;
		readonly confirmUnknown?: boolean;
	},
): Promise<{ success: boolean; error?: string }> {
	const decision = getDisruptiveActionDecision(options);
	if (!decision.allowed) {
		notifyDisruptiveActionRefused(decision.reason);
		return { success: false, error: decision.reason };
	}
	try {
		return { success: await effect() };
	} catch (error) {
		if (!(error instanceof DisruptiveActionRefusal)) throw error;
		notifyDisruptiveActionRefused(error.reason);
		return { success: false, error: error.reason };
	}
}
