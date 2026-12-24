import { describe, expect, it } from 'bun:test';

import { languageChunk, notificationKeys, renderCatalogMessage } from './notification-bundle';

describe('backend notification key extraction', () => {
	it('includes keys held in tables and constants when emitters select them dynamically', () => {
		// Given source containing several ways to spell literal notification keys
		const source = `
			const notices = { installed: { key: "notifications.updateInstalled" } };
			const recovered = 'notifications.updateSlotSyncRecovered';
			const available = \`notifications.updatesAvailableMessage\`;
			const busy = "network.os.deviceBusy";
			const receiver = "live.startFailure.class.receiver_unreachable";
			const other = "live.startFailure.class.engine_internal";
			// "notifications.commentOnly"
			import { notificationSend } from "./notifications";
			notificationSend(notices[kind].key);
		`;
		// When deriving the production guard's requirements
		const keys = notificationKeys(source);
		// Then dynamic selection does not hide any complete literal key
		expect(keys).toEqual([
			'live.startFailure.class.receiver_unreachable',
			'network.os.deviceBusy',
			'notifications.updateInstalled',
			'notifications.updateSlotSyncRecovered',
			'notifications.updatesAvailableMessage',
		]);
	});

	// biome-ignore lint/suspicious/noTemplateCurlyInString: parser fixture must contain an unevaluated template expression.
	it.each(['const key = `notifications.${kind}`;', 'const key = "notifications." + kind;'])(
		'refuses an unenumerable key family when source uses %s',
		(source) => {
			// Given a family that would silently bypass literal extraction
			// When extracting its requirements, then require explicit key literals
			expect(() => notificationKeys(source)).toThrow('complete literals');
		},
	);
});

describe('notification catalog interpolation', () => {
	it('distinguishes parameter values when a translated pattern repeats a placeholder', () => {
		// Given a catalog pattern, independently of the compiled output
		const pattern = '{name}: {version}, {name}';
		// When deriving deterministic inputs and the expected rendered text
		const rendered = renderCatalogMessage(pattern);
		// Then interpolation checks both static text and parameter selection
		expect(rendered).toEqual({
			inputs: { name: '__name__', version: '__version__' },
			expected: '__name__: __version__, __name__',
		});
	});
});

describe('built language file discovery', () => {
	it('allows hash punctuation and ignores sourcemaps', () => {
		expect(languageChunk(['language-de-XfJ-xhR_.js', 'language-de-XfJ-xhR_.js.map'], 'de')).toBe(
			'language-de-XfJ-xhR_.js',
		);
	});

	it('does not take a regional language for its shorter namesake', () => {
		const files = ['language-pt-BR-C7D7YRdk.js'];
		expect(languageChunk(files, 'pt-BR')).toBe('language-pt-BR-C7D7YRdk.js');
		expect(() => languageChunk(files, 'pt')).toThrow('Expected one built pt language file, got 0');
	});

	it('refuses two files of one language', () => {
		expect(() =>
			languageChunk(['language-de-12345678.js', 'language-de-abcdefgh.js'], 'de'),
		).toThrow('Expected one built de language file, got 2');
	});
});
