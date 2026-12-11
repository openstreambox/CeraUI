import { run } from "../../helpers/run.ts";
import { hasCapability } from "../system/board-capabilities.ts";
import {
	type DefaultRouteAdmission,
	type DefaultRouteReleaseCondition,
	setDefaultRoute,
} from "./default-route.ts";
import { GatewayRouteError } from "./default-route-model.ts";

export class GatewayRoutePreference {
	#startup: Promise<void> | undefined;
	#stopped = false;

	constructor(private readonly runner: typeof run = run) {}

	start(): Promise<void> {
		if (this.#stopped)
			return Promise.reject(new GatewayRouteError("", "apply-failed"));
		this.#startup ??= setDefaultRoute(undefined, { runner: this.runner }).catch(
			(error: unknown) => {
				this.#startup = undefined;
				throw error;
			},
		);
		return this.#startup;
	}

	async apply(
		ifname: string | undefined,
		family: 4 | 6 = 4,
		admit?: DefaultRouteAdmission,
		current?: import("./interface-effect.ts").InterfaceCheck,
	): Promise<void> {
		await this.start();
		if (this.#stopped)
			throw new GatewayRouteError(ifname ?? "", "apply-failed");
		await setDefaultRoute(ifname, {
			runner: this.runner,
			family,
			current,
			...(admit ? { admit } : {}),
		});
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		// The shared runner queue drains already-submitted writes before this release.
		await setDefaultRoute(undefined, { runner: this.runner });
	}

	async release(
		condition: DefaultRouteReleaseCondition,
		admit?: DefaultRouteAdmission,
	): Promise<void> {
		await this.start();
		if (this.#stopped) throw new GatewayRouteError("", "apply-failed");
		await setDefaultRoute(undefined, {
			runner: this.runner,
			releaseCondition: condition,
			...(admit ? { admit } : {}),
		});
	}
}

export const gatewayRoutePreference = new GatewayRoutePreference();

export async function initGatewayRoutes(): Promise<void> {
	if (await hasCapability("client-internet"))
		await gatewayRoutePreference.start();
}

export async function stopGatewayRoutes(): Promise<void> {
	if (await hasCapability("client-internet"))
		await gatewayRoutePreference.stop();
}
