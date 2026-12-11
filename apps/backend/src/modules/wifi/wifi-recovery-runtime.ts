import { getms } from "../../helpers/time.ts";
import { getConfig } from "../config.ts";
import { wifiMutationSnapshot } from "./wifi-mutation-tokens.ts";
import { wifiRecoveryBudget } from "./wifi-recovery-budget.ts";
import { createWifiRecoveryNm } from "./wifi-recovery-nm.ts";
import {
	type RecoveryScanBudget,
	type RecoveryScanPort,
	WifiRecoveryScanAssist,
} from "./wifi-recovery-scan.ts";

let stop: (() => void) | undefined;

export function startWifiRecoveryScanAssist(busAddress: string): void {
	stop ??= runWifiRecoveryObserver({
		enabled: () => getConfig().wifi_recovery_scan_assist === true,
		open: (wake) => createWifiRecoveryNm(busAddress, wake),
		budget: wifiRecoveryBudget(),
		now: getms,
		mutations: wifiMutationSnapshot,
		schedule: (tick, ms) => {
			const timer = setTimeout(tick, ms).unref();
			return () => clearTimeout(timer);
		},
	});
}

interface ObserverDeps {
	readonly enabled: () => boolean;
	readonly open: (
		wake: () => void,
	) => RecoveryScanPort & { stop(): Promise<void> };
	readonly now: () => number;
	readonly mutations: typeof wifiMutationSnapshot;
	readonly budget?: RecoveryScanBudget;
	readonly schedule: (tick: () => void, ms: number) => () => void;
}

export function runWifiRecoveryObserver(
	deps: ObserverDeps,
): (() => void) | undefined {
	if (!deps.enabled()) return;
	const nm = deps.open(() => queueMicrotask(wake));
	const assist = new WifiRecoveryScanAssist(
		nm,
		deps.now,
		deps.enabled,
		deps.mutations,
		deps.budget,
	);
	let cancel: (() => void) | undefined;
	let stopped = false;
	let running = false;
	let wakePending = false;
	async function observe() {
		do {
			wakePending = false;
			await assist.observe();
		} while (wakePending && !stopped);
		running = false;
		if (stopped) return;
		const delay = assist.observationDelay();
		if (delay !== undefined) cancel = deps.schedule(wake, delay);
	}
	function wake() {
		if (stopped) return;
		cancel?.();
		cancel = undefined;
		if (running) {
			wakePending = true;
			return;
		}
		running = true;
		void observe();
	}
	wake();
	return () => {
		stopped = true;
		cancel?.();
		assist.stop();
		void nm.stop().catch(() => undefined);
	};
}

export function stopWifiRecoveryScanAssist(): void {
	stop?.();
	stop = undefined;
}
