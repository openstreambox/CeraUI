import { dirname, join } from "node:path";
import {
	type UpdateSettings,
	updateChannelUrlSchema,
	updateSettingsInputSchema,
	updateSettingsSchema,
} from "@ceraui/rpc/schemas";
import { z } from "zod";
import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";
import {
	readStoredStateFile,
	STORED_STATE_LIMITS,
} from "./update-orchestrator/stored-state-file.ts";
import { parseAuthorityJson } from "./update-orchestrator/strict-authority-json.ts";

export const UPDATE_SETTINGS_FILE = "update-settings.json";
export const UPDATE_IMAGE_CHANNEL_FILE = "update-image-channel.json";

const imageChannelSchema = z
	.object({
		schema: z.literal(1),
		channelUrl: updateChannelUrlSchema.optional(),
		channel: z.enum(["stable", "beta"]),
		allowSystemDownloadsOverCellular: z.boolean().default(false),
	})
	.strict();

export class UpdateSettingsValidationError extends Error {
	override readonly name = "UpdateSettingsValidationError";
	readonly code = "invalid_update_settings";
}

let updateSettingsFilePath = UPDATE_SETTINGS_FILE;
let imageChannelFilePath: string | null = null;
let systemCellularRevocations = 0;
let packageCellularRevocations = 0;

// Snapshot before reading preferences. Turning permission back on does not
// revive an earlier transaction, even if its first read was still pending.
export function packageConsentStillCurrent(): () => boolean {
	const revision = packageCellularRevocations;
	return () => revision === packageCellularRevocations;
}

// A successful revocation also invalidates a read already in flight.
export function createSystemCellularConsentRead(
	loadSettings: () => Promise<UpdateSettings>,
): () => Promise<() => boolean> {
	const revision = systemCellularRevocations;
	return async () => {
		const settings = await loadSettings();
		return () =>
			revision === systemCellularRevocations &&
			settings.allowSystemOverCellular;
	};
}

let settingsRevision = 0;

export function setUpdateSettingsFilePathForTest(
	filePath: string | null,
): void {
	updateSettingsFilePath = filePath ?? UPDATE_SETTINGS_FILE;
}

export function setUpdateImageChannelFilePathForTest(
	filePath: string | null,
): void {
	imageChannelFilePath = filePath;
}

function imageChannelPath(settingsPath: string): string {
	return (
		imageChannelFilePath ??
		join(dirname(settingsPath), UPDATE_IMAGE_CHANNEL_FILE)
	);
}

/**
 * The two files a channel address can be saved in, and a number that changes
 * with every save, for a reader that keeps its own copy.
 */
export function updateSettingsFiles(): {
	readonly paths: readonly [string, string];
	readonly revision: number;
} {
	return {
		paths: [updateSettingsFilePath, imageChannelPath(updateSettingsFilePath)],
		revision: settingsRevision,
	};
}

// No settings file is the factory state, and settings are re-read on every
// orchestrator tick; the shared loader's missing-file warn would repeat every
// 3 s for the life of the process. Say it once per path, at info.
const reportedAbsent = new Set<string>();
const reportedMigrationFailure = new Set<string>();

async function readPreferences<T>(
	filePath: string,
	schema: z.ZodType<T>,
): Promise<T | null> {
	let raw: string | null;
	try {
		raw = await readStoredStateFile(filePath, STORED_STATE_LIMITS.settings);
	} catch (cause) {
		logger.warn(`Failed to read config file: ${filePath}`);
		throw new UpdateSettingsValidationError(
			"Unreadable persisted update settings",
			{ cause },
		);
	}
	if (raw === null) return null;
	let value: unknown;
	try {
		value = parseAuthorityJson(raw);
	} catch (cause) {
		logger.warn(`Invalid JSON in config file: ${filePath}`);
		throw new UpdateSettingsValidationError(
			"Invalid persisted update settings",
			{ cause },
		);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		reportInvalidPreferences(filePath, parsed.error.issues);
		throw new UpdateSettingsValidationError(
			"Invalid persisted update settings",
		);
	}
	reportedInvalid.delete(filePath);
	return parsed.data;
}

// Every orchestrator tick re-reads these files, so a file another CeraUI wrote in
// a shape this one rejects fails each tick. Name the file and the failing keys
// once per distinct problem, for the support download.
const reportedInvalid = new Map<string, string>();

