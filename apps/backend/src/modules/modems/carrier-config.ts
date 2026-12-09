import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
	CarrierConfigOptionsInput,
	CarrierConfigOptionsOutput,
	CarrierConfigStatusOutput,
	SetCarrierConfigInput,
} from "@ceraui/rpc/schemas";
import { z } from "zod";
import {
	readPrivateJson,
	writePrivateJson,
} from "../../helpers/private-json-state.ts";
import { isStreamSessionUnconfirmed } from "../streaming/stream-liveness.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import {
	type CarrierConfigDevice,
	findCarrierConfigDevice,
	qualifyCarrierConfigDevice,
	readCarrierAutoSel,
	readCarrierConfigCatalog,
	readCarrierConfigDevice,
	readCarrierMappingJournal,
	writeCarrierConfig,
} from "./carrier-config-device.ts";
import {
	type CarrierConfig,
	carrierName,
	pdcId,
} from "./carrier-config-protocol.ts";
import {
	type CarrierConfigObservation,
	sameCarrierConfig,
	watchCarrierConfig,
} from "./carrier-config-watch.ts";
import { modemStableKeyForMmTarget } from "./mutation-identity.ts";
import {
	currentMutationJournalDeps,
	readMutationEntry,
} from "./mutation-journal.ts";
import { withHeldJournalKey } from "./mutation-journal-retirement.ts";
import { withJournaledModemMutation } from "./mutation-lease.ts";
import { registerModemConfigInverse } from "./mutation-rollback.ts";

