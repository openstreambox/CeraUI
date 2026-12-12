import { logger } from "../../helpers/logger.ts";
import type { WifiMutationSnapshot } from "./wifi-mutation-tokens.ts";

export const WIFI_RECOVERY_FIRST_SCAN_MS = 5_000;
export const WIFI_RECOVERY_SCAN_INTERVAL_MS = 30_000;
export const WIFI_RECOVERY_EPISODE_LIMIT_MS = 10 * 60_000;

export const NM_WIFI_DISCONNECTED = 30;
export const NM_WIFI_ACTIVATED = 100;

export interface RecoveryRadio {
	readonly path: string;
	readonly incarnation: string;
	readonly ifname: string;
	readonly state: number;
	readonly usable: boolean;
	readonly lossAt: number | undefined;
	readonly profile: string | undefined;
	readonly autoconnect: boolean;
	readonly idleStation: boolean;
	readonly lastScan: number;
}

export interface RecoverySnapshot {
	readonly owner: string;
	readonly observedAt: number;
	readonly enabled: boolean;
	readonly intent: number;
	readonly revision: number;
	readonly activations: number;
	readonly radios: readonly RecoveryRadio[];
}

export interface RecoveryScanPort {
	read(): Promise<RecoverySnapshot>;
	eligibleProfiles(
		snapshot: RecoverySnapshot,
		profiles: ReadonlyMap<string, string>,
	): Promise<ReadonlySet<string>>;
	phyIdle(snapshot: RecoverySnapshot, radio: RecoveryRadio): Promise<boolean>;
	scanIdle(snapshot: RecoverySnapshot, radio: RecoveryRadio): Promise<boolean>;
	observeCompletion(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<boolean>;
	observeAccessPoints(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<void>;
	current(snapshot: RecoverySnapshot, radio: RecoveryRadio): boolean;
	request(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<"accepted" | "refused" | "unknown">;
}

interface History {
	readonly snapshot: RecoverySnapshot;
	readonly generation: number;
	readonly lastUp: { readonly at: number; readonly paths: readonly string[] };
	readonly profiles: ReadonlyMap<string, string>;
}

interface Episode extends History {
	readonly lostAt: number;
	readonly activations: number;
	readonly deadline: number;
	readonly preference: readonly string[];
	/**
	 * Radios with a proven profile at the start. A radio leaves when it is usable
	 * again; a later loss of it is served only after the last link is lost.
	 */
	targets: readonly string[];
	nextSlot: number;
	lastAttempt?: string;
	/** Some radio is usable again while a target is still down. */
	partial?: boolean;
}

export interface RecoveryScanAttempt {
	readonly owner: string;
	readonly path: string;
	readonly incarnation: string;
	readonly lastScan: number;
	readonly awaitingDispatchTime?: boolean | undefined;
}

export interface RecoveryScanBudget {
	readonly now: () => number;
	readonly clockTickMs: number;
	read():
		| { nextAttempt: number; pending?: RecoveryScanAttempt | undefined }
		| undefined;
	write(nextAttempt: number, pending?: RecoveryScanAttempt): void;
}

interface PendingScan extends RecoveryScanAttempt {
	settled: boolean;
	readonly restored: boolean;
}

function sameRoster(a: RecoverySnapshot, b: RecoverySnapshot): boolean {
	return (
		a.owner === b.owner &&
		a.radios.length === b.radios.length &&
		a.radios.every((radio) =>
			b.radios.some(
				(other) =>
					other.path === radio.path && other.incarnation === radio.incarnation,
			),
		)
	);
}

function canAutoconnect(
	radio: RecoveryRadio,
	eligibleRadios: ReadonlySet<string>,
) {
	// AvailableConnections can empty when the AP disappears. The previous
	// activation proves compatibility for this profile on this radio lifetime.
	return radio.autoconnect && eligibleRadios.has(radio.path);
}

function activating(radio: RecoveryRadio): boolean {
	return radio.state > NM_WIFI_DISCONNECTED && radio.state < NM_WIFI_ACTIVATED;
}

function stillDown(snapshot: RecoverySnapshot, episode: Episode) {
	return snapshot.radios.filter(
		(radio) => episode.targets.includes(radio.path) && !radio.usable,
	);
}

/** Observes NM's lifecycle and requests scans. It never owns a Wi-Fi transaction. */
export class WifiRecoveryScanAssist {
	private history: History | undefined;
	private episode: Episode | undefined;
	private pending: PendingScan | undefined;
	private nextAttempt = 0;
	private budgetLoaded = false;
	private budgetAvailable = true;
	private readFailed = false;
	private observing = false;
	private stopped = false;

	constructor(
		private readonly port: RecoveryScanPort,
		private readonly now: () => number,
		private readonly enabled: () => boolean,
		private readonly mutations: () => WifiMutationSnapshot,
		private readonly budget?: RecoveryScanBudget,
	) {}

	observationDelay(): number | undefined {
		if (this.stopped || !this.enabled()) return;
		if (this.readFailed) return 10_000;
		return this.episode ? 1_000 : undefined;
	}

	stop(): void {
		this.stopped = true;
		this.end("shutdown");
	}

	async observe(): Promise<void> {
		if (this.observing || this.stopped) return;
		if (!this.enabled()) {
			this.end("disabled");
			return;
		}
		this.observing = true;
		try {
			this.restoreBudget();
			const generation = this.mutations().generation;
			const snapshot = await this.port.read();
			this.readFailed = false;
			if (this.mutations().generation !== generation) {
				this.end("Wi-Fi work changed");
				return;
			}
			await this.update(snapshot);
		} catch {
			this.readFailed = true;
			this.end("state unavailable");
		} finally {
			this.observing = false;
		}
	}

	private restoreBudget(): void {
		if (this.budgetLoaded) return;
		this.budgetLoaded = true;
		try {
			const stored = this.budget?.read();
			if (!stored) return;
			this.nextAttempt = stored.nextAttempt;
			// A crash can leave a reservation on either side of the dispatch.
			// Start a full cooldown from recovery when the dispatch time is unknown.
			if (stored.pending?.awaitingDispatchTime)
				this.nextAttempt = Math.max(this.nextAttempt, this.cooldownFromNow());
			if (stored.pending)
				this.pending = { ...stored.pending, settled: true, restored: true };
		} catch {
			this.budgetAvailable = false;
			logger.warn("Wi-Fi recovery scan budget unavailable");
		}
	}

	private clearPending(): void {
		this.pending = undefined;
		this.writeBudget();
	}

	private writeBudget(pending?: RecoveryScanAttempt): boolean {
		try {
			this.budget?.write(this.nextAttempt, pending);
			return true;
		} catch {
			this.budgetAvailable = false;
			logger.warn("Wi-Fi recovery scan budget unavailable");
			this.end("scan budget unavailable");
			return false;
		}
	}

	private cooldownFromNow(): number {
		return (
			(this.budget?.now() ?? this.now()) +
			WIFI_RECOVERY_SCAN_INTERVAL_MS +
			(this.budget?.clockTickMs ?? 0)
		);
	}

	/** A partial episode keeps the history of the radio that is up, so its loss can start a new one. */
	private end(reason: string, keepHistory = false): void {
		if (this.episode)
			logger.info(`Wi-Fi recovery scan episode ended (${reason})`);
		this.episode = undefined;
		if (!keepHistory) this.history = undefined;
	}

	private valid(snapshot: RecoverySnapshot, history?: History): boolean {
		if (this.stopped || !this.enabled() || !snapshot.enabled) {
			this.end("disabled");
			return false;
		}
		if (history && !sameRoster(snapshot, history.snapshot)) {
			this.end("radio identity changed");
			return false;
		}
		const work = this.mutations();
		if (
			work.outstanding.length ||
			(history &&
				(work.generation !== history.generation ||
					snapshot.intent !== history.snapshot.intent))
		) {
			this.end("Wi-Fi work changed");
			return false;
		}
		return true;
	}

	private async update(snapshot: RecoverySnapshot): Promise<void> {
		await this.checkPending(snapshot);
		if (!this.budgetAvailable) {
			this.end("scan budget unavailable");
			return;
		}
		if (!this.valid(snapshot, this.history)) return;
		const now = this.now();
		const uplinks = snapshot.radios.filter((radio) => radio.usable);
		if (uplinks.length) {
			const profiles = new Map(this.history?.profiles);
			for (const radio of uplinks) {
				if (radio.profile) profiles.set(radio.path, radio.profile);
			}
			// One usable radio ends the outage but not the episode: NM's own scans
			// on a radio that is still down may be minutes apart by now.
			const episode = this.episode;
			if (episode)
				episode.targets = episode.targets.filter(
					(path) => !uplinks.some((radio) => radio.path === path),
				);
			const continuing = episode && stillDown(snapshot, episode).length > 0;
			if (!continuing) this.end("Wi-Fi returned");
			this.history = {
				snapshot,
				generation: this.mutations().generation,
				lastUp: {
					at: snapshot.observedAt,
					paths: uplinks.map((radio) => radio.path),
				},
				profiles,
			};
			if (!episode || !continuing) return;
			if (!episode.partial) {
				episode.partial = true;
				logger.info(
					"Wi-Fi recovery scan episode continues for radios still down",
				);
			}
			await this.scanSlot(snapshot, episode);
			return;
		}
		const history = this.history;
		if (!history) return;
		const recentLosses = snapshot.radios.filter(
			(radio) =>
				radio.lossAt !== undefined && radio.lossAt >= history.lastUp.at,
		);
		const lostAt = Math.max(
			0,
			...recentLosses.map((radio) => radio.lossAt ?? 0),
		);
		if (this.episode) {
			if (
				lostAt <= this.episode.lostAt &&
				snapshot.activations === this.episode.activations
			) {
				await this.scanSlot(snapshot, this.episode);
				return;
			}
			const renewedLoss = lostAt > this.episode.lostAt;
			this.end("Wi-Fi returned between observations");
			if (!renewedLoss) return;
			this.history = history;
		}
		const losses = recentLosses.filter((radio) =>
			history.lastUp.paths.includes(radio.path),
		);
		if (losses.length !== history.lastUp.paths.length) return;
		losses.sort((a, b) => (b.lossAt ?? 0) - (a.lossAt ?? 0));
		const profiles = await this.eligibleProfiles(snapshot, history);
		if (!this.valid(snapshot, history)) return;
		if (
			!snapshot.radios.some((radio) => canAutoconnect(radio, profiles)) ||
			now >= lostAt + WIFI_RECOVERY_EPISODE_LIMIT_MS
		) {
			this.end("no eligible outage");
			return;
		}
		this.episode = {
			...history,
			lostAt,
			activations: snapshot.activations,
			deadline: lostAt + WIFI_RECOVERY_EPISODE_LIMIT_MS,
			nextSlot: lostAt + WIFI_RECOVERY_FIRST_SCAN_MS,
			preference: [
				...losses.map((radio) => radio.path),
				...history.profiles.keys(),
			],
			targets: snapshot.radios
				.filter((radio) => canAutoconnect(radio, profiles))
				.map((radio) => radio.path),
		};
		logger.info("Wi-Fi recovery scan episode started");
		await this.scanSlot(snapshot, this.episode);
	}

	private eligibleProfiles(snapshot: RecoverySnapshot, history: History) {
		return this.port.eligibleProfiles(snapshot, history.profiles);
	}

	private async scanSlot(
		snapshot: RecoverySnapshot,
		episode: Episode,
	): Promise<void> {
		const now = this.now();
		if (now >= episode.deadline) {
			this.end("expired", episode.partial);
			return;
		}
		if (
			now < episode.nextSlot ||
			(this.budget?.now() ?? now) < this.nextAttempt ||
			this.pending ||
			snapshot.radios.some(activating)
		)
			return;
		episode.nextSlot = now + WIFI_RECOVERY_SCAN_INTERVAL_MS;
		const profiles = await this.eligibleProfiles(snapshot, episode);
		const down = stillDown(snapshot, episode);
		if (!down.some((radio) => canAutoconnect(radio, profiles))) {
			this.end("no eligible saved profile", episode.partial);
			return;
		}
		const candidates = down.filter(
			(radio) => radio.idleStation && canAutoconnect(radio, profiles),
		);
		const priority = (radio: RecoveryRadio) => {
			if (radio.path === episode.lastAttempt) return Infinity;
			const preferred = episode.preference.indexOf(radio.path);
			return preferred < 0 ? episode.preference.length : preferred;
		};
		candidates.sort((a, b) => priority(a) - priority(b));
		for (const radio of candidates) {
			if (!this.valid(snapshot, episode)) return;
			if (!(await this.port.phyIdle(snapshot, radio).catch(() => false)))
				continue;
			const fresh = await this.port.read();
			if (!this.valid(fresh, episode)) return;
			if (!stillDown(fresh, episode).length) {
				this.end("Wi-Fi returned", episode.partial);
				return;
			}
			if (fresh.radios.some(activating)) return;
			const device = fresh.radios.find(
				(candidate) => candidate.path === radio.path,
			);
			if (
				fresh.revision !== snapshot.revision ||
				!device?.idleStation ||
				device.lastScan !== radio.lastScan ||
				!canAutoconnect(device, profiles)
			)
				continue;
			// Check the kernel roster after the last NM read. A sibling AP can
			// appear without changing the station's NM device or identity.
			if (!(await this.port.phyIdle(fresh, device).catch(() => false)))
				continue;
			if (!this.valid(fresh, episode)) return;
			if (this.now() >= episode.deadline) {
				this.end("expired", episode.partial);
				return;
			}
			if (await this.request(fresh, device, episode)) return;
		}
		logger.info(
			"Wi-Fi recovery scan slot skipped because no disconnected radio was ready",
		);
	}

	private async request(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
		episode: Episode,
	): Promise<boolean> {
		const pending: PendingScan = {
			owner: snapshot.owner,
			path: radio.path,
			incarnation: radio.incarnation,
			lastScan: radio.lastScan,
			settled: false,
			restored: false,
		};
		if (!this.writeBudget({ ...pending, awaitingDispatchTime: true }))
			return true;
		this.pending = pending;
		// A scan can start during the PHY dump or while recording the reservation.
		const idle = await this.port.scanIdle(snapshot, radio).catch(() => false);
		if (this.now() >= episode.deadline) {
			this.clearPending();
			this.end("expired", episode.partial);
			return true;
		}
		if (!this.valid(snapshot, episode) || !this.port.current(snapshot, radio)) {
			this.clearPending();
			return true;
		}
		if (!idle) {
			this.clearPending();
			return !this.budgetAvailable;
		}
		// Initiate the call directly after the final synchronous kernel check.
		const reply = this.port.request(snapshot, radio);
		this.nextAttempt = this.cooldownFromNow();
		this.writeBudget(pending);
		episode.lastAttempt = radio.path;
		logger.info(`Wi-Fi recovery scan requested on ${radio.ifname}`);
		void reply
			.catch(() => "unknown" as const)
			.then((result) => {
				if (this.stopped) return;
				pending.settled = true;
				if (result === "refused") {
					this.clearPending();
					logger.info("Wi-Fi recovery scan refused by NetworkManager");
				} else if (result === "unknown") {
					logger.info("Wi-Fi recovery scan reply unavailable");
				}
			});
		return true;
	}

	private async checkPending(snapshot: RecoverySnapshot): Promise<void> {
		const pending = this.pending;
		if (!pending?.settled) return;
		const radio = snapshot.radios.find(
			(device) => device.path === pending.path,
		);
		if (
			snapshot.owner !== pending.owner ||
			radio?.incarnation !== pending.incarnation
		) {
			this.clearPending();
			return;
		}
		const completed = radio.lastScan > pending.lastScan;
		// A restored reservation may have been written just before a crash, with
		// no request sent. Retire it after the cooldown only if the radio is idle.
		const staleReservation =
			pending.restored &&
			(this.budget?.now() ?? this.now()) >= this.nextAttempt;
		if (!completed && !staleReservation) return;
		if (
			!(await this.port.observeCompletion(snapshot, radio).catch(() => false))
		)
			return;
		this.clearPending();
		if (!completed) return;
		logger.info(
			`Wi-Fi recovery scan observed LastScan advance on ${radio.ifname} to ${radio.lastScan}`,
		);
		void this.port.observeAccessPoints(snapshot, radio).catch(() => undefined);
	}
}
