/** `reconnecting` keeps the box up between a stream's end and its next Start. */
export type InhibitorOwner = "encoder" | "carrying" | "reconnecting";

/** One kernel-owned descriptor, shared by all owners. */
export function createShutdownInhibitor(
	acquire: () => (() => void) | Promise<() => void>,
) {
	const owners = new Set<InhibitorOwner>();
	let release: (() => void) | undefined;
	let disposed = false;
	let pending: Promise<void> | undefined;
	let retryAt = 0;
	let refusals = 0;
	return {
		set(owner: InhibitorOwner, active: boolean): boolean {
			if (disposed) return false;
			if (active) owners.add(owner);
			else owners.delete(owner);
			if (owners.size && !release) {
				try {
					if (pending || performance.now() < retryAt) return false;
					const result = acquire();
					if (typeof result === "function") release = result;
					else {
						pending = result
							.then(
								(close) => {
									if (disposed || !owners.size) close();
									else release = close;
								},
								() => {
									refusals += 1;
									retryAt = performance.now() + 1000;
								},
							)
							.finally(() => {
								pending = undefined;
							});
						return false;
					}
				} catch {
					refusals += 1;
					return false;
				}
			}
			if (!owners.size && release) {
				const close = release;
				release = undefined;
				close();
			}
			return true;
		},
		pending: () => pending,
		confirmed: () => Boolean(release),
		/** Requests refused so far: no new one is made during the retry delay. */
		refusals: () => refusals,
		dispose() {
			disposed = true;
			owners.clear();
			const close = release;
			release = undefined;
			close?.();
		},
	};
}
