/*
  The supplicant feed reads wpa_supplicant's interface states off the system
  bus and hands them to the carrier watch; it never calls a supplicant method.

  A fake bus stands in for dbus-daemon and wpa_supplicant: it routes signals by
  interface, member, path and sender as the transport does, and answers
  `GetNameOwner` and `Properties.Get`. The feed must take its census from the
  current owner, follow `State` per interface name, learn an unknown path's
  name, let a signal win over an older `Get` reply, start over when the
  supplicant gets a new owner, ignore signals from anyone else, and tell the
  sink that nothing is known when the bus or the supplicant goes or it stops.
*/

import { describe, expect, test } from "bun:test";

import {
	type DbusTransport,
	type DbusValue,
	type MethodCall,
	type MethodReply,
	type SignalListener,
	type SignalSpec,
	variant,
} from "@ceralive/modem-control/transport";

import {
	OWNER_RETRY_MIN_MS,
	RESTART_MIN_MS,
	WifiSupplicantStateFeed,
} from "./wifi-supplicant-state.ts";

const SERVICE = "fi.w1.wpa_supplicant1";
const IFACE = `${SERVICE}.Interface`;
const PROPS = "org.freedesktop.DBus.Properties";
const DBUS = "org.freedesktop.DBus";
const path = (n: number) => `/fi/w1/wpa_supplicant1/Interfaces/${n}`;

type Iface = { ifname: string; state: string };

function fakeBus() {
	let owner: string | undefined = ":1.7";
	const ifaces = new Map<string, Iface>();
	const subs = new Map<
		number,
		{ spec: SignalSpec; listener: SignalListener }
	>();
	const calls: MethodCall[] = [];
	const handlers = new Map<string, Set<(payload?: unknown) => void>>();
	let nextSub = 1;
	let connected = false;
	let connectFails = false;
	let ownerQueryFails = false;
	/** Calls held back until `release()`, to order replies against signals. */
	let holdCalls = false;
	const held: Array<() => void> = [];
	let transports = 0;

	const answer = (call: MethodCall): MethodReply => {
		if (call.member === "GetNameOwner") {
			if (ownerQueryFails) throw new Error("timed out");
			if (owner === undefined) throw new Error("NameHasNoOwner");
			return { signature: "s", body: [owner] };
		}
		if (call.destination !== owner) throw new Error("ServiceUnknown");
		if (call.member === "Get" && call.args?.[0] === SERVICE)
			return { signature: "v", body: [variant("ao", [...ifaces.keys()])] };
		if (call.member === "Get" && call.args?.[0] === IFACE) {
			const iface = ifaces.get(call.path);
			if (!iface) throw new Error("UnknownObject");
			const value = call.args?.[1] === "Ifname" ? iface.ifname : iface.state;
			return { signature: "v", body: [variant("s", value)] };
		}
		throw new Error(`unexpected ${call.member}`);
	};

	const transport = (): DbusTransport => {
		transports++;
		return {
			connect: async () => {
				if (connectFails) throw new Error("ENOENT");
				connected = true;
			},
			disconnect: async () => {
				connected = false;
			},
			isConnected: () => connected,
			callMethod: (call) => {
				calls.push(call);
				return new Promise((resolve, reject) => {
					const run = () => {
						try {
							resolve(answer(call));
						} catch (err) {
							reject(err);
						}
					};
					if (holdCalls) held.push(run);
					else run();
				});
			},
			subscribeSignal: async (spec, listener) => {
				const id = nextSub++;
				subs.set(id, { spec, listener });
				return {
					unsubscribe: async () => {
						subs.delete(id);
					},
				};
			},
			on: (event, handler) => {
				const set = handlers.get(event) ?? new Set();
				handlers.set(event, set);
				set.add(handler);
			},
			off: (event, handler) => {
				handlers.get(event)?.delete(handler);
			},
			subscriptionCount: () => subs.size,
		};
	};

	const emit = (
		sender: string,
		at: string,
		iface: string,
		member: string,
		body: DbusValue[],
	) => {
		for (const { spec, listener } of [...subs.values()]) {
			if (spec.interface !== iface || spec.member !== member) continue;
			if (spec.path !== undefined && spec.path !== at) continue;
			// No sender filter here: the feed's own check is what is tested.
			listener({
				path: at,
				interface: iface,
				member,
				sender,
				signature: "",
				body,
			});
		}
	};

	return {
		ifaces,
		calls,
		subs,
		get owner() {
			return owner;
		},
		set owner(value: string | undefined) {
			owner = value;
		},
		set connectFails(value: boolean) {
			connectFails = value;
		},
		set ownerQueryFails(value: boolean) {
			ownerQueryFails = value;
		},
		set holdCalls(value: boolean) {
			holdCalls = value;
		},
		release: () => {
			for (const run of held.splice(0)) run();
		},
		get transports() {
			return transports;
		},
		transport,
		/** The supplicant changes an interface's state and signals it. */
		setState: (
			n: number,
			state: string,
			sender = owner ?? "",
			reason?: number,
		) => {
			const iface = ifaces.get(path(n));
			if (iface && sender === owner) iface.state = state;
			emit(sender, path(n), PROPS, "PropertiesChanged", [
				IFACE,
				[
					...(reason === undefined
						? []
						: [["DisconnectReason", variant("i", reason)] as DbusValue]),
					["State", variant("s", state)],
				],
				[],
			]);
		},
		setReason: (n: number, reason: number) =>
			emit(owner ?? "", path(n), PROPS, "PropertiesChanged", [
				IFACE,
				[["DisconnectReason", variant("i", reason)]],
				[],
			]),
		addIface: (n: number, ifname: string, state: string) => {
			ifaces.set(path(n), { ifname, state });
			emit(owner ?? "", "/fi/w1/wpa_supplicant1", SERVICE, "InterfaceAdded", [
				path(n),
				[
					["Ifname", variant("s", ifname)],
					["State", variant("s", state)],
				],
			]);
		},
		removeIface: (n: number) => {
			ifaces.delete(path(n));
			emit(owner ?? "", "/fi/w1/wpa_supplicant1", SERVICE, "InterfaceRemoved", [
				path(n),
			]);
		},
		ownerChanged: (next: string | undefined) => {
			const old = owner;
			owner = next;
			emit(DBUS, "/org/freedesktop/DBus", DBUS, "NameOwnerChanged", [
				SERVICE,
				old ?? "",
				next ?? "",
			]);
		},
		forge: (sender: string, n: number, state: string) =>
			emit(sender, path(n), PROPS, "PropertiesChanged", [
				IFACE,
				[["State", variant("s", state)]],
				[],
			]),
		drop: () => {
			connected = false;
			for (const handler of handlers.get("disconnected") ?? []) handler();
		},
	};
}

