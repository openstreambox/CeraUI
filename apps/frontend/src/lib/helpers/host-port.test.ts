import { describe, expect, it } from "vitest";
import { relayEndpoint } from "$lib/federation/server-model";
import { hostPort } from "./host-port";

describe("hostPort", () => {
	it.each([
		["ingest.example", "ingest.example:5000"],
		["192.0.2.10", "192.0.2.10:5000"],
		["2001:db8:99::10", "[2001:db8:99::10]:5000"],
	])("writes %s with its port", (addr, expected) => {
		expect(hostPort(addr, 5000)).toBe(expected);
		expect(relayEndpoint({ addr, port: 5000 })).toBe(expected);
	});
});
