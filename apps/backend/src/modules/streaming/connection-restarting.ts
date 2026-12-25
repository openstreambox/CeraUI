/*
  WHILE A SUPERVISED CONNECTION RESTART RUNS.

  Between its Stop and its Start the device is not streaming, but the operator
  did not stop anything: the connection is restarting, and viewers see the BRB
  screen until it is back. `connection_restarting` lets every surface say that
  instead of "Not streaming". It is published as an explicit boolean on every
  status snapshot and on each change, so a missed frame cannot latch it.

  A tap and an automatic restart can overlap (they join the same Stop), so the
  flag stays up until the last one has finished.

  The box is idle between that Stop and the next Start, so the stream's own
  hold on a restart is gone. The system may be waiting for exactly that, to
  try an unconfirmed update again, and nothing starts the stream after it. So
  the hold stays until the last restart has finished. The wait for a camera
  whose return starts the stream again takes the same hold (`keepBoxUp`).
*/

import { setShutdownProtection } from "../system/shutdown-protection.ts";
import { broadcastMsg } from "../ui/websocket-server.ts";

let running = 0;
let holds = 0;

/** Keeps the box from restarting; the returned function lets go, once. */
export function keepBoxUp(): () => void {
	holds++;
	if (holds === 1) setShutdownProtection("reconnecting", true);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		holds--;
		if (holds === 0) setShutdownProtection("reconnecting", false);
	};
}

export function isConnectionRestarting(): boolean {
	return running > 0;
}

/** Marks one restart as running; the returned function ends it, once. */
export function beginConnectionRestart(
	publish: (restarting: boolean) => void = (restarting) =>
		broadcastMsg("status", { connection_restarting: restarting }),
): () => void {
	running++;
	const letBoxGo = keepBoxUp();
	if (running === 1) publish(true);
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		running--;
		letBoxGo();
		if (running === 0) publish(false);
	};
}

/** Tests only. */
export function resetConnectionRestartingForTest(): void {
	running = 0;
	holds = 0;
	setShutdownProtection("reconnecting", false);
}
