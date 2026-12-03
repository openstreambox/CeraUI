import { describe, expect, test } from "bun:test";
import type { Station } from "./nm-actuator.ts";
import { PROBE_AGAIN_MS, SteerProbe } from "./steer-probe.ts";

type Answer = Awaited<
	ReturnType<ConstructorParameters<typeof SteerProbe>[0]["actuator"]["probe"]>
>;

function rig() {
	const asked: string[] = [];
	const state = { now: 0, answer: "patched" as Answer };
	const probe = new SteerProbe({
		actuator: {
			probe: async (s) => {
				asked.push((s as unknown as { name: string }).name);
				return state.answer;
			},
		},
		now: () => state.now,
	});
	const station = (name: string, nm = ":1.1") =>
		({ name, nm: { owner: nm } }) as unknown as Station;
	return { probe, state, asked, station };
}

describe("the probe of one radio", () => {
	test("a yes is kept, for that radio and that NetworkManager only", async () => {
		const { probe, state, asked, station } = rig();
		expect(await probe.ask("a", station("a"))).toBe(true);
		state.now += 10 * PROBE_AGAIN_MS;
		expect(await probe.ask("a", station("a"))).toBe(true);
		expect(asked).toEqual(["a"]);
		expect(probe.patched("b")).toBeNull();
		state.answer = "unknown";
		expect(await probe.ask("b", station("b"))).toBe(false);
		expect(await probe.ask("a", station("a", ":1.2"))).toBe(false);
		expect(asked).toEqual(["a", "b", "a"]);
	});

	test("anything else is asked again after ten seconds", async () => {
		const { probe, state, asked, station } = rig();
		state.answer = "unknown";
		await probe.ask("a", station("a"));
		state.answer = "patched";
		state.now += PROBE_AGAIN_MS - 1;
		expect(await probe.ask("a", station("a"))).toBe(false);
		expect(asked).toHaveLength(1);
		state.now += 1;
		expect(await probe.ask("a", station("a"))).toBe(true);
	});

	test("a radio that came back is asked anew", async () => {
		const { probe, asked, station } = rig();
		await probe.ask("a", station("a"));
		probe.gone("a");
		expect(probe.patched("a")).toBeNull();
		await probe.ask("a", station("a"));
		expect(asked).toHaveLength(2);
	});
});
