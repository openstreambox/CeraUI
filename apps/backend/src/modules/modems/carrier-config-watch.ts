import { carrierName } from "./carrier-config-protocol.ts";

export type CarrierConfigReading = { name: string; revision?: string };

export interface CarrierConfigObservation {
	readonly config?: CarrierConfigReading;
	readonly reset: boolean;
	readonly registered: boolean;
	readonly generation: string;
	readonly journal?: string;
	readonly modemIndex?: string;
}

export function sameCarrierConfig(
	reference: CarrierConfigReading,
	observed: CarrierConfigReading,
): boolean {
	return (
		reference.name === observed.name &&
		(reference.revision === undefined ||
			reference.revision === observed.revision)
	);
}

function mappedConfig(observation: CarrierConfigObservation, from: string) {
	for (const match of observation.journal?.matchAll(
		/\[modem(\d+)\] carrier config switching needed: '([^']+)' -> '([^']+)'/g,
	) ?? []) {
		const [, index, source, target] = match;
		if (
			index === observation.modemIndex &&
			source === from &&
			target &&
			carrierName.test(target)
		)
			return target;
	}
	return undefined;
}

export async function watchCarrierConfig({
	family,
	active,
	deadline,
	now,
	wait,
	observe,
	cancelled = () => false,
}: {
	family: "dell" | "rm520";
	active?: CarrierConfigReading;
	deadline: number;
	now: () => number;
	wait: (ms: number) => Promise<void>;
	observe: () => Promise<CarrierConfigObservation | undefined>;
	cancelled?: () => boolean;
}): Promise<
	| { status: "revert"; mappingGeneration?: string }
	| { status: "switched" | "switched_back"; name: string }
> {
	let mapping: { name: string; generation: string } | undefined;
	while (!cancelled() && now() < deadline) {
		const reading = await observe();
		if (cancelled() || now() >= deadline) break;
		if (reading?.reset) {
			if (family === "dell" && active) {
				const mapped = mappedConfig(reading, active.name);
				if (mapped && mapped !== mapping?.name)
					mapping = { name: mapped, generation: reading.generation };
			}
			if (reading.registered && reading.config) {
				if (mapping) {
					if (
						reading.generation !== mapping.generation &&
						reading.config.name === mapping.name
					)
						return { status: "switched_back", name: mapping.name };
				} else if (
					active === undefined ||
					sameCarrierConfig(active, reading.config)
				) {
					return { status: "switched", name: reading.config.name };
				} else if (family === "dell" && reading.config.name !== active.name) {
					return { status: "switched_back", name: reading.config.name };
				}
			}
		}
		await wait(Math.max(0, Math.min(2000, deadline - now())));
	}
	return {
		status: "revert",
		...(mapping ? { mappingGeneration: mapping.generation } : {}),
	};
}
