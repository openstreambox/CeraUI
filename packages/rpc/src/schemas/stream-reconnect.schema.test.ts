/**
 * The reconnect status says what the window waits for, and the Start reply can
 * say the device took the Start and waits for video on the network input.
 */
import { describe, expect, test } from 'bun:test';

import { streamReconnectStatusSchema } from './status.schema';
import { streamingStartOutputSchemaExtended } from './streaming.schema';

describe('stream reconnect status', () => {
	test('a running window may name the network input it waits for', () => {
		const plain = { state: 'reconnecting', remaining_ms: 84_000, token: 'w1' };
		expect(streamReconnectStatusSchema.parse(plain)).toEqual(plain);
		expect(streamReconnectStatusSchema.parse({ ...plain, input: 'rtmp' })).toEqual({
			...plain,
			input: 'rtmp',
		});
		expect(streamReconnectStatusSchema.safeParse({ ...plain, input: 'hdmi' }).success).toBe(false);
	});

	test('an end for an empty input always names that input', () => {
		const ended = { state: 'expired', reason: 'no_input', token: 'w1' };
		expect(streamReconnectStatusSchema.safeParse(ended).success).toBe(false);
		expect(streamReconnectStatusSchema.parse({ ...ended, input: 'srt' })).toEqual({
			...ended,
			input: 'srt',
		});
	});

	test('the other ends need no input', () => {
		for (const reason of ['no_link', 'start_failed'])
			expect(
				streamReconnectStatusSchema.safeParse({ state: 'expired', reason, token: 'w1' }).success,
			).toBe(true);
	});

	test('resumes is a promise, so it is true or absent', () => {
		const ended = { state: 'expired', reason: 'no_input', input: 'rtmp', token: 'w1' };
		expect(streamReconnectStatusSchema.parse({ ...ended, resumes: true })).toEqual({
			...ended,
			resumes: true,
		});
		expect(streamReconnectStatusSchema.safeParse({ ...ended, resumes: false }).success).toBe(false);
	});
});

describe('streaming.start reply', () => {
	test('a Start that waits for video on the network input is taken, not failed', () => {
		const reply = {
			result: 'waiting_for_input',
			attemptId: 'att_1',
			input: 'rtmp',
			success: true,
			is_streaming: false,
		};
		expect(streamingStartOutputSchemaExtended.parse(reply)).toEqual(reply);
	});
});
