export const BEARER_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i;

const MODEM_DIAGNOSTICS = [
	"modem bearer carries no traffic; reconnecting",
	"modem bearer reconnect finished",
	"dead-bearer check did not complete",
	"automatic bearer family reconciliation deferred",
];

/**
 * An opaque credential can be a single English word. Exempt only fixed
 * diagnostic text. The journal parser can wrap it in a module prefix and
 * append metadata, which remains outside the exempt span.
 */
export function modemBearerDiagnosticSpan(
	value: string,
	journalMessage = false,
): readonly [start: number, end: number] | undefined {
	const prefix = "[modems] ";
	const start = journalMessage && value.startsWith(prefix) ? prefix.length : 0;
	for (const diagnostic of MODEM_DIAGNOSTICS) {
		if (!value.startsWith(diagnostic, start)) continue;
		const end = start + diagnostic.length;
		if (end === value.length || (journalMessage && value.startsWith(" {", end)))
			return [start, end];
	}
	return undefined;
}
