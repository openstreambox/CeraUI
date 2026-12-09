import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createUsbEnumerator } from "@ceralive/modem-control";
import type {
	CarrierConfigOptionsInput,
	CarrierConfigOptionsOutput,
	CarrierConfigStatusOutput,
	SetCarrierConfigInput,
} from "@ceraui/rpc/schemas";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import { z } from "zod";
import { isStreamSessionUnconfirmed } from "../streaming/stream-liveness.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import {
	type CarrierConfigAnchor,
	type CarrierConfigDevice,
	findCarrierConfigDevice,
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
		serial: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
	}),
	config: z.object({
		id: z.string().min(1).max(192),
		name: z.string().regex(carrierName),
		revision: z.string().regex(/^[0-9A-F]{8}$/),
	}),
	autoSel: z.boolean().optional(),
});
type PreviousConfig = z.infer<typeof previousConfig>;

async function targetFor(input: CarrierConfigOptionsInput) {
	if (modemStableKeyForMmTarget(input.device) !== input.stableKey)
		return undefined;
	const target = await readCarrierConfigDevice(Number(input.device));
	if (!target) return undefined;
	const devices = await createUsbEnumerator().enumerate();
	const physical = devices.find(
		({ physicalUid }) => deriveModemStableKey(physicalUid) === input.stableKey,
	);
	const path =
		physical?.sysfsPath &&
		(await realpath(physical.sysfsPath).catch(() => undefined));
	return path === target.device ? target : undefined;
}

export async function getCarrierConfigOptions(
	input: CarrierConfigOptionsInput,
): Promise<CarrierConfigOptionsOutput> {
	const target = await targetFor(input);
	if (!target) return { status: "unsupported" };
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

function changedIncarnation(
	before: CarrierConfigDevice,
	after: CarrierConfigDevice,
): boolean {
	return before.generation !== after.generation || before.index !== after.index;
}

async function waitForDevice(
	anchor: CarrierConfigAnchor,
	deadline: number,
	deps: DeviceOperations,
	valid: (device: CarrierConfigDevice) => boolean | Promise<boolean> = () =>
		true,
) {
	while (deps.now() < deadline) {
		const device = await deps.find(anchor).catch(() => undefined);
		if (device && (await valid(device)) && deps.now() < deadline) return device;
		await deps.wait(Math.max(0, Math.min(2000, deadline - deps.now())));
	}
	return undefined;
}

export async function restoreCarrierConfig(
	prior: PreviousConfig,
	deps: DeviceOperations = deviceOperations,
): Promise<boolean> {
	if (
		prior.anchor.family === "rm520" &&
		(prior.autoSel === undefined || prior.config.id !== prior.config.name)
	)
		return false;
	if (prior.anchor.family === "dell" && !pdcId.test(prior.config.id))
		return false;
	const device = await waitForDevice(prior.anchor, deps.now() + WATCH_MS, deps);
	if (!device) return false;
	let deadline = deps.now() + WATCH_MS;
	const submitted = await deps
		.write(device, prior.config, prior.autoSel ?? false, () => {
			deadline = deps.now() + WATCH_MS;
		})
		.catch(() => false);
	if (!submitted) return false;
	const restored = await waitForDevice(
		prior.anchor,
		deadline,
		deps,
		async (candidate) =>
			changedIncarnation(device, candidate) &&
			candidate.config !== undefined &&
			sameCarrierConfig(prior.config, candidate.config) &&
			(prior.autoSel === undefined ||
				(await deps.autoSel(candidate).catch(() => undefined)) ===
					prior.autoSel),
	);
	return restored !== undefined;
}

registerModemConfigInverse(FORMAT, {
	async rollback(_key, state) {
		const parsed = previousConfig.safeParse(state);
		if (!parsed.success) return "failed";
		const device = await waitForDevice(
			parsed.data.anchor,
			performance.now() + WATCH_MS,
			deviceOperations,
		);
		if (
			device?.config &&
			sameCarrierConfig(parsed.data.config, device.config) &&
			(parsed.data.autoSel === undefined ||
				(await readCarrierAutoSel(device)) === parsed.data.autoSel)
		)
			return "restored";
		return (await restoreCarrierConfig(parsed.data)) ? "restored" : "failed";
	},
});

type PendingOperation = {
	status: CarrierConfigStatusOutput;
	cancelled: boolean;
	finishedAt?: number;
};
const operations = new Map<string, PendingOperation>();

export function getCarrierConfigStatus(
	stableKey: string,
): CarrierConfigStatusOutput {
	const operation = operations.get(stableKey);
	return operation &&
		(operation.finishedAt === undefined ||
			Date.now() - operation.finishedAt < RESULT_LIFETIME_MS)
		? operation.status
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
	return getCarrierConfigStatus(stableKey);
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
	const automatic = input.choice.mode === "automatic";
	const outcome = await withJournaledModemMutation<CarrierConfigStatusOutput>(
		input.stableKey,
		"modem-config",
		async () => {
			device = await deps.target(input);
			if (!device || (automatic && device.family === "dell"))
				return { value: refused("unsupported") };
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
					...(device.serial ? { serial: device.serial } : {}),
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
				current.generation !== source.generation
			)
				return { confirmed: true, value: refused("identity_unresolved") };
			await mutation.markExecuting();
			return runCarrierConfigSwitch(
				source,
				saved,
				next,
				automatic,
				operation,
				deps,
			);
		},
	);
	return outcome.ok ? outcome.value : refused(outcome.refusal);
}

async function runCarrierConfigSwitch(
	source: CarrierConfigDevice,
	prior: PreviousConfig,
	next: CarrierConfig | undefined,
	automatic: boolean,
	operation: PendingOperation,
	deps: DeviceOperations,
): Promise<{ confirmed: boolean; value: CarrierConfigStatusOutput }> {
	let deadline = deps.now() + WATCH_MS;
	let since = Date.now();
	const submitted = await deps
		.write(source, next, automatic, () => {
			deadline = deps.now() + WATCH_MS;
			since = Date.now();
		})
		.catch(() => false);
	if (submitted) {
		const observe = async (): Promise<CarrierConfigObservation | undefined> => {
			const target = await deps.find(prior.anchor).catch(() => undefined);
			if (!target) return undefined;
			const reset = changedIncarnation(source, target);
			const connected =
				target.connected &&
				(source.family === "dell" ||
					(await deps.autoSel(target).catch(() => undefined)) === automatic);
			const journal =
				source.family === "dell" && reset
					? await deps.readJournal(since)
					: undefined;
			return {
				reset,
				connected,
				...(target.config ? { config: target.config } : {}),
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
			// The mapping warning can precede a second reset. Keep the lease until it settles.
			if (result.status === "switched_back")
				await waitForDevice(
					prior.anchor,
					deadline,
					deps,
					(device) => device.connected && device.config?.name === result.name,
				);
			return { confirmed: true, value: result };
		}
	}
	operation.status = { status: "restoring" };
	const restored = await restoreCarrierConfig(prior, deps).catch(() => false);
	return restored
		? {
				confirmed: true,
				value: { status: "restored", name: prior.config.name },
			}
		: { confirmed: false, value: { status: "failed" } };
}
