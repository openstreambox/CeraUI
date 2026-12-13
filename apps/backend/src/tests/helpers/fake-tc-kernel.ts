/**
 * A small model of the kernel's qdisc rules that the uplink shaper depends on.
 *
 * It is not a tc parser. It understands the exact argv shapes the shaper
 * issues and enforces the rules that matter for transitions:
 *
 * - `qdisc replace ... handle H <kind>` on an existing qdisc H only changes
 *   parameters; a different kind is refused with the kernel's own message
 *   ("Invalid qdisc name: must match existing qdisc.", tc exit 2).
 * - `qdisc replace ... root <kind>` without a handle grafts a new root when the
 *   kind differs (or the root is the unnamed default) and drops the old tree.
 * - `qdisc add ... root handle H <kind>` grafts only over the unnamed default;
 *   over any named root the kernel refuses it ("NLM_F_REPLACE needed to
 *   override."), whether the device is up or down.
 * - `qdisc del ... root handle H` needs H to be the current root ("Invalid
 *   handle."), and the kernel then reattaches the device default.
 * - `qdisc del ... parent P` frees the child at P; a prio band is then left
 *   without a listed qdisc.
 * - Deleting or grafting over a qdisc frees its children, classes and filters.
 * - An fw `filter replace` is keyed by parent, priority and handle: a new
 *   handle adds a filter next to the old one instead of replacing it.
 */

import type {
	QdiscTree,
	ShaperFilter,
} from "../../modules/network/uplink-shaper/applier.ts";

export interface FakeQdisc {
	readonly kind: string;
	readonly handle: string;
	readonly parent: string;
	readonly argv: readonly string[];
}

interface FakeDevice {
	readonly defaultRoot: { readonly kind: string; readonly handle: string };
	root: FakeQdisc;
	children: FakeQdisc[];
	classes: { readonly classid: string; readonly parent: string }[];
	filters: FakeFilter[];
}

interface FakeFilter {
	readonly parent: string;
	readonly pref: number;
	readonly handle: string;
	readonly flowid: string;
	readonly argv: readonly string[];
}

export class FakeTcError extends Error {
	constructor(message: string) {
		super(`Command failed: tc: ${message}`);
		this.name = "FakeTcError";
	}
}

export class FakeTcKernel {
	readonly #devices = new Map<string, FakeDevice>();
	readonly commands: string[] = [];
	#refuse: ((line: string) => string | undefined) | undefined;
	#failAfter: ((line: string) => string | undefined) | undefined;

