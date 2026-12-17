import {
	NoRootQdiscError,
	SHAPER_CONFIG,
	type ShaperAlgorithm,
	type ShaperApplyRequest,
	ShaperUnavailableError,
} from "./contracts.ts";
import { buildShaperPlan } from "./plan.ts";

export interface RootQdisc {
	readonly kind: string;
	readonly handle: string;
}

/** A qdisc below the root, as `tc qdisc show` lists it. */
export interface ChildQdisc {
	readonly kind: string;
	readonly handle: string;
	readonly parent: string;
}

/** One device's qdiscs from a single `tc qdisc show dev X`. */
export interface QdiscTree {
	readonly root: RootQdisc;
	readonly children: readonly ChildQdisc[];
}

/** An fw filter attached to the owned root, as `tc filter show` lists it. */
export interface ShaperFilter {
	readonly pref: number;
	readonly handle: string;
	readonly flowid: string;
}

export interface UplinkShaperApplierDeps {
	readonly readQdiscs: (ifname: string) => Promise<QdiscTree>;
	readonly readFilters: (ifname: string) => Promise<readonly ShaperFilter[]>;
	readonly runTc: (argv: readonly string[]) => Promise<void>;
	readonly readBacklog: (ifname: string) => Promise<number>;
	readonly readRecordedRoots?: () => Promise<Record<string, RootQdisc>>;
	readonly writeRecordedRoots?: (
		roots: Record<string, RootQdisc>,
	) => Promise<void>;
}

/** The handle tc prints for the root the kernel attached on its own. */
const KERNEL_DEFAULT_HANDLE = "0:";

const RECOGNIZED_DEFAULTS = new Set([
	"mq",
	"fq_codel",
	"noqueue",
	"pfifo_fast",
]);

export class UplinkShaperApplier {
	readonly #deps: UplinkShaperApplierDeps;
	readonly #recorded = new Map<string, RootQdisc>();
	readonly #installed = new Map<string, InstalledTree>();
	#algorithm: ShaperAlgorithm = "cake";
	#cakeRefused = false;
	#ownershipLoaded = false;
	/** The records as last written, so an unchanged tick writes nothing. */
	#persisted: string | undefined;

	constructor(deps: UplinkShaperApplierDeps) {
		this.#deps = deps;
	}

