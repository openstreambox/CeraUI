import fs from "node:fs";
import path from "node:path";
import {
	LENDING_MODEM_RE,
	LENDING_MODEMS_MAX,
	LENDING_STREAMS_MAX,
	type LendingModem,
	lendingPasswordProblem,
	type MoblinkLending,
	type MoblinkLendingResult,
	type MoblinkLendingSettings,
	normaliseLendingStream,
} from "@ceraui/rpc/schemas";
import {
	syncParentDirectory,
	writeFileAtomicSync,
} from "../../helpers/config-loader";
import { logger } from "../../helpers/logger";
import {
	type Lendable,
	LendingLinks,
	type LendingReport,
	lendableSchema,
	lendingReportSchema,
	portOf,
} from "./lending-report";
import type { MoblinkOwner } from "./owner";

export const LENDING_DIRECTORY = "/data/moblink-lend";
/** The service rewrites its status every 2 s while it runs. */
const REPORT_FRESH_S = 10;
const MODEM_LIST_TTL_MS = 10_000;
const SETTINGS_MAX_BYTES = 64 * 1024;
const MESSAGE_MAX = 300;

export interface LendingDeps {
	/** Holds the `settings` file the service reads. */
	directory: string;
	installed: () => boolean;
	/** The service's status file, parsed; undefined without one. */
	readReport: () => unknown;
	/** The service's own list of modems it could lend, parsed. */
	listModems: () => Promise<unknown>;
	/** The same USB socket's name on the hub's other bus, if it has one. */
	otherName: (port: string) => string | undefined;
	restart: () => Promise<void>;
	/** The credential file and child process this service replaces. */
	old: {
		/** Passes the credential's checked file, removed once `keep` returns true. */
		handOver: (keep: (file: string) => boolean) => Promise<void>;
		stop: () => Promise<void>;
	};
	health: (degraded: boolean) => void;
	/** Milliseconds since the epoch. */
	now: () => number;
}

/**
 * An empty list is still to be chosen. It never stands for "any" or "every",
 * and lending can't be turned on with it.
 */
interface Settings {
	enabled: boolean;
	password: string | undefined;
	streams: "auto" | string[];
	modems: "all" | string[];
}
interface StoredSettings extends Settings {
	/** Something in the file does not fit; the rest is still as written. */
	invalid: boolean;
}

const DEFAULTS: Settings = {
	enabled: false,
	password: undefined,
	streams: "auto",
	modems: "all",
};

/**
 * Without the spaces the service leaves out. A byte order mark is not one, so
 * `trim()` would change a password that starts with it.
 */
const trimmed = (text: string) =>
	text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

/** Reads the service's `KEY=value` settings as far as they make sense. */
export function parseLendingSettings(text: string): StoredSettings {
	const values = new Map<string, string>();
	let invalid = false;
	for (const raw of text.split("\n")) {
		const line = trimmed(raw);
		if (line === "" || line.startsWith("#")) continue;
		const at = line.indexOf("=");
		const key = trimmed(line.slice(0, Math.max(at, 0)));
		if (
			!["LEND", "PASSWORD", "STREAMS", "MODEMS"].includes(key) ||
			values.has(key)
		) {
			invalid = true;
			continue;
		}
		values.set(key, trimmed(line.slice(at + 1)));
	}
	const lend = values.get("LEND") ?? "off";
	if (lend !== "on" && lend !== "off") invalid = true;
	const list = <Any extends string>(
		key: "STREAMS" | "MODEMS",
		any: Any,
		max: number,
		read: (value: string) => string | null,
	): Any | string[] => {
		const value = values.get(key) ?? any;
		if (value === any) return any;
		const names = value === "" ? [] : value.split(/\s+/).map(read);
		const usable = names.filter((name) => name !== null);
		const chosen = [...new Set(usable)];
		if (
			usable.length < names.length ||
			chosen.length > max ||
			(chosen.length === 0 && lend !== "off")
		)
			invalid = true;
		return chosen;
	};
	const typed = values.get("PASSWORD") || undefined;
	const password =
		typed !== undefined && lendingPasswordProblem(typed) === undefined
			? typed
			: undefined;
	if (typed !== password) invalid = true;
	const streams = list(
		"STREAMS",
		"auto",
		LENDING_STREAMS_MAX,
		normaliseLendingStream,
	);
	const modems = list("MODEMS", "all", LENDING_MODEMS_MAX, (name) =>
		LENDING_MODEM_RE.test(name) ? name : null,
	);
	return { enabled: lend === "on", password, streams, modems, invalid };
}

