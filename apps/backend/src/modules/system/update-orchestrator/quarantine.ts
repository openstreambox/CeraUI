import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileAtomicSync } from "../../../helpers/config-loader.ts";
import { logger } from "../../../helpers/logger.ts";
import { spawnWithTimeout } from "../../../helpers/spawn-policy.ts";
import {
	readStoredStateFile,
	STORED_STATE_LIMITS,
	StoredStateReadError,
} from "./stored-state-file.ts";
import { parseAuthorityJson } from "./strict-authority-json.ts";

export const QUARANTINE_FILE = "/data/ceralive/update-state/quarantine.json";
export const QUARANTINE_PIN_FILE = "/etc/apt/preferences.d/ceralive-quarantine";
const PENDING_FILE = "/data/ceralive/update-state/pending-packages.json";
const packageName = z.string().regex(/^[a-z0-9][a-z0-9+.-]*$/);
const version = z.string().regex(/^[0-9][a-zA-Z0-9.+:~_-]*$/);

/**
 * Cross-task schema v1 (Todo 39 reads `os` to skip a rolled-back manifest):
 * {"schema":1,"packages":[{"name":"cerastream","version":"2026.9.10"}],
 *  "os":[{"version":"2026.10.0","bootedVersion":"2026.9.1"}],
 *  "failedCommits":[{"id":"transaction-id","reason":"apt-exit-1"}]}.
 * `packages` keys on exact (name, failed candidate version); `os.version` is
 * the EXPECTED staged version that failed activation, NEVER the surviving slot.
 * `bootedVersion` is diagnostic only. No wildcard pins and no guessed versions.
 */
export const quarantineSchema = z
	.object({
		schema: z.literal(1),
		packages: z.array(z.object({ name: packageName, version })),
		os: z.array(z.object({ version, bootedVersion: version })),
		failedCommits: z.array(
			z.object({ id: z.string().min(1), reason: z.string().min(1) }),
		),
	})
	.strict();
export type QuarantineDocument = z.infer<typeof quarantineSchema>;
export type QuarantinedPackage = QuarantineDocument["packages"][number];
const pendingSchema = z.array(
	z.object({ name: packageName, version: version.optional() }),
);
export type PendingPackage = z.infer<typeof pendingSchema>[number];
const EMPTY: QuarantineDocument = {
	schema: 1,
	packages: [],
	os: [],
	failedCommits: [],
};

/** An install that failed in dpkg and is not in the record yet. */
interface FailedInstall {
	/** "pending": the versions in the plan saved for it. */
	readonly packages: readonly QuarantinedPackage[] | "pending";
	readonly id: string;
	readonly reason: string;
}

export async function writeQuarantinePins(text: string): Promise<void> {
	// PID 1 owns the privileged install; the backend only writes a private source
	// in /data. argv-only, fixed destination, no shell or caller-supplied path.
	const source = `${QUARANTINE_FILE}.${process.pid}.pins`;
	await mkdir(dirname(source), { recursive: true, mode: 0o700 });
	writeFileAtomicSync(source, text);
	try {
		const result = await spawnWithTimeout(
			[
				"systemd-run",
				"--wait",
				"--collect",
				"--quiet",
				"--",
				"/usr/bin/install",
				"-m",
				"0644",
				source,
				QUARANTINE_PIN_FILE,
			],
			{ timeoutMs: 30_000 },
		);
		if (result.exitCode !== 0) throw new Error("Quarantine pin install failed");
	} finally {
		await Bun.file(source).delete();
	}
}

export class UpdateQuarantine {
	/** The pins written in this run are those of the record. */
	private pinsCurrent = false;
	/** The change of the record or the pins that is under way. */
	private changing: Promise<void> | null = null;
	/** Oldest first. Each stays here until it is on disk. */
	private readonly unrecorded: FailedInstall[] = [];

	constructor(
		private readonly path = QUARANTINE_FILE,
		private readonly writePins: (
			text: string,
		) => Promise<void> = writeQuarantinePins,
	) {}

	async read(): Promise<QuarantineDocument> {
		const value = await readStoredStateFile(
			this.path,
			STORED_STATE_LIMITS.quarantine,
		);
		return value === null
			? EMPTY
			: quarantineSchema.parse(parseAuthorityJson(value));
	}

