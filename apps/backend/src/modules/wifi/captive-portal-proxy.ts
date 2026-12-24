import { superviseWorker } from "../../helpers/spawn-policy.ts";

/** Goes over the helper's stdin, so no command line or log carries the password. */
export interface SignInProxySettings {
	/** The interface and address where the signing-in device reaches the box. */
	readonly via: string;
	readonly listen: string;
	/** The only device the proxy talks to. */
	readonly peer: string;
	/** The venue radio and the box's address on it, the only way out. */
	readonly wan: string;
	readonly address: string;
	readonly dns: string;
	readonly token: string;
	readonly seconds: number;
}
export interface SignInProxy {
	readonly port: number;
	/** False once the helper ended: time up, too many wrong passwords, or `end`. */
	running(): boolean;
	end(): Promise<void>;
}
type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

/**
 * One helper process per sign-in. Its open stdin is its lifeline: whatever ends
 * this backend closes it, and the proxy goes with it.
 */
export async function startSignInProxy(
	helper: string,
	settings: SignInProxySettings,
	spawn: (argv: string[]) => Child = (argv) =>
		Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" }),
): Promise<SignInProxy> {
	const child = spawn(["python3", "-I", helper, "proxy"]);
	let port = 0;
	const worker = superviseWorker(["captive-portal-proxy"], {
		spawn: () => child,
		waitForReady: async () => {
			child.stdin.write(`${JSON.stringify(settings)}\n`);
			await child.stdin.flush();
			const { value } = await child.stdout.getReader().read();
			port = JSON.parse(new TextDecoder().decode(value)).port;
		},
	});
	try {
		await worker.ready;
	} catch (error) {
		await worker.shutdown();
		throw error;
	}
	return {
		port,
		running: () => child.exitCode === null && child.signalCode === null,
		end: () => worker.shutdown(),
	};
}
