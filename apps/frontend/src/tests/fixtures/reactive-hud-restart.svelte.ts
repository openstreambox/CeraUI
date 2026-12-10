/**
 * Reactive holders for the HUD's connection-restart test: the HUD reads the
 * stream state and the status inside `$derived`/`$effect`, so an edge (live,
 * then the restart's Stop) needs reads that genuinely re-run.
 */
import type { StreamReconnectStatus } from "@ceraui/rpc/schemas";

let streaming = $state(false);
let restarting = $state(false);
let offline = $state(false);
let reconnect = $state<StreamReconnectStatus | null>(null);
let carrying = $state<"idle" | "streaming" | "unknown" | undefined>(undefined);

export const hudRestart = {
	get streaming(): boolean {
		return streaming;
	},
	set streaming(next: boolean) {
		streaming = next;
	},
	get restarting(): boolean {
		return restarting;
	},
	set restarting(next: boolean) {
		restarting = next;
	},
	get offline(): boolean {
		return offline;
	},
	set offline(next: boolean) {
		offline = next;
	},
	get reconnect(): StreamReconnectStatus | null {
		return reconnect;
	},
	set reconnect(next: StreamReconnectStatus | null) {
		reconnect = next;
	},
	get carrying(): "idle" | "streaming" | "unknown" | undefined {
		return carrying;
	},
	set carrying(next: "idle" | "streaming" | "unknown" | undefined) {
		carrying = next;
	},
	reset(): void {
		carrying = undefined;
		streaming = false;
		restarting = false;
		offline = false;
		reconnect = null;
	},
};
