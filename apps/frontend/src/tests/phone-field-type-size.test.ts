/**
 * An iPhone zooms in on a text field whose type is smaller than 16 px, and the
 * page stays zoomed after the field is left.
 *
 * `Input` and `Textarea` are 16 px on a phone (`text-base md:text-sm`) and a
 * native field inherits 16 px, so only a smaller size written on the field
 * itself brings the zoom back.
 */
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const MAIN = path.resolve(__dirname, "../main");

const FIELD = /<(?:Input|Textarea|input|textarea|select)\s/g;
const NOT_TYPED_INTO = /\stype="(?:checkbox|radio|file|range|hidden)"/;
/** `md:text-sm` is fine: it does not apply on a phone. */
const SMALL_TYPE = /(?<![\w:-])text-(?:xs|sm)(?![\w-])/;

/** A `>` inside quotes or braces does not end the tag. */
function openingTag(source: string, start: number): string {
	let depth = 0;
	let quoted = false;
	for (let i = start; i < source.length; i++) {
		const char = source[i];
		if (char === "{") depth++;
		else if (char === "}") depth--;
		else if (depth > 0) continue;
		else if (char === '"') quoted = !quoted;
		else if (char === ">" && !quoted) return source.slice(start, i + 1);
	}
	return source.slice(start);
}

function fields(source: string): string[] {
	return [...source.matchAll(FIELD)]
		.map((match) => openingTag(source, match.index))
		.filter((tag) => !NOT_TYPED_INTO.test(tag));
}

describe("a text field is at least 16 px on a phone", () => {
	it("finds no field with smaller type", () => {
		const found = readdirSync(MAIN, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".svelte"))
			.flatMap((file) =>
				fields(readFileSync(path.join(MAIN, file), "utf8")).map(
					(tag) => `${file}: ${tag}`,
				),
			);

		// The walk must reach the sheet that had them, or the empty list proves nothing.
		expect(
			found.filter((field) => field.includes("ModemConfigDialog.svelte"))
				.length,
		).toBeGreaterThan(4);
		expect(found.filter((field) => SMALL_TYPE.test(field))).toEqual([]);
	});

	it("tells the small type from what is allowed", () => {
		const small = [
			`<Input onkeydown={(event) => send(event)} class={cn('h-10 text-sm', bad && 'x')} />`,
			`<select class="[&>svg]:size-4 px-2 text-sm">`,
		];
		const allowed = [
			`<select class="px-2 text-base md:text-sm">`,
			`<Input class="h-9" /> <p class="text-sm">`,
		];

		for (const source of small) {
			expect(fields(source).filter((tag) => SMALL_TYPE.test(tag))).toHaveLength(
				1,
			);
		}
		for (const source of allowed) {
			expect(fields(source).filter((tag) => SMALL_TYPE.test(tag))).toEqual([]);
		}
	});
});
