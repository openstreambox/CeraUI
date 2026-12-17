import { describe, expect, test } from 'bun:test';
import {
	lendingPasswordProblem,
	moblinkLendingInputSchema,
	moblinkLendingSchema,
	normaliseLendingStream,
} from './moblink.schema';

describe('stream addresses', () => {
	test('every accepted spelling becomes the one the service gets', () => {
		for (const [typed, stored] of [
			['192.0.2.10', '192.0.2.10'],
			[' 192.0.2.10 ', '192.0.2.10'],
			['192.0.2.10:7777', '192.0.2.10'],
			['ws://192.0.2.10:7777', '192.0.2.10'],
			['WS://192.0.2.10:7800/', '192.0.2.10:7800'],
		] as const)
			expect(normaliseLendingStream(typed)).toBe(stored);
	});

	test('host names, other schemes and impossible numbers are refused', () => {
		for (const typed of [
			'',
			'phone.local',
			'256.0.2.10',
			'192.0.2',
			'192.0.2.10:0',
			'192.0.2.10:70000',
			'wss://192.0.2.10',
			'192.0.2.10 192.0.2.11',
			'192.0.2.10\nLEND=on',
		])
			expect(normaliseLendingStream(typed)).toBeNull();
	});

	test('addresses no other device can have are refused, as the service does', () => {
		for (const typed of [
			'0.0.0.0',
			'127.0.0.1',
			'127.9.9.9:7800',
			'224.0.0.1',
			'239.255.0.1',
			'255.255.255.255',
		])
			expect(normaliseLendingStream(typed)).toBeNull();
		for (const typed of ['10.0.0.1', '12.7.0.1', '22.4.0.1', '223.0.0.1'])
			expect(normaliseLendingStream(typed)).toBe(typed);
	});
});

test('a password is judged after trimming, and may not hold control characters', () => {
	expect(lendingPasswordProblem(' secret ')).toBeUndefined();
	for (const character of ['a', 'ß', '😀']) {
		expect(lendingPasswordProblem(character.repeat(128))).toBeUndefined();
		expect(lendingPasswordProblem(character.repeat(129))).toBe('long');
	}
	expect(lendingPasswordProblem('   ')).toBe('empty');
	expect(lendingPasswordProblem('one\ntwo')).toBe('characters');
	expect(lendingPasswordProblem('one\ttwo')).toBe('characters');
});

describe('lending input', () => {
	const base = { enabled: true, streams: 'auto', modems: 'all' } as const;

	test('normalises and removes repeated entries', () => {
		expect(
			moblinkLendingInputSchema.parse({
				enabled: true,
				password: ' secret ',
				streams: ['192.0.2.10', 'ws://192.0.2.10:7777', '192.0.2.11'],
				modems: ['3-1.1', '3-1.1'],
			}),
		).toEqual({
			enabled: true,
			password: 'secret',
			streams: ['192.0.2.10', '192.0.2.11'],
			modems: ['3-1.1'],
		});
	});

	test('an absent password is allowed, an unusable one is not', () => {
		expect(moblinkLendingInputSchema.parse(base)).toEqual({ ...base });
		for (const password of ['', 'a\nPASSWORD=b', 'a'.repeat(129)])
			expect(moblinkLendingInputSchema.safeParse({ ...base, password }).success).toBe(false);
	});

	test('a modem is named by its port, a phone by port and model', () => {
		for (const name of ['3-1.3', 'wwan0', '3-1.3@04e8:6863', '3-1.3@04E8:6863', 'a'.repeat(64)])
			expect(moblinkLendingInputSchema.parse({ ...base, modems: [name] }).modems).toEqual([name]);
		for (const name of ['', 'all', 'a'.repeat(65), 'a@b', '3-1.3@04e8', '../etc', '3-1.3 3-1.4'])
			expect(moblinkLendingInputSchema.safeParse({ ...base, modems: [name] }).success).toBe(false);
	});

	const streams = Array.from({ length: 9 }, (_, index) => `192.0.2.${index + 1}`);
	const modems = Array.from({ length: 33 }, (_, index) => `usb${index}`);

	test('the limits are for different entries', () => {
		const most = { streams: streams.slice(0, 8), modems: modems.slice(0, 32) };
		expect(
			moblinkLendingInputSchema.parse({
				...base,
				streams: [...most.streams, 'ws://192.0.2.1:7777'],
				modems: [...most.modems, 'usb0'],
			}),
		).toEqual({ ...base, ...most });
	});

	test('empty lists, too many entries and names that break the file are refused', () => {
		for (const change of [
			{ streams: [] },
			{ modems: [] },
			{ streams },
			{ modems },
			{ modems: ['usb0 usb1'] },
			{ modems: ['usb0\nLEND=on'] },
			{ modems: ['3-1.1', 'all'] },
		])
			expect(moblinkLendingInputSchema.safeParse({ ...base, ...change }).success).toBe(false);
	});
});

test('an answer has no room for a password', () => {
	const parsed = moblinkLendingSchema.parse({
		installed: true,
		password: 'never-shown',
		settings: {
			enabled: true,
			password: 'never-shown',
			password_set: true,
			streams: 'auto',
			modems: 'all',
		},
	});
	expect(JSON.stringify(parsed)).not.toContain('never-shown');
});
