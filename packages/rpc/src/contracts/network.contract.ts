/**
 * Network interfaces ORPC Contract
 */
import { oc } from '@orpc/contract';

import {
	hotspotExtraNamesStatusSchema,
	netifConfigInputSchema,
	netifConfigOutputSchema,
	netifMessageSchema,
	savedIngestStatusSchema,
	setEthernetRoleInputSchema,
	setEthernetRoleOutputSchema,
	setHotspotExtraNamesInputSchema,
	setHotspotExtraNamesOutputSchema,
	setIngestEnabledInputSchema,
	setIngestEnabledOutputSchema,
	setSavedIngestInputSchema,
	setSavedIngestOutputSchema,
	sharingPolicySchema,
} from '../schemas';

export const networkContract = oc.router({
	/**
	 * Get all network interfaces status
	 */
	getInterfaces: oc.output(netifMessageSchema),
	getSharingPolicy: oc.output(sharingPolicySchema),
	setSharingPolicy: oc.input(sharingPolicySchema).output(sharingPolicySchema),

	/**
	 * Configure a network interface
	 */
	configure: oc.input(netifConfigInputSchema).output(netifConfigOutputSchema),

	/**
	 * Enable/disable a LAN RTMP/SRT network-ingest gateway (operator desired state)
	 */
	setIngestEnabled: oc.input(setIngestEnabledInputSchema).output(setIngestEnabledOutputSchema),

	/**
	 * Ingest URLs a publisher still has saved from another receiver: read what
	 * is stored and whether it is served, or replace the list.
	 */
	getSavedIngest: oc.output(savedIngestStatusSchema),
	setSavedIngest: oc.input(setSavedIngestInputSchema).output(setSavedIngestOutputSchema),

	/**
	 * Extra Wi-Fi names the hotspot also answers, each with its own password:
	 * read the saved names and whether they are answered, or replace the list.
	 * Passwords are never returned.
	 */
	getHotspotExtraNames: oc.output(hotspotExtraNamesStatusSchema),
	setHotspotExtraNames: oc
		.input(setHotspotExtraNamesInputSchema)
		.output(setHotspotExtraNamesOutputSchema),

	/**
	 * Declare an Ethernet port's role: an ordinary bonding uplink, or a
	 * shared-LAN port serving DHCP/DNS to clients.
	 */
	setEthernetRole: oc.input(setEthernetRoleInputSchema).output(setEthernetRoleOutputSchema),

	/**
	 * Subscribe to network interface status changes
	 */
	onStatusChange: oc,
});
