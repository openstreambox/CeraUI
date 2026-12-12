<!--
  An AppDialog double that keeps its content mounted after `open` goes false,
  the way the phone sheet does during its exit animation.
-->
<script lang="ts">
import type { Snippet } from 'svelte';

let { children, open = false }: { children?: Snippet; open?: boolean; [key: string]: unknown } = $props();
</script>

<div data-open={open} role="dialog">{@render children?.()}</div>
