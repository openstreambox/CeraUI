import fs from "node:fs";
import path from "node:path";
import {
	LENDING_MODEM_RE,
	LENDING_MODEMS_MAX,
	LENDING_STREAMS_MAX,
	type LendingLinkState,
	type LendingModem,
	type LendingModemState,
	type LendingStream,
	lendingLinkStateSchema,
	lendingModemStateSchema,
	lendingPasswordProblem,
	type MoblinkLending,
	type MoblinkLendingResult,
	type MoblinkLendingSettings,
	type MoblinkResult,
	type MoblinkStatus,
	normaliseLendingStream,
} from "@ceraui/rpc/schemas";
import { z } from "zod";
import {
	syncParentDirectory,
	writeFileAtomicSync,
} from "../../helpers/config-loader";
import { logger } from "../../helpers/logger";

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
	/** False on a box that only passes on others' traffic: it has no such page. */
	encoder: () => boolean;
	/** Nobody's stream would notice a restart of the service. */
	idle: () => boolean;
	/** Runs `work` a little later, outside any request. */
	later: (work: () => void) => void;
	/** The service's status file, parsed; undefined without one. */
	readReport: () => unknown;
	/** The service's own list of modems it could lend, parsed. */
	listModems: () => Promise<unknown>;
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

/** An empty list names nothing usable. It never stands for "any" or "every". */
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
 * The service refuses an empty list even while lending is off. Turned off
 * without a usable one, this comment keeps "nothing chosen" for turning on.
 */
const unchosen = (key: "STREAMS" | "MODEMS") => `# ${key}: to be chosen again`;