const FORMAT = "carrier-config-v1";
const WATCH_MS = 120_000;
const RESULT_LIFETIME_MS = 10 * 60_000;
const previousConfig = z.object({
	format: z.literal(FORMAT),
	anchor: z.object({
		family: z.enum(["dell", "rm520"]),
		device: z.string().startsWith("/sys/devices/"),
		generation: z.string().min(1),
		unitLinkId: z.string().min(1),
		serial: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	config: z.object({
		id: z.string().min(1).max(192),
		name: z.string().regex(carrierName),
		revision: z.string().regex(/^[0-9A-F]{8}$/),
	}),
	autoSel: z.boolean().optional(),
});
type PreviousConfig = z.infer<typeof previousConfig>;
const manualChoice = z.object({
	attemptId: z.string().uuid(),
	anchor: previousConfig.shape.anchor,
	config: previousConfig.shape.config,
});

function choiceLocation(key: string) {
	return {
		dir:
			process.env.CERALIVE_CARRIER_CONFIG_CHOICES_DIR ??
			"/data/ceralive/carrier-config-choices",
		id: createHash("sha256").update(key).digest("hex"),
	};
}

function carrierDispatchStore() {
	return { dir: join(currentMutationJournalDeps().dir, "carrier-dispatches") };
}

async function targetFor(
	input: CarrierConfigOptionsInput,
): Promise<CarrierConfigDevice | undefined> {
	if (modemStableKeyForMmTarget(input.device) !== input.stableKey)
		return undefined;
	const target = await readCarrierConfigDevice(Number(input.device));
	if (!target) return undefined;
	const qualified = await qualifyCarrierConfigDevice(target).catch(
		() => undefined,
	);
	return qualified?.stableKey === input.stableKey ? qualified : undefined;
}

export async function getCarrierConfigOptions(
	input: CarrierConfigOptionsInput,
): Promise<CarrierConfigOptionsOutput> {
	const target = await targetFor(input);
	if (!target) return { status: "unsupported" };
	if (!target.serial || !target.unitLinkId)
		return { status: "identity_unavailable" };
	const catalog = await readCarrierConfigCatalog(target).catch(() => undefined);
	if (!catalog) return { status: "unavailable" };
	return {
		status: "available",
		options: catalog.options,
		activeId: catalog.active.id,
		...(catalog.autoSel === undefined ? {} : { autoSel: catalog.autoSel }),
	};
}

const deviceOperations = {
	target: targetFor,
	catalog: readCarrierConfigCatalog,
	find: findCarrierConfigDevice,
	write: writeCarrierConfig,
	autoSel: readCarrierAutoSel,
	readJournal: readCarrierMappingJournal,
	now: () => performance.now(),
	wait: (ms: number) => Bun.sleep(ms),
};

type DeviceOperations = typeof deviceOperations;

function matchesHeldKey(
	device: CarrierConfigDevice,
	key: string,
	anchor: PreviousConfig["anchor"],
) {
	return (
		device.stableKey === key &&
		device.serial === anchor.serial &&
		device.unitLinkId === anchor.unitLinkId
	);
}

async function findAtHeldKey(
	key: string,
	anchor: PreviousConfig["anchor"],
	deps: DeviceOperations,
) {
	const device = await deps.find(anchor).catch(() => undefined);
	return device && matchesHeldKey(device, key, anchor) ? device : undefined;
}

async function waitForDevice(
	key: string,
	anchor: PreviousConfig["anchor"],
	deadline: number,
	deps: DeviceOperations,
	valid: (device: CarrierConfigDevice) => boolean | Promise<boolean> = () =>
		true,
) {
	while (deps.now() < deadline) {
		const device = await findAtHeldKey(key, anchor, deps);
		if (device && (await valid(device)) && deps.now() < deadline) return device;
		await deps.wait(Math.max(0, Math.min(2000, deadline - deps.now())));
	}
	return undefined;
}

async function readCarrierState(
	device: CarrierConfigDevice,
	deps: DeviceOperations,
) {
	if (device.family !== "rm520")
		return { config: device.config, autoSel: undefined };
	if (device.config?.revision && /^[0-9A-F]{8}$/.test(device.config.revision))
		return {
			config: device.config,
			autoSel: await deps.autoSel(device).catch(() => undefined),
		};
	const catalog = await deps.catalog(device).catch(() => undefined);
	return { config: catalog?.active, autoSel: catalog?.autoSel };
}

function verifiesPrior(
	prior: PreviousConfig,
	config: CarrierConfigObservation["config"],
	autoSel: boolean | undefined,
) {
	return (
		config !== undefined &&
		sameCarrierConfig(prior.config, config) &&
		(prior.autoSel === undefined || autoSel === prior.autoSel)
	);
}

async function restoreCarrierConfig(
	key: string,
	prior: PreviousConfig,
	deps: DeviceOperations,
	retiredGenerations: readonly string[] = [],
): Promise<boolean> {
	if (
		prior.anchor.family === "rm520" &&
		(prior.autoSel === undefined || prior.config.id !== prior.config.name)
	)
		return false;
	if (prior.anchor.family === "dell" && !pdcId.test(prior.config.id))
		return false;
	const dispatchDeadline = deps.now() + WATCH_MS;
	const attempted = new Set(retiredGenerations);
	while (deps.now() < dispatchDeadline) {
		const device = await waitForDevice(
			key,
			prior.anchor,
			dispatchDeadline,
			deps,
			(candidate) => !attempted.has(candidate.generation),
		);
		if (!device) return false;
		attempted.add(device.generation);
		let verifyDeadline = deps.now() + WATCH_MS;
		let dispatchedReset = false;
		const submitted = await deps
			.write(device, prior.config, prior.autoSel ?? false, () => {
				dispatchedReset = true;
				verifyDeadline = deps.now() + WATCH_MS;
			})
			.catch(() => false);
		if (!submitted) {
			// The port can vanish after dispatch started. Observe its next
			// incarnation before deciding whether another restore is necessary.
			if (dispatchedReset) {
				const returned = await waitForDevice(
					key,
					prior.anchor,
					dispatchDeadline,
					deps,
					(candidate) => !attempted.has(candidate.generation),
				);
				if (!returned) return false;
				const state = await readCarrierState(returned, deps);
				if (verifiesPrior(prior, state.config, state.autoSel)) return true;
			}
			continue;
		}
		const restored = await waitForDevice(
			key,
			prior.anchor,
			verifyDeadline,
			deps,
			async (candidate) => {
				if (candidate.generation === device.generation) return false;
				const state = await readCarrierState(candidate, deps);
				return verifiesPrior(prior, state.config, state.autoSel);
			},
		);
		return restored !== undefined;
	}
	return false;
}

export async function replayCarrierConfig(
	key: string,
	state: Readonly<Record<string, unknown>>,
	deps: DeviceOperations = deviceOperations,
): Promise<"restored" | "failed"> {
	const parsed = previousConfig.safeParse(state);
	if (!parsed.success) return "failed";
	const prior = parsed.data;
	// An executing entry may precede the USB drop. The outgoing MM object can
	// still report the old config while an activation already committed in firmware.
	const returned = await waitForDevice(
		key,
		prior.anchor,
		deps.now() + WATCH_MS,
		deps,
		(device) => device.generation !== prior.anchor.generation,
	);
	const device = returned ?? (await findAtHeldKey(key, prior.anchor, deps));
	if (!device) return "failed";
	// This read talks to the modem. MM may still be catching up with sysfs.
	const live = await deps.catalog(device).catch(() => undefined);
	if (verifiesPrior(prior, live?.active, live?.autoSel)) return "restored";
	return (await restoreCarrierConfig(key, prior, deps)) ? "restored" : "failed";
}

export function recoverCarrierConfigJournal(
	key: string,
	state: Readonly<Record<string, unknown>>,
	deps: DeviceOperations = deviceOperations,
): Promise<"restored" | "failed"> {
	return withHeldJournalKey(key, async () => {
		const entry = await readMutationEntry(key);
		if (!entry || entry.state === "armed") return "restored";
		if (!isDeepStrictEqual(entry.preState, state)) return "failed";
		const result = await replayCarrierConfig(key, state, deps);
		// Older builds saved the notice before the journal committed. Retire a
		// notice for this attempt only, after independently running the inverse.
		if (previousConfig.safeParse(state).data?.anchor.family === "dell") {
			const { dir, id } = choiceLocation(key);
			const record = manualChoice.safeParse(
				await readPrivateJson({ dir }, id).catch(() => undefined),
			);
			if (record.success && record.data.attemptId === entry.attemptId)
				await writePrivateJson({ dir }, id, undefined).catch(() => undefined);
		}
		return result;
	});
}

registerModemConfigInverse(FORMAT, {
	rollback: recoverCarrierConfigJournal,
});

type PendingOperation = {
	status: CarrierConfigStatusOutput;
	cancelled: boolean;
	finishedAt?: number;
};
const operations = new Map<string, PendingOperation>();

function recentCarrierConfigStatus(stableKey: string) {
	const operation = operations.get(stableKey);
	return operation &&
		(operation.finishedAt === undefined ||
			Date.now() - operation.finishedAt < RESULT_LIFETIME_MS)
		? operation.status
		: undefined;
}

export async function getCarrierConfigStatus(
	stableKey: string,
	deps: DeviceOperations = deviceOperations,
): Promise<CarrierConfigStatusOutput> {
	const recent = recentCarrierConfigStatus(stableKey);
	if (recent) return recent;
	const notice = await readManualChoiceStatus(stableKey, deps);
	return recentCarrierConfigStatus(stableKey) ?? notice;
}

async function readManualChoiceStatus(
	stableKey: string,
	deps: DeviceOperations,
): Promise<CarrierConfigStatusOutput> {
	const { dir, id } = choiceLocation(stableKey);
	const record = manualChoice.safeParse(
		await readPrivateJson({ dir }, id).catch(() => undefined),
	);
	if (!record.success || record.data.anchor.family !== "dell")
		return { status: "idle" };
	const latestDispatch = await readPrivateJson(
		carrierDispatchStore(),
		id,
	).catch(() => undefined);
	if (latestDispatch !== record.data.attemptId) return { status: "idle" };
	const entry = await readMutationEntry(stableKey).catch(() => null);
	if (
		entry === null ||
		(entry?.attemptId === record.data.attemptId && entry.state !== "completed")
	)
		return { status: "idle" };
	const { anchor, config } = record.data;
	const device = await deps.find(anchor).catch(() => undefined);
	if (!device) return { status: "checking_remap" };
	if (
		!matchesHeldKey(device, stableKey, anchor) ||
		device.generation === anchor.generation
	)
		return { status: "idle" };
	if (!device.registered || !device.config) return { status: "checking_remap" };
	return device.config.name !== config.name
		? { status: "switched_back", name: device.config.name }
		: { status: "idle" };
}

export function cancelCarrierConfig(
	stableKey: string,
	operationId: string,
): CarrierConfigStatusOutput {
	const operation = operations.get(stableKey);
	if (
		operation?.status.status === "switching" &&
		operation.status.operationId === operationId
	)
		operation.cancelled = true;
	return recentCarrierConfigStatus(stableKey) ?? { status: "idle" };
}

type Refusal = Extract<
	CarrierConfigStatusOutput,
	{ status: "refused" }
>["reason"];
const refused = (reason: Refusal) => ({ status: "refused", reason }) as const;

export function setCarrierConfig(
	input: SetCarrierConfigInput,
): CarrierConfigStatusOutput {
	const existing = operations.get(input.stableKey);
	if (existing && existing.finishedAt === undefined)
		return refused("mutation_in_progress");
	if (getIsStreaming() || isStreamSessionUnconfirmed())
		return refused("streaming_active");
	for (const [key, operation] of operations) {
		if (
			operation.finishedAt !== undefined &&
			Date.now() - operation.finishedAt >= RESULT_LIFETIME_MS
		)
			operations.delete(key);
	}
	const status = { status: "switching", operationId: randomUUID() } as const;
	const operation: PendingOperation = { status, cancelled: false };
	operations.set(input.stableKey, operation);
	void switchCarrierConfig(input, operation)
		.then(
			(result) => {
				operation.status = result;
			},
			() => {
				operation.status = { status: "failed" };
			},
		)
		.finally(() => {
			operation.finishedAt = Date.now();
		});
	return status;
}

export async function switchCarrierConfig(
	input: SetCarrierConfigInput,
	operation: PendingOperation,
	deps: DeviceOperations = deviceOperations,
): Promise<CarrierConfigStatusOutput> {
	let device: CarrierConfigDevice | undefined;
	let next: CarrierConfig | undefined;
	let prior: PreviousConfig | undefined;
	let notice: z.infer<typeof manualChoice> | undefined;
	const automatic = input.choice.mode === "automatic";
	const outcome = await withJournaledModemMutation<CarrierConfigStatusOutput>(
		input.stableKey,
		"modem-config",
		async () => {
			device = await deps.target(input);
			if (!device || (automatic && device.family === "dell"))
				return { value: refused("unsupported") };
			if (
				device.stableKey !== input.stableKey ||
				!device.serial ||
				!device.unitLinkId
			)
				return { value: refused("identity_unresolved") };
			const catalog = await deps.catalog(device).catch(() => undefined);
			if (!catalog) return { value: refused("previous_unreadable") };
			const choice = input.choice;
			if (choice.mode === "manual") {
				next = catalog.options.find(({ id }) => id === choice.id);
				if (!next) return { value: refused("choice_unavailable") };
			}
			if (
				(automatic && catalog.autoSel) ||
				(next?.id === catalog.active.id && catalog.autoSel !== true)
			)
				return { value: refused("already_active") };
			prior = {
				format: FORMAT,
				anchor: {
					family: device.family,
					device: device.device,
					generation: device.generation,
					serial: device.serial,
					unitLinkId: device.unitLinkId,
				},
				config: catalog.active,
				...(catalog.autoSel === undefined ? {} : { autoSel: catalog.autoSel }),
			};
			return { preState: prior };
		},
		async (mutation) => {
			if (!device || !prior)
				throw new Error("Carrier configuration pre-state missing");
			const source = device;
			const saved = prior;
			if (operation.cancelled)
				return { confirmed: true, value: { status: "idle" } };
			const current = await deps.target(input);
			if (
				current?.device !== source.device ||
				current.generation !== source.generation ||
				current.serial !== saved.anchor.serial ||
				current.unitLinkId !== saved.anchor.unitLinkId ||
				current.stableKey !== input.stableKey
			)
				return { confirmed: true, value: refused("identity_unresolved") };
			if (source.family === "dell") {
				// Fence older notices before contacting the modem. The optional
				// notice store can fail and later surface its previous contents.
				const { id } = choiceLocation(input.stableKey);
				try {
					await writePrivateJson(
						carrierDispatchStore(),
						id,
						mutation.entry.attemptId,
					);
				} catch {
					return { confirmed: true, value: refused("mutation_blocked") };
				}
			}
			await mutation.markExecuting();
			const result = await runCarrierConfigSwitch(
				input.stableKey,
				mutation.entry.attemptId,
				source,
				saved,
				next,
				automatic,
				operation,
				deps,
			);
			notice = result.notice;
			return result;
		},
	);
	if (!outcome.ok) return refused(outcome.refusal);
	// The mutation lease and journal have settled. The reboot notice is optional.
	if (notice) {
		const { dir, id } = choiceLocation(input.stableKey);
		await writePrivateJson({ dir }, id, notice).catch(() => undefined);
	}
	return outcome.value;
}

async function runCarrierConfigSwitch(
	key: string,
	attemptId: string,
	source: CarrierConfigDevice,
	prior: PreviousConfig,
	next: CarrierConfig | undefined,
	automatic: boolean,
	operation: PendingOperation,
	deps: DeviceOperations,
): Promise<{
	confirmed: boolean;
	value: CarrierConfigStatusOutput;
	notice?: z.infer<typeof manualChoice>;
}> {
	let deadline = deps.now() + WATCH_MS;
	let since = Date.now();
	const retiredGenerations: string[] = [];
	const submitted = await deps
		.write(source, next, automatic, () => {
			retiredGenerations.push(source.generation);
			deadline = deps.now() + WATCH_MS;
			since = Date.now();
		})
		.catch(() => false);
	if (submitted) {
		let observedGeneration = source.generation;
		const observe = async (): Promise<CarrierConfigObservation | undefined> => {
			const target = await findAtHeldKey(key, prior.anchor, deps);
			if (!target) return undefined;
			observedGeneration = target.generation;
			const reset = source.generation !== target.generation;
			const state =
				reset && target.registered
					? await readCarrierState(target, deps)
					: undefined;
			const registered =
				target.registered &&
				(source.family === "dell" || state?.autoSel === automatic);
			const journal =
				source.family === "dell" && reset
					? await deps.readJournal(since)
					: undefined;
			return {
				reset,
				generation: target.generation,
				registered,
				...(state?.config ? { config: state.config } : {}),
				...(journal ? { journal, modemIndex: String(target.index) } : {}),
			};
		};
		const result = await watchCarrierConfig({
			family: source.family,
			...(next ? { active: next } : {}),
			deadline,
			now: deps.now,
			wait: deps.wait,
			observe,
			cancelled: () => operation.cancelled,
		});
		if (result.status !== "revert") {
			if (source.family === "dell" && next) {
				const notice = {
					attemptId,
					anchor: {
						...prior.anchor,
						generation:
							result.status === "switched"
								? observedGeneration
								: source.generation,
					},
					config: next,
				};
				return { confirmed: true, value: result, notice };
			}
			return { confirmed: true, value: result };
		}
		if (result.mappingGeneration)
			retiredGenerations.push(result.mappingGeneration);
	}
	operation.status = { status: "restoring" };
	const restored = await restoreCarrierConfig(
		key,
		prior,
		deps,
		retiredGenerations,
	).catch(() => false);
	return restored
		? {
				confirmed: true,
				value: { status: "restored", name: prior.config.name },
			}
		: { confirmed: false, value: { status: "failed" } };
}
