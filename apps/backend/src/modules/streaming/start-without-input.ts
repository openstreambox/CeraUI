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

import { notificationRemove } from "../ui/notifications.ts";
import type { NetworkInputKind } from "./stream-reconnect.ts";

/** The part of a Start's result this reads. */
export type EndedStart = {
	readonly result: string;
	readonly failure?: { readonly phase: string; readonly class: string };
};

export type StartWithoutInputDeps = {
	/**
	 * Opens the reconnect window when nothing publishes to the network input
	 * the saved pipeline reads, and names that input. `current` is the Start's
	 * own fence, taken before it began: false once the operator stopped.
	 */
	readonly waitForNetworkInput: (
		current?: () => boolean,
	) => Promise<NetworkInputKind | undefined>;
	readonly removeNotice: (name: string) => void;
};

const defaultDeps: StartWithoutInputDeps = {
	waitForNetworkInput: async (current) =>
		(
			await import("./stream-reconnect-wiring.ts")
		).reconnectAfterStartWithoutInput(current),
	removeNotice: notificationRemove,
};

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
 */
export async function startWaitsForNetworkInput(
	ended: EndedStart,
	deps: Partial<StartWithoutInputDeps> = {},
	current?: () => boolean,
): Promise<NetworkInputKind | undefined> {
	if (
		ended.result !== "failed" ||
		ended.failure?.phase !== "start-rpc" ||
		ended.failure.class !== "engine_internal"
	)
		return undefined;
	if (current?.() === false) return undefined;
	const { waitForNetworkInput, removeNotice } = { ...defaultDeps, ...deps };
	const input = await waitForNetworkInput(current).catch(() => undefined);
	if (input === undefined) return undefined;
	// The window's own text says what happens next: the Start's failure
	// notice, sent before this was known, would contradict it.
	removeNotice("stream_start_failed");
	return input;
}
