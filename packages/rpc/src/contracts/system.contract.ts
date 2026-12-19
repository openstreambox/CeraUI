/**
 * System ORPC Contract
 */

import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
	allowCellularOnceInputSchema,
	autostartInputSchema,
	autostartOutputSchema,
	cloudProviderEndpointSchema,
	confirmUnknownInputSchema,
	installUpdatesNowInputSchema,
	kioskConfigureInputSchema,
	kioskConfigureOutputSchema,
	kioskOskInputSchema,
	kioskStatusSchema,
	kioskToggleOutputSchema,
	logInputSchema,
	logOutputSchema,
	phoneBoxSettingsSchema,
	phoneWaySchema,
	powerResponseSchema,
	remoteConfigInputSchema,
	revisionsSchema,
	sensorsStatusSchema,
	sshKeyAddInputSchema,
	sshKeyAddResponseSchema,
	sshKeyRemoveInputSchema,
	sshKeysResponseSchema,
	sshPersistentInputSchema,
	successResponseSchema,
	syslogInputSchema,
	tailscaleEnabledInputSchema,
	tailscaleJoinInputSchema,
	updateCapabilitiesSchema,
	updateDetailsSchema,
	updateOutcomeInputSchema,
	updateOutcomeSchema,
	updateSettingsInputSchema,
	updateSettingsSchema,
} from '../schemas';

export const systemContract = oc.router({
	/**
	 * Get system revisions/versions
	 */
	getRevisions: oc.output(revisionsSchema),

	/**
	 * Get sensor readings
	 */
	getSensors: oc.output(sensorsStatusSchema),

	/**
	 * Get application log
	 */
	getLog: oc.input(logInputSchema).output(logOutputSchema),

	/**
	 * Get system log
	 */
	getSyslog: oc.input(syslogInputSchema).output(logOutputSchema),

	/**
	 * Power off the device
	 */
	poweroff: oc.output(powerResponseSchema),

	/**
	 * Reboot the device
	 */
	reboot: oc.input(confirmUnknownInputSchema).output(powerResponseSchema),

	/**
	 * Start software update
	 */
	startUpdate: oc.output(successResponseSchema),
	getPhoneBox: oc.output(phoneBoxSettingsSchema),
	setPhoneWay: oc.input(phoneWaySchema).output(phoneWaySchema),
	/** Read-only: what an install a tab watched did, once CeraUI restarted under it. */
	updateOutcome: oc.input(updateOutcomeInputSchema).output(updateOutcomeSchema),
	getUpdateSettings: oc.output(updateSettingsSchema),
	setUpdateSettings: oc.input(updateSettingsInputSchema).output(updateSettingsSchema),
	getUpdateCapabilities: oc.output(updateCapabilitiesSchema),

	/**
	 * The update orchestrator's operator actions (Todo 36). Both bypass IDLE;
	 * neither bypasses the stream-admission block. A refusal answers
	 * `{success:false, error:<reason>}` and is never a silent no-op.
	 */
	checkUpdatesNow: oc.output(successResponseSchema),
	installUpdatesNow: oc.input(installUpdatesNowInputSchema).output(successResponseSchema),
	allowCellularOnce: oc.input(allowCellularOnceInputSchema).output(successResponseSchema),

	/**
	 * The Updates dialog's read of everything the `update_orchestrator` push
	 * does not carry (Todo 41): both RAUC slots, OS versions, check clocks, a
	 * pending cellular approval, and the last update-transport selection.
	 */
	getUpdateDetails: oc.output(updateDetailsSchema),

	/**
	 * Start SSH service
	 */
	sshStart: oc.input(confirmUnknownInputSchema).output(successResponseSchema),

	/**
	 * Stop SSH service
	 */
	sshStop: oc.output(successResponseSchema),

	/**
	 * Set whether the SSH service survives a reboot.
	 *
	 * Deliberately SEPARATE from sshStart/sshStop: persistence and the running
	 * state are two independent axes, so an operator can run SSH for one session
	 * without committing it to boot, or arm it for boot without starting it now.
	 */
	sshSetPersistent: oc.input(sshPersistentInputSchema).output(successResponseSchema),

	/**
	 * Join this device to a Tailscale network with a pasted auth key. The key is
	 * handed to tailscale on stdin and is never stored, logged or echoed.
	 */
	tailscaleJoin: oc.input(tailscaleJoinInputSchema).output(successResponseSchema),

	/**
	 * The owner's off switch: stop (and disable at boot) or start tailscaled.
	 * Turning it off keeps the login, so turning it on again reconnects.
	 */
	tailscaleSetEnabled: oc.input(tailscaleEnabledInputSchema).output(successResponseSchema),

	/**
	 * Forget this device: log out of the tailnet. A new key is needed to join again.
	 */
	tailscaleLogout: oc.output(successResponseSchema),

	/**
	 * Reset SSH password
	 */
	sshResetPassword: oc.output(
		z.object({
			success: z.boolean(),
			password: z.string().optional(),
		}),
	),

	/**
	 * List the default SSH user's public keys.
	 *
	 * The keys, adding and removal are separate from the password: password
	 * login is not changed by any of them.
	 */
	sshKeysList: oc.output(sshKeysResponseSchema),

	/**
	 * Add one public key for the default SSH user. Answers with the new list
	 * and, on success, the key it saved.
	 */
	sshKeyAdd: oc.input(sshKeyAddInputSchema).output(sshKeyAddResponseSchema),

	/**
	 * Remove a public key by its SHA256 fingerprint. Answers with the new list.
	 */
	sshKeyRemove: oc.input(sshKeyRemoveInputSchema).output(sshKeysResponseSchema),

	/**
	 * Get available cloud providers
	 */
	getCloudProviders: oc.output(
		z.object({
			providers: z.array(cloudProviderEndpointSchema),
			current: cloudProviderEndpointSchema,
		}),
	),

	/**
	 * Set remote configuration (key and provider)
	 */
	setRemoteConfig: oc.input(remoteConfigInputSchema).output(successResponseSchema),

	/**
	 * Set autostart configuration
	 */
	setAutostart: oc.input(autostartInputSchema).output(autostartOutputSchema),

	/**
	 * Get the live kiosk status (persisted toggle + live polled state — DC-2)
	 */
	kioskStatus: oc.output(kioskStatusSchema),

	/**
	 * Kiosk toggle-on (T1)
	 */
	kioskStart: oc.output(kioskToggleOutputSchema),

	/**
	 * Kiosk toggle-off (T3)
	 */
	kioskStop: oc.output(kioskToggleOutputSchema),

	/**
	 * Persist the kiosk display profile (display + touch + motion + performance)
	 */
	kioskConfigure: oc.input(kioskConfigureInputSchema).output(kioskConfigureOutputSchema),

	/**
	 * Show/hide the on-device on-screen keyboard (wvkbd)
	 */
	kioskOsk: oc.input(kioskOskInputSchema).output(successResponseSchema),

	/**
	 * Subscribe to sensor updates
	 */
	onSensorsChange: oc,

	/**
	 * Subscribe to update progress
	 */
	onUpdateProgress: oc,
});
