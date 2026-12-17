import type { SourcesMessage } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";
import { assessStart } from "./assess-start";

const SOURCES = {
	hardware: "rk3588",
	sources: [
		{
			origin: "capture",
			id: "cam",
			pipelineId: "hdmi",
			kind: "hdmi",
			displayName: "HDMI",
			devicePath: "/dev/video0",
			modes: [],
			supportsAudio: true,
			supportsResolutionOverride: true,
			supportsFramerateOverride: true,
			audioKind: "selectable",
			available: true,
		},
	],
} as unknown as SourcesMessage;

function assess(update: {
	updateRefused?: boolean;
	updateRestartRequired?: boolean;
}) {
	const config = { source: "cam", relay_server: "fra", max_br: 6000 };
	const netif = { eth0: { tp: 0, enabled: true, ip: "192.0.2.2" } };
	return assessStart({
		config,
		netif,
		sources: SOURCES,
		isConnected: true,
		caps: undefined,
		networkIngest: undefined,
		lifecycle: "idle",
		optimism: "idle",
		streaming: false,
		outcomeUnknown: false,
		audioOverride: null,
		audioSources: undefined,
		audioIds: undefined,
		...update,
	}).decision;
}

describe("assessStart while an update refuses Start", () => {
	it("blocks with the restart reason when only a restart ends the refusal", () => {
		const decision = assess({
			updateRefused: true,
			updateRestartRequired: true,
		});
		expect(decision.state).toBe("blocked");
		if (decision.state !== "blocked") return;
		expect(decision.blockers).toContainEqual({
			id: "update",
			reasonKey: "live.updateRestartRequired.title",
			fix: "none",
		});
	});

	it("keeps the update-in-progress reason for a refusal that ends on its own", () => {
		const decision = assess({ updateRefused: true });
		if (decision.state !== "blocked") throw new Error(decision.state);
		expect(decision.blockers.find((b) => b.id === "update")?.reasonKey).toBe(
			"live.updateInProgress.title",
		);
	});

	it("adds no update blocker without a refusal", () => {
		const decision = assess({ updateRestartRequired: true });
		expect(
			decision.state === "blocked"
				? decision.blockers.some((b) => b.id === "update")
				: false,
		).toBe(false);
	});
});
