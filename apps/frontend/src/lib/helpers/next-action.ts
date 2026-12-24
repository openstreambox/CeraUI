/**
 * Aborts as soon as the operator goes on using the page: a tap, a key, text, a
 * step back. For a reload that has to wait for the device first. Coming late, it
 * would take away what they have begun meanwhile.
 *
 * Scrolling does not count, and neither does pulling the page down once more.
 */
export function nextAction(): AbortSignal {
	const action = new AbortController();
	for (const type of ["click", "keydown", "input", "popstate"]) {
		window.addEventListener(type, () => action.abort(), {
			capture: true,
			signal: action.signal,
		});
	}
	return action.signal;
}
