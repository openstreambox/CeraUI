import type { RuntimeConfig } from "../helpers/config-schemas.ts";

type Listener = (config: RuntimeConfig) => void;

const listeners = new Set<Listener>();
const savedListeners = new Set<Listener>();

/** Its own module, so `config.ts` can announce a save without importing the RPC layer. */
export function onConfigSave(listener: Listener): void {
	listeners.add(listener);
}

export function announceConfigSave(config: RuntimeConfig): void {
	for (const listener of listeners) listener(config);
}

/** Runs only after the new config has been written successfully. */
export function onConfigSaved(listener: Listener): void {
	savedListeners.add(listener);
}

export function announceConfigSaved(config: RuntimeConfig): void {
	for (const listener of savedListeners) listener(config);
}
