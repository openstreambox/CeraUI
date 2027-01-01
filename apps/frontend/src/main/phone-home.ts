import { m } from "@ceraui/i18n/svelte";
import type { PhoneWay } from "@ceraui/rpc/schemas";

export function phoneState(state?: "streaming" | "idle" | "unknown") {
	return state === "streaming"
		? "active"
		: state === "idle"
			? "ready"
			: "checking";
}
/**
 * What a restart cuts. The way is the setup last saved with this box, not
 * something the box can see, so every line but the general one is conditional.
 */
export function restartCost(way?: PhoneWay | null): string {
	switch (way) {
		case "moblin":
			return m["live.phone.restartCostMoblin"]();
		case "srt":
			return m["live.phone.restartCostSrt"]();
		case "internet":
			return m["live.phone.restartCostInternet"]();
		default:
			return m["live.phone.restartCost"]();
	}
}
export function showPhoneQr(width: number, kiosk: boolean) {
	return width >= 1024 && !kiosk;
}
export function remotePhoneState(
	state?: "streaming" | "idle" | "unknown",
	reachable = true,
) {
	if (!reachable) return m["live.phone.remoteUnreachable"]();
	return state === "streaming"
		? m["live.phone.remoteActive"]()
		: state === "idle"
			? m["live.phone.remoteReady"]()
			: m["live.phone.remoteChecking"]();
}
