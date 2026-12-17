<!--
  Settings › Devices. Holds what the page needs from the box (the USB tree, the
  event list, the helper offer) so DevicesPage itself stays a pure view.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { UsbHelperWire } from '@ceraui/rpc/schemas';
import { onMount, tick } from 'svelte';
import { rpc } from '$lib/rpc/client';
import { getStatus } from '$lib/rpc/subscriptions.svelte';
import DevicesPage from '../network/DevicesPage.svelte';
import type { HelperActionOffer } from '../network/devices-actions';
import type { DevicesOrigin } from '../network/devices-open.svelte';

interface Props {
	origin: DevicesOrigin;
	/** Closes the page; `toIndex` false when Back leaves Settings. */
	onClose: (toIndex?: boolean) => void;
}

const { origin, onClose }: Props = $props();

// Development captures swap the helper fixture without touching a real box.
// Production builds drop this: import.meta.env.DEV is folded to false.
const FIXTURE_KEY = 'cera-usb-helper-fixture';
let fixtureHelper = $state<UsbHelperWire | undefined>();

onMount(() => {
	if (!import.meta.env.DEV) return;
	const readFixture = () => {
		const raw = localStorage.getItem(FIXTURE_KEY);
		if (!raw) {
			fixtureHelper = undefined;
			return;
		}
		try {
			fixtureHelper = JSON.parse(raw) as UsbHelperWire;
		} catch {
			fixtureHelper = undefined;
		}
	};
	readFixture();
	window.addEventListener(FIXTURE_KEY, readFixture);
	return () => window.removeEventListener(FIXTURE_KEY, readFixture);
});

let helperOffer = $state<HelperActionOffer | null>(null);
let offerGeneration = 0;

async function loadHelperOffer(): Promise<void> {
	const generation = ++offerGeneration;
	try {
		const result = await rpc.devices.helperOffer();
		if (generation !== offerGeneration) return;
		helperOffer = result.ok
			? {
					retryPort: result.retryPort,
					rearmExhausted: result.rearmExhausted,
					usb2: result.usb2,
					tokens: result.tokens,
				}
			: null;
	} catch {
		if (generation !== offerGeneration) return;
		helperOffer = null;
	}
}

onMount(() => {
	void loadHelperOffer();
});

async function go(destination: 'network' | 'live'): Promise<void> {
	onClose(false);
	const { navigateToDestination } = await import('$lib/stores/navigation-lazy');
	navigateToDestination(destination);
	// Changing destination by tab leaves focus on the tab; from here it would
	// fall to the page body, so it moves to the main region the skip link uses.
	await tick();
	document.getElementById('main-content')?.focus({ preventScroll: true });
}

// Back returns to where the page was opened from: Network's Devices card and
// Live's calm line lead back there, the Settings row back to Settings.
const backLabel = $derived(
	origin === 'network'
		? m['navigation.network']()
		: origin === 'live'
			? m['navigation.live']()
			: m['navigation.settings'](),
);

function back(): void {
	if (origin === 'settings') onClose();
	else void go(origin);
}
</script>

<DevicesPage
	wire={getStatus()?.usb_devices}
	events={getStatus()?.usb_events}
	calm={getStatus()?.device_calm}
	helper={import.meta.env.DEV && fixtureHelper ? fixtureHelper : getStatus()?.usb_helper}
	offer={helperOffer}
	onSettled={loadHelperOffer}
	{backLabel}
	onBack={back}
	onOpenNetwork={() => void go('network')}
/>
