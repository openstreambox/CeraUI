<!--
  EncoderDialogFillStub.svelte: stand-in for EncoderDialog whose Save hands
  LiveView a bitrate edit plus the resolution and framerate the dialog filled in
  for a device that stores neither, so LiveView's own save handler runs on it.
-->
<script lang="ts">
import type { EncoderConfig } from '$main/dialogs/EncoderDialog.svelte';

let {
	open = $bindable(false),
	config: _config = $bindable(),
	onSave,
}: {
	open?: boolean;
	config?: unknown;
	onSave?: (value: EncoderConfig) => void;
} = $props();

const draft: EncoderConfig = {
	resolution: '1080p',
	framerate: 30,
	bitrate: 5000,
	bitrateOverlay: undefined,
	automaticAxes: ['resolution', 'framerate'],
	encodeSeen: { source: '/dev/video0', resolution: null, framerate: null },
};
</script>

{#if open}
	<button data-testid="encoder-save" onclick={() => onSave?.(draft)} type="button">Save</button>
{/if}
