import { portalWindowInputSchema } from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import type { RPCContext } from "../types.ts";

/**
 * Peer is transport-derived; never accept an IP, MAC or forwarding header from
 * the caller. Behind the image's front door the TCP peer is loopback, so a
 * socket accepted on the private local ingress uses the front door's evidence.
 */
type Owner = Pick<
	typeof import("../../modules/wifi/captive-portal-runtime.ts").signInWindow,
	"start" | "finish" | "refresh"
>;
export function createCaptivePortalProcedure(owner: () => Promise<Owner>) {
	return os
		.$context<RPCContext>()
		.use(authMiddleware)
		.input(portalWindowInputSchema)
		.handler(async ({ input, context }) => {
			// Behind the front door, the private ingress proves the phone's
			// address and arrival interface. Every action rechecks that path.
			const path = context.ws.data.ingressPath;
			const pathLost = path && context.ws.data.ingressPathValid?.() !== true;
			if (context.getSenderId() || pathLost) {
				// Away from the box, or over a path that no longer holds, nothing
				// here is the caller's own. Its rows may still ask every few seconds:
				// each refusal would be an error in the log.
				if (input.action === "status") return { phase: "idle" as const };
				throw Error("not_on_box_wifi");
			}
			const peer =
				path?.peer ?? context.ws.remoteAddress.replace(/^::ffff:/, "");
			const via = path?.interface;
			const signInWindow = await owner();
			if (input.action === "start") {
				if (input.radio === undefined || input.incarnation === undefined)
					throw Error("Choose Wi-Fi");
				return signInWindow.start(
					peer,
					String(input.radio),
					input.incarnation,
					via,
					path ? context.ws.data.ingressLifetime : undefined,
					input.path,
				);
			}
			if (input.action === "finish") return signInWindow.finish(peer, via);
			return signInWindow.refresh(peer, via);
		});
}
export const captivePortalProcedure = createCaptivePortalProcedure(
	async () =>
		(await import("../../modules/wifi/captive-portal-runtime.ts")).signInWindow,
);
