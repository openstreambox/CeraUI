type Rect = Pick<DOMRect, "top" | "width" | "height">;

/**
 * How many link badges the strip does not show. A badge that does not fit
 * wraps below the strip's fixed-height row and is clipped, and the container
 * query hides every badge (width 0) when not even one fits, down to a
 * container squeezed to no width at all. A strip that is not laid out
 * (height 0) hides nothing.
 */
export function hiddenLinkCount(
	container: Rect,
	badges: readonly Rect[],
): number {
	if (container.height <= 0) return 0;
	const bottom = container.top + container.height;
	return badges.filter((b) => b.width <= 0 || b.top >= bottom - 1).length;
}
