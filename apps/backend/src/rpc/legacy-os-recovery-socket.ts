import { chmodSync, lstatSync, type Stats } from "node:fs";
import { legacyOsRecoveryRequestSchema } from "../modules/system/update-orchestrator/legacy-os-recovery.ts";
import { recoverLegacyOsStage } from "../modules/system/update-orchestrator/runtime.ts";
import { parseAuthorityJson } from "../modules/system/update-orchestrator/strict-authority-json.ts";

const DIRECTORY = "/run/ceralive";
const SOCKET = `${DIRECTORY}/legacy-os-recovery.sock`;

/** Separate from TCP and from the browser front door's Unix listener. */
export function serveLegacyOsRecovery(socket: string) {
	return Bun.serve({
		unix: socket,
		maxRequestBodySize: 1024,
		async fetch(request, server) {
			if (
				request.method !== "POST" ||
				new URL(request.url).pathname !== "/recover"
			)
				return new Response(null, { status: 404 });

			server.timeout(request, 45);
			let input: unknown;
			try {
				input = parseAuthorityJson(await request.text());
			} catch {
				return Response.json({ result: "invalid-request" }, { status: 400 });
			}
			const parsed = legacyOsRecoveryRequestSchema.safeParse(input);
			if (!parsed.success)
				return Response.json({ result: "invalid-request" }, { status: 400 });

			try {
				const result = await recoverLegacyOsStage(parsed.data);
				return Response.json(
					{ result },
					{ status: result === "confirmed" ? 200 : 409 },
				);
			} catch {
				return Response.json({ result: "unreadable" }, { status: 503 });
			}
		},
	});
}

interface LegacyOsRecoveryStartDeps {
	lstat(path: string): Stats | undefined;
	getuid(): number | undefined;
	chmod(path: string, mode: number): void;
	serve(socket: string): ReturnType<typeof serveLegacyOsRecovery>;
}

const systemStartDeps: LegacyOsRecoveryStartDeps = {
	lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
	getuid: () => process.getuid?.(),
	chmod: chmodSync,
	serve: serveLegacyOsRecovery,
};

export function startLegacyOsRecoverySocket(
	deps: LegacyOsRecoveryStartDeps = systemStartDeps,
) {
	if (deps.getuid() !== 0) return null;
	const directory = deps.lstat(DIRECTORY);
	if (!directory) return null;
	if (
		!directory.isDirectory() ||
		directory.uid !== 0 ||
		(directory.mode & 0o777) !== 0o700
	)
		throw new Error("Unsafe local recovery directory");
	if (deps.lstat(SOCKET))
		throw new Error("Local recovery socket is already present");
	const server = deps.serve(SOCKET);
	try {
		deps.chmod(SOCKET, 0o600);
	} catch (error) {
		server.stop(true);
		throw error;
	}
	return server;
}
