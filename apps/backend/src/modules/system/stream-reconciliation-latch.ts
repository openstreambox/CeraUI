// The stream factory starts with an idle projection before any engine has been
// asked. Until boot reconciliation has returned, that projection is not
// evidence, so the latch starts closed. Dependency-free so the test preload can
// model a booted backend without loading the streaming graph.
let completed = false;

export function noteStreamReconciliationCompleted(): void {
	completed = true;
}

export function isStreamReconciliationCompleted(): boolean {
	return completed;
}

export function setStreamReconciliationCompletedForTest(value: boolean): void {
	completed = value;
}

// The stream reconcile hold. Network observation starts before the engine has
// been asked, and with no session marker the stream reads idle in that stretch.
// Whatever ACTS on that reading (Wi-Fi mode restore, the Ethernet role
// reconcile, the modem-change journal replay, the update bootstrap and the
// modem poll's follow-ups) waits until boot reconciliation has returned or
// thrown. A throw releases it too: those steps ran after a failed reconcile
// before, and the latch above stays closed for the readers that need proof.
let holdReleased = false;

export function releaseStreamReconcileHold(): void {
	holdReleased = true;
}

export function isStreamReconcileHoldReleased(): boolean {
	return holdReleased;
}

export function setStreamReconcileHoldReleasedForTest(value: boolean): void {
	holdReleased = value;
}
