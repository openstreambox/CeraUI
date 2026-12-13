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

import type {
	ActiveEncode,
	AudioMixExcludedInput,
	AudioSource,
	BondMapping,
	BufferingStatus,
	EngineBitrate,
	NetworkIngest,
	PreviewEncoderRealized,
	ResolvedAsrcReason,
	UnclaimedAdapter,
	UsbDevicesWire,
	UsbHelperWire,
} from "@ceraui/rpc/schemas";
import type WebSocket from "ws";
import {
	configMessage,
	rememberConfigSent,
} from "../../rpc/config-broadcast.ts";
import {
	BLUETOOTH_EVENT,
	getBluetoothStatusMessage,
} from "../bluetooth/bluetooth-runtime.ts";
import { getCellularStack } from "../cellular/cellular-stack.ts";
import { getConfig } from "../config.ts";
import {
	getUsbDevicesWire,
	getUsbHelper,
} from "../devices/usb-devices-wire.ts";
import { buildModemsWireMessage } from "../modems/modem-status.ts";
import { linkLookingStatus } from "../network/link-discovery.ts";
import { getNetworkIngestInfo } from "../network/network-ingest.ts";
import { netIfBuildMsg } from "../network/network-interfaces.ts";
import { getUnclaimedAdapters } from "../network/unclaimed-adapters.ts";
import { getPhoneLinkCounts } from "../network/uplink-health/state";
import { buildRelaysMsg, getRelays } from "../remote/remote-relays.ts";
import { setup } from "../setup";
import { getActiveEncodeStatus } from "../streaming/active-encode-status.ts";
import { deriveAudioSources, getAudioDevices } from "../streaming/audio.ts";
import { excludedAudioInputs } from "../streaming/audio-inputs.ts";
import {
	getAudioMixActive,
	getAudioOffActive,
} from "../streaming/audio-mix-status.ts";
import {
	getPendingAudioFollowAsrc,
	getResolvedAsrc,
	getResolvedAsrcCandidates,
	getResolvedAsrcReason,
} from "../streaming/auto-audio.ts";
import { isConnectionRestarting } from "../streaming/connection-restarting.ts";
import { getEngineBitrateStatus } from "../streaming/engine-bitrate-status.ts";
import { buildBondMapping } from "../streaming/link-mapping-report.ts";
import {
	type LinkTelemetryMessage,
	linkTelemetryStatus,
} from "../streaming/link-telemetry.ts";
import { AUDIO_CODECS } from "../streaming/pipeline-sources.ts";
import { getPipelinesMessage } from "../streaming/pipelines.ts";
import { getPreviewEncoderRealizedStatus } from "../streaming/preview-encoder-status.ts";
import { getSourcesMessage } from "../streaming/sources.ts";
import {
	getStreamLifecycleState,
	getStreamStopAuthority,
	streamStopRestartStatus,
} from "../streaming/stream-lifecycle-status.ts";
import type { StreamReconnectStatus } from "../streaming/stream-reconnect.ts";
import { getStreamReconnectStatus } from "../streaming/stream-reconnect-wiring.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import { getCarryingStatus } from "../system/carrying.ts";
import { CPU_EVENT, getCpuInfo } from "../system/cpu.ts";
import { ENCODER_LOAD_EVENT, getEncoderLoad } from "../system/encoder-load.ts";
import { FAN_EVENT, getFan } from "../system/fan.ts";
import { getPhoneBoxHealth } from "../system/readiness";
import { getRevisions } from "../system/revisions.ts";
import { getSensors } from "../system/sensors.ts";
import {
	getAvailableUpdates,
	getSoftUpdateStatus,
	getUpdateState,
} from "../system/software-updates.ts";
import { getCachedSshStatus, getSshStatus } from "../system/ssh.ts";
import {
	getCachedTailscaleStatus,
	getTailscaleStatus,
} from "../system/tailscale.ts";
import { getOrchestratorWireState } from "../system/update-orchestrator/runtime.ts";
import { wifiBuildLegacyRemoteMsg, wifiBuildMsg } from "../wifi/wifi.ts";
import { notificationSendPersistent } from "./notifications.ts";
import { buildMsg } from "./websocket-server.ts";

