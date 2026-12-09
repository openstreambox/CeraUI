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
	readonly radios: readonly RecoveryRadio[];
}

export interface RecoveryScanPort {
	read(): Promise<RecoverySnapshot>;
	eligibleProfiles(
		snapshot: RecoverySnapshot,
		profiles: readonly string[],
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
	readonly deadline: number;
	readonly preference: readonly string[];
	nextSlot: number;
	lastAttempt?: string;
}

interface PendingScan {
	readonly owner: string;
	readonly radio: RecoveryRadio;
	settled: boolean;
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
	profiles: ReadonlySet<string>,
	history: History,
) {
	// AvailableConnections can empty when the AP disappears. The previous
	// activation proves compatibility for this profile on this radio lifetime.
	const proven = history.profiles.get(radio.path);
	return radio.autoconnect && proven !== undefined && profiles.has(proven);
}

function activating(radio: RecoveryRadio): boolean {
	return radio.state > NM_WIFI_DISCONNECTED && radio.state < NM_WIFI_ACTIVATED;
}

/** Observes NM's lifecycle and requests scans. It never owns a Wi-Fi transaction. */
export class WifiRecoveryScanAssist {
	private history: History | undefined;
	private episode: Episode | undefined;
	private pending: PendingScan | undefined;
	private nextAttempt = 0;
	private observing = false;
	private stopped = false;

