import { getms } from "../../helpers/time.ts";
import { getConfig } from "../config.ts";
import { wifiMutationSnapshot } from "./wifi-mutation-tokens.ts";
import { createWifiRecoveryNm } from "./wifi-recovery-nm.ts";
import { WifiRecoveryScanAssist } from "./wifi-recovery-scan.ts";

const OBSERVE_INTERVAL_MS = 1_000;
let stop: (() => void) | undefined;

export function startWifiRecoveryScanAssist(busAddress: string): void {
	const enabled = () => getConfig().wifi_recovery_scan_assist === true;
	if (stop || !enabled()) return;
	const nm = createWifiRecoveryNm(busAddress);
	const assist = new WifiRecoveryScanAssist(
		nm,
		getms,
		enabled,
		wifiMutationSnapshot,
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	const tick = () => {
		void assist.observe().finally(() => {
			if (!stopped) timer = setTimeout(tick, OBSERVE_INTERVAL_MS).unref();
		});
	};
	stop = () => {
		stopped = true;
		clearTimeout(timer);
		assist.stop();
		void nm.stop().catch(() => undefined);
	};
	tick();
}

export function stopWifiRecoveryScanAssist(): void {
	stop?.();
	stop = undefined;
}