export function formatLendingSettings(settings: Settings): string {
	const list = (value: string | string[]) => [value].flat().join(" ");
	return [
		"# Saving in the web interface replaces this file.",
		`LEND=${settings.enabled ? "on" : "off"}`,
		...(settings.password === undefined
			? []
			: [`PASSWORD=${settings.password}`]),
		`STREAMS=${list(settings.streams)}`,
		`MODEMS=${list(settings.modems)}`,
		"",
	].join("\n");
}

function readStored(
	file: string,
): { settings: StoredSettings; written: number } | undefined {
	let fd: number;
	try {
		fd = fs.openSync(
			file,
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { settings: { ...DEFAULTS, invalid: true }, written: 0 };
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > SETTINGS_MAX_BYTES)
			return { settings: { ...DEFAULTS, invalid: true }, written: 0 };
		return {
			settings: parseLendingSettings(fs.readFileSync(fd, "utf8")),
			written: Math.floor(stat.mtimeMs / 1000),
		};
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The password in the service's settings, for redacting exports only. Read even
 * where the service is missing: the file outlives an image without it.
 */
export function heldLendingPassword(
	directory = LENDING_DIRECTORY,
): string | undefined {
	return readStored(path.join(directory, "settings"))?.settings.password;
}

/** Whether the service lends by its settings, whoever wrote them. */
export function lendingSwitchedOn(directory = LENDING_DIRECTORY): boolean {
	const stored = readStored(path.join(directory, "settings"));
	return stored?.settings.enabled === true;
}

/**
 * Configures and watches the box's modem lending service. The service owns the
 * lending itself and its own process; this writes its settings file, restarts
 * it and reads what it reports. The password is never part of an answer.
 */
export class ModemLending {
	private tail: Promise<unknown> = Promise.resolve();
	private changing = false;
	private list: { at: number; modems: Promise<Lendable | undefined> } | null =
		null;
	private readonly links = new LendingLinks();

	constructor(private readonly deps: LendingDeps) {}

	private get file() {
		return path.join(this.deps.directory, "settings");
	}

	/** Exists from before a change is stored until the service has restarted. */
	private get marker() {
		return path.join(this.deps.directory, ".not-applied");
	}

	/** The service moves settings it can't change away when it is switched off. */
	private setAside(): boolean {
		const { directory } = this.deps;
		return (
			fs.existsSync(directory) &&
			fs
				.readdirSync(directory)
				.some((name) => name.startsWith("settings.unusable"))
		);
	}

	private stored() {
		return readStored(this.file);
	}

	private unapplied(): boolean {
		return fs.existsSync(this.marker);
	}

	private checkDirectory() {
		const found = fs.lstatSync(this.deps.directory);
		if (!found.isDirectory() || found.uid !== process.getuid?.())
			throw new Error("Unsafe settings directory");
		return found;
	}

	private write(settings: Settings) {
		const { directory } = this.deps;
		if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
			fs.mkdirSync(directory, { mode: 0o700 });
			syncParentDirectory(directory);
		}
		this.checkDirectory();
		fs.chmodSync(directory, 0o700);
		const pending = this.unapplied();
		writeFileAtomicSync(this.marker, "", { mode: 0o600 });
		try {
			writeFileAtomicSync(this.file, formatLendingSettings(settings), {
				mode: 0o600,
			});
		} catch (error) {
			if (!pending) fs.rmSync(this.marker, { force: true });
			throw error;
		}
	}

	/**
	 * Throws unless the settings are a file only we can read, in a directory only
	 * we can enter, that survives a power cut. Nothing else that holds the
	 * password goes before.
	 */
	private secure() {
		const open = (found: fs.Stats) => (found.mode & 0o077) !== 0;
		if (open(this.checkDirectory()))
			throw new Error("Settings directory is open to others");
		const fd = fs.openSync(
			this.file,
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		);
		try {
			const found = fs.fstatSync(fd);
			if (!found.isFile() || found.uid !== process.getuid?.())
				throw new Error("Unsafe settings file");
			if (open(found)) throw new Error("Settings file is open to others");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		syncParentDirectory(this.file);
		syncParentDirectory(this.deps.directory);
	}

	private report(): LendingReport | undefined {
		return lendingReportSchema.safeParse(this.deps.readReport()).data;
	}

	/** What the service says about the present, not what it last said. */
	private current(
		report: LendingReport | undefined,
	): LendingReport | undefined {
		return report !== undefined &&
			["paused", "waiting", "lending"].includes(report.state) &&
			Math.abs(this.deps.now() / 1000 - report.updated) <= REPORT_FRESH_S
			? report
			: undefined;
	}

	/**
	 * Whether another device's stream runs through a modem of this one right now.
	 * Standing by does not count: a stream may keep lent modems in reserve for
	 * days, and this box would never be updated. Neither does a service that says
	 * nothing: it would hold the box for as long as it is broken.
	 */
	carrying(): boolean {
		if (!this.deps.installed()) return false;
		const report = this.current(this.report());
		return (
			report?.state === "lending" &&
			report.modems.some(({ state }) => state === "carrying")
		);
	}

	private plugged(): Promise<Lendable | undefined> {
		const now = this.deps.now();
		if (
			this.list === null ||
			Math.abs(now - this.list.at) >= MODEM_LIST_TTL_MS
		) {
			const modems = this.deps
				.listModems()
				.then((listed) => lendableSchema.parse(listed))
				.catch(() => undefined);
			this.list = { at: now, modems };
		}
		return this.list.modems;
	}

	installed(): boolean {
		return this.deps.installed();
	}

	/** What the device of a stored name may be listed as: its socket on either bus. */
	private listedAs(name: string): string[] {
		const [port = "", model] = name.split("@");
		const other = this.deps.otherName(port);
		return [port, ...(other === undefined ? [] : [other])].map((socket) =>
			model === undefined ? socket : `${socket}@${model.toLowerCase()}`,
		);
	}

	async status(): Promise<MoblinkLending> {
		if (!this.deps.installed()) return { installed: false };
		const listed = await this.plugged();
		const stored = this.stored();
		const settings = stored?.settings ?? { ...DEFAULTS, invalid: false };
		const report = this.report();
		const fresh = this.current(report);
		const failed = this.refused(report, stored?.written);
		if (fresh === undefined) this.links.forget();
		const seen = fresh ? this.links.read(fresh) : { modems: [], streams: [] };

		const rows = new Map<string, LendingModem>();
		for (const { in_all, ...modem } of listed ?? []) {
			const same = rows.get(modem.name);
			if (same === undefined)
				rows.set(modem.name, {
					...modem,
					absent: false,
					...(in_all ? {} : { uncertain: true }),
				});
			else if (in_all) delete same.uncertain;
		}
		for (const modem of seen.modems) {
			// The list can be older than the report, from before it changed the bus.
			const before = [modem.name, ...this.listedAs(modem.name)].find((name) =>
				rows.has(name),
			);
			const uncertain = before && rows.get(before)?.uncertain;
			if (before && before !== modem.name && !modem.absent) rows.delete(before);
			rows.set(modem.name, { ...modem, ...(uncertain ? { uncertain } : {}) });
		}
		// A stored name stays as it is, whatever is plugged in there now: the
		// service finds the device by it, and saving must not exchange it.
		const chosen = settings.modems === "all" ? [] : settings.modems;
		for (const name of chosen) {
			const row = rows.get(name);
			if (row?.absent === false) continue;
			const listedAs = this.listedAs(name).find(
				(other) => !chosen.includes(other) && rows.get(other)?.absent === false,
			);
			const found = listedAs && rows.get(listedAs);
			if (found) {
				rows.delete(found.name);
				rows.set(name, { ...found, name });
			} else if (!row)
				rows.set(name, {
					name,
					port: portOf(name),
					interface: null,
					label: null,
					absent: listed !== undefined,
				});
		}

		return {
			installed: true,
			settings: {
				enabled: settings.enabled,
				password_set: settings.password !== undefined,
				streams: settings.streams,
				modems: settings.modems,
			},
			...(settings.invalid ? { settings_invalid: true } : {}),
			...(!this.changing && this.unapplied() ? { not_applied: true } : {}),
			state:
				fresh?.state ??
				(failed || settings.invalid
					? "error"
					: settings.enabled
						? "not-reporting"
						: "off"),
			...(failed && fresh === undefined && report.message
				? { message: report.message.slice(0, MESSAGE_MAX) }
				: {}),
			modems: [...rows.values()],
			streams: seen.streams,
		};
	}

	async set(input: MoblinkLendingSettings): Promise<MoblinkLendingResult> {
		return this.exclusive(() => this.change(input));
	}

	/** One change at a time, told apart from one that was never finished. */
	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		const operation = this.tail.then(async () => {
			this.changing = true;
			try {
				return await work();
			} finally {
				this.changing = false;
			}
		});
		this.tail = operation.catch(() => undefined);
		return operation;
	}

	private async change(
		input: MoblinkLendingSettings,
	): Promise<MoblinkLendingResult> {
		if (!this.deps.installed()) return { success: false, error: "unavailable" };
		let settings: Settings;
		try {
			const current = this.stored()?.settings ?? DEFAULTS;
			settings = {
				enabled: input.enabled,
				password: input.password ?? current.password,
				streams: input.streams ?? current.streams,
				modems: input.modems ?? current.modems,
			};
			if (settings.enabled && settings.password === undefined)
				return { success: false, error: "password-required" };
			const { streams, modems } = settings;
			if (settings.enabled && (!streams.length || !modems.length))
				throw new Error("no usable stream or modem is chosen");
			await this.deps.old.stop();
			this.write(settings);
		} catch (error) {
			logger.error(`modem lending: settings were not saved: ${error}`);
			return { success: false, error: "failed" };
		}
		if (settings.password !== undefined) {
			try {
				await this.deps.old.handOver((file) => {
					// One saved later, by an image without this service, is the only
					// copy. Nothing but a new password takes its place.
					if (
						input.password === undefined &&
						fs.readFileSync(file, "utf8") !== settings.password
					)
						return false;
					this.secure();
					return true;
				});
			} catch (error) {
				logger.error(
					`modem lending: the earlier password file was not removed: ${error}`,
				);
			}
		}
		return this.restart();
	}

	/**
	 * Whether the service has turned down the settings stored at `written`. An
	 * older error belongs to settings that have been replaced since.
	 */
	private refused(
		report: LendingReport | undefined,
		written = 0,
	): report is LendingReport {
		return report?.state === "error" && report.updated >= written;
	}

	private async restart(): Promise<MoblinkLendingResult> {
		this.links.forget();
		this.list = null;
		try {
			await this.deps.restart();
			fs.rmSync(this.marker, { force: true });
			this.deps.health(false);
			return { success: true };
		} catch (error) {
			logger.error(`modem lending: the service did not restart: ${error}`);
			this.deps.health(true);
			if (!this.refused(this.report(), this.stored()?.written))
				return { success: false, error: "restart-failed" };
			// It has read them, so another restart would change nothing.
			fs.rmSync(this.marker, { force: true });
			return { success: false, error: "refused" };
		}
	}

	/**
	 * Moves a credential saved before this service existed into its settings. A
	 * saved credential meant lending was on, to any announced stream, over every
	 * modem. Settings that already exist win. Also finishes a change the service
	 * never restarted for.
	 */
	adopt(): Promise<void> {
		return this.exclusive(async () => {
			let taken = false;
			try {
				await this.deps.old.handOver((file) => {
					const password = fs.readFileSync(file, "utf8");
					const current = this.stored();
					if (current) {
						if (current.settings.password !== password) return false;
						this.secure();
						return true;
					}
					if (this.setAside()) {
						logger.warn(
							"modem lending: it was switched off with settings it could not change; set it up again in Settings",
						);
						return false;
					}
					if (
						password !== password.trim() ||
						lendingPasswordProblem(password) !== undefined
					) {
						logger.warn(
							"modem lending: the saved password does not fit the lending service; set it again in Settings",
						);
						return false;
					}
					this.write({ ...DEFAULTS, enabled: true, password });
					taken = true;
					this.secure();
					return true;
				});
			} catch (error) {
				logger.error(
					`modem lending: the saved password was not taken over: ${error}`,
				);
			}
			// Without settings until now, the service has nothing to interrupt.
			if (taken) await this.restart();
			// A change that may never have reached the service.
			else if (this.unapplied()) await this.restart();
		});
	}
}

/** The lending service on a device that has no page for it. */
export interface HiddenLending {
	present: () => boolean;
	/** In its settings, whatever it does right now. */
	switchedOn: () => boolean;
	switchOff: () => Promise<unknown>;
	/** Returns once the service has ended, also when it was not running. */
	stop: () => Promise<unknown>;
}

/**
 * Starts the one relay owner of this device: the lending service where it has a
 * page, else this backend. Without a page the service ends first, or the stream
 * would get the same modems twice. Its settings alone don't prove that: an
 * earlier switch-off can have been cut short before the service stopped.
 */
export async function restoreRelay(deps: {
	lending: Pick<ModemLending, "installed" | "adopt">;
	owner: Pick<MoblinkOwner, "restore">;
	hidden: HiddenLending;
	health: LendingDeps["health"];
}): Promise<void> {
	if (deps.lending.installed()) return deps.lending.adopt();
	const { hidden } = deps;
	if (hidden.present()) {
		try {
			if (hidden.switchedOn()) {
				logger.warn(
					"modem lending: switching it off, this device has no page for it",
				);
				// Settings it can't write it moves away, which ends the lending too.
				await hidden.switchOff().catch((error) => {
					logger.warn(`modem lending: switching it off reported: ${error}`);
				});
			}
			await hidden.stop();
			if (hidden.switchedOn()) throw new Error("its settings still say on");
		} catch (error) {
			logger.error(`modem lending: not switched off: ${error}`);
			deps.health(true);
			return;
		}
	}
	await deps.owner.restore();
}
