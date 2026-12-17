import { abortBoot } from "../../helpers/boot-guard.ts";

// Runs in its own process: the real ending, not an injected one.
abortBoot("probe", new Error("injected start failure"));
setTimeout(() => {
	process.stdout.write("STILL RUNNING\n");
	process.exit(0);
}, 2_000);