function harness(setup?: (bus: ReturnType<typeof fakeBus>) => void) {
	const bus = fakeBus();
	setup?.(bus);
	const states = new Map<string, string>();
	const log: string[] = [];
	let resets = 0;
	let clock = 0;
	const timers: Array<{ callback: () => void; at: number; cleared: boolean }> =
		[];
	const feed = new WifiSupplicantStateFeed({
		createTransport: bus.transport,
		sink: {
			state: (ifname, state) => {
				log.push(`${ifname}=${state ?? "-"}`);
				if (state === undefined) states.delete(ifname);
				else states.set(ifname, state);
			},
			reason: (ifname, reason) => {
				log.push(`${ifname}!${reason}`);
			},
			reset: () => {
				resets++;
				states.clear();
			},
		},
		now: () => clock,
		setTimeout: (callback, ms) => {
			timers.push({ callback, at: clock + ms, cleared: false });
			return timers.length - 1;
		},
		clearTimeout: (timer) => {
			const entry = timers[timer as number];
			if (entry) entry.cleared = true;
		},
	});
	const flush = async () => {
		for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
	};
	const advance = async (ms: number) => {
		const until = clock + ms;
		for (;;) {
			const due = timers
				.filter((t) => !t.cleared && t.at <= until)
				.sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			due.cleared = true;
			clock = due.at;
			due.callback();
			await flush();
		}
		clock = until;
	};
	return {
		bus,
		feed,
		states,
		log,
		resets: () => resets,
		flush,
		advance,
	};
}

