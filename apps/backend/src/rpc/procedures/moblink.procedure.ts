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
			.handler(() => owner.status()),
		setCredential: localOperator
			.input(moblinkCredentialInputSchema)
			.output(moblinkResultSchema)
			.handler(({ input }) => owner.set(input.password)),
		clearCredential: localOperator
			.output(moblinkResultSchema)
			.handler(() => owner.clear()),
		getLending: localOperator
			.output(moblinkLendingSchema)
			.handler(() => getLending().status()),
		setLending: localOperator
			.input(moblinkLendingInputSchema)
			.output(moblinkLendingResultSchema)
			.handler(({ input }) => getLending().set(input)),
	};
}