function reportInvalidPreferences(
	filePath: string,
	issues: z.ZodError["issues"],
): void {
	const problems = issues.map((issue) => {
		const at = issue.path.map(String).join(".") || "(root)";
		return issue.code === "unrecognized_keys"
			? `${at}: unrecognized ${issue.keys.join(",")}`
			: `${at}: ${issue.code}`;
	});
	const signature = problems.join("; ");
	if (reportedInvalid.get(filePath) === signature) return;
	reportedInvalid.set(filePath, signature);
	logger.warn(
		"Persisted update settings rejected; update checks stop until the file is fixed",
		{
			path: filePath,
			problems,
		},
	);
}

/** Read the effective image channel without migrating or saving preferences. */
export async function readUpdateChannel(): Promise<UpdateSettings["channel"]> {
	await readPreferences(updateSettingsFilePath, updateSettingsSchema);
	const image = await readPreferences(
		imageChannelPath(updateSettingsFilePath),
		imageChannelSchema,
	);
	return image?.channel ?? updateSettingsSchema.parse({}).channel;
}

/**
 * Package cellular consent from the primary settings file alone, read-only:
 * no image-channel sidecar and no migration. A missing file is the factory
 * state and gets the default; an unreadable or invalid one gives null, so a
 * caller can insist on an unmetered uplink instead of guessing.
 */
export async function readPackageCellularConsent(
	filePath = updateSettingsFilePath,
): Promise<boolean | null> {
	const revision = settingsRevision;
	let consent: boolean | null;
	try {
		const settings = await readPreferences(filePath, updateSettingsSchema);
		consent = (settings ?? updateSettingsSchema.parse({}))
			.allowPackagesOverCellular;
	} catch {
		consent = null;
	}
	// A save during the read may have revoked consent; read again.
	if (revision !== settingsRevision)
		return readPackageCellularConsent(filePath);
	return consent;
}

export async function loadUpdateSettings(
	filePath = updateSettingsFilePath,
): Promise<UpdateSettings> {
	const revision = settingsRevision;
	const settings = await readPreferences(filePath, updateSettingsSchema);
	const imageChannel = await readPreferences(
		imageChannelPath(filePath),
		imageChannelSchema,
	);
	// Saves are synchronous; reload reads spanning a save before returning or migrating.
	if (revision !== settingsRevision) return loadUpdateSettings(filePath);
	if (settings === null) {
		if (!reportedAbsent.has(filePath)) {
			reportedAbsent.add(filePath);
			logger.info(`Update settings not saved yet: ${filePath}, using defaults`);
		}
		const defaults = updateSettingsSchema.parse({});
		return imageChannel
			? {
					...defaults,
					channel: imageChannel.channel,
					channelUrl: imageChannel.channelUrl,
					allowSystemOverCellular:
						imageChannel.allowSystemDownloadsOverCellular,
				}
			: defaults;
	}
	// Older CeraUI rewrites the six-key file with check-only permission.
	// Only the sidecar can retain consent to the newer download contract.
	if (imageChannel)
		return {
			...settings,
			channel: imageChannel.channel,
			channelUrl: imageChannel.channelUrl,
			allowSystemOverCellular: imageChannel.allowSystemDownloadsOverCellular,
		};

	// Write the rollback-compatible settings first; the sidecar marks migration complete.
	const migrated = {
		...settings,
		channel: "beta" as const,
		allowSystemOverCellular: false,
	};
	try {
		saveUpdateSettings(migrated, filePath);
		logger.info(
			"Update settings moved to the image-only channel: system images follow beta, packages always come from stable",
		);
	} catch (cause) {
		if (!reportedMigrationFailure.has(filePath)) {
			reportedMigrationFailure.add(filePath);
			logger.warn(`Failed to migrate update settings: ${filePath}`, {
				cause: cause instanceof Error ? cause.message : String(cause),
			});
		}
	}
	return migrated;
}

export function saveUpdateSettings(
	input: unknown,
	filePath = updateSettingsFilePath,
): UpdateSettings {
	const parsed = updateSettingsInputSchema.safeParse(input);
	if (!parsed.success) {
		throw new UpdateSettingsValidationError("Invalid update settings input");
	}
	settingsRevision++;
	writeFileAtomicSync(
		filePath,
		JSON.stringify({
			...parsed.data,
			channelUrl: undefined,
			channel: "stable",
		}),
	);
	// The package setting is already durable if the sidecar write fails.
	if (!parsed.data.allowPackagesOverCellular) packageCellularRevocations++;
	writeFileAtomicSync(
		imageChannelPath(filePath),
		JSON.stringify({
			schema: 1,
			channel: parsed.data.channel,
			channelUrl: parsed.data.channelUrl,
			allowSystemDownloadsOverCellular: parsed.data.allowSystemOverCellular,
		}),
	);
	if (!parsed.data.allowSystemOverCellular) systemCellularRevocations++;
	return parsed.data;
}
