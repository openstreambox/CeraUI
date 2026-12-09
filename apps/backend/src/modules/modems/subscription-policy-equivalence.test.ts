import { expect, test } from "bun:test";
import {
	type SubscriptionDecision,
	type SubscriptionEvidence,
	selectSubscription,
} from "./subscription-policy.ts";
import originalRows from "./subscription-policy-v1.fixture.json";

const synthetic: Record<string, SubscriptionEvidence> = {
	"GID prefix and SPN overlap": {
		homePlmn: "310410",
		gid1: " 20ff00 ",
		spn: "Dark Star",
	},
	"normalized SPN": { homePlmn: "310410", spn: "US Mobile" },
	"nonmatching SPN": { homePlmn: "310410", spn: "Another US Mobile" },
	"SPN near US Mobile": { homePlmn: "310410", spn: "US Mobiles" },
	"SPN near Dark Star": { homePlmn: "310410", spn: "Dark Stars" },
	"GID near AT&T reseller": { homePlmn: "310410", gid1: "20FE00" },
	"GID near T-Mobile reseller": { homePlmn: "310260", gid1: "6900" },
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

// The inputs and initial snapshot come from the in-code table. Keep the
// inputs fixed so a selector change cannot change its own test case.
test("carrier decisions for each row and synthetic SIM evidence", () => {
	const cases = originalRows.flatMap((row) =>
		row.plmns.map((homePlmn) => {
			const evidence: SubscriptionEvidence = {
				homePlmn,
				...(row.gid1 === undefined ? {} : { gid1: row.gid1 }),
				...(row.spn === undefined ? {} : { spn: row.spn }),
			};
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