	private async persist(doc: QuarantineDocument): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		writeFileAtomicSync(
			this.path,
			JSON.stringify(quarantineSchema.parse(doc)),
			{ mode: 0o600 },
		);
	}

	private async pin(packages: readonly QuarantinedPackage[]): Promise<void> {
		await this.writePins(
			packages
				.map(
					({ name, version: bad }) =>
						`Package: ${name}\nPin: version ${bad}\nPin-Priority: -1\n\n`,
				)
				.join(""),
		);
	}

	/**
	 * Records the failures that are not on disk yet, then writes the pins from
	 * the record, once per run and after every failure since. The record is on
	 * /data; the pins are on the system slot, which a system update replaces.
	 * One write at a time: they share a source file, and one begun before the
	 * last failure does not count for it.
	 */
	async restorePins(): Promise<void> {
		while (this.changing !== null || !this.pinsCurrent) {
			this.changing ??= this.pinRecorded().finally(() => {
				this.changing = null;
			});
			await this.changing;
		}
	}

	/** One change at a time: each reads the record and writes all of it. */
	private async alone(change: () => Promise<void>): Promise<void> {
		while (this.changing !== null) await this.changing.catch(() => undefined);
		this.changing = change().finally(() => {
			this.changing = null;
		});
		await this.changing;
	}

	private async pinRecorded(): Promise<void> {
		// Before the reads: a failure noted from here on clears it again.
		this.pinsCurrent = true;
		try {
			for (
				let failed = this.unrecorded[0];
				failed !== undefined;
				failed = this.unrecorded[0]
			) {
				await this.record(failed);
				this.unrecorded.shift();
			}
			const { packages } = await this.read();
			if (packages.length > 0) await this.pin(packages);
		} catch (error) {
			this.pinsCurrent = false;
			throw error;
		}
	}

	async savePending(packages: readonly PendingPackage[]): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		writeFileAtomicSync(
			this.pendingPath(),
			JSON.stringify(pendingSchema.parse(packages)),
			{ mode: 0o600 },
		);
	}

	async readPending(): Promise<PendingPackage[]> {
		const path = this.pendingPath();
		const value = await readStoredStateFile(path, STORED_STATE_LIMITS.packages);
		return value === null ? [] : pendingSchema.parse(parseAuthorityJson(value));
	}

	/** The plan of a failure not recorded yet stays: it names the versions. */
	async clearPending(): Promise<void> {
		if (this.unrecorded.some(({ packages }) => packages === "pending")) return;
		await this.deletePending();
	}

	private async deletePending(): Promise<void> {
		if (await Bun.file(this.pendingPath()).exists())
			await Bun.file(this.pendingPath()).delete();
	}

	private pendingPath(): string {
		return this.path === QUARANTINE_FILE
			? PENDING_FILE
			: `${this.path}.pending`;
	}

	/** A failure is noted that is not on disk yet: `restorePins` goes on trying. */
	get failureUnrecorded(): boolean {
		return this.unrecorded.length > 0;
	}

	/**
	 * Notes the failure at once, then records and blocks it. Never rejects: a
	 * full disk fails the install and these writes alike. The record does not
	 * wait for the pins, and until `restorePins` has done both nothing may look
	 * for packages.
	 */
	async recordPackageFailure(
		packages: FailedInstall["packages"],
		id = "unknown-commit",
		reason = "apt-exit-nonzero",
	): Promise<void> {
		this.unrecorded.push({
			packages,
			id,
			reason: reason || "apt-exit-nonzero",
		});
		this.pinsCurrent = false;
		try {
			await this.restorePins();
		} catch (error) {
			logger.warn(
				"update-orchestrator: a failed package version is not recorded and blocked yet; the package checks wait",
				{ error },
			);
		}
	}

	/**
	 * The versions in the saved plan. A disk that does not answer can do so the
	 * next time. Content that is damaged stays so: it names no version, and
	 * waiting for it would end the package checks.
	 */
	private async plannedVersions(): Promise<QuarantinedPackage[]> {
		let plan: PendingPackage[] = [];
		try {
			plan = await this.readPending();
		} catch (error) {
			if (error instanceof StoredStateReadError) throw error;
			logger.warn(
				"update-orchestrator: the plan of a failed install is damaged; its package versions are not blocked",
				{ error },
			);
		}
		return plan.flatMap((item) =>
			item.version ? [{ name: item.name, version: item.version }] : [],
		);
	}

	/** Can run twice for one failure: a crash can leave the plan behind. */
	private async record({ packages, id, reason }: FailedInstall): Promise<void> {
		const failed =
			packages === "pending" ? await this.plannedVersions() : packages;
		const doc = await this.read();
		await this.persist({
			...doc,
			packages: [
				...doc.packages,
				...failed.filter(
					(p) =>
						!doc.packages.some(
							(q) => q.name === p.name && q.version === p.version,
						),
				),
			],
			failedCommits: doc.failedCommits.some((item) => item.id === id)
				? doc.failedCommits
				: [...doc.failedCommits, { id, reason }],
		});
		if (packages === "pending") await this.deletePending();
	}

	async recordOsRollback(
		expectedVersion: string,
		bootedVersion: string,
	): Promise<void> {
		await this.alone(async () => {
			const doc = await this.read();
			if (
				expectedVersion === bootedVersion ||
				doc.os.some((item) => item.version === expectedVersion)
			)
				return;
			await this.persist({
				...doc,
				os: [...doc.os, { version: expectedVersion, bootedVersion }],
			});
		});
	}

	/** Every system version the device went back from, oldest record first. */
	async readOsVersions(): Promise<readonly string[]> {
		return (await this.read()).os.map((item) => item.version);
	}

	async isOsVersionQuarantined(candidate: string): Promise<boolean> {
		return (await this.read()).os.some(({ version: bad }) => bad === candidate);
	}

	async reconcileCandidates(
		candidates: readonly QuarantinedPackage[],
		newer: (candidate: string, bad: string) => Promise<boolean> = async (
			candidate,
			bad,
		) => {
			const result = await spawnWithTimeout(
				["dpkg", "--compare-versions", candidate, "gt", bad],
				{ timeoutMs: 10_000 },
			);
			return result.exitCode === 0;
		},
	): Promise<void> {
		await this.alone(async () => {
			const doc = await this.read();
			const kept: QuarantinedPackage[] = [];
			for (const bad of doc.packages) {
				const candidate = candidates.find((item) => item.name === bad.name);
				if (!candidate || !(await newer(candidate.version, bad.version)))
					kept.push(bad);
			}
			if (kept.length === doc.packages.length) return;
			try {
				await this.pin(kept);
				await this.persist({ ...doc, packages: kept });
			} catch (error) {
				// The pins can be cut short, or miss a version still on record.
				this.pinsCurrent = false;
				throw error;
			}
		});
	}
}
