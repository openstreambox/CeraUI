<!--
  IdleCockpitAudioPickStub.svelte: stand-in for IdleCockpit that offers a sound
  pick and Start, and shows the pick LiveView hands down.
-->
<script lang="ts">
let {
	onStart,
	onSelectAudioSource,
	selectedAudioSource,
}: {
	onStart?: () => void;
	onSelectAudioSource?: (id: string) => void;
	selectedAudioSource?: string;
} = $props();
</script>

<output data-testid="selected-audio">{selectedAudioSource}</output>
<button
	data-testid="pick-usb-audio"
	onclick={() => onSelectAudioSource?.('USB audio')}
	type="button">USB audio</button
>
<button data-testid="start-stream" onclick={() => onStart?.()} type="button">Start</button>
