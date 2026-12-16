import {
	moblinkCredentialInputSchema,
	moblinkLendingInputSchema,
	moblinkLendingResultSchema,
	moblinkLendingSchema,
	moblinkResultSchema,
	moblinkStatusSchema,
} from "@ceraui/rpc/schemas";
import { ORPCError, os } from "@orpc/server";
import type { ModemLending } from "../../modules/moblink/lending";
import type { MoblinkOwner } from "../../modules/moblink/owner";
import type { RPCContext } from "../types";

/** The credential calls go to whichever of the two lends on this image. */
export function createMoblinkProcedures(
	owner: MoblinkOwner,
	getLending: () => ModemLending,
) {
	const localOperator = os
		.$context<RPCContext>()
		.use(async ({ context, next }) => {
			if (
				!context.isAuthenticated() ||
				context.getSenderId() !== undefined ||
				context.ws.remoteAddress === "control-channel"
			)
				throw new ORPCError("UNAUTHORIZED");
			context.markActive();
			return next();
		});
	return {
		getStatus: localOperator
			.output(moblinkStatusSchema)
			.handler(() =>
				getLending().installed()
					? getLending().credentialStatus()
					: owner.status(),
			),
		setCredential: localOperator
			.input(moblinkCredentialInputSchema)
			.output(moblinkResultSchema)
			.handler(({ input }) =>
				getLending().installed()
					? getLending().setCredential(input.password)
					: owner.set(input.password),
			),
		clearCredential: localOperator
			.output(moblinkResultSchema)
			.handler(() =>
				getLending().installed()
					? getLending().clearCredential()
					: owner.clear(),
			),
		getLending: localOperator
			.output(moblinkLendingSchema)
			.handler(() => getLending().status()),
		setLending: localOperator
			.input(moblinkLendingInputSchema)
			.output(moblinkLendingResultSchema)
			.handler(({ input }) => getLending().set(input)),
	};
}