/** Reads the service's `KEY=value` settings as far as they make sense. */
export function parseLendingSettings(text: string): StoredSettings {
	const values = new Map<string, string>();
	const comments = new Set<string>();
	let invalid = false;
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("#")) comments.add(line);
		if (line === "" || line.startsWith("#")) continue;
		const at = line.indexOf("=");
		const key = line.slice(0, Math.max(at, 0)).trim();
		if (
			!["LEND", "PASSWORD", "STREAMS", "MODEMS"].includes(key) ||
			values.has(key)
		) {
			invalid = true;
			continue;
		}
		values.set(key, line.slice(at + 1).trim());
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
		if (value === any)
			return lend === "off" && comments.has(unchosen(key)) ? [] : any;
		const names = value.split(/\s+/).map(read);
		const usable = names.filter((name) => name !== null);
		if (usable.length < names.length || usable.length > max) invalid = true;
		return usable.slice(0, max);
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
	const list = (
		key: "STREAMS" | "MODEMS",
		any: string,
		value: string | string[],
	) =>
		value.length === 0
			? [unchosen(key), `${key}=${any}`]
			: [`${key}=${[value].flat().join(" ")}`];
	return [
		"# Saving in the web interface replaces this file.",
		`LEND=${settings.enabled ? "on" : "off"}`,
		...(settings.password === undefined
			? []
			: [`PASSWORD=${settings.password}`]),
		...list("STREAMS", "auto", settings.streams),
		...list("MODEMS", "all", settings.modems),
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

const optionalText = z.string().nullable().catch(null);
const rate = z.number().nonnegative().optional().catch(undefined);
/** When something last came back; null if never, or if the report lacks it. */
const lastReply = z.number().nullable().catch(null);
// Anything the service adds or renames must not take the whole page down.
const reportSchema = z.object({
	updated: z.number(),
	state: z.enum(["off", "error", "paused", "waiting", "lending"]),
	message: optionalText,
	streams: z
		.array(z.object({ address: z.string(), problem: optionalText }))
		.catch([]),
	modems: z
		.array(
			z.object({
				port: z.string(),
				interface: optionalText,
				label: optionalText,
				state: lendingModemStateSchema.catch("unknown"),
				last_reply: lastReply,
				up_kbps: rate,
				down_kbps: rate,
				links: z
					.array(
						z.object({
							stream: z.string(),
							state: lendingLinkStateSchema.catch("unknown"),
							connected_since: z.number().nullable().catch(null),
							last_reply: lastReply,
						}),
					)
					.catch([]),
			}),
		)
		.catch([]),
});
type Report = z.infer<typeof reportSchema>;

/** `carrying` and `standby` claim a working way back: not without a reply. */
function proven<State extends LendingModemState>(row: {
	state: State;
	last_reply: number | null;
}): State | "unknown" {
	return (row.state === "carrying" || row.state === "standby") &&
		row.last_reply === null
		? "unknown"
		: row.state;
}

const modemListSchema = z.array(
	z.object({
		port: z.string(),
		interface: optionalText,
		label: optionalText,
	}),
);
type ModemList = z.infer<typeof modemListSchema>;

/** Most telling first: what a stream gets from its best modem. */
const LINK_RANK: readonly LendingLinkState[] = [
	"carrying",
	"standby",
	"no-reply",
	"connected",
	"wrong-password",
	"connecting",
	"unknown",
];

function silentSeconds(
	modem: Report["modems"][number],
	updated: number,
): number | undefined {
	if (modem.state !== "connected") return undefined;
	const since = modem.links
		.filter((link) => link.state === "connected")
		.flatMap((link) => link.connected_since ?? []);
	return since.length > 0
		? Math.max(0, Math.round(updated - Math.min(...since)))
		: undefined;
}

function streamRows(report: Report): LendingStream[] {
	return report.streams.map(({ address, problem }) => {
		const states = report.modems.flatMap((modem) =>
			modem.links.filter((link) => link.stream === address).map(proven),
		);
		const state = LINK_RANK.find((candidate) => states.includes(candidate));
		return {
			address: normaliseLendingStream(address) ?? address,
			...(state === undefined ? {} : { state }),
			no_local_route: problem === "no-local-route",
		};
	});
}

/**
 * Configures and watches the box's modem lending service. The service owns the
 * lending itself and its own process; this writes its settings file, restarts
 * it and reads what it reports. The password is never part of an answer.
 */
export class ModemLending {
	private tail: Promise<unknown> = Promise.resolve();
	private changing = false;
	private list: { at: number; modems: Promise<ModemList | undefined> } | null =
		null;

	constructor(private readonly deps: LendingDeps) {}

	private get file() {
		return path.join(this.deps.directory, "settings");
	}

	/** Exists from before a change is stored until the service has restarted. */
	private get marker() {
		return path.join(this.deps.directory, ".not-applied");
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

	private report(): Report | undefined {
		return reportSchema.safeParse(this.deps.readReport()).data;
	}

	private plugged(): Promise<ModemList | undefined> {
		const now = this.deps.now();
		if (
			this.list === null ||
			Math.abs(now - this.list.at) >= MODEM_LIST_TTL_MS
		) {
			const modems = this.deps
				.listModems()
				.then((listed) => modemListSchema.parse(listed))
				.catch(() => undefined);
			this.list = { at: now, modems };
		}
		return this.list.modems;
	}

	installed(): boolean {
		return this.deps.installed();
	}

	async status(): Promise<MoblinkLending> {
		if (!this.deps.installed()) return { installed: false };
		const listed = await this.plugged();
		const stored = this.stored();
		const settings = stored?.settings ?? { ...DEFAULTS, invalid: false };
		const report = this.report();
		const fresh =
			report !== undefined &&
			["paused", "waiting", "lending"].includes(report.state) &&
			Math.abs(this.deps.now() / 1000 - report.updated) <= REPORT_FRESH_S
				? report
				: undefined;
		// An older error belongs to settings that have been replaced since.
		const failed =
			report?.state === "error" && report.updated >= (stored?.written ?? 0);

		const named = (name: string) =>
			listed?.find((modem) => modem.port === name || modem.interface === name)
				?.port ?? name;
		const chosen =
			settings.modems === "all"
				? settings.modems
				: [...new Set(settings.modems.map(named))];

		const rows = new Map<string, LendingModem>();
		for (const { port, interface: ifname, label } of listed ?? [])
			rows.set(port, { port, interface: ifname, label, absent: false });
		for (const modem of fresh?.modems ?? []) {
			const silent = silentSeconds(modem, fresh?.updated ?? 0);
			rows.set(modem.port, {
				port: modem.port,
				interface: modem.interface,
				label: modem.label,
				absent: modem.state === "absent",
				state: proven(modem),
				...(silent === undefined ? {} : { silent_seconds: silent }),
				up_kbps: modem.up_kbps,
				down_kbps: modem.down_kbps,
			});
		}
		for (const port of chosen === "all" ? [] : chosen)
			if (!rows.has(port))
				rows.set(port, {
					port,
					interface: null,
					label: null,
					absent: listed !== undefined,
				});

		return {
			installed: true,
			settings: {
				enabled: settings.enabled,
				password_set: settings.password !== undefined,
				streams: settings.streams,
				modems: chosen,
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
			streams: fresh ? streamRows(fresh) : [],
		};
	}

	async set(input: MoblinkLendingSettings): Promise<MoblinkLendingResult> {
		if (!this.deps.encoder()) return { success: false, error: "unavailable" };
		return this.exclusive(() =>
			this.change((current) => ({
				enabled: input.enabled,
				password: input.password ?? current.password,
				streams: input.streams ?? current.streams,
				modems: input.modems ?? current.modems,
			})),
		);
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

	/** `forgetOld` also drops a credential that was never taken over. */
	private async change(
		next: (current: Settings) => Settings,
		forgetOld = false,
	): Promise<MoblinkLendingResult> {
		if (!this.deps.installed()) return { success: false, error: "unavailable" };
		let settings: Settings;
		try {
			settings = next(this.stored()?.settings ?? DEFAULTS);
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
		if (forgetOld || settings.password !== undefined) {
			try {
				await this.deps.old.handOver(() => {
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

	private async restart(): Promise<MoblinkLendingResult> {
		try {
			await this.deps.restart();
			fs.rmSync(this.marker, { force: true });
			this.deps.health(false);
			return { success: true };
		} catch (error) {
			logger.error(`modem lending: the service did not restart: ${error}`);
			this.deps.health(true);
			return { success: false, error: "restart-failed" };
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
			else await this.finish();
		});
	}

	/**
	 * Restarts for a change that may never have reached the service. It may also
	 * have, so on a box that carries someone's stream this waits for its end.
	 */
	private async finish(): Promise<void> {
		if (!this.unapplied()) return;
		if (this.deps.encoder() || this.deps.idle()) await this.restart();
		else this.deps.later(() => void this.exclusive(() => this.finish()));
	}

	// The single-password screen of boxes without an encoder.

	credentialStatus(): MoblinkStatus {
		const settings = this.stored()?.settings;
		return {
			available: true,
			configured: settings?.enabled === true && settings.password !== undefined,
		};
	}

	async setCredential(password: string): Promise<MoblinkResult> {
		if (lendingPasswordProblem(password) !== undefined)
			return { success: false, error: "invalid" };
		return this.credentialResult((current) => ({
			...current,
			enabled: true,
			password: password.trim(),
		}));
	}

	clearCredential(): Promise<MoblinkResult> {
		return this.credentialResult(
			// That screen has no lists to choose from, so none may be left open.
			({ streams, modems }) => ({
				enabled: false,
				password: undefined,
				streams: streams.length ? streams : DEFAULTS.streams,
				modems: modems.length ? modems : DEFAULTS.modems,
			}),
			true,
		);
	}

	private credentialResult(
		next: (current: Settings) => Settings,
		forgetOld = false,
	): Promise<MoblinkResult> {
		return this.exclusive(async () => {
			// Asked when it is this change's turn: a stream may have started.
			if (!this.deps.idle()) return { success: false, error: "busy" as const };
			const { success, error } = await this.change(next, forgetOld);
			if (success) return { success };
			return {
				success,
				error: error === "unavailable" ? error : ("failed" as const),
			};
		});
	}
}
