import { z } from "zod";
import type { CarrierRow } from "./subscription-policy.ts";

const SCHEMA = 1;

const carrierRow = z.strictObject({
	key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
	plmns: z
		.array(z.string().regex(/^\d{5,6}$/))
		.min(1)
		.refine((plmns) => new Set(plmns).size === plmns.length),
	gid1: z
		.string()
		.regex(/^[0-9A-F]+$/)
		.optional(),
	spn: z
		.string()
		.regex(/^[a-z0-9]+$/)
		.optional(),
	apn: z
		.string()
		.refine((apn) =>
			apn
				.split(".")
				.every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)),
		),
	qualified: z.boolean(),
	anyTransport: z.literal(true).optional(),
	apnOnly: z.literal(true).optional(),
});

const carrierData = z.strictObject({
	schema: z.literal(SCHEMA),
	version: z.int().positive(),
	rows: z
		.array(carrierRow)
		.min(1)
		.refine((rows) => new Set(rows.map((row) => row.key)).size === rows.length)
		// JSON omits absent optional fields. It cannot provide explicit undefined.
		.transform((rows) => rows as readonly CarrierRow[]),
});
const newerSchema = z.looseObject({ schema: z.int().gt(SCHEMA) });

// Bun embeds a literal require in the executable. Keeping the read inside the
// guarded load also lets source runs recover from missing or malformed JSON.
function readPackagedData(): unknown {
	return require("./carrier-policies.json");
}

export function loadCarrierPolicies(
	read: () => unknown = readPackagedData,
	readFallback: () => unknown = () =>
		require("./carrier-policies.fallback.json"),
): readonly CarrierRow[] {
	let reason = "is invalid";
	try {
		const data = read();
		const checked = carrierData.safeParse(data);
		if (checked.success) return checked.data.rows;
		if (newerSchema.safeParse(data).success) reason = "uses a newer schema";
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === "MODULE_NOT_FOUND"
		) {
			reason = "is missing";
		}
	}
	// Validate the recovery copy only when the primary cannot be used.
	const rows = carrierData.parse(readFallback()).rows;
	// This module loads during startup, before the device logger is configured.
	console.warn(`Carrier policy data ${reason}. Using built-in policies.`);
	return rows;
}
