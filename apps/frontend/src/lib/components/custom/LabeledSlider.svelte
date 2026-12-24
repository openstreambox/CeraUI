<!--
  LabeledSlider.svelte — the single-value horizontal slider of the Live screen
  and the Encoder dialog, with its accessible name on the thumb.

  The shadcn `Slider` primitive forwards every attribute to its root, but the
  element a screen reader focuses and announces is the THUMB (`role="slider"`),
  so a label on the root names nothing. This renders the same bits-ui parts with
  the name, description and value text on the thumb, and with the reading
  direction of the active locale: bits-ui runs left to right unless told, so in
  Arabic it would run against the mirrored layout around it.

  A FINGER THAT SCROLLS THE PAGE MUST NOT CHANGE THE VALUE. bits-ui moves the
  value the moment a finger lands on the track, and `touch-action: pan-y` lets
  that finger go on and scroll the page. So a touch is held back until it is one
  of the two things meant for the slider: a slide sideways, or a tap. The browser
  says what a tap is by its `click`; it sends none after a scroll, and none after
  a touch that only stops a page still rolling. A mouse, a pen and the keyboard
  reach bits-ui at once, as before.

  Every other attribute (test id, id, key and pointer listeners) goes to the root,
  as with the primitive.
-->
<script lang="ts">
import { directionFor, getLocale } from '@ceraui/i18n/svelte';
import { Slider as SliderPrimitive } from 'bits-ui';

import { cn, type WithoutChildrenOrChild } from '$lib/utils';

type RootAttributes = Omit<
	WithoutChildrenOrChild<SliderPrimitive.RootProps>,
	| 'dir'
	| 'disabled'
	| 'max'
	| 'min'
	| 'onclickcapture'
	| 'onpointercancelcapture'
	| 'onpointermovecapture'
	| 'onValueChange'
	| 'onValueCommit'
	| 'step'
	| 'type'
	| 'value'
>;

interface Props extends RootAttributes {
	value: number;
	min: number;
	max: number;
	step: number;
	/** The thumb's accessible name. */
	label: string;
	/** Ids of the elements describing the thumb. */
	describedBy?: string;
	/** The thumb's value as words, when the number alone does not say it. */
	valueText?: string;
	disabled?: boolean;
	onValueChange?: (value: number) => void;
	onValueCommit?: (value: number) => void;
}

const {
	value,
	min,
	max,
	step,
	label,
	describedBy,
	valueText,
	disabled = false,
	onValueChange,
	onValueCommit,
	class: className,
	...rest
}: Props = $props();

// bits-ui moves a value that is not one of its steps to the nearest one and
// reports that as a change, although nobody touched the slider. So the thumb gets
// the nearest step from here, and the owner's value stays what it is.
const nearestStep = $derived.by(() => {
	const decimals = (String(step).split('.')[1] ?? '').length;
	const last = Math.floor((max - min) / step + 1e-9);
	const index = Math.min(last, Math.max(0, Math.round((value - min) / step)));
	return Number((min + index * step).toFixed(decimals));
});

/** Sideways travel, in CSS pixels, that makes a touch a slide. */
const SLIDE_PX = 8;

// A touch that has landed here and may still turn out to scroll the page.
let landed: PointerEvent | undefined;

/** Gives bits-ui a touch it was kept from, at the place `at` names. */
function handOver(type: 'pointerdown' | 'pointerup', at: PointerEvent): void {
	at.target?.dispatchEvent(
		new PointerEvent(type, {
			bubbles: true,
			cancelable: true,
			composed: true,
			clientX: at.clientX,
			clientY: at.clientY,
			pointerId: at.pointerId,
		}),
	);
}

const holdTouch: RootAttributes['onpointerdowncapture'] = (event) => {
	landed = undefined;
	if (event.pointerType === 'touch') {
		event.stopPropagation();
		landed = event;
	} else rest.onpointerdowncapture?.(event);
};

function watchTouch(event: PointerEvent): void {
	if (event.pointerId !== landed?.pointerId) return;
	const across = Math.abs(event.clientX - landed.clientX);
	if (across < SLIDE_PX || across <= Math.abs(event.clientY - landed.clientY)) return;
	landed = undefined;
	handOver('pointerdown', event);
}

function tapTouch(): void {
	if (landed === undefined) return;
	const tap = landed;
	landed = undefined;
	handOver('pointerdown', tap);
	handOver('pointerup', tap);
}

// The browser took the touch away. bits-ui listens for no `pointercancel`, so a
// slide that was under way ends here instead of following the next finger.
function dropTouch(event: PointerEvent): void {
	if (landed === undefined) handOver('pointerup', event);
	landed = undefined;
}
</script>

<SliderPrimitive.Root
	{...rest}
	class={cn(
		'relative flex min-h-6 w-full min-w-0 touch-none items-center select-none data-disabled:opacity-50',
		className,
	)}
	data-slot="slider"
	dir={directionFor(getLocale())}
	{disabled}
	{max}
	{min}
	onclickcapture={tapTouch}
	onpointercancelcapture={dropTouch}
	onpointerdowncapture={holdTouch}
	onpointermovecapture={watchTouch}
	{onValueChange}
	{onValueCommit}
	{step}
	type="single"
	value={nearestStep}
>
	{#snippet children({ thumbItems })}
		<span class="bg-muted relative h-1 w-full grow overflow-hidden rounded-full" data-slot="slider-track">
			<SliderPrimitive.Range class="bg-primary absolute h-full select-none" data-slot="slider-range" />
		</span>
		{#each thumbItems as thumb (thumb.index)}
			<SliderPrimitive.Thumb
				aria-describedby={describedBy}
				aria-label={label}
				aria-valuetext={valueText}
				class="border-ring ring-ring/50 relative block size-3 shrink-0 rounded-full border bg-white transition-[color,box-shadow] select-none after:absolute after:-inset-2 hover:ring-3 focus-visible:ring-3 focus-visible:outline-hidden active:ring-3 disabled:pointer-events-none disabled:opacity-50"
				data-slot="slider-thumb"
				index={thumb.index}
			/>
		{/each}
	{/snippet}
</SliderPrimitive.Root>
