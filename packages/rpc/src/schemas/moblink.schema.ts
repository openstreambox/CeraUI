import { z } from 'zod';

export const moblinkCredentialInputSchema = z.object({ password: z.string() });
export const moblinkStatusSchema = z.object({ available: z.boolean(), configured: z.boolean() });
export const moblinkResultSchema = z.object({
	success: z.boolean(),
	error: z.enum(['busy', 'unavailable', 'invalid', 'failed']).optional(),
});

export type MoblinkStatus = z.infer<typeof moblinkStatusSchema>;
export type MoblinkResult = z.infer<typeof moblinkResultSchema>;

// ── Modem lending ───────────────────────────────────────────────────────────
// The limits are those of the moblink-lend settings file.

export const LENDING_PASSWORD_MAX = 128;
export const LENDING_STREAMS_MAX = 8;
export const LENDING_MODEMS_MAX = 32;
export const LENDING_DEFAULT_PORT = 7777;

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const LENDING_STREAM_RE = new RegExp(
	`^(?:ws://)?(${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3})(?::(\\d{1,5}))?/?$`,
	'i',
);
/**
 * The service's name for a modem: its USB port such as `3-1.1.3`, for a phone
 * with its model (`3-1.3@04e8:6863`), or else its interface. `all` stands alone
 * in that file, never in a list.
 */
export const LENDING_MODEM_RE: RegExp =
	/^(?=.{1,64}$)(?!all$)[A-Za-z0-9._:-]+(?:@[0-9A-Fa-f]{4}:[0-9A-Fa-f]{4})?$/;
/** Loopback, multicast, "any" and broadcast: no stream can be there. */
const NO_STREAM_RE = /^(?:127\.|22[4-9]\.|23\d\.|0\.0\.0\.0$|255\.255\.255\.255$)/;
const CONTROL_CHARACTER_RE = /\p{Cc}/u;

/**
 * One stream address in the one spelling the settings file gets:
 * `192.0.2.10` or `192.0.2.10:7778`. Null when it is not an IPv4 address with
 * an optional port, or one no other device can have; host names are not
 * supported by the service.
 */
export function normaliseLendingStream(value: string): string | null {
	const match = LENDING_STREAM_RE.exec(value.trim());
	if (!match?.[1] || NO_STREAM_RE.test(match[1])) return null;
	if (match[2] === undefined) return match[1];
	const port = Number(match[2]);
	if (port < 1 || port > 65_535) return null;
	return port === LENDING_DEFAULT_PORT ? match[1] : `${match[1]}:${port}`;
}

/** Why a typed password cannot be stored, or undefined when it can. */
export function lendingPasswordProblem(value: string): 'empty' | 'long' | 'characters' | undefined {
	const password = value.trim();
	if (password === '') return 'empty';
	// The service counts characters. An emoji is one, but has a `length` of two.
	if ([...password].length > LENDING_PASSWORD_MAX) return 'long';
	return CONTROL_CHARACTER_RE.test(password) ? 'characters' : undefined;
}

/** Repeated entries don't count towards the limit, as in the service. */
const unrepeated = (max: number) => (list: string[], context: z.RefinementCtx) => {
	const entries = [...new Set(list)];
	if (entries.length <= max) return entries;
	context.addIssue({ code: 'custom', message: `more than ${max} entries` });
	return z.NEVER;
};

const lendingStreamsSchema = z.union([
	z.literal('auto'),
	z
		.array(
			z.string().transform((value, context) => {
				const address = normaliseLendingStream(value);
				if (address !== null) return address;
				context.addIssue({ code: 'custom', message: 'not an IPv4 address' });
				return z.NEVER;
			}),
		)
		.min(1)
		.transform(unrepeated(LENDING_STREAMS_MAX)),
]);
const lendingModemsSchema = z.union([
	z.literal('all'),
	z.array(z.string().regex(LENDING_MODEM_RE)).min(1).transform(unrepeated(LENDING_MODEMS_MAX)),
]);

