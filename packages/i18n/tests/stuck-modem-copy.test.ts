import { describe, expect, it } from "bun:test";

import { ALL_LOCALES, readCatalog } from "./helpers/catalog.js";

// A modem whose change could not be confirmed is kept out of the bond, and a
// stream starts on the other links. No text about such a modem may say that a
// stream cannot start, or that the modem stops one from starting.
const SAYS_STREAMS_START_WITHOUT_IT = [
	"network.block.failed",
	"network.block.absent",
	"network.block.goneConfirm",
	"network.block.gone",
	"network.routerCellular.subnet.confirmBody",
] as const;
const ALL_KEYS = [
	...SAYS_STREAMS_START_WITHOUT_IT,
	"network.block.settled",
] as const;

const WORDS: Record<
	(typeof ALL_LOCALES)[number],
	{ without: RegExp; noStart: RegExp }
> = {
	en: {
		without: /streams (still )?start without/i,
		noStart: /stream can't start|from starting|streams can start/i,
	},
	es: {
		without: /transmisiones (siguen )?(inician|iniciarán|iniciando) sin/i,
		noStart: /iniciar una transmisión|pueden iniciar/i,
	},
	de: {
		without: /starten Streams (weiterhin )?ohne|Streams starten ohne/,
		noStart: /kein(en)? Stream|können Streams/i,
	},
	fr: {
		without: /les flux (démarrent|démarreront) (toujours )?sans/i,
		noStart: /aucun flux|démarrage d'un flux|peuvent démarrer/i,
	},
	"pt-BR": {
		without: /transmissões (continuam )?(iniciam|iniciarão|iniciando) sem/i,
		noStart: /uma transmissão|podem iniciar/i,
	},
	ar: {
		without: /(يبدأ البث|البث يبدأ) من دون/,
		noStart: /بدء (ال)?بث/,
	},
	hi: {
		without: /स्ट्रीम (इस मॉडेम|इसके) (के )?बिना शुरू होती है/,
		noStart: /शुरू (नहीं )?हो सकती|शुरू होने से/,
	},
	ja: {
		without: /配信は.+なしで開始され/,
		noStart: /配信を開始でき|配信の開始/,
	},
	ko: {
		without: /스트림은 .+ 없이 시작/,
		noStart: /스트림을 시작할 수|스트림 시작을/,
	},
	zh: {
		without: /推流(会|仍会|也会)在没有.+的情况下开始/,
		noStart: /无法开始推流|也可以开始推流|阻止开始推流/,
	},
};

describe("copy about a modem whose change is not confirmed", () => {
	for (const locale of ALL_LOCALES) {
		it(`${locale}: streams start without the modem`, () => {
			const catalog = readCatalog(locale);
			const { without, noStart } = WORDS[locale];
			const text = (key: string) => String(catalog[key]);

			expect(
				SAYS_STREAMS_START_WITHOUT_IT.filter((key) => !without.test(text(key))),
			).toEqual([]);
			expect(ALL_KEYS.filter((key) => noStart.test(text(key)))).toEqual([]);
		});
	}
});
