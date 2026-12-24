/**
 * Whether this device can show the System Logs tabs: the backend must answer the
 * logs procedures. An older backend is a calm "not available" state; any other
 * failure is recoverable with a retry.
 */
import { RpcError } from "$lib/rpc/rpc-error";

export type LogViewerAvailability = "ready" | "unavailable" | "failed";

// The backend adapter's reply for a path its router lacks (apps/backend/src/rpc/adapter.ts).
const UNKNOWN_PROCEDURE = "Unknown procedure path: ";

/** The backend predates the logs procedures, or this client has none (`rpc.logs` undefined). */
export function isMissingProcedure(error: unknown): boolean {
	return (
		error instanceof TypeError ||
		(error instanceof RpcError && error.message.startsWith(UNKNOWN_PROCEDURE))
	);
}

export async function checkLogViewer(
	probe: () => Promise<unknown>,
): Promise<LogViewerAvailability> {
	try {
		await probe();
		return "ready";
	} catch (error) {
		if (isMissingProcedure(error)) return "unavailable";
		console.error("System Logs availability check failed:", error);
		return "failed";
	}
}
