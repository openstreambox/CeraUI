/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import type { AddonConfig, AddonState } from "@ceraui/rpc/schemas";
import {
	loadJsonConfig,
	writeFileAtomicSync,
} from "../helpers/config-loader.ts";
import {
	coerceLegacySource,
	dropEmptySshPassword,
	migrateAdaptiveBalancer,
	RUNTIME_CONFIG_DEFAULTS,
	type RuntimeConfig,
	runtimeConfigSchema,
} from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import {
	RuntimeConfigAuthorityError,
	readRuntimeConfigAuthority,
} from "../helpers/runtime-config-authority.ts";
import { setSrtPassphraseRedactionSource } from "../helpers/srt-secret-redaction.ts";
import { setStreamIdRedactionSource } from "../helpers/stream-id-secret.ts";
import { MOCK_CONFIG_PAIRING_DEFAULTS } from "../mocks/mock-config.ts";
import { shouldUseMocks } from "../mocks/mock-service.ts";
import { getPasswordHash, setPasswordHash } from "../rpc/state/password.ts";
import {
	announceConfigSave,
	announceConfigSaved,
} from "./config-save-listeners.ts";
import { dropUnofferedAudioBackend } from "./streaming/audio-backend.ts";
import { getSshPasswordHash, setSshPasswordHash } from "./system/ssh.ts";

/**
 * Where the runtime config persists.
 *
 * Bare and CWD-relative BY DESIGN: the shipped unit pins
 * `WorkingDirectory=/opt/ceralive/`, so on a device it always resolves under the
 * service's own state directory. Under a test runner there is no such anchor —
 * the CWD is wherever the suite happened to be invoked from — and `saveConfig()`
 * rewrites the file WHOLE, so a suite exercising the real persistence path
 * against this default overwrites a live `config.json` with its fixtures. Tests
 * therefore redirect it; see `setConfigFilePath`.
 */
let configFile = "config.json";

export function getConfigFilePath(): string {
	return configFile;
}

export function setConfigFilePath(filePath: string): void {
	configFile = filePath;
}

let config: RuntimeConfig = {};
setSrtPassphraseRedactionSource(() => [config.srt_passphrase]);
setStreamIdRedactionSource(() => [
	config.srt_streamid,
	config.relay_streamid_override,
]);
let authorityFailure: RuntimeConfigAuthorityError | undefined;

export async function loadConfig() {
	authorityFailure = new RuntimeConfigAuthorityError();
	let raw: unknown;
	try {
		raw = await readRuntimeConfigAuthority(configFile);
	} catch (error) {
		if (error instanceof RuntimeConfigAuthorityError) authorityFailure = error;
		throw error;
	}
	// The default audio source is the "Auto" sentinel (RUNTIME_CONFIG_DEFAULTS):
	// the audio follows the video source, resolved at start/idle-preview. This
	// subsumes the former static per-board asrc guess.
	const result = await loadJsonConfig(
		configFile,
		runtimeConfigSchema,
		RUNTIME_CONFIG_DEFAULTS,
		{ parsed: raw },
	);
	const loaded = dropEmptySshPassword(coerceLegacySource(result.data));
	config = dropUnofferedAudioBackend(migrateAdaptiveBalancer(loaded));
	if (loaded.audio_backend !== config.audio_backend)
		logger.info(
			`config.json: stored audio backend "${loaded.audio_backend}" is not offered; the engine default applies`,
		);
	authorityFailure = undefined;
	// Write a moved balancer back at once, so the file says what the device
	// sends. Only the two balancer keys change in the file as it was read:
	// defaults, derived fields and keys this version does not know stay as
	// they are until an ordinary save. A marker-only change waits for that save.
	if (
		config.balancer !== loaded.balancer &&
		raw !== null &&
		typeof raw === "object" &&
		!Array.isArray(raw)
	) {
		try {
			writeFileAtomicSync(
				configFile,
				JSON.stringify({
					...raw,
					balancer: config.balancer,
					balancer_aimd_migrated: true,
				}),
				{ mode: 0o600 },
			);
		} catch (err) {
			logger.warn(
				"config: could not save the balancer move to aimd; the next save writes it",
				{ err },
			);
		}
	}

	// Apply mock pairing AFTER file load so it overrides any absent/undefined remote_key in config.json
	// shouldUseMocks() is false on real devices.
	if (shouldUseMocks()) {
		Object.assign(config, MOCK_CONFIG_PAIRING_DEFAULTS);
	}

	// Key names only: config.json holds credentials (ssh_pass, the password and
	// SSH hashes, remote_key), and the journal keeps whatever is logged here.
	logger.debug("config loaded", { keys: Object.keys(config).sort() });

	// Lazy import breaks the config↔audio cycle (audio.ts imports getConfig).
	const { warnIfConfiguredAudioSourceUnavailable } = await import(
		"./streaming/audio.ts"
	);
	warnIfConfiguredAudioSourceUnavailable(config.asrc);

	// Extract and set password hashes (they're stored separately for security)
	setPasswordHash(config.password_hash);
	setSshPasswordHash(config.ssh_pass_hash);

	// Clear password hashes from in-memory config for security
	config.password_hash = undefined;
	config.ssh_pass_hash = undefined;
}

export function saveConfig() {
	writeConfigSnapshot(config);
}

export function saveSshPersistenceChoice(enabled: boolean): void {
	// An unrelated whole-config save must not pick up a rejected SSH choice.
	writeConfigSnapshot({ ...config, ssh_persistent: enabled });
	config.ssh_persistent = enabled;
}

function writeConfigSnapshot(snapshot: RuntimeConfig): void {
	if (authorityFailure) throw authorityFailure;
	// Listeners observe the live config, not an uncommitted snapshot.
	announceConfigSave(config);
	const dataToSave: RuntimeConfig = {
		...snapshot,
		password_hash: getPasswordHash(),
		ssh_pass_hash: getSshPasswordHash(),
	};
	// Must stay sync: sync callers (setBitrate/setAutostart) depend on the write
	// finishing before return. Atomic (temp+fsync+rename) so a crash mid-write
	// can't corrupt config.json — add-on state lives here too (E3).
	writeFileAtomicSync(configFile, JSON.stringify(dataToSave), { mode: 0o600 });
	announceConfigSaved(config);
}

/** False until a strict load has succeeded; the boot owner retries until it does. */
export function isRuntimeConfigAvailable(): boolean {
	return authorityFailure === undefined;
}

export function getConfig(): RuntimeConfig {
	if (authorityFailure) throw authorityFailure;
	return config;
}

export function getAddons(): AddonConfig {
	return getConfig().addons ?? {};
}

export function setAddonState(id: string, state: AddonState): void {
	config.addons = { ...getAddons(), [id]: state };
	saveConfig();
}

export function removeAddonState(id: string): void {
	const { [id]: _removed, ...rest } = getAddons();
	config.addons = rest;
	saveConfig();
}