	/**
	 * Bring every requested interface to `request` and release the others.
	 *
	 * Each interface is read once per call and handled on its own: a foreign
	 * root, a failed read or a refused command on one interface is reported but
	 * does not stop the others from reaching the requested mode.
	 */
	async apply(request: ShaperApplyRequest): Promise<ShaperAlgorithm> {
		await this.#loadRecordedRoots();
		const ifnames = [
			...new Set(request.uplinks.map((uplink) => uplink.ifname)),
		];
		const trees = await this.#inventory(ifnames);
		const restoreErrors = await this.#restoreOmitted(ifnames);
		if (request.mode === "idle") {
			// The next stream probes CAKE again.
			this.#cakeRefused = false;
			const errors = await this.#installAll(request, "idle", trees);
			throwAny([...restoreErrors, ...errors]);
			return this.#algorithm;
		}
		if (!this.#cakeRefused) {
			const cakeErrors = await this.#installAll(request, "cake", trees);
			const cakeFailures = cakeErrors.filter((error) => !isStateFailure(error));
			if (cakeFailures.length === 0) {
				this.#algorithm = "cake";
				throwAny([...restoreErrors, ...cakeErrors]);
				return this.#algorithm;
			}
			// The fallback inventories every interface again: the CAKE attempt
			// changed them, and one whose first read failed must be recorded
			// before HTB touches it.
			const htbErrors = await this.#installAll(
				request,
				"htb",
				await this.#inventory(ifnames),
			);
			const htbFailures = htbErrors.filter((error) => !isStateFailure(error));
			if (htbFailures.length > 0) {
				throw new ShaperUnavailableError(
					"tc_apply_failed",
					`CAKE probe failed: ${messagesOf(cakeFailures)}; HTB fallback failed: ${messagesOf(htbFailures)}`,
				);
			}
			// Keep HTB for the rest of this stream rather than rebuilding the
			// tree on every tick to probe CAKE again.
			this.#cakeRefused = true;
			this.#algorithm = "htb-fq_codel";
			throwAny([...restoreErrors, ...htbErrors]);
			return this.#algorithm;
		}
		const errors = await this.#installAll(request, "htb", trees);
		const failures = errors.filter((error) => !isStateFailure(error));
		if (failures.length > 0) {
			// Probe both algorithms again on the next attempt.
			this.#cakeRefused = false;
			throw new ShaperUnavailableError(
				"tc_apply_failed",
				`HTB apply failed: ${messagesOf(failures)}`,
			);
		}
		this.#algorithm = "htb-fq_codel";
		throwAny([...restoreErrors, ...errors]);
		return this.#algorithm;
	}

	async clientBacklog(ifname: string): Promise<number> {
		return await this.#deps.readBacklog(ifname);
	}

	recordedRoots(): Record<string, RootQdisc> {
		return Object.fromEntries(
			[...this.#recorded.entries()].sort(([left], [right]) =>
				left.localeCompare(right),
			),
		);
	}

	/** Release every recorded interface; one failure does not stop the rest. */
	async teardown(): Promise<void> {
		await this.#loadRecordedRoots();
		const errors: unknown[] = [];
		for (const [ifname, root] of [...this.#recorded.entries()].sort(
			([left], [right]) => left.localeCompare(right),
		)) {
			try {
				await this.#release(ifname, root);
			} catch (error) {
				errors.push(error);
			}
		}
		await this.#persistRecordedRoots();
		throwAny(errors);
	}

	/**
	 * Read each requested interface's live tree once and record what it should
	 * go back to.
	 *
	 * A recognized default is recorded the first time the shaper sees the
	 * interface. A record already held is kept: a default seen later can be the
	 * one the kernel reattached after a rollback (CAKE refused, a failed tick),
	 * and recording that would lose the root the interface had before. An owned
	 * root without a record (a lost or older ownership file) is recorded by its
	 * owned handle, which restores by deleting it; a default seen later replaces
	 * such a record. A root that is neither owned nor a recognized default
	 * fails that interface with `foreign_qdisc` and is never touched.
	 */
	async #inventory(
		ifnames: readonly string[],
	): Promise<Map<string, QdiscTree | Error>> {
		const trees = new Map<string, QdiscTree | Error>();
		for (const ifname of ifnames) {
			let tree: QdiscTree;
			try {
				tree = await this.#readTree(ifname);
			} catch (error) {
				trees.set(ifname, asError(error));
				continue;
			}
			const { root } = tree;
			if (root.handle === SHAPER_CONFIG.rootHandle) {
				if (!this.#recorded.has(ifname)) this.#recorded.set(ifname, root);
			} else if (RECOGNIZED_DEFAULTS.has(root.kind)) {
				const held = this.#recorded.get(ifname);
				if (held === undefined || held.handle === SHAPER_CONFIG.rootHandle)
					this.#recorded.set(ifname, root);
			} else {
				this.#installed.delete(ifname);
				trees.set(
					ifname,
					new ShaperUnavailableError(
						"foreign_qdisc",
						`${ifname} owns custom root ${root.kind} ${root.handle}`,
					),
				);
				continue;
			}
			trees.set(ifname, tree);
		}
		// The records must be stored before any tc command changes a root.
		await this.#persistRecordedRoots();
		return trees;
	}

	async #restoreOmitted(
		retainedIfnames: readonly string[],
	): Promise<unknown[]> {
		const retained = new Set(retainedIfnames);
		const omitted = [...this.#recorded.entries()].filter(
			([ifname]) => !retained.has(ifname),
		);
		if (omitted.length === 0) return [];
		const errors: unknown[] = [];
		for (const [ifname, root] of omitted) {
			try {
				await this.#release(ifname, root);
			} catch (error) {
				errors.push(error);
			}
		}
		await this.#persistRecordedRoots();
		return errors;
	}

	/**
	 * Give one interface back to the root recorded for it, then drop the record.
	 *
	 * Only a live owned root is removed. Deleting it makes the kernel reattach
	 * the device default. When the live root is then the kernel's unnamed
	 * default (handle `0:`) of a recognized kind other than the recorded one, or
	 * tc lists no root at all (a device that is down), the recorded root is put
	 * back with `tc qdisc add ... root handle ca0f:`. The kernel refuses that
	 * over any named root, on a device that is up or down, so a root someone
	 * installs between the read and the restore is not replaced. (Without a
	 * handle, `add` on a device that is down replaces whatever root it holds.)
	 * Any other root (someone else installed it) is left alone.
	 *
	 * The restore never acts on a failed read: the read is tried twice, and if
	 * both fail the record is kept and the release fails, so the next release
	 * (a later tick or teardown) reads again. The live root is read again after
	 * the delete, and while it is still `ca00:` (an earlier read was wrong) the
	 * release fails too. Any failure keeps the record.
	 */
	async #release(ifname: string, recorded: RootQdisc): Promise<void> {
		this.#installed.delete(ifname);
		if ((await this.#liveRoot(ifname))?.handle === SHAPER_CONFIG.rootHandle)
			await this.#deps.runTc(deleteOwnedRootArgv(ifname));
		const live = await this.#liveRoot(ifname);
		if (live?.handle === SHAPER_CONFIG.rootHandle)
			throw new ShaperUnavailableError(
				"qdisc_inventory_failed",
				`${SHAPER_CONFIG.rootHandle} is still the root of ${ifname} after release`,
			);
		if (
			recorded.handle !== SHAPER_CONFIG.rootHandle &&
			recorded.kind !== "noqueue"
		) {
			if (
				live === undefined ||
				(live.handle === KERNEL_DEFAULT_HANDLE &&
					live.kind !== recorded.kind &&
					RECOGNIZED_DEFAULTS.has(live.kind))
			) {
				await this.#deps.runTc([
					"qdisc",
					"add",
					"dev",
					ifname,
					"root",
					"handle",
					SHAPER_CONFIG.restoreHandle,
					recorded.kind,
				]);
			}
		}
		this.#recorded.delete(ifname);
	}

	/**
	 * The live root, or undefined when tc lists none: a device whose root was
	 * deleted while it was down keeps the noop qdisc, which tc omits. A failed
	 * read is tried once more and then fails with `qdisc_inventory_failed`.
	 */
	async #liveRoot(ifname: string): Promise<RootQdisc | undefined> {
		let lastError: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				return (await this.#deps.readQdiscs(ifname)).root;
			} catch (error) {
				if (error instanceof NoRootQdiscError) return undefined;
				lastError = error;
			}
		}
		throw new ShaperUnavailableError(
			"qdisc_inventory_failed",
			messageOf(lastError),
		);
	}

	async #loadRecordedRoots(): Promise<void> {
		if (this.#ownershipLoaded) return;
		const stored = await this.#deps.readRecordedRoots?.();
		this.#ownershipLoaded = true;
		if (stored === undefined) return;
		for (const [ifname, root] of Object.entries(stored))
			this.#recorded.set(ifname, root);
	}

	async #persistRecordedRoots(): Promise<void> {
		const roots = this.recordedRoots();
		const key = JSON.stringify(roots);
		if (key === this.#persisted) return;
		await this.#deps.writeRecordedRoots?.(roots);
		this.#persisted = key;
	}

	async #readTree(ifname: string): Promise<QdiscTree> {
		try {
			return await this.#deps.readQdiscs(ifname);
		} catch (error) {
			throw new ShaperUnavailableError(
				"qdisc_inventory_failed",
				messageOf(error),
			);
		}
	}

	/** Install `variant` on every requested interface and return each failure. */
	async #installAll(
		request: ShaperApplyRequest,
		variant: TreeVariant,
		trees: ReadonlyMap<string, QdiscTree | Error>,
	): Promise<unknown[]> {
		const errors: unknown[] = [];
		for (const uplink of [...request.uplinks].sort((left, right) =>
			left.ifname.localeCompare(right.ifname),
		)) {
			const plan = buildShaperPlan({
				mode: variant === "idle" ? "idle" : "streaming",
				cakeAvailable: variant === "cake",
				uplinks: [uplink],
			}).map((command) => command.argv);
			try {
				const tree = trees.get(uplink.ifname);
				if (tree instanceof Error) throw tree;
				// The inventory covers every requested interface.
				if (tree === undefined) continue;
				await this.#installTree(uplink.ifname, variant, plan, tree);
			} catch (error) {
				this.#installed.delete(uplink.ifname);
				errors.push(error);
			}
		}
		return errors;
	}

	/**
	 * Bring one interface's owned tree to `plan`.
	 *
	 * The kernel only changes parameters of an existing qdisc in place: a
	 * `replace` naming the same handle with another kind is refused ("must match
	 * existing qdisc"), and an fw filter with a new handle is added next to the
	 * old one. So the live tree is compared with the one `plan` builds: its
	 * qdiscs by kind, handle and parent, and for a streaming tree its filters.
	 * Any difference (another tree, a changed mark, a child removed outside the
	 * shaper) first deletes the owned root, which frees every child qdisc, class
	 * and filter beneath it. A matching tree only reissues the commands whose
	 * arguments changed since the last install, and an unchanged one issues
	 * none. A failure part way deletes whatever owned root the kernel holds
	 * then, so the interface is left on its default rather than a stale or
	 * half-built tree, and the next attempt starts clean.
	 */
	async #installTree(
		ifname: string,
		variant: TreeVariant,
		plan: readonly (readonly string[])[],
		live: QdiscTree,
	): Promise<void> {
		const owned = live.root.handle === SHAPER_CONFIG.rootHandle;
		const expected = expectedTree(plan);
		const matches =
			owned &&
			sameQdiscs(live, expected) &&
			(expected.filters.length === 0 ||
				sameFilters(await this.#readFilters(ifname), expected.filters));
		const known = this.#installed.get(ifname);
		this.#installed.delete(ifname);
		const commands: (readonly string[])[] = [];
		if (matches && known?.variant === variant) {
			plan.forEach((argv, index) => {
				if (argv.join(" ") !== known.plan[index]?.join(" "))
					commands.push(argv);
			});
		} else {
			if (owned && !matches) commands.push(deleteOwnedRootArgv(ifname));
			commands.push(...plan);
		}
		let rootOwned = owned;
		try {
			for (const argv of commands) {
				await this.#deps.runTc(argv);
				if (argv[1] === "del") rootOwned = false;
				else if (argv.includes("root")) rootOwned = true;
			}
		} catch (error) {
			// A command can fail after the kernel applied it (a timeout), so the
			// live root decides; the command trace is only the fallback.
			try {
				rootOwned =
					(await this.#deps.readQdiscs(ifname)).root.handle ===
					SHAPER_CONFIG.rootHandle;
			} catch {
				// Keep the traced state.
			}
			if (rootOwned) {
				try {
					await this.#deps.runTc(deleteOwnedRootArgv(ifname));
				} catch (rollbackError) {
					throw new Error(
						`${messageOf(error)}; removing the partial tree failed: ${messageOf(rollbackError)}`,
					);
				}
			}
			throw error;
		}
		this.#installed.set(ifname, { variant, plan });
	}

	async #readFilters(ifname: string): Promise<readonly ShaperFilter[]> {
		try {
			return await this.#deps.readFilters(ifname);
		} catch (error) {
			throw new ShaperUnavailableError(
				"qdisc_inventory_failed",
				messageOf(error),
			);
		}
	}
}

type TreeVariant = "idle" | "cake" | "htb";

interface InstalledTree {
	readonly variant: TreeVariant;
	readonly plan: readonly (readonly string[])[];
}

interface ExpectedTree {
	readonly root: RootQdisc;
	readonly children: readonly ChildQdisc[];
	readonly filters: readonly ShaperFilter[];
}

/** The qdiscs and filters a plan's commands leave on the device. */
function expectedTree(plan: readonly (readonly string[])[]): ExpectedTree {
	let root: RootQdisc = { kind: "", handle: SHAPER_CONFIG.rootHandle };
	const children: ChildQdisc[] = [];
	const filters: ShaperFilter[] = [];
	for (const argv of plan) {
		const [object, , , , position, at] = argv;
		if (object === "qdisc") {
			const handleAt = argv.indexOf("handle");
			const handle = handleAt < 0 ? undefined : argv[handleAt + 1];
			const kind = handleAt < 0 ? undefined : argv[handleAt + 2];
			if (handle === undefined || kind === undefined) continue;
			if (position === "root") root = { kind, handle };
			else if (position === "parent" && at !== undefined)
				children.push({ kind, handle, parent: at });
		} else if (object === "filter") {
			const pref = valueAfter(argv, "priority");
			const handle = valueAfter(argv, "handle");
			const flowid = valueAfter(argv, "flowid");
			if (pref !== undefined && handle !== undefined && flowid !== undefined)
				filters.push({ pref: Number(pref), handle, flowid });
		}
	}
	return { root, children, filters };
}

function valueAfter(
	argv: readonly string[],
	keyword: string,
): string | undefined {
	const index = argv.indexOf(keyword);
	return index < 0 ? undefined : argv[index + 1];
}

/** Whether the owned root and every qdisc beneath it match, ignoring parameters. */
function sameQdiscs(live: QdiscTree, expected: ExpectedTree): boolean {
	if (live.root.kind !== expected.root.kind) return false;
	const majors = new Set([majorOf(live.root.handle)]);
	const descendants: string[] = [];
	let grew = true;
	while (grew) {
		grew = false;
		for (const child of live.children) {
			const key = qdiscKey(child);
			if (descendants.includes(key) || !majors.has(majorOf(child.parent)))
				continue;
			descendants.push(key);
			majors.add(majorOf(child.handle));
			grew = true;
		}
	}
	return sameSet(descendants, expected.children.map(qdiscKey));
}

function sameFilters(
	live: readonly ShaperFilter[],
	expected: readonly ShaperFilter[],
): boolean {
	return sameSet(live.map(filterKey), expected.map(filterKey));
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
	return (
		left.length === right.length &&
		[...left].sort().join("\n") === [...right].sort().join("\n")
	);
}

function qdiscKey(qdisc: ChildQdisc): string {
	return `${qdisc.kind} ${qdisc.handle} ${qdisc.parent}`;
}

/** tc prints an fw handle as hex with the mask only when it is not all ones. */
function filterKey(filter: ShaperFilter): string {
	const [value = "", mask = "0xffffffff"] = filter.handle.split("/");
	return `${filter.pref} ${hex32(value)}/${hex32(mask)} ${filter.flowid}`;
}

function hex32(text: string): string {
	const value = Number(text);
	if (!Number.isInteger(value)) return text;
	return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

function majorOf(handle: string): string {
	return handle.split(":")[0] ?? handle;
}

function deleteOwnedRootArgv(ifname: string): readonly string[] {
	// Naming the handle makes the kernel refuse to delete a root it does not own.
	return [
		"qdisc",
		"del",
		"dev",
		ifname,
		"root",
		"handle",
		SHAPER_CONFIG.rootHandle,
	];
}

/** Interface state the shaper must not change, as opposed to a refused command. */
function isStateFailure(error: unknown): boolean {
	return (
		error instanceof ShaperUnavailableError &&
		(error.reason === "qdisc_inventory_failed" ||
			error.reason === "foreign_qdisc")
	);
}

/**
 * Throw the failures of one call as one error: a single failure as it is, and
 * several under the reason of the first state failure, or as a refused command.
 */
function throwAny(errors: readonly unknown[]): void {
	const [first] = errors;
	if (first === undefined) return;
	if (errors.length === 1) throw first;
	const state = errors.find(isStateFailure);
	throw new ShaperUnavailableError(
		state instanceof ShaperUnavailableError ? state.reason : "tc_apply_failed",
		messagesOf(errors),
	);
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function messagesOf(errors: readonly unknown[]): string {
	return errors.map(messageOf).join("; ");
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