	constructor(defaults: Record<string, string>) {
		for (const [ifname, kind] of Object.entries(defaults)) {
			const defaultRoot = { kind, handle: "0:" };
			this.#devices.set(ifname, {
				defaultRoot,
				root: { ...defaultRoot, parent: "root", argv: [] },
				children: [],
				classes: [],
				filters: [],
			});
		}
	}

	/** Make matching commands fail with the given kernel message. */
	refuse(predicate: ((line: string) => string | undefined) | undefined): void {
		this.#refuse = predicate;
	}

	/**
	 * Make matching commands take effect and then fail, as a tc call that times
	 * out after the kernel already accepted the change.
	 */
	failAfter(
		predicate: ((line: string) => string | undefined) | undefined,
	): void {
		this.#failAfter = predicate;
	}

	readQdiscs = async (ifname: string): Promise<QdiscTree> => {
		const device = this.#device(ifname);
		return {
			root: { kind: device.root.kind, handle: device.root.handle },
			children: device.children.map(({ kind, handle, parent }) => ({
				kind,
				handle,
				parent,
			})),
		};
	};

	readFilters = async (ifname: string): Promise<ShaperFilter[]> => {
		const device = this.#device(ifname);
		return device.filters
			.filter((filter) => filter.parent === device.root.handle)
			.map(({ pref, handle, flowid }) => ({ pref, handle, flowid }));
	};

	runTc = async (argv: readonly string[]): Promise<void> => {
		const line = argv.join(" ");
		this.commands.push(line);
		const refused = this.#refuse?.(line);
		if (refused !== undefined) throw new FakeTcError(refused);
		this.#execute(argv, line);
		const failed = this.#failAfter?.(line);
		if (failed !== undefined) throw new FakeTcError(failed);
	};

	#execute(argv: readonly string[], line: string): void {
		const [object, verb, devKeyword, ifname, ...rest] = argv;
		if (devKeyword !== "dev" || ifname === undefined)
			throw new FakeTcError(`unsupported argv ${line}`);
		const device = this.#device(ifname);
		if (object === "qdisc" && verb === "replace")
			this.#replaceQdisc(device, rest, argv);
		else if (object === "qdisc" && verb === "add")
			this.#addRootQdisc(device, rest, argv);
		else if (object === "qdisc" && verb === "del") this.#delQdisc(device, rest);
		else if (object === "class" && verb === "replace")
			this.#replaceClass(device, rest);
		else if (object === "filter" && verb === "replace")
			this.#replaceFilter(device, rest, argv);
		else throw new FakeTcError(`unsupported argv ${line}`);
	}

	/** The installed tree as stable lines: qdiscs, classes, then filters. */
	tree(ifname: string): string[] {
		const device = this.#device(ifname);
		return [
			`qdisc ${device.root.kind} ${device.root.handle} root`,
			...device.children.map(
				(child) => `qdisc ${child.kind} ${child.handle} parent ${child.parent}`,
			),
			...device.classes.map(
				(entry) => `class ${entry.classid} parent ${entry.parent}`,
			),
			...device.filters.map(
				(filter) =>
					`filter parent ${filter.parent} pref ${filter.pref} handle ${filter.handle} flowid ${filter.flowid}`,
			),
		];
	}

	/** The last argv that created or changed the qdisc at `handle`. */
	qdiscArgv(ifname: string, handle: string): string | undefined {
		const device = this.#device(ifname);
		const qdisc = [device.root, ...device.children].find(
			(entry) => entry.handle === handle,
		);
		return qdisc?.argv.join(" ");
	}

	#device(ifname: string): FakeDevice {
		const device = this.#devices.get(ifname);
		if (device === undefined)
			throw new FakeTcError(`Cannot find device "${ifname}"`);
		return device;
	}

	#replaceQdisc(
		device: FakeDevice,
		rest: readonly string[],
		argv: readonly string[],
	): void {
		if (rest[0] === "root") {
			if (rest[1] === "handle") {
				const handle = rest[2] ?? "";
				const kind = rest[3] ?? "";
				if (device.root.handle === handle) {
					if (device.root.kind !== kind)
						throw new FakeTcError(
							"Error: Invalid qdisc name: must match existing qdisc.",
						);
					device.root = { ...device.root, argv };
					return;
				}
				if (device.children.some((child) => child.handle === handle))
					throw new FakeTcError("Error: Invalid parent: qdisc is in use.");
				this.#graftRoot(device, { kind, handle, parent: "root", argv });
				return;
			}
			const kind = rest[1] ?? "";
			if (device.root.handle !== "0:" && device.root.kind === kind) {
				device.root = { ...device.root, argv };
				return;
			}
			this.#graftRoot(device, { kind, handle: "0:", parent: "root", argv });
			return;
		}
		if (rest[0] !== "parent" || rest[2] !== "handle")
			throw new FakeTcError(`unsupported qdisc argv ${argv.join(" ")}`);
		const parent = rest[1] ?? "";
		const handle = rest[3] ?? "";
		const kind = rest[4] ?? "";
		this.#assertClassExists(device, parent);
		const existing = device.children.find((child) => child.handle === handle);
		if (existing !== undefined) {
			if (existing.kind !== kind)
				throw new FakeTcError(
					"Error: Invalid qdisc name: must match existing qdisc.",
				);
			device.children = device.children.map((child) =>
				child.handle === handle ? { ...child, argv } : child,
			);
			return;
		}
		const displaced = device.children.find((child) => child.parent === parent);
		if (displaced !== undefined) this.#freeQdisc(device, displaced.handle);
		device.children.push({ kind, handle, parent, argv });
	}

	#addRootQdisc(
		device: FakeDevice,
		rest: readonly string[],
		argv: readonly string[],
	): void {
		if (rest[0] !== "root" || rest[1] !== "handle" || rest.length !== 4)
			throw new FakeTcError(`unsupported qdisc argv ${argv.join(" ")}`);
		if (device.root.handle !== "0:")
			throw new FakeTcError("Error: NLM_F_REPLACE needed to override.");
		this.#graftRoot(device, {
			kind: rest[3] ?? "",
			handle: rest[2] ?? "",
			parent: "root",
			argv,
		});
	}

	#delQdisc(device: FakeDevice, rest: readonly string[]): void {
		if (rest[0] === "parent") {
			const child = device.children.find((entry) => entry.parent === rest[1]);
			if (child === undefined)
				throw new FakeTcError(
					"Error: Cannot find specified qdisc on specified device.",
				);
			this.#freeQdisc(device, child.handle);
			return;
		}
		if (rest[0] !== "root")
			throw new FakeTcError(`unsupported qdisc del ${rest.join(" ")}`);
		if (rest[1] === "handle") {
			if (device.root.handle !== rest[2])
				throw new FakeTcError("Error: Invalid handle.");
		} else if (device.root.handle === "0:") {
			throw new FakeTcError("Error: Cannot delete qdisc with handle of zero.");
		}
		this.#graftRoot(device, {
			...device.defaultRoot,
			parent: "root",
			argv: [],
		});
	}

	#replaceClass(device: FakeDevice, rest: readonly string[]): void {
		const parent = rest[1] ?? "";
		const classid = rest[3] ?? "";
		const owner = this.#qdisc(device, parent);
		if (owner?.kind !== "htb")
			throw new FakeTcError("Error: Specified qdisc kind is unknown.");
		device.classes = [
			...device.classes.filter((entry) => entry.classid !== classid),
			{ classid, parent },
		];
	}

	#replaceFilter(
		device: FakeDevice,
		rest: readonly string[],
		argv: readonly string[],
	): void {
		// parent P protocol all priority N handle H fw flowid F
		const parent = rest[1] ?? "";
		const pref = Number(rest[rest.indexOf("priority") + 1]);
		const handle = rest[rest.indexOf("handle") + 1] ?? "";
		const flowid = rest[rest.indexOf("flowid") + 1] ?? "";
		if (this.#qdisc(device, parent) === undefined)
			throw new FakeTcError("Error: Parent Qdisc doesn't exists.");
		const same = (filter: FakeFilter) =>
			filter.parent === parent &&
			filter.pref === pref &&
			filter.handle === handle;
		device.filters = [
			...device.filters.filter((filter) => !same(filter)),
			{ parent, pref, handle, flowid, argv },
		];
	}

	#graftRoot(device: FakeDevice, root: FakeQdisc): void {
		device.root = root;
		device.children = [];
		device.classes = [];
		device.filters = [];
	}

	#qdisc(device: FakeDevice, handle: string): FakeQdisc | undefined {
		return [device.root, ...device.children].find(
			(entry) => entry.handle === handle,
		);
	}

	#assertClassExists(device: FakeDevice, classid: string): void {
		const major = `${classid.split(":")[0]}:`;
		const owner = this.#qdisc(device, major);
		const minor = Number.parseInt(classid.split(":")[1] ?? "", 16);
		if (owner?.kind === "prio" && (minor === 1 || minor === 2)) return;
		if (
			owner?.kind === "htb" &&
			device.classes.some((entry) => entry.classid === classid)
		)
			return;
		throw new FakeTcError("Error: Failed to find specified qdisc.");
	}

	#freeQdisc(device: FakeDevice, handle: string): void {
		const freed = new Set([handle]);
		let grew = true;
		while (grew) {
			grew = false;
			for (const child of device.children) {
				const major = `${child.parent.split(":")[0]}:`;
				if (freed.has(major) && !freed.has(child.handle)) {
					freed.add(child.handle);
					grew = true;
				}
			}
		}
		device.children = device.children.filter(
			(child) => !freed.has(child.handle),
		);
		device.classes = device.classes.filter(
			(entry) => !freed.has(`${entry.parent.split(":")[0]}:`),
		);
		device.filters = device.filters.filter(
			(filter) => !freed.has(`${filter.parent.split(":")[0]}:`),
		);
	}
}

