import { oc } from '@orpc/contract';
import {
	moblinkCredentialInputSchema,
	moblinkLendingInputSchema,
	moblinkLendingResultSchema,
	moblinkLendingSchema,
	moblinkResultSchema,
	moblinkStatusSchema,
} from '../schemas/moblink.schema';
export const moblinkContract = oc.router({
	getStatus: oc.output(moblinkStatusSchema),
	setCredential: oc.input(moblinkCredentialInputSchema).output(moblinkResultSchema),
	clearCredential: oc.output(moblinkResultSchema),
	getLending: oc.output(moblinkLendingSchema),
	setLending: oc.input(moblinkLendingInputSchema).output(moblinkLendingResultSchema),
});
