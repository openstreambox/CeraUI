/*
  A START BEFORE THE CAMERA.

  A Start on the network input (RTMP or SRT) with nothing publishing to it
  fails in the engine: the pipeline has nothing to read. That is not a failed
  Start to whoever asked for it. The reconnect window (stream-reconnect.ts)
  takes it and starts the stream when the camera arrives, the same as after a
  stream whose camera left.

  Every Start that launches the saved configuration comes through here with
  its result: the Start button and a remote Start (the RPC procedure), and the
  Start at boot (autostart). One rule, so none of them is left with a failure
  the others would have turned into a wait.
*/

import { getConfig } from "../config.ts";
import {
	type NetworkInputKind,
	reconnectSettings,
	type StartWithoutInputBy,
} from "./stream-reconnect.ts";

/** The part of a Start's result this reads. */
export type EndedStart = {
	readonly result: string;
	readonly failure?: { readonly phase: string; readonly class: string };
};

export type StartWithoutInputDeps = {
	/**
	 * Opens the reconnect window when nothing publishes to the network input
	 * the saved pipeline reads, and names that input. `current` is the Start's
	 * own fence, taken before it began: false once the operator stopped. `by`
	 * is who asked for the Start.
	 */
	readonly waitForNetworkInput: (
		current?: () => boolean,
		by?: StartWithoutInputBy,
	) => Promise<NetworkInputKind | undefined>;
};

const defaultDeps: StartWithoutInputDeps = {
	waitForNetworkInput: async (current, by) =>
		(
			await import("./stream-reconnect-wiring.ts")
		).reconnectAfterStartWithoutInput(current, by),
};

/** The failure of a Start that may turn into a wait for its camera. */
const failedInTheEngine = (failure: {
	readonly phase: string;
	readonly class: string;
}): boolean =>
	failure.phase === "start-rpc" && failure.class === "engine_internal";

/**
 * May this failure turn into a wait for the camera? Asked before the Start's
 * notice is raised (`holdTerminalNotice`), so that a Start which then waits
 * shows no failure first, not even for a moment. With the reconnect window
 * switched off no wait opens, and the notice is raised as before.
 */
export function startMayWaitForNetworkInput(
	failure: { readonly phase: string; readonly class: string },
	windowEnabled: () => boolean = () => reconnectSettings(getConfig()).enabled,
): boolean {
	return failedInTheEngine(failure) && windowEnabled();
}

/**
 * A Start ended. When the engine could not start the pipeline and nothing
 * publishes to the network input it reads, the reconnect window now waits for
 * the camera: the input it waits for. `undefined` when the Start's own result
 * stands. Never rejects.
 *
 * `current` is the operator's intent as the Start captured it before it began
 * (at boot: before the control server took its first command). A Stop since
 * then stands: nothing waits for a camera on behalf of a Start the operator
 * stopped, however that Start ended.
 *
 * `by`: a person's Start, or the box's own at boot. The window remembers it,
 * because a wait that runs out is told as that Start's ending.
 */
export async function startWaitsForNetworkInput(
	ended: EndedStart,
	deps: Partial<StartWithoutInputDeps> = {},
	current?: () => boolean,
	by: StartWithoutInputBy = "operator",
): Promise<NetworkInputKind | undefined> {
	if (
		ended.result !== "failed" ||
		ended.failure === undefined ||
		!failedInTheEngine(ended.failure)
	)
		return undefined;
	if (current?.() === false) return undefined;
	const { waitForNetworkInput } = { ...defaultDeps, ...deps };
	// No start notice is taken back here: the Start that may wait held its
	// own (`startMayWaitForNetworkInput`), and the Start at boot raises none.
	// One that stands is another Start's.
	return await waitForNetworkInput(current, by).catch(() => undefined);
}