/** Deps for an applier whose devices always report one root and nothing else. */
export function rootOnlyTc(
	kind: string,
	handle = "0:",
): {
	readQdiscs: (ifname: string) => Promise<QdiscTree>;
	readFilters: (ifname: string) => Promise<ShaperFilter[]>;
} {
	return {
		readQdiscs: async () => ({ root: { kind, handle }, children: [] }),
		readFilters: async () => [],
	};
}

/**
 * Deps for an applier whose devices report an owned `ca00:` root until a
 * `tc qdisc del ... ca00:` passes through `runTc`; the kernel default
 * (`noqueue 0:`) then takes its place, as on a real device. Every command is
 * appended to `commands`.
 */
export function ownedRootTc(
	commands: string[][],
	kind = "prio",
): {
	readQdiscs: (ifname: string) => Promise<QdiscTree>;
	readFilters: (ifname: string) => Promise<ShaperFilter[]>;
	runTc: (argv: readonly string[]) => Promise<void>;
} {
	const released = new Set<string>();
	return {
		readQdiscs: async (ifname) => ({
			root: released.has(ifname)
				? { kind: "noqueue", handle: "0:" }
				: { kind, handle: "ca00:" },
			children: [],
		}),
		readFilters: async () => [],
		runTc: async (argv) => {
			commands.push([...argv]);
			if (argv[1] === "del" && argv.includes("ca00:") && argv[3])
				released.add(argv[3]);
		},
	};
}
