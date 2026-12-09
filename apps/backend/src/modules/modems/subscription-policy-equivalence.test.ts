import { expect, test } from "bun:test";
import {
	CARRIER_POLICIES,
	type SubscriptionDecision,
	type SubscriptionEvidence,
	selectSubscription,
} from "./subscription-policy.ts";

const synthetic: Record<string, SubscriptionEvidence> = {
	"GID prefix and SPN overlap": {
		homePlmn: "310410",
		gid1: " 20ff00 ",
		spn: "Dark Star",
	},
	"normalized SPN": { homePlmn: "310410", spn: "US Mobile" },
	"nonmatching SPN": { homePlmn: "310410", spn: "Another US Mobile" },
	"GID on a different carrier": { homePlmn: "310260", gid1: "20FF" },
	"home wins while roaming": {
		homePlmn: "310410",
		servingPlmn: "310260",
		registration: "roaming",
	},
	"unknown home wins while roaming": {
		homePlmn: "00101",
		servingPlmn: "310260",
		registration: "roaming",
	},
	"missing home while roaming": {
		servingPlmn: "310260",
		registration: "roaming",
	},
	"missing home on home network": {
		homePlmn: "--",
		servingPlmn: " 310260 ",
		registration: "HOME-sms-only",
	},
	"IPv6 attach evidence": { homePlmn: "310410", attachIpType: "ipv6" },
	"no SIM evidence": {},
};

function summarize(decision: SubscriptionDecision): string {
	if (decision.state === "unknown") return decision.state;
	const { policy } = decision;
	return [
		decision.state,
		policy.key,
		policy.apn,
		policy.requestFamily,
		decision.evidence,
		policy.anyTransport ? "any transport" : "",
		policy.apnOnly ? "APN only" : "",
	]
		.filter(Boolean)
		.join(", ");
}

// The first snapshot was generated against the in-code table. All PLMNs in
// every row are checked, including the APN-only row's ordinary decision.
test("carrier decisions for each row and synthetic SIM evidence", () => {
	const cases = CARRIER_POLICIES.flatMap((row) =>
		row.plmns.map((homePlmn) => {
			const evidence: SubscriptionEvidence = {
				homePlmn,
				...(row.gid1 === undefined ? {} : { gid1: row.gid1 }),
				...(row.spn === undefined ? {} : { spn: row.spn }),
			};
			expect(selectSubscription(evidence, { apnOnly: true })).toMatchObject({
				policy: row,
			});
			return [`${row.key} / ${homePlmn}`, evidence] as const;
		}),
	);
	const results = [...cases, ...Object.entries(synthetic)].map(
		([label, evidence]) => {
			const regular = summarize(selectSubscription(evidence));
			const apn = summarize(selectSubscription(evidence, { apnOnly: true }));
			return `${label}: ${regular}${apn === regular ? "" : ` | APN lookup: ${apn}`}`;
		},
	);
	expect(results.join("\n")).toMatchSnapshot();
});
