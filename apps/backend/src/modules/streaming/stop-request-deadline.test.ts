import { expect, test } from "bun:test";
import {
	claimStopRequestDeadline,
	type StopRequestDeadline,
	withStopRequestDeadline,
} from "./stop-request-deadline.ts";

const spent: StopRequestDeadline = {
	expired: () => true,
	remainingMs: () => 0,
};

test("the first Stop claims the deadline; one started later from its context does not", async () => {
	const claims: Array<StopRequestDeadline | undefined> = [];
	const later = Promise.withResolvers<void>();
	await withStopRequestDeadline(spent, async () => {
		claims.push(claimStopRequestDeadline());
		setTimeout(() => {
			claims.push(claimStopRequestDeadline());
			later.resolve();
		}, 0);
		// Still running: only the first claim has spent the deadline.
		await later.promise;
	});
	expect(claims).toEqual([spent, undefined]);
});

test("a deadline no Stop claimed is spent once its run settles", async () => {
	const release = Promise.withResolvers<void>();
	const later = Promise.withResolvers<StopRequestDeadline | undefined>();
	const run = withStopRequestDeadline(spent, async () => {
		void release.promise.then(() => later.resolve(claimStopRequestDeadline()));
	});
	await run;
	release.resolve();
	expect(await later.promise).toBeUndefined();
});

test("a Stop without a deadline of its own never runs under an outer one", async () => {
	const inner = Promise.withResolvers<StopRequestDeadline | undefined>();
	const outer = withStopRequestDeadline(spent, async () => {
		withStopRequestDeadline(undefined, () =>
			inner.resolve(claimStopRequestDeadline()),
		);
		return claimStopRequestDeadline();
	});
	expect(await inner.promise).toBeUndefined();
	// The outer Stop's own claim is untouched.
	expect(await outer).toBe(spent);
});