/** An absent field keeps what is stored. The password is never sent back. */
export const moblinkLendingInputSchema = z.object({
	enabled: z.boolean(),
	password: z
		.string()
		.refine((value) => lendingPasswordProblem(value) === undefined)
		.transform((value) => value.trim())
		.optional(),
	streams: lendingStreamsSchema.optional(),
	modems: lendingModemsSchema.optional(),
});
export type MoblinkLendingInput = z.input<typeof moblinkLendingInputSchema>;
export type MoblinkLendingSettings = z.output<typeof moblinkLendingInputSchema>;

/**
 * What one modem does for one stream. Being logged in says nothing about the
 * way back, so only `standby` and `carrying` mean that data really came through.
 */
export const lendingLinkStateSchema = z.enum([
	'connecting',
	'wrong-password',
	'connected',
	'no-reply',
	'standby',
	'carrying',
	'unknown',
]);
export type LendingLinkState = z.infer<typeof lendingLinkStateSchema>;

export const lendingModemStateSchema = z.enum([
	...lendingLinkStateSchema.options,
	'absent',
	'no-address',
	'no-route',
]);
export type LendingModemState = z.infer<typeof lendingModemStateSchema>;

/**
 * `not-reporting`: lending is on, but the service has written nothing recent.
 * Normal for a few seconds after saving.
 */
export const lendingStateSchema = z.enum([
	'off',
	'error',
	'paused',
	'waiting',
	'lending',
	'not-reporting',
]);
export type LendingState = z.infer<typeof lendingStateSchema>;

export const lendingModemSchema = z.object({
	/** The name the settings use, see LENDING_MODEM_RE. Passed back unchanged. */
	name: z.string(),
	/** Where it is plugged in, for the eye only. */
	port: z.string(),
	interface: z.string().nullable(),
	label: z.string().nullable(),
	/** Chosen in the settings, and known not to be plugged in. */
	absent: z.boolean(),
	/** May be a phone or a network adapter: `all` leaves it out. */
	uncertain: z.boolean().optional(),
	/** Absent while the service reports nothing for this modem. */
	state: lendingModemStateSchema.optional(),
	/** Seconds the stream has sent nothing, counted across short logouts. */
	silent_seconds: z.number().nonnegative().optional(),
	up_kbps: z.number().nonnegative().optional(),
	down_kbps: z.number().nonnegative().optional(),
});
export type LendingModem = z.infer<typeof lendingModemSchema>;

export const lendingStreamSchema = z.object({
	address: z.string(),
	/** Best state over all lent modems; absent when no modem reports this stream. */
	state: lendingLinkStateSchema.optional(),
	/** The box has no way to this address except through a modem. */
	no_local_route: z.boolean(),
});
export type LendingStream = z.infer<typeof lendingStreamSchema>;

export const moblinkLendingSchema = z.object({
	/** False on images without the service; everything else is absent then. */
	installed: z.boolean(),
	settings: z
		.object({
			enabled: z.boolean(),
			password_set: z.boolean(),
			/** An empty list: the stored file names none that can be used. */
			streams: z.union([z.literal('auto'), z.array(z.string())]),
			modems: z.union([z.literal('all'), z.array(z.string())]),
		})
		.optional(),
	/** The stored file cannot be used as it is; saving replaces it. */
	settings_invalid: z.boolean().optional(),
	/** Stored, but the service may still follow the settings before: it has not restarted. */
	not_applied: z.boolean().optional(),
	state: lendingStateSchema.optional(),
	/** The service's own one-line reason, only with `error`. */
	message: z.string().optional(),
	modems: z.array(lendingModemSchema).optional(),
	streams: z.array(lendingStreamSchema).optional(),
});
export type MoblinkLending = z.infer<typeof moblinkLendingSchema>;

export const moblinkLendingResultSchema = z.object({
	success: z.boolean(),
	error: z
		.enum([
			'unavailable',
			'password-required',
			'failed',
			/** Stored, but the service did not restart. */
			'restart-failed',
			/** Stored and read, but the service does not accept it; `message` says why. */
			'refused',
		])
		.optional(),
});
export type MoblinkLendingResult = z.infer<typeof moblinkLendingResultSchema>;
