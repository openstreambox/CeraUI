/**
 * Bluetooth is broadcast on change only, and no page ever asks for it: what the
 * sign-in brings is all a page knows until the next change. Without it the
 * Network tab says "Bluetooth is off" while a paired microphone is connected.
 *
 * Driven over a real Bun WebSocket server and the real login procedure, the path
 * every browser uses (not the relay's `modules/ui/status.ts::sendInitialStatus`).
 */
import { expect, spyOn, test } from "bun:test";

import * as bluetooth from "../modules/bluetooth/bluetooth-runtime.ts";
import { buildBluetoothStatus } from "../modules/bluetooth/bluetooth-wire.ts";
import { setup } from "../modules/setup.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { initSocketData } from "../rpc/context.ts";
import { getPasswordHash, setPasswordHash } from "../rpc/state/password.ts";
import type { SocketData } from "../rpc/types.ts";

const PASSWORD = "bluetooth-push-fixture";
const ADAPTER = "/org/bluez/hci0";

/** The radio is on and a paired microphone is connected. */
const MIC_CONNECTED = buildBluetoothStatus({
	available: true,
	enabled: true,
	adapters: [
		{
			path: ADAPTER,
			address: "11:22:33:44:55:66",
			name: "box",
			powered: true,
			discovering: false,
			discoverable: false,
			pairable: true,
			pending: undefined,
		},
	],
	devices: [
		{
			path: `${ADAPTER}/dev_AA_BB_CC_DD_EE_FF`,
			adapterPath: ADAPTER,
			address: "AA:BB:CC:DD:EE:FF",
			name: "Mic",
			paired: true,
			trusted: true,
			connected: true,
			blocked: false,
			rssi: undefined,
			uuids: ["0000111e-0000-1000-8000-00805f9b34fb"],
			deviceClass: "audio-input",
			scoCapable: true,
			batteryPercentage: 80,
			pending: undefined,
		},
	],
	agent: { registered: true, isDefaultAgent: true },
	bootReconnectDone: true,
});

test("a page that signs in between two changes knows the connected microphone", async () => {
	const savedHash = getPasswordHash();
	// buildInitialStatus() fires getSshStatus(), which rejects on a malformed
	// setup.ssh_user a sibling test file may have left in the shared setup object.
	const savedSshUser = setup.ssh_user;
	setup.ssh_user = undefined;
	setPasswordHash(
		Bun.password.hashSync(PASSWORD, { algorithm: "bcrypt", cost: 4 }),
	);
	using _state = spyOn(bluetooth, "getBluetoothStatusMessage").mockReturnValue(
		MIC_CONNECTED,
	);
	const server = Bun.serve<SocketData>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) =>
			self.upgrade(request, { data: initSocketData() })
				? undefined
				: new Response("no upgrade", { status: 400 }),
		websocket: createWebSocketHandler(),
	});
	const page = new WebSocket(`ws://127.0.0.1:${server.port}`);
	try {
		const frames: Array<Record<string, unknown>> = [];
		const drained = Promise.withResolvers<void>();
		page.addEventListener("message", ({ data }) => {
			const frame = JSON.parse(String(data));
			frames.push(frame);
			if (frame.id === "drain") drained.resolve();
		});
		await new Promise((resolve) =>
			page.addEventListener("open", resolve, { once: true }),
		);
		const login = { password: PASSWORD, persistent_token: false };
		page.send(
			JSON.stringify({ id: "login", path: ["auth", "login"], input: login }),
		);
		while (!frames.some(({ id }) => id === "login")) await Bun.sleep(5);
		// Answered after every frame the sign-in sent.
		page.send(JSON.stringify({ id: "drain", path: ["no", "such", "call"] }));
		await drained.promise;

		expect(frames[0]).toMatchObject({ id: "login", result: { success: true } });
		expect(
			frames.filter((frame) => "bluetooth" in frame).map((f) => f.bluetooth),
		).toEqual([MIC_CONNECTED]);
	} finally {
		page.close();
		await server.stop(true);
		setPasswordHash(savedHash);
		setup.ssh_user = savedSshUser;
	}
});
