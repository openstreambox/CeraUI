import {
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

export interface UplinkShaperApplierDeps {
	readonly readRoot: (ifname: string) => Promise<RootQdisc>;
	readonly runTc: (argv: readonly string[]) => Promise<void>;
	readonly readBacklog: (ifname: string) => Promise<number>;
	readonly readRecordedRoots?: () => Promise<Record<string, RootQdisc>>;
	readonly writeRecordedRoots?: (
		roots: Record<string, RootQdisc>,
	) => Promise<void>;
}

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

	constructor(deps: UplinkShaperApplierDeps) {
		this.#deps = deps;
	}

	async apply(request: ShaperApplyRequest): Promise<ShaperAlgorithm> {
		await this.#loadRecordedRoots();
		const ifnames = request.uplinks.map((uplink) => uplink.ifname);
		await this.#inventory(ifnames);
		await this.#restoreOmitted(ifnames);
		if (request.mode === "idle") {
			// The next stream probes CAKE again.
			this.#cakeRefused = false;
			await this.#installAll(request, "idle");
			return this.#algorithm;
		}
		if (!this.#cakeRefused) {
			try {
				await this.#installAll(request, "cake");
				this.#algorithm = "cake";
				return this.#algorithm;
			} catch (cakeError) {
				if (isInventoryFailure(cakeError)) throw cakeError;
				try {
					await this.#installAll(request, "htb");
				} catch (fallbackError) {
					if (isInventoryFailure(fallbackError)) throw fallbackError;
					throw new ShaperUnavailableError(
						"tc_apply_failed",
						`CAKE probe failed: ${messageOf(cakeError)}; HTB fallback failed: ${messageOf(fallbackError)}`,
					);
				}
				// Keep HTB for the rest of this stream rather than rebuilding the
				// tree on every tick to probe CAKE again.
				this.#cakeRefused = true;
				this.#algorithm = "htb-fq_codel";
				return this.#algorithm;
			}
		}
		try {
			await this.#installAll(request, "htb");
		} catch (error) {
			// Probe both algorithms again on the next attempt.
			this.#cakeRefused = false;
			if (isInventoryFailure(error)) throw error;
			throw new ShaperUnavailableError(
				"tc_apply_failed",
				`HTB apply failed: ${messageOf(error)}`,
			);
		}
		this.#algorithm = "htb-fq_codel";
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

	async teardown(): Promise<void> {
		await this.#loadRecordedRoots();
		for (const [ifname, root] of [...this.#recorded.entries()].sort(
			([left], [right]) => left.localeCompare(right),
		)) {
			this.#installed.delete(ifname);
			await this.#deps.runTc(restoreRootArgv(ifname, root));
		}
		this.#recorded.clear();
		await this.#persistRecordedRoots();
	}

	async #inventory(ifnames: readonly string[]): Promise<void> {
		const unseen = [...new Set(ifnames)].filter(
			(ifname) => !this.#recorded.has(ifname),
		);
		let roots: readonly (readonly [string, RootQdisc])[];
		try {
			roots = await Promise.all(
				unseen.map(
					async (ifname) =>
						[ifname, await this.#deps.readRoot(ifname)] as const,
				),
			);
		} catch (error) {
			throw new ShaperUnavailableError(
				"qdisc_inventory_failed",
				messageOf(error),
			);
		}
		for (const [ifname, root] of roots) {
			if (root.handle === SHAPER_CONFIG.rootHandle) continue;
			if (!RECOGNIZED_DEFAULTS.has(root.kind)) {
				throw new ShaperUnavailableError(
					"foreign_qdisc",
					`${ifname} owns custom root ${root.kind} ${root.handle}`,
				);
			}
		}
		for (const [ifname, root] of roots) {
			if (root.handle !== SHAPER_CONFIG.rootHandle)
				this.#recorded.set(ifname, root);
		}
		if (roots.length > 0) await this.#persistRecordedRoots();
	}

	async #restoreOmitted(retainedIfnames: readonly string[]): Promise<void> {
		const retained = new Set(retainedIfnames);
		for (const [ifname, root] of [...this.#recorded.entries()]) {
			if (retained.has(ifname)) continue;
			this.#installed.delete(ifname);
			await this.#deps.runTc(restoreRootArgv(ifname, root));
			this.#recorded.delete(ifname);
		}
		await this.#persistRecordedRoots();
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
		await this.#deps.writeRecordedRoots?.(this.recordedRoots());
	}

	async #installAll(
		request: ShaperApplyRequest,
		variant: TreeVariant,
	): Promise<void> {
		for (const uplink of [...request.uplinks].sort((left, right) =>
			left.ifname.localeCompare(right.ifname),
		)) {
			const plan = buildShaperPlan({
				mode: variant === "idle" ? "idle" : "streaming",
				cakeAvailable: variant === "cake",
				uplinks: [uplink],
			}).map((command) => command.argv);
			await this.#installTree(uplink.ifname, variant, plan);
		}
	}

	/**
	 * Bring one interface's owned tree to `plan`.
	 *
	 * The kernel only changes parameters of an existing qdisc in place: a
	 * `replace` naming the same handle with another kind is refused ("must match
	 * existing qdisc"). So a change of tree (idle fq_codel, CAKE or HTB under
	 * prio) first deletes the owned root, which also frees every child qdisc,
	 * class and filter beneath it. The same tree only reissues the commands whose
	 * arguments changed, and an unchanged tree issues none. A failure part way
	 * deletes the partial tree, so the interface is left on its kernel default
	 * rather than a stale or half-built tree, and the next attempt starts clean.
	 */
	async #installTree(
		ifname: string,
		variant: TreeVariant,
		plan: readonly (readonly string[])[],
	): Promise<void> {
		let root: RootQdisc;
		try {
			root = await this.#deps.readRoot(ifname);
		} catch (error) {
			if (isInventoryFailure(error)) throw error;
			throw new ShaperUnavailableError(
				"qdisc_inventory_failed",
				messageOf(error),
			);
		}
		const owned = root.handle === SHAPER_CONFIG.rootHandle;
		const known = this.#installed.get(ifname);
		const prior =
			owned && known !== undefined && ROOT_KIND[known.variant] === root.kind
				? known
				: undefined;
		this.#installed.delete(ifname);
		const commands: (readonly string[])[] = [];
		if (prior?.variant === variant) {
			plan.forEach((argv, index) => {
				if (argv.join(" ") !== prior.plan[index]?.join(" "))
					commands.push(argv);
			});
		} else {
			const reusable =
				owned &&
				prior === undefined &&
				variant === "idle" &&
				root.kind === ROOT_KIND.idle;
			if (owned && !reusable) commands.push(deleteOwnedRootArgv(ifname));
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
}

type TreeVariant = "idle" | "cake" | "htb";

interface InstalledTree {
	readonly variant: TreeVariant;
	readonly plan: readonly (readonly string[])[];
}

const ROOT_KIND: Record<TreeVariant, string> = {
	idle: "fq_codel",
	cake: "prio",
	htb: "prio",
};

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

function restoreRootArgv(ifname: string, root: RootQdisc): readonly string[] {
	if (root.kind === "noqueue") return ["qdisc", "del", "dev", ifname, "root"];
	return ["qdisc", "replace", "dev", ifname, "root", root.kind];
}

function isInventoryFailure(error: unknown): boolean {
	return (
		error instanceof ShaperUnavailableError &&
		error.reason === "qdisc_inventory_failed"
	);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
