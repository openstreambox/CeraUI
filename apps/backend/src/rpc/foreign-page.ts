/**
 * Whether a page of another site opened this WebSocket.
 *
 * Any page open in the owner's browser can dial the device by its name. It has
 * no session there (the token lives in the storage of the device's own page),
 * but a device without a password offers the first one to every visitor.
 *
 * Only host names are compared: a tunnel, a forwarded port and TLS in front
 * keep the name and change the rest. Programs send no Origin. The development
 * page runs on localhost and dials another host.
 */
const OWN_MACHINE = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostname(url: string): string | undefined {
	try {
		return new URL(url).hostname || undefined;
	} catch {
		return undefined;
	}
}

export function openedByForeignPage(headers: Headers): boolean {
	const origin = headers.get("origin");
	if (origin === null) return false;
	// "null" (a sandboxed frame, a file) names nobody, so it is not our page.
	const page = hostname(origin);
	if (page === undefined) return true;
	if (OWN_MACHINE.has(page)) return false;
	return page !== hostname(`http://${headers.get("host") ?? ""}`);
}
