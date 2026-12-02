import { secretVariants } from "./secret-variants.ts";

let retainedValues: () => readonly (string | undefined)[] = () => [];
export function setSrtPassphraseRedactionSource(
	source: typeof retainedValues,
): typeof retainedValues {
	const previous = retainedValues;
	retainedValues = source;
	return previous;
}

/** Scrub structured/URI SRT credentials from diagnostic text, including old journal entries. */
export function redactSrtPassphrases(text: string): string {
	return redactNamedSrtPassphrases(redactRetainedSrtPassphrases(text));
}

/** The passphrases held now, in every encoding `secretVariants` knows. */
export function redactRetainedSrtPassphrases(text: string): string {
	let result = text;
	const variants = new Set<string>();
	for (const value of retainedValues()) {
		if (!value) continue;
		for (const variant of secretVariants(value)) variants.add(variant);
	}
	for (const value of [...variants].sort((a, b) => b.length - a.length)) {
		result = result.replaceAll(value, "[REDACTED]");
	}
	return result;
}

/** Where the passphrases held now occur in `text`, in every encoding. */
export function retainedSrtPassphraseSpans(
	text: string,
): Array<{ readonly start: number; readonly end: number }> {
	const spans: Array<{ start: number; end: number }> = [];
	const variants = new Set<string>();
	for (const value of retainedValues()) {
		if (!value) continue;
		for (const variant of secretVariants(value)) variants.add(variant);
	}
	for (const variant of variants) {
		if (variant === "") continue;
		for (
			let index = text.indexOf(variant);
			index !== -1;
			index = text.indexOf(variant, index + 1)
		)
			spans.push({ start: index, end: index + variant.length });
	}
	return spans;
}

/** Passphrase fields by name, whatever their value. */
export function redactNamedSrtPassphrases(text: string): string {
	return text
		.replace(
			/(\\"(?:srt[_-]?)?passphrase\\"\s*:\s*\\")(?:[^"\\]|\\(?!"))*\\"/gi,
			'$1[REDACTED]\\"',
		)
		.replace(
			/("(?:srt[_-]?)?passphrase"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
			'$1"[REDACTED]"',
		)
		.replace(
			/((?:srt[_-]?)?passphrase=)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s&"']+)/gi,
			"$1[REDACTED]",
		);
}

/** Remove recoverable encryption credentials at every config transport boundary. */
export function publicSrtConfig(payload: unknown): unknown {
	if (
		typeof payload !== "object" ||
		payload === null ||
		!("srt_passphrase" in payload)
	)
		return payload;
	const { srt_passphrase: _secret, ...config } = payload;
	return config;
}
