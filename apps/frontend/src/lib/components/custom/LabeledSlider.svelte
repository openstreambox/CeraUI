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
  value the moment a finger lands on the track, `touch-action: pan-y` lets that
  finger go on and scroll the page, and until it lifts bits-ui follows any other
  finger on the page as well. So a touch never reaches bits-ui. It is worked here,
  as one of the two things meant for the slider: a slide sideways, by the finger
  that landed and no other, or a tap. The browser says what a tap is by its
  `click`; it sends none after a scroll, and none after a touch that only stops a
  page still rolling. A mouse, a pen and the keyboard go to bits-ui, as before.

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
	| 'onpointerupcapture'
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

/** The slider's own step nearest to a value. */
function stepNearest(wanted: number): number {
	const decimals = (String(step).split('.')[1] ?? '').length;
	const last = Math.floor((max - min) / step + 1e-9);
	const index = Math.min(last, Math.max(0, Math.round((wanted - min) / step)));
	return Number((min + index * step).toFixed(decimals));
}

// bits-ui moves a value that is not one of its steps to the nearest one and
// reports that as a change, although nobody touched the slider. So the thumb gets
// the nearest step from here, and the owner's value stays what it is.
const thumbAt = $derived(stepNearest(value));

// What leaves that thumb where it stands is no change either: at 1500 on a slider
// that starts at 2000, the key for less would raise the value to 2000.
function change(next: number): void {
	if (next === value || next !== thumbAt) onValueChange?.(next);
}

function commit(next: number): void {
	if (next === value || next !== thumbAt) onValueCommit?.(next);
}

/** Sideways travel, in CSS pixels, that makes a touch a slide. */
const SLIDE_PX = 8;

// The finger that landed here, and once it slides, the value it set last.
let finger: { id: number; x: number; y: number; slidTo?: number } | undefined;

function valueAt(slider: HTMLElement, x: number): number {
	const { left, right, width } = slider.getBoundingClientRect();
	const along = directionFor(getLocale()) === 'rtl' ? right - x : x - left;
	return stepNearest(min + (along / width) * (max - min));
}

function focusThumb(slider: HTMLElement): void {
	slider.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
}

function endSlide(): void {
	const last = finger?.slidTo;
	finger = undefined;
	if (last !== undefined && !disabled) commit(last);
}

const landTouch: RootAttributes['onpointerdowncapture'] = (event) => {
	rest.onpointerdowncapture?.(event);
	if (event.pointerType !== 'touch') {
		endSlide();
		return;
	}
	event.stopPropagation();
	// A second finger does not take over a slide.
	if (finger?.slidTo !== undefined && !event.isPrimary) return;
	finger = { id: event.pointerId, x: event.clientX, y: event.clientY };
};

function followTouch(event: PointerEvent): void {
	if (event.pointerId !== finger?.id) return;
	if (disabled) {
		finger = undefined;
		return;
	}
	const slider = event.currentTarget as HTMLElement;
	if (finger.slidTo === undefined) {
		const across = Math.abs(event.clientX - finger.x);
		if (across < SLIDE_PX || across <= Math.abs(event.clientY - finger.y)) return;
		focusThumb(slider);
	}
	const next = valueAt(slider, event.clientX);
	if (next === finger.slidTo) return;
	finger.slidTo = next;
	change(next);
}

function liftTouch(event: PointerEvent): void {
	// A touch that did not slide may be a tap. Its `click` tells.
	if (event.pointerId === finger?.id && finger.slidTo !== undefined) endSlide();
}

function tapTouch(event: MouseEvent): void {
	if (finger === undefined || finger.slidTo !== undefined) return;
	const { x } = finger;
	finger = undefined;
	if (disabled) return;
	const slider = event.currentTarget as HTMLElement;
	focusThumb(slider);
	const next = valueAt(slider, x);
	change(next);
	commit(next);
}

function cancelTouch(event: PointerEvent): void {
	if (event.pointerType === 'touch') {
		if (event.pointerId === finger?.id) endSlide();
		return;
	}
	// bits-ui listens for no `pointercancel`: a pen stroke that the browser takes
	// away ends here instead of following whatever moves next.
	event.target?.dispatchEvent(
		new PointerEvent('pointerup', {
			bubbles: true,
			composed: true,
			pointerId: event.pointerId,
		}),
	);
}
</script>

<SliderPrimitive.Root
	{...rest}
	class={cn(
		'relative flex min-h-6 w-full min-w-0 touch-pan-y items-center select-none data-disabled:opacity-50',
		className,
	)}
	data-slot="slider"
	dir={directionFor(getLocale())}
	{disabled}
	{max}
	{min}
	onclickcapture={tapTouch}
	onpointercancelcapture={cancelTouch}
	onpointerdowncapture={landTouch}
	onpointermovecapture={followTouch}
	onpointerupcapture={liftTouch}
	onValueChange={change}
	onValueCommit={commit}
	{step}
	type="single"
	value={thumbAt}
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
