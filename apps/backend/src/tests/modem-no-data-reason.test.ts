/*
 * A modem whose bearer reads connected while nothing gets through says so on
 * its row.
 *
 * Measured on an FM350-GL: after a network-type write the data session was
 * gone within 9 s ("PDP context not found"), and ModemManager, NetworkManager
 * and the row all kept reading "connected" for more than 7 minutes. The status
 * a modem reports cannot carry this, so it rides `availability_reason`, as the
 * other statements about a row's reading do.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
	dataPathLostSeen,
	NO_DATA_AVAILABILITY_REASON,
	resetDataPathCheckRequestsForTest,
} from "../modules/modems/data-path-check.ts";
import {
	type DbusModemView,
	fromDbusView,
	fromMmcliModem,
} from "../modules/modems/modem-wire-adapters.ts";
import { withConnectionConfig } from "../modules/modems/modem-wire-producer.ts";
import { projectModemWire } from "../modules/modems/modem-wire-projection.ts";
import {
	getModems,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import { reconcileModems } from "../modules/modems/state/modems-state-cache.ts";

const ID = 7;

function modem(extra: Partial<Modem> = {}): Modem {
	return {
		ifname: "wwan7",
		name: "Fixture modem",
		model: "Fixture",
		sim_network: "Fixture carrier",
		network_type: {
			supported: { "4g": { allowed: "4g", preferred: "none" } },
			active: "4g",
		},
		status: {
			connection: "connected",
			network_type: "4G",
			signal: 80,
			roaming: false,
			network: "Fixture carrier",
		},
		...extra,
	} as Modem;
}

const VIEW: DbusModemView = {
	runtimeId: ID,
	ifname: "wwan7",
	mmState: "connected",
	model: "Fixture",
	manufacturer: "Fixture",
	equipmentId: "000000000000007",
	registration: { status: "home", activeRats: new Set(["lte"]) },
	signal: 80,
	supportedNetworkTypes: ["4g"],
	activeNetworkType: "4g",
};

const mmcliReason = (row: Modem) =>
	fromMmcliModem(ID, row).additive?.availability_reason;
const dbusReason = (view: Partial<DbusModemView>) =>
	fromDbusView({ ...VIEW, ...view }).additive?.availability_reason;

afterEach(() => {
	for (const id of Object.keys(getModems())) removeModem(Number(id));
	resetDataPathCheckRequestsForTest();
});

describe("the row reason of a bearer that carries nothing", () => {
	test("is stated on both backends, with the modem's own status left as reported", () => {
		const source = fromMmcliModem(ID, modem({ data_path_lost: true }));
		expect(source.additive?.availability_reason).toBe(
			NO_DATA_AVAILABILITY_REASON,
		);
		expect(source.status?.connection).toBe("connected");
		expect(dbusReason({ dataPathLost: true })).toBe(
			NO_DATA_AVAILABILITY_REASON,
		);
	});

	test("is absent for a modem that never lost its data path", () => {
		expect(mmcliReason(modem())).toBeUndefined();
		expect(dbusReason({})).toBeUndefined();
	});

	test("is retracted with an empty reason once data flows again", () => {
		// A status-only frame merges into the client's row, so only an explicit
		// empty reason takes the earlier one away.
		expect(mmcliReason(modem({ data_path_lost: false }))).toBe("");
		expect(dbusReason({ dataPathLost: false })).toBe("");
	});

	test("gives way to a reason that says more", () => {
		expect(
			mmcliReason(modem({ data_path_lost: true, not_responding: true })),
		).toBe("modem_not_responding");
		expect(
			dbusReason({
				dataPathLost: true,
				availabilityReason: "mm-restarting",
			}),
		).toBe("mm-restarting");
		// A retraction of that other reason is no statement of its own.
		expect(
			mmcliReason(modem({ data_path_lost: true, not_responding: false })),
		).toBe(NO_DATA_AVAILABILITY_REASON);
	});

	test("reaches the wire row", () => {
		const { message } = projectModemWire(
			[fromMmcliModem(ID, modem({ data_path_lost: true }))],
			{ hasGsmAutoconfig: false },
		);
		expect(message[String(ID)]?.availability_reason).toBe(
			NO_DATA_AVAILABILITY_REASON,
		);
		expect(message[String(ID)]?.status?.connection).toBe("connected");
	});

	test("the D-Bus view takes it from the modem's stored state", () => {
		setModem(ID, modem({ data_path_lost: true }));
		expect(withConnectionConfig({ ...VIEW }).dataPathLost).toBe(true);
		setModem(ID, modem({ data_path_lost: false }));
		expect(withConnectionConfig({ ...VIEW }).dataPathLost).toBe(false);
		setModem(ID, modem());
		expect("dataPathLost" in withConnectionConfig({ ...VIEW })).toBe(false);
	});

	test("the D-Bus view of a modem back under a new id reads no data before its stored state does", () => {
		const idPath = "platform-fixture.usb-usb-0:1.2";
		dataPathLostSeen.set(idPath, 1);
		// ModemManager lists it again; the stored state has no row for the id yet.
		const fresh = withConnectionConfig({ ...VIEW, idPath });
		expect(fresh.dataPathLost).toBe(true);
		expect(fromDbusView(fresh).additive.availability_reason).toBe(
			NO_DATA_AVAILABILITY_REASON,
		);
		// Stored without the answer yet: the port's last reading still stands.
		setModem(ID, modem());
		expect(withConnectionConfig({ ...VIEW, idPath }).dataPathLost).toBe(true);
		// The stored answer wins once it is there.
		setModem(ID, modem({ data_path_lost: false }));
		expect(withConnectionConfig({ ...VIEW, idPath }).dataPathLost).toBe(false);
		// Another port's reading says nothing about this modem.
		setModem(ID, modem());
		expect(
			"dataPathLost" in
				withConnectionConfig({
					...VIEW,
					idPath: "platform-fixture.usb-usb-0:1.3",
				}),
		).toBe(false);
	});

	test("a change of it alone is a change of the row, though no reading moved", () => {
		const ids = (next: Modem, prev: Modem) =>
			reconcileModems({ [ID]: next }, { [ID]: prev }).changed.map(
				(entry) => entry.id,
			);
		expect(ids(modem({ data_path_lost: true }), modem())).toEqual([ID]);
		expect(
			ids(modem({ data_path_lost: false }), modem({ data_path_lost: true })),
		).toEqual([ID]);
		expect(
			ids(modem({ data_path_lost: false }), modem({ data_path_lost: false })),
		).toEqual([]);
	});
});
