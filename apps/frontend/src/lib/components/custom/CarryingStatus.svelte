<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { StatusResponse } from '@ceraui/rpc/schemas';
import { cn } from '$lib/utils';

let { carrying, class: className }: { carrying?: StatusResponse['carrying']; class?: string } = $props();
</script>

{#if carrying}
 <span data-testid="carrying-status" class={cn('text-muted-foreground text-xs', className)} aria-live="polite">
  {#if carrying.state === 'streaming'}{m['carrying.active']()}
  {:else if carrying.state === 'unknown'}{m['carrying.unknown']()}
  {:else}{m['carrying.idle']()}{/if}
 </span>
{/if}