	constructor(
		private readonly port: RecoveryScanPort,
		private readonly now: () => number,
		private readonly enabled: () => boolean,
		private readonly mutations: () => WifiMutationSnapshot,
	) {}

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
			const generation = this.mutations().generation;
			const snapshot = await this.port.read();
			if (this.mutations().generation !== generation) {
				this.end("Wi-Fi work changed");
				return;
			}
			await this.update(snapshot);
		} catch {
			this.end("state unavailable");
		} finally {
			this.observing = false;
		}
	}

	private end(reason: string): void {
		if (this.episode)
			logger.info(`Wi-Fi recovery scan episode ended (${reason})`);
		this.episode = undefined;
		this.history = undefined;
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
		if (!this.valid(snapshot, this.history)) return;
		const now = this.now();
		const uplinks = snapshot.radios.filter((radio) => radio.usable);
		if (uplinks.length) {
			const profiles = new Map(this.history?.profiles);
			for (const radio of uplinks) {
				if (radio.profile) profiles.set(radio.path, radio.profile);
			}
			this.end("Wi-Fi returned");
			this.history = {
				snapshot,
				generation: this.mutations().generation,
				lastUp: {
					at: snapshot.observedAt,
					paths: uplinks.map((radio) => radio.path),
				},
				profiles,
			};
			return;
		}
		if (this.episode) {
			await this.scanSlot(snapshot, this.episode);
			return;
		}
		const history = this.history;
		if (!history) return;
		const losses = snapshot.radios.filter(
			(radio) =>
				history.lastUp.paths.includes(radio.path) &&
				radio.lossAt !== undefined &&
				radio.lossAt >= history.lastUp.at,
		);
		if (losses.length !== history.lastUp.paths.length) return;
		losses.sort((a, b) => (b.lossAt ?? 0) - (a.lossAt ?? 0));
		const lostAt = losses[0]?.lossAt ?? now;
		const profiles = await this.eligibleProfiles(snapshot, history);
		if (!this.valid(snapshot, history)) return;
		if (
			!snapshot.radios.some((radio) =>
				canAutoconnect(radio, profiles, history),
			) ||
			now >= lostAt + WIFI_RECOVERY_EPISODE_LIMIT_MS
		) {
			this.end("no eligible outage");
			return;
		}
		this.episode = {
			...history,
			deadline: lostAt + WIFI_RECOVERY_EPISODE_LIMIT_MS,
			nextSlot: lostAt + WIFI_RECOVERY_FIRST_SCAN_MS,
			preference: [
				...losses.map((radio) => radio.path),
				...history.profiles.keys(),
			],
		};
		logger.info("Wi-Fi recovery scan episode started");
		await this.scanSlot(snapshot, this.episode);
	}

	private eligibleProfiles(snapshot: RecoverySnapshot, history: History) {
		return this.port.eligibleProfiles(snapshot, [
			...new Set(history.profiles.values()),
		]);
	}

	private async scanSlot(
		snapshot: RecoverySnapshot,
		episode: Episode,
	): Promise<void> {
		const now = this.now();
		if (now >= episode.deadline) {
			this.end("expired");
			return;
		}
		if (
			now < Math.max(episode.nextSlot, this.nextAttempt) ||
			this.pending ||
			snapshot.radios.some(activating)
		)
			return;
		episode.nextSlot = now + WIFI_RECOVERY_SCAN_INTERVAL_MS;
		const profiles = await this.eligibleProfiles(snapshot, episode);
		if (
			!snapshot.radios.some((radio) => canAutoconnect(radio, profiles, episode))
		) {
			this.end("no eligible saved profile");
			return;
		}
		const candidates = snapshot.radios.filter(
			(radio) => radio.idleStation && canAutoconnect(radio, profiles, episode),
		);
		const priority = (radio: RecoveryRadio) => {
			if (radio.path === episode.lastAttempt) return Infinity;
			const preferred = episode.preference.indexOf(radio.path);
			return preferred < 0 ? episode.preference.length : preferred;
		};
		candidates.sort((a, b) => priority(a) - priority(b));
		for (const radio of candidates) {
			if (!this.valid(snapshot, episode)) return;
			if (
				!(await this.port.phyIdle(snapshot, radio).catch(() => false)) ||
				!(await this.port.scanIdle(snapshot, radio).catch(() => false))
			)
				continue;
			const fresh = await this.port.read();
			if (!this.valid(fresh, episode)) return;
			if (fresh.radios.some((device) => device.usable)) {
				this.end("Wi-Fi returned");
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
				!canAutoconnect(device, profiles, episode)
			)
				continue;
			if (!this.valid(fresh, episode) || !this.port.current(fresh, device))
				return;
			if (this.now() >= episode.deadline) {
				this.end("expired");
				return;
			}
			this.request(fresh, device, episode);
			return;
		}
		logger.info(
			"Wi-Fi recovery scan slot skipped because no disconnected radio was ready",
		);
	}

	private request(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
		episode: Episode,
	): void {
		this.nextAttempt = this.now() + WIFI_RECOVERY_SCAN_INTERVAL_MS;
		episode.lastAttempt = radio.path;
		const pending: PendingScan = {
			owner: snapshot.owner,
			radio,
			settled: false,
		};
		this.pending = pending;
		logger.info(`Wi-Fi recovery scan requested on ${radio.ifname}`);
		void this.port
			.request(snapshot, radio)
			.catch(() => "unknown" as const)
			.then((result) => {
				pending.settled = true;
				if (result === "refused") {
					this.pending = undefined;
					logger.info("Wi-Fi recovery scan refused by NetworkManager");
				} else if (result === "unknown") {
					logger.info("Wi-Fi recovery scan reply unavailable");
				}
			});
	}

	private async checkPending(snapshot: RecoverySnapshot): Promise<void> {
		const pending = this.pending;
		if (!pending?.settled) return;
		const radio = snapshot.radios.find(
			(device) => device.path === pending.radio.path,
		);
		if (
			snapshot.owner !== pending.owner ||
			radio?.incarnation !== pending.radio.incarnation
		) {
			this.pending = undefined;
		} else if (
			radio.lastScan > pending.radio.lastScan &&
			(await this.port.observeCompletion(snapshot, radio).catch(() => false))
		) {
			this.pending = undefined;
			logger.info(
				`Wi-Fi recovery scan observed LastScan advance on ${radio.ifname} to ${radio.lastScan}`,
			);
			void this.port
				.observeAccessPoints(snapshot, radio)
				.catch(() => undefined);
		}
	}
}
