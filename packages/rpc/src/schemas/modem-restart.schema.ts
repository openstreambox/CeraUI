import { z } from 'zod';

import { connectionStatusSchema, modemMutationRefusalSchema } from './modems.schema';

/**
 * Restart modem: which models may be restarted from software, and how long the
 * link is expected to be gone.
 *
 * This table is the only allowlist. A model is listed only after a bench run
 * showed that ModemManager's reset brings it back with its SIM, carrier
 * configuration and connection profile intact, and that nothing got stuck:
 *
 *   DW5821e    slot module on a ROCK 5B+, `mmcli --reset` back connected after
 *              32.5 to 32.8 s (3 runs).
 *   RM520N-GL  on the USB-C data port, `mmcli --reset` back connected after
 *              51.5 to 53.6 s (3 runs).
 *
 * The FM350-GL is deliberately absent: ModemManager answers `Unsupported` to its
 * reset, and its recorded USB behaviour includes crash and reset loops. Anything
 * not listed keeps the "unplug it and plug it back in" advice.
 *
 * `expectedSeconds` is what the confirmation tells the operator: how long the
 * link is out of the bond. `boundSeconds` is how long the backend waits for the
 * modem to show up again and register before it reports
 * that it did not. That list follows ModemManager through the status poll, which
 * lagged the link by up to about 35 s on the bench, so the bound is the slowest
 * measured restart plus two poll periods, rounded up.
 */
export const MODEM_RESTART_MODELS = [
	{
		family: 'dw5821e',
		pattern: /^DW5821e(?: Snapdragon X20 LTE)?$/i,
		firmware: 'T77W968.F1.0.0.5.2.GC.013',
		usbId: '413c:81d7',
		usbMode: 'mbim',
		expectedSeconds: 35,
		boundSeconds: 120,
	},
	{
		family: 'rm520n-gl',
		pattern: /^RM520N-GL$/i,
		firmware: 'RM520NGLAAR03A03M4G',
		usbId: '2c7c:0801',
		usbMode: 'qmi',
		expectedSeconds: 55,
		boundSeconds: 150,
	},
] as const;

export type ModemRestartFamily = (typeof MODEM_RESTART_MODELS)[number]['family'];

export type ModemRestartQualification = {
	readonly family: ModemRestartFamily;
	readonly expectedSeconds: number;
	readonly boundSeconds: number;
};

/** The qualification for a ModemManager model string, or undefined when it has none. */
export function modemRestartQualification(
	model: string | undefined,
): ModemRestartQualification | undefined {
	if (!model) return undefined;
	const entry = MODEM_RESTART_MODELS.find((candidate) => candidate.pattern.test(model.trim()));
	return entry === undefined
		? undefined
		: {
				family: entry.family,
				expectedSeconds: entry.expectedSeconds,
				boundSeconds: entry.boundSeconds,
			};
}

/** A firmware must match the measured variant for the same model. */
export function modemRestartFirmwareMatches(
	family: ModemRestartFamily,
	firmware: string | undefined,
): boolean {
	return MODEM_RESTART_MODELS.some(
		(candidate) => candidate.family === family && candidate.firmware === firmware?.trim(),
	);
}

/** Seconds a modem must rest after a restart attempt before the next one. */
export const MODEM_RESTART_COOLDOWN_SECONDS = 180;

export const restartModemInputSchema = z
	.object({
		/** The ModemManager index ("2") or object path, as every modem procedure takes. */
		device: z.string().min(1),
		/**
		 * The `stable_key` of the modem the operator confirmed. The index alone can
		 * name a different modem by the time the request lands (a replug or another
		 * restart renumbers them), so a mismatch is refused as `stale_target`.
		 */
		stableKey: z.string().min(1),
		/** Opaque confirmation from the displayed row for this USB unit and lifetime. */
		confirmation: z.string().min(1).max(64),
		confirm: z.literal(true),
		/**
		 * The operator confirmed that this modem is the only connection carrying
		 * the running stream, and that the stream stops sending until it is back.
		 * Without it such a restart is refused with `only_link_live`.
		 */
		onlyLinkConfirmed: z.boolean().optional(),
	})
	.strict();
export type RestartModemInput = z.infer<typeof restartModemInputSchema>;

/**
 * Why a restart was not started.
 *
 *   unknown_modem        no modem answers to that selector.
 *   not_qualified        this model has no bench-qualified software restart.
 *   restart_in_progress  another modem is restarting; one at a time.
 *   cooldown             this modem restarted less than three minutes ago.
 *   only_link_live       a stream is running and no other connection carries it.
 *
 * Plus every shared modem-safety refusal (another change on this modem, journal
 * replay, a blocked identity, a stream being launched).
 */
export const restartModemRefusalSchema = z.enum([
	...modemMutationRefusalSchema.options,
	'unknown_modem',
	'stale_target',
	'unit_identity_unproven',
	'not_qualified',
	'restart_in_progress',
	'cooldown',
	'only_link_live',
	'stream_liveness_unknown',
]);
export type RestartModemRefusal = z.infer<typeof restartModemRefusalSchema>;

/**
 * What happened once a restart was started.
 *
 *   back_connected      the same unit is back in a new USB generation and already connected.
 *   back_registered     the same unit registered. Normal activation owns the bearer.
 *   back_not_connected  the unit is back but has not registered within the wait.
 *   not_back            the final read saw the unit was absent.
 *   unchanged           the last read still showed the original USB generation.
 *   unconfirmed         the last read could not establish the result.
 *   failed              ModemManager refused the reset; nothing happened to the modem.
 */
export const restartModemOutcomeSchema = z.enum([
	'back_connected',
	'back_registered',
	'back_not_connected',
	'not_back',
	'unchanged',
	'unconfirmed',
	'failed',
]);
export type RestartModemOutcome = z.infer<typeof restartModemOutcomeSchema>;

export const restartModemMethodSchema = z.enum(['mm-reset']);
export type RestartModemMethod = z.infer<typeof restartModemMethodSchema>;

export const restartModemOutputSchema = z.object({
	started: z.boolean(),
	refusal: restartModemRefusalSchema.optional(),
	/** `cooldown` only: seconds until this modem may restart again. */
	retryAfterSeconds: z.number().int().nonnegative().optional(),
	outcome: restartModemOutcomeSchema.optional(),
	method: restartModemMethodSchema.optional(),
	/** Seconds from the command until the outcome was decided. */
	elapsedSeconds: z.number().nonnegative().optional(),
	/** The ModemManager index the modem came back under. */
	device: z.string().optional(),
	/** The last observed ModemManager state for a returned unit. */
	connection: connectionStatusSchema.optional(),
});
export type RestartModemOutput = z.infer<typeof restartModemOutputSchema>;