describe("WifiSupplicantStateFeed", () => {
	test("takes a census of the supplicant's interfaces and follows State", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
			bus.ifaces.set(path(1), { ifname: "wlxd8448974ef48", state: "scanning" });
		});
		h.feed.start();
		await h.flush();
		expect(h.feed.connected).toBe(true);
		expect(Object.fromEntries(h.states)).toEqual({
			wlan0: "completed",
			wlxd8448974ef48: "scanning",
		});
		h.bus.setState(0, "disconnected");
		expect(h.states.get("wlan0")).toBe("disconnected");
		h.bus.setState(0, "scanning");
		expect(h.states.get("wlan0")).toBe("scanning");
		await h.feed.stop();
	});

	test("a signalled DisconnectReason is handed on before its State", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.feed.start();
		await h.flush();
		h.log.length = 0;
		h.bus.setState(0, "disconnected", undefined, 3);
		h.bus.setReason(0, -4);
		h.bus.setState(0, "scanning");
		expect(h.log).toEqual([
			"wlan0!3",
			"wlan0=disconnected",
			"wlan0!-4",
			"wlan0=scanning",
		]);
		await h.feed.stop();
	});

	test("a reason from a path not met yet is handed on once its name is known", async () => {
		const h = harness();
		h.feed.start();
		await h.flush();
		h.bus.ifaces.set(path(9), { ifname: "wlan2", state: "disconnected" });
		h.bus.setState(9, "disconnected", undefined, 3);
		await h.flush();
		expect(h.log).toEqual(["wlan2!3", "wlan2=disconnected"]);
		await h.feed.stop();
	});

	test("never calls anything but GetNameOwner and Properties.Get", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.feed.start();
		await h.flush();
		h.bus.setState(0, "disconnected");
		h.bus.addIface(4, "wlan1", "inactive");
		h.bus.setState(5, "scanning");
		await h.flush();
		expect(h.bus.calls.length).toBeGreaterThan(0);
		for (const call of h.bus.calls) {
			expect(
				call.member === "GetNameOwner" ||
					(call.member === "Get" && call.interface === PROPS),
			).toBe(true);
			// A stored reason may belong to an old disconnection.
			expect(call.args?.[1]).not.toBe("DisconnectReason");
		}
		await h.feed.stop();
	});

	test("an interface added later is followed by its name", async () => {
		const h = harness();
		h.feed.start();
		await h.flush();
		h.bus.addIface(3, "wlan1", "disconnected");
		expect(h.states.get("wlan1")).toBe("disconnected");
		h.bus.setState(3, "completed");
		expect(h.states.get("wlan1")).toBe("completed");
		h.bus.removeIface(3);
		expect(h.states.has("wlan1")).toBe(false);
		expect(h.log.at(-1)).toBe("wlan1=-");
		await h.feed.stop();
	});

	test("a signal from a path it has not met yet is resolved to its name", async () => {
		const h = harness();
		h.feed.start();
		await h.flush();
		// Added before the feed subscribed: only its property signal arrives.
		h.bus.ifaces.set(path(9), { ifname: "wlan2", state: "completed" });
		h.bus.setState(9, "disconnected");
		await h.flush();
		expect(h.states.get("wlan2")).toBe("disconnected");
		await h.feed.stop();
	});

	test("a signal wins over a Get reply asked for before it", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.bus.holdCalls = true;
		h.feed.start();
		await h.flush();
		h.bus.release(); // GetNameOwner
		await h.flush();
		h.bus.release(); // Interfaces
		await h.flush();
		h.bus.release(); // Ifname
		await h.flush();
		// The State Get is in flight; the reply is built only on release, but
		// stands for the state as the Get was asked.
		const asked = h.bus.ifaces.get(path(0));
		h.bus.setState(0, "disconnected");
		if (asked) asked.state = "completed";
		h.bus.release();
		await h.flush();
		expect(h.states.get("wlan0")).toBe("disconnected");
		await h.feed.stop();
	});

	test("signals from anyone but the owner are ignored", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.feed.start();
		await h.flush();
		h.bus.forge(":1.99", 0, "disconnected");
		await h.flush();
		expect(h.states.get("wlan0")).toBe("completed");
		await h.feed.stop();
	});

	test("a restarted supplicant starts the census over under its new owner", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.feed.start();
		await h.flush();
		const resetsBefore = h.resets();
		h.bus.ifaces.clear();
		h.bus.ownerChanged(undefined);
		await h.flush();
		expect(h.resets()).toBe(resetsBefore + 1);
		expect(h.states.size).toBe(0);
		// The old owner's late signal changes nothing.
		h.bus.forge(":1.7", 0, "disconnected");
		expect(h.states.size).toBe(0);
		h.bus.ifaces.set(path(0), { ifname: "wlan0", state: "scanning" });
		h.bus.ownerChanged(":1.42");
		await h.flush();
		expect(h.states.get("wlan0")).toBe("scanning");
		h.bus.setState(0, "completed");
		expect(h.states.get("wlan0")).toBe("completed");
		await h.feed.stop();
	});

	test("a supplicant that is not running yet is picked up when it starts", async () => {
		const h = harness((bus) => {
			bus.owner = undefined;
		});
		h.feed.start();
		await h.flush();
		expect(h.feed.connected).toBe(true);
		expect(h.states.size).toBe(0);
		h.bus.ifaces.set(path(0), { ifname: "wlan0", state: "disconnected" });
		h.bus.ownerChanged(":1.8");
		await h.flush();
		expect(h.states.get("wlan0")).toBe("disconnected");
		await h.feed.stop();
	});

	test("a lost bus resets the sink and reconnects with a growing delay", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.feed.start();
		await h.flush();
		expect(h.bus.transports).toBe(1);
		h.bus.connectFails = true;
		h.bus.drop();
		await h.flush();
		expect(h.states.size).toBe(0);
		expect(h.feed.connected).toBe(false);
		await h.advance(RESTART_MIN_MS);
		expect(h.bus.transports).toBe(2);
		await h.advance(RESTART_MIN_MS);
		// The second try waits twice as long.
		expect(h.bus.transports).toBe(2);
		h.bus.connectFails = false;
		await h.advance(RESTART_MIN_MS);
		expect(h.bus.transports).toBe(3);
		expect(h.states.get("wlan0")).toBe("completed");
		await h.feed.stop();
	});

	test("stopping unsubscribes everything and resets the sink", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.feed.start();
		await h.flush();
		expect(h.bus.subs.size).toBeGreaterThan(0);
		await h.feed.stop();
		expect(h.bus.subs.size).toBe(0);
		expect(h.states.size).toBe(0);
		h.bus.setState(0, "disconnected");
		expect(h.states.size).toBe(0);
		await h.advance(RESTART_MIN_MS * 4);
		expect(h.bus.transports).toBe(1);
	});

	test("a failed owner query is asked again until it answers", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
			bus.ownerQueryFails = true;
		});
		h.feed.start();
		await h.flush();
		expect(h.feed.connected).toBe(true);
		expect(h.states.size).toBe(0);
		await h.advance(OWNER_RETRY_MIN_MS);
		expect(h.states.size).toBe(0);
		h.bus.ownerQueryFails = false;
		// The second wait is twice as long.
		await h.advance(OWNER_RETRY_MIN_MS * 2);
		expect(h.states.get("wlan0")).toBe("completed");
		const asked = h.bus.calls.filter((c) => c.member === "GetNameOwner");
		await h.advance(OWNER_RETRY_MIN_MS * 20);
		expect(h.bus.calls.filter((c) => c.member === "GetNameOwner")).toEqual(
			asked,
		);
		await h.feed.stop();
	});

	test("stopping while the census is in flight leaves nothing behind", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.bus.holdCalls = true;
		h.feed.start();
		await h.flush();
		h.bus.release(); // GetNameOwner
		await h.flush();
		const stopped = h.feed.stop();
		h.bus.release(); // Interfaces, answered after the stop
		await stopped;
		await h.flush();
		h.bus.release();
		await h.flush();
		expect(h.states.size).toBe(0);
		expect(h.bus.subs.size).toBe(0);
		h.bus.setState(0, "disconnected");
		expect(h.states.size).toBe(0);
	});

	test("an owner change while the census is in flight drops the old answer", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), { ifname: "wlan0", state: "completed" });
		});
		h.bus.holdCalls = true;
		h.feed.start();
		await h.flush();
		h.bus.release(); // GetNameOwner
		await h.flush();
		// The supplicant restarts while the Interfaces Get is pending.
		h.bus.ifaces.set(path(0), { ifname: "wlan0", state: "scanning" });
		h.bus.ownerChanged(":1.50");
		await h.flush();
		for (let i = 0; i < 6; i++) {
			h.bus.release();
			await h.flush();
		}
		expect(h.states.get("wlan0")).toBe("scanning");
		await h.feed.stop();
	});

	test("malformed paths, names and states are ignored", async () => {
		const h = harness((bus) => {
			bus.ifaces.set(path(0), {
				ifname: "wlan0; rm -rf /",
				state: "completed",
			});
		});
		h.feed.start();
		await h.flush();
		expect(h.states.size).toBe(0);
		h.bus.addIface(2, "wlan1", "Not A State!");
		expect(h.states.size).toBe(0);
		await h.feed.stop();
	});
});
