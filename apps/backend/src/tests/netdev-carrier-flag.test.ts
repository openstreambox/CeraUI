/**
 * THE KERNEL'S CARRIER FLAG, AS THE BOND'S CARRIER RULE READS IT.
 *
 * Only a flag that reads up lets a link back up a radio without its access
 * point, so every other answer has to come out as "not up".
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";

import { netdevCarrierUp } from "../modules/network/netdev-lifetime.ts";

let readFile: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
	readFile?.mockRestore();
	readFile = undefined;
});

const refusal = (code: string) =>
	Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

test("carrier reads up on 1 and down on 0", () => {
	readFile = spyOn(fs, "readFileSync").mockReturnValue("1\n");
	expect(netdevCarrierUp("eth0")).toBe(true);
	expect(readFile).toHaveBeenCalledWith("/sys/class/net/eth0/carrier", "utf8");
	readFile.mockReturnValue("0\n");
	expect(netdevCarrierUp("eth0")).toBe(false);
});

test.each([
	["a netdev that is gone", "ENOENT"],
	["a netdev that is administratively down", "EINVAL"],
])("%s has no carrier", (_what, code) => {
	readFile = spyOn(fs, "readFileSync").mockImplementation(() => {
		throw refusal(code);
	});
	expect(netdevCarrierUp("eth0")).toBe(false);
});

test("a fault that is not the operating system's answer is not read as no carrier", () => {
	readFile = spyOn(fs, "readFileSync").mockImplementation(() => {
		throw new TypeError("not sysfs");
	});
	expect(() => netdevCarrierUp("eth0")).toThrow(TypeError);
});
