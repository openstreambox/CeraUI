<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { StatusResponse } from '@ceraui/rpc/schemas';
import type { HTMLAttributes } from 'svelte/elements';
import { cn } from '$lib/utils';

// `aria-live` is the caller's: Details announces changes, the strip line does
// not (the HUD's transition announcer speaks them there).
let {
	carrying,
	class: className,
	...rest
}: {
	carrying?: StatusResponse['carrying'];
} & HTMLAttributes<HTMLSpanElement> = $props();

const text = $derived(
	carrying?.state === 'streaming'
		? m['carrying.active']()
		: carrying?.state === 'unknown'
			? m['carrying.unknown']()
			: m['carrying.idle'](),
);
</script>

{#if carrying}
	<span
		data-testid="carrying-status"
		class={cn('text-muted-foreground text-xs', className)}
		{...rest}
	>
		{text}
	</span>
{/if}