export type StatusResponseMessage = {
	phone_box?: boolean;
	phone_links?: { ready: number; sending: number | null };
	box_health?: ReturnType<typeof getPhoneBoxHealth>;
	is_streaming?: ReturnType<typeof getIsStreaming>;
	audio_mix_active?: boolean;
	audio_mix_excluded?: AudioMixExcludedInput[];
	audio_off_active?: boolean | undefined;
	stream_lifecycle?: ReturnType<typeof getStreamLifecycleState>;
	stop_authority?: boolean;
	stop_restart_required?: boolean;
	stop_restart_recovered?: boolean;
	stop_outcome_id?: string | null;
	available_updates?: ReturnType<typeof getAvailableUpdates>;
	updating?: ReturnType<typeof getSoftUpdateStatus>;
	update_state?: ReturnType<typeof getUpdateState>;
	update_orchestrator?: ReturnType<typeof getOrchestratorWireState>;
	ssh?: ReturnType<typeof getCachedSshStatus>;
	tailscale?: ReturnType<typeof getCachedTailscaleStatus>;
	wifi?: ReturnType<typeof wifiBuildMsg>;
	modems?: ReturnType<typeof buildModemsWireMessage>;
	asrcs?: Array<keyof ReturnType<typeof getAudioDevices>>;
	audio_sources?: AudioSource[];
	resolved_asrc?: string | null;
	resolved_asrc_reason?: ResolvedAsrcReason | null;
	resolved_asrc_candidates?: string[] | null;
	pending_audio_follow_asrc?: string | null;
	set_password?: boolean;
	remote?: true | { error: string };
	linkTelemetry?: LinkTelemetryMessage | null;
	link_telemetry_waiting?: boolean;
	bond_mapping?: BondMapping | null;
	buffering?: BufferingStatus | null;
	network_ingest?: NetworkIngest | null;
	carrying?: ReturnType<typeof getCarryingStatus>;
	active_encode?: ActiveEncode | null;
	engine_bitrate?: EngineBitrate | null;
	preview_encoder_realized?: PreviewEncoderRealized | null;
	cellular_initializing?: boolean;
	wifi_looking?: boolean;
	modems_looking?: boolean;
	connection_restarting?: boolean;
	stream_reconnect?: StreamReconnectStatus | null;
	// Explicitly `| undefined`: the field carries a THIRD state beyond present /
	// absent-because-empty — "the probe has not answered yet" — and under
	// `exactOptionalPropertyTypes` that is the only shape that can express it.
	unclaimed_adapters?: UnclaimedAdapter[] | undefined;
	usb_devices?: UsbDevicesWire;
	usb_helper?: UsbHelperWire;
};

export function sendStatus(conn: WebSocket, buildWifi = wifiBuildMsg) {
	// Re-probe SSH in the background; broadcasts only if the status changed.
	void getSshStatus();
	void getTailscaleStatus();
	const usbHelper = getUsbHelper();
	const wifi = buildWifi();
	const modems = buildModemsWireMessage();
	conn.send(
		buildMsg("status", {
			is_streaming: getIsStreaming(),
			audio_mix_active: getAudioMixActive(),
			audio_mix_excluded: excludedAudioInputs(getConfig()),
			audio_off_active: getAudioOffActive(),
			stream_lifecycle: getStreamLifecycleState(),
			...(getStreamStopAuthority() ? { stop_authority: true } : {}),
			...streamStopRestartStatus(),
			available_updates: getAvailableUpdates(),
			updating: getSoftUpdateStatus(),
			update_state: getUpdateState(),
			update_orchestrator: getOrchestratorWireState(),
			ssh: getCachedSshStatus(),
			tailscale: getCachedTailscaleStatus(),
			wifi,
			modems,
			asrcs: Object.keys(getAudioDevices()),
			audio_sources: deriveAudioSources(),
			resolved_asrc: getResolvedAsrc(),
			resolved_asrc_reason: getResolvedAsrcReason(),
			resolved_asrc_candidates: getResolvedAsrcCandidates(),
			pending_audio_follow_asrc: getPendingAudioFollowAsrc(),
			...linkTelemetryStatus(),
			bond_mapping: buildBondMapping(),
			network_ingest: getNetworkIngestInfo(),
			carrying: getCarryingStatus(),
			phone_box: setup.engine === "none",
			phone_links: getPhoneLinkCounts(),
			box_health: getPhoneBoxHealth(),
			active_encode: getActiveEncodeStatus(),
			engine_bitrate: getEngineBitrateStatus(),
			preview_encoder_realized: getPreviewEncoderRealizedStatus(),
			cellular_initializing: !getCellularStack().ready,
			...linkLookingStatus({ wifi, modems }),
			connection_restarting: isConnectionRestarting(),
			stream_reconnect: getStreamReconnectStatus(),
			unclaimed_adapters: getUnclaimedAdapters(),
			usb_devices: getUsbDevicesWire(),
			...(usbHelper === null ? {} : { usb_helper: usbHelper }),
		} satisfies StatusResponseMessage),
	);
}

export function sendInitialStatus(
	conn: WebSocket,
	options: {
		readonly notifications?: boolean;
		readonly audience?: "local" | "legacy-remote";
	} = {},
) {
	const config = getConfig();
	conn.send(buildMsg("config", configMessage(config)));
	rememberConfigSent(config);
	conn.send(buildMsg("pipelines", getPipelinesMessage()));
	conn.send(buildMsg("sources", getSourcesMessage()));
	if (getRelays()) conn.send(buildMsg("relays", buildRelaysMsg()));
	sendStatus(
		conn,
		options.audience === "legacy-remote"
			? wifiBuildLegacyRemoteMsg
			: wifiBuildMsg,
	);
	conn.send(buildMsg("netif", netIfBuildMsg()));
	conn.send(buildMsg("sensors", getSensors()));
	conn.send(buildMsg(ENCODER_LOAD_EVENT, getEncoderLoad()));
	conn.send(buildMsg(FAN_EVENT, getFan()));
	conn.send(buildMsg(CPU_EVENT, getCpuInfo()));
	conn.send(buildMsg(BLUETOOTH_EVENT, getBluetoothStatusMessage()));
	conn.send(buildMsg("revisions", getRevisions()));
	conn.send(buildMsg("acodecs", AUDIO_CODECS));
	if (options.notifications ?? true) notificationSendPersistent(conn, true);
}
