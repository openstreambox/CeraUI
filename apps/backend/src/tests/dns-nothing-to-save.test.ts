import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { logger } from "../helpers/logger.ts";
import {
	dnsCacheResolve,
	dnsCacheValidate,
	setDnsCacheEntryForTest,
} from "../modules/network/dns.ts";

const NAME = "relay.example.com";
let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;

beforeEach(() => {
	warn = spyOn(logger, "warn").mockImplementation(() => logger);
});

afterEach(() => {
	warn.mockRestore();
	setDnsCacheEntryForTest(NAME, null);
});

test.each(["192.0.2.10", "2001:db8::10"])(
	"a receiver entered as the address %s logs no DNS warning",
	async (address) => {
		expect(await dnsCacheResolve(address)).toEqual({
			addrs: [address],
			fromCache: false,
		});

		await dnsCacheValidate(address);

		expect(warn).not.toHaveBeenCalled();
	},
);

test("a name whose lookup gave no address says what that means", async () => {
	await dnsCacheValidate(NAME);

	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn.mock.calls[0]?.[0]).toContain(
		`the last lookup of ${NAME} gave no address`,
	);
});
