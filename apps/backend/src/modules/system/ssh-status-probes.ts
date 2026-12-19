import { execFileP } from "../../helpers/exec.ts";

/** The systemd queries behind the SSH status and start (argv-only, may reject). */
export type SshSystemctlProbes = {
	systemctlIsActive: () => Promise<{ stdout: string; stderr: string }>;
	systemctlIsEnabled: () => Promise<{ stdout: string; stderr: string }>;
	/** State of the boot unit that writes sshd's config and host keys. */
	systemctlShowHardening: () => Promise<{ stdout: string; stderr: string }>;
};

const productionProbes: SshSystemctlProbes = {
	systemctlIsActive: () => execFileP("systemctl", ["is-active", "ssh"]),
	systemctlIsEnabled: () => execFileP("systemctl", ["is-enabled", "ssh"]),
	systemctlShowHardening: () =>
		execFileP("systemctl", [
			"show",
			"--property=ActiveState,SubState",
			"ceralive-ssh-firstboot.service",
		]),
};
let probes = productionProbes;

/** The probes the SSH module uses when its caller injects none. */
export function sshSystemctlProbes(): SshSystemctlProbes {
	return probes;
}

/**
 * Test seam, kept in this leaf module so a test preload can set it without
 * loading the SSH module's dependency graph. `null` restores production.
 * Never call from production code.
 */
export function setSshSystemctlProbesForTest(
	next: Partial<SshSystemctlProbes> | null,
): void {
	probes = next ? { ...productionProbes, ...next } : productionProbes;
}
