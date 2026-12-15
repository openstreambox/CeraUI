/*
  The roaming actuator is two files. `actuator-rules.ts` holds the rules
  (what a write may change, when a station is settled, what proves a commit)
  and talks to nothing. `nm-actuator.ts` is the one file that speaks to
  NetworkManager, the Wi-Fi client and the kernel, and only through the
  members, client properties and command listed here. The marker key is
  named exactly once across both. In the backend only the files that carry
  out a move name them, and those load the rules and the actuator's types
  (`wifi-roaming-observe-guards.test.ts`). Each guard is checked against the real file
  and against an injected change it must catch.
*/
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

const SRC = join(import.meta.dir, "..");
const DIR = join(SRC, "modules/network/wifi-roaming");
const FILE = join(DIR, "nm-actuator.ts");
const RULES = join(DIR, "actuator-rules.ts");
const TEXT = readFileSync(FILE, "utf8");
const RULES_TEXT = readFileSync(RULES, "utf8");

/** The bus and NetworkManager members it may call. */
const ALLOWED_MEMBERS = [
	"Get",
	"GetAll",
	"GetAppliedConnection",
	"GetConnectionUnixProcessID",
	"GetDevices",
	"GetNameOwner",
	"Reapply",
	"Reattach",
	"RequestScan",
];

/**
 * The one Wi-Fi client method, named once in the member table and called
 * once, exactly as written here. Any other client call or name still fails.
 */
const CLIENT_METHOD_ROW =
	'reattach: { iface: CLIENT_INTERFACE, member: "Reattach" },';
const CLIENT_METHOD_CALL =
	'call("reattach", s.client, s.clientInterface, "", [])';

/** The Wi-Fi client properties it may read, each with `Get`. */
const ALLOWED_CLIENT_PROPERTIES = [
	"CurrentNetwork",
	"Ifname",
	"Interfaces",
	"Networks",
	"Properties",
	"Scanning",
	"State",
];

/** The Wi-Fi client's names, each a constant used only by the reads. */
const CLIENT_NAMES = [
	"/fi/w1/wpa_supplicant1",
	"fi.w1.wpa_supplicant1",
	"fi.w1.wpa_supplicant1.Interface",
	"fi.w1.wpa_supplicant1.Network",
];

/** Members and words that would reach state it must not touch. */
const FORBIDDEN = [
	// NetworkManager calls that change or reveal more than the lock.
	"ActivateConnection",
	"AddAndActivateConnection",
	"AddAndActivateConnection2",
	"DeactivateConnection",
	"AddConnection",
	"AddConnection2",
	"Update",
	"Update2",
	"Delete",
	"Disconnect",
	"GetSecrets",
	"ClearSecrets",
	"Enable",
	"Sleep",
	"Reload",
	"CheckpointCreate",
	"Set",
	// Wi-Fi client methods.
	"wpa_cli",
	"Roam",
	"SelectNetwork",
	"AddNetwork",
	"RemoveNetwork",
	"Reassociate",
	"Reattach",
	"Scan",
	"BSSLock",
	// Commands.
	"nmcli",
	"ip",
	"child_process",
	"execFile",
	"spawn",
	"Bun.spawn",
	"Bun.$",
];

const ALLOWED_IMPORTS = [
	"node:fs/promises",
	"@ceralive/modem-control/transport",
	"../../../helpers/run.ts",
	"./actuator-rules.ts",
	// Types only.
	"./steer-candidates.ts",
];

function code(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

function literals(text: string): string[] {
	const out: string[] = [];
	for (const m of code(text).matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/gs))
		out.push(m[2] as string);
	return out;
}

const parse = (text: string) =>
	ts.createSourceFile("a.ts", text, ts.ScriptTarget.Latest, true);

function each(node: ts.Node, visit: (n: ts.Node) => void) {
	visit(node);
	ts.forEachChild(node, (c) => each(c, visit));
}

/** The string values of a named property across one object literal. */
function tableValues(text: string, table: string, key: string): string[] {
	const out: string[] = [];
	each(parse(text), (n) => {
		if (
			ts.isVariableDeclaration(n) &&
			ts.isIdentifier(n.name) &&
			n.name.text === table &&
			n.initializer
		)
			each(n.initializer, (m) => {
				if (
					ts.isPropertyAssignment(m) &&
					ts.isIdentifier(m.name) &&
					m.name.text === key &&
					ts.isStringLiteralLike(m.initializer)
				)
					out.push(m.initializer.text);
			});
	});
	return out.sort();
}

/** Every `member:` value anywhere in the file. */
function members(text: string): string[] {
	const out: string[] = [];
	each(parse(text), (n) => {
		if (
			ts.isPropertyAssignment(n) &&
			ts.isIdentifier(n.name) &&
			n.name.text === "member" &&
			ts.isStringLiteralLike(n.initializer)
		)
			out.push(n.initializer.text);
	});
	return out.sort();
}

function calls(text: string, callee: string): ts.CallExpression[] {
	const out: ts.CallExpression[] = [];
	each(parse(text), (n) => {
		if (ts.isCallExpression(n) && n.expression.getText() === callee)
			out.push(n);
	});
	return out;
}

/** The function declaration or arrow a node sits in, by name. */
function enclosing(n: ts.Node): string | null {
	for (let p: ts.Node | undefined = n.parent; p; p = p.parent)
		if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
	return null;
}

const isClient = (arg: ts.Expression | undefined) =>
	arg !== undefined && /^(s\.)?client$/.test(arg.getText());

/** Every rule as one list of findings; empty for a file that keeps them. */
function guardHits(text: string): string[] {
	const hits: string[] = [];
	const body = code(text);
	const lits = literals(text);
	if (JSON.stringify(members(text)) !== JSON.stringify(ALLOWED_MEMBERS))
		hits.push(`members: ${members(text).join(",")}`);
	const props = tableValues(text, "CLIENT_READS", "property");
	if (JSON.stringify(props) !== JSON.stringify(ALLOWED_CLIENT_PROPERTIES))
		hits.push(`client properties: ${props.join(",")}`);
	if (tableValues(text, "CLIENT_READS", "member").length > 0)
		hits.push("client method in the read table");
	for (const name of FORBIDDEN) {
		const esc = name.replace(/[.$]/g, (c) => `\\${c}`);
		const re = new RegExp(`(^|[^\\w.-])${esc}(?![\\w-])`);
		const named = lits.filter((lit) => re.test(lit));
		const tableOnly =
			name === "Reattach" &&
			named.length === 1 &&
			named[0] === "Reattach" &&
			text.split(CLIENT_METHOD_ROW).length === 2;
		if (!tableOnly)
			for (const lit of named) hits.push(`literal names ${name}: ${lit}`);
		if (/^[A-Za-z_][\w.]*\$?$/.test(name) && name.includes("."))
			if (re.test(body)) hits.push(`code names ${name}`);
	}
	for (const word of ["child_process", "spawn", "execFile"])
		if (new RegExp(`\\b${word}\\b`).test(body)) hits.push(`code names ${word}`);

	// The Wi-Fi client: its names only as the four constants, and every call
	// to it a property read through the table.
	const clientLits = lits.filter((l) => /fi[./]w1/.test(l)).sort();
	if (JSON.stringify(clientLits) !== JSON.stringify(CLIENT_NAMES))
		hits.push(`client names: ${clientLits.join(",")}`);
	const clientCalls = calls(text, "call").filter((c) =>
		isClient(c.arguments[1]),
	);
	for (const c of clientCalls)
		if (clientCalls.length !== 1 || c.getText() !== CLIENT_METHOD_CALL)
			hits.push(`call to the client: ${c.getText()}`);
	for (const f of ["get", "getAll", "sendReapply"])
		for (const c of calls(text, f))
			if (isClient(c.arguments[0]))
				hits.push(`${f} to the client: ${c.getText()}`);

	// One way out.
	const outs = [...body.matchAll(/\.callMethod\s*\(/g)].length;
	if (outs !== 1) hits.push(`callMethod sites: ${outs}`);

	// Two `Reapply` sites: the counter tick and `sendReapply`. Every
	// argument list comes from `reapplyArgs`, which refuses version id 0, an
	// empty connection and any flag but PRESERVE_EXTERNAL_IP.
	const reapplies = calls(text, "call").filter(
		(c) => c.arguments[0]?.getText() === '"reapply"',
	);
	if (reapplies.length !== 2) hits.push(`reapply sites: ${reapplies.length}`);
	const fromRules = new Set<string>();
	each(parse(text), (n) => {
		if (
			ts.isVariableDeclaration(n) &&
			ts.isIdentifier(n.name) &&
			n.initializer &&
			ts.isCallExpression(n.initializer) &&
			n.initializer.expression.getText() === "reapplyArgs"
		)
			fromRules.add(n.name.text);
	});
	const ruled = (arg: ts.Expression | undefined) =>
		arg !== undefined &&
		((ts.isCallExpression(arg) && arg.expression.getText() === "reapplyArgs") ||
			(ts.isIdentifier(arg) && fromRules.has(arg.text)));
	for (const c of reapplies) {
		const arg = c.arguments[4];
		const viaSender =
			enclosing(c) === "sendReapply" && arg?.getText() === "args";
		if (!ruled(arg) && !viaSender)
			hits.push(`reapply arguments not from reapplyArgs: ${c.getText()}`);
	}
	for (const c of calls(text, "sendReapply"))
		if (!ruled(c.arguments[1]))
			hits.push(`sendReapply arguments not from reapplyArgs: ${c.getText()}`);

	// The applied connection is read without secrets: flags 0.
	for (const c of calls(text, "call"))
		if (
			c.arguments[0]?.getText() === '"applied"' &&
			c.arguments[4]?.getText() !== "[0]"
		)
			hits.push(`GetAppliedConnection flags: ${c.arguments[4]?.getText()}`);

	// One command: `iw dev <radio> station dump`, the name checked.
	const runs = calls(text, "deps.run");
	if (runs.length !== 1) hits.push(`command sites: ${runs.length}`);
	for (const r of runs) {
		const [bin, args] = r.arguments;
		if (
			bin?.getText() !== '"iw"' ||
			args?.getText().replace(/\s+/g, " ") !==
				'["dev", argMatch(ID_RE, s.identity.ifname), "station", "dump"]'
		)
			hits.push(`command: ${r.getText()}`);
	}
	if (lits.filter((l) => l === "iw").length !== 1) hits.push("iw named twice");

	// The marker key lives in the rules, never here.
	if (lits.some((l) => l.startsWith("org.openstreambox.roaming")))
		hits.push("marker key in the actuator");
	for (const m of body.matchAll(/\b(?:from|import)\s*(["'`])([^"'`]+)\1/g))
		if (!ALLOWED_IMPORTS.includes(m[2] as string)) hits.push(`import ${m[2]}`);
	if (/\bimport\s+(?!type\b)[^;]*"\.\/steer-/.test(body))
		hits.push("steering code");
	if (/\bimport\s*\(|\brequire\s*\(/.test(body)) hits.push("dynamic load");
	return hits;
}

/** The rules file: type-only imports, no bus, no command, one marker key. */
function rulesHits(text: string): string[] {
	const hits: string[] = [];
	const body = code(text);
	each(parse(text), (n) => {
		if (ts.isImportDeclaration(n)) {
			const spec = (n.moduleSpecifier as ts.StringLiteral).text;
			if (!n.importClause?.isTypeOnly) hits.push(`value import ${spec}`);
			if (spec !== "@ceralive/modem-control/transport")
				hits.push(`import ${spec}`);
		}
		if (ts.isExportDeclaration(n) && n.moduleSpecifier) hits.push("re-export");
	});
	if (/\bimport\s*\(|\brequire\s*\(/.test(body)) hits.push("dynamic load");
	for (const word of [
		"callMethod",
		"transport.",
		"spawn",
		"execFile",
		"nmcli",
		"fi.w1",
		"readFile",
		"writeFile",
		"Bun.",
		"process.",
		"fetch(",
	])
		if (body.includes(word)) hits.push(`names ${word}`);
	const marker = literals(text).filter(
		(l) => l === "org.openstreambox.roaming",
	).length;
	if (marker !== 1) hits.push(`marker key literals: ${marker}`);
	return hits;
}

describe("the roaming actuator's reach", () => {
	test("the real files keep every rule", () => {
		expect(guardHits(TEXT)).toEqual([]);
		expect(rulesHits(RULES_TEXT)).toEqual([]);
		expect(members(TEXT)).toEqual(ALLOWED_MEMBERS);
	});

	const inject = (where: string, what: string, text = TEXT) => {
		expect(text).toContain(where);
		return text.replace(where, `${where}\n${what}`);
	};
	const TABLE_END = '	scan: { iface: NM_WIRELESS, member: "RequestScan" },';
	const READS_END =
		'	network: { iface: CLIENT_NETWORK, property: "Properties" },';
	const FACTORY =
		"export function createNmActuator(deps: ActuatorDeps): NmActuator {";

	test("catches steering code in the actuator", () => {
		expect(
			guardHits(
				TEXT.replace(
					"import type { ApSecurity, OwnScan } from",
					"import { currentSighting } from",
				),
			),
		).toContain("steering code");
	});

	test("catches an injected ActivateConnection", () => {
		expect(
			guardHits(
				inject(
					TABLE_END,
					'	activate: { iface: NM_SERVICE, member: "ActivateConnection" },',
				),
			),
		).toContainEqual(expect.stringContaining("ActivateConnection"));
	});

	test("catches an injected GetSecrets", () => {
		expect(
			guardHits(
				inject(
					TABLE_END,
					'	secrets: { iface: NM_DEVICE, member: "GetSecrets" },',
				),
			),
		).toContainEqual(expect.stringContaining("GetSecrets"));
	});

	test("catches an injected nmcli c up and a second way out", () => {
		const hits = guardHits(
			inject(
				FACTORY,
				'	void Bun.spawn(["nmcli", "c", "up", "uuid"]);\n	void deps.transport.callMethod({ destination: "x", path: "/", interface: "x", member: "x" });',
			),
		);
		expect(hits).toContainEqual(expect.stringContaining("nmcli"));
		expect(hits).toContainEqual(expect.stringContaining("Bun.spawn"));
		expect(hits).toContain("callMethod sites: 2");
	});

	test("catches secrets in the applied read", () => {
		const changed = TEXT.replace(
			'call("applied", at, device, "u", [0])',
			'call("applied", at, device, "u", [1])',
		);
		expect(changed).not.toBe(TEXT);
		expect(guardHits(changed)).toContain("GetAppliedConnection flags: [1]");
	});

	test("catches a Wi-Fi client method, in either table", () => {
		const roam = guardHits(
			inject(TABLE_END, '	roam: { iface: CLIENT_INTERFACE, member: "Roam" },'),
		);
		expect(roam).toContainEqual(expect.stringContaining("Roam"));
		const inReads = guardHits(
			inject(
				READS_END,
				'	select: { iface: CLIENT_INTERFACE, member: "SelectNetwork" },',
			),
		);
		expect(inReads).toContain("client method in the read table");
		const prop = guardHits(
			inject(
				READS_END,
				'	bss: { iface: CLIENT_INTERFACE, property: "CurrentBSS" },',
			),
		);
		expect(prop).toContainEqual(expect.stringContaining("client properties"));
	});

	test("catches a write or a raw call sent to the Wi-Fi client", () => {
		const set = guardHits(
			inject(
				"	async function client(s: Station): Promise<Result<ClientView>> {",
				'		await call("get", s.client, s.network, "ss", ["x", "bssid"]);\n		await sendReapply({ ...s, nm: { ...s.nm, name: s.client } }, []);',
			),
		);
		expect(set).toContainEqual(expect.stringContaining("call to the client"));
		expect(set).toContainEqual(
			expect.stringContaining("sendReapply arguments not from reapplyArgs"),
		);
		const named = guardHits(
			inject(FACTORY, '	const wpa = "fi.w1.wpa_supplicant1.BSS";'),
		);
		expect(named).toContainEqual(expect.stringContaining("client names"));
	});

	test("catches a third reapply site and a hand-built argument list", () => {
		const hits = guardHits(
			inject(
				"	async function held(): Promise<ReadonlySet<bigint>> {",
				'		await call("reapply", "x", "/", "a{sa{sv}}tu", [[], 0n, 3]);',
			),
		);
		expect(hits).toContain("reapply sites: 3");
		expect(hits).toContainEqual(
			expect.stringContaining("reapply arguments not from reapplyArgs"),
		);
	});

	test("catches a second command and a changed station read", () => {
		const second = guardHits(
			inject(
				FACTORY,
				'	void deps.run("iw", ["dev", "wlan0", "connect", "venue"]);',
			),
		);
		expect(second).toContain("command sites: 2");
		const changed = TEXT.replace(
			'"station",\n\t\t\t\t\t"dump"',
			'"set", "power_save"',
		);
		const changedAlt = TEXT.replace('"station", "dump"', '"set", "power_save"');
		const text = changed !== TEXT ? changed : changedAlt;
		expect(text).not.toBe(TEXT);
		expect(guardHits(text)).toContainEqual(expect.stringContaining("command:"));
	});

	test("catches the marker key outside the rules, and a second one in them", () => {
		expect(
			guardHits(inject(FACTORY, '	const k = "org.openstreambox.roaming";')),
		).toContain("marker key in the actuator");
		expect(
			rulesHits(
				`${RULES_TEXT}\nexport const again = "org.openstreambox.roaming";\n`,
			),
		).toContain("marker key literals: 2");
	});

	test("the rules talk to nothing: type-only imports, no bus, no command", () => {
		expect(
			rulesHits(
				RULES_TEXT.replace(
					"import type { DbusValue",
					'import { variant } from "@ceralive/modem-control/transport";\nimport type { DbusValue',
				),
			),
		).toContain("value import @ceralive/modem-control/transport");
		expect(
			rulesHits(`${RULES_TEXT}\nimport type { X } from "./nm-actuator.ts";\n`),
		).toContain("import ./nm-actuator.ts");
		expect(
			rulesHits(`${RULES_TEXT}\nconst r = Bun.spawn(["nmcli"]);\n`),
		).toEqual(
			expect.arrayContaining(["names spawn", "names nmcli", "names Bun."]),
		);
	});

	test("only the files that carry out a move, the tests and the guards name either file", () => {
		const hits: string[] = [];
		const scan = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) scan(path);
				else if (
					/\.(ts|js|mjs|cjs)$/.test(name) &&
					path !== FILE &&
					path !== RULES
				) {
					const text = readFileSync(path, "utf8");
					if (
						text.includes("nm-actuator") ||
						text.includes("actuator-rules") ||
						text.includes("nm-bssid-lock")
					)
						hits.push(relative(SRC, path));
				}
			}
		};
		scan(SRC);
		expect(hits.sort()).toEqual([
			"modules/network/wifi-roaming/actuator-rules.test.ts",
			"modules/network/wifi-roaming/nm-actuator.test.ts",
			"modules/network/wifi-roaming/steer-coordinator.ts",
			"modules/network/wifi-roaming/steer-gate.test.ts",
			"modules/network/wifi-roaming/steer-gate.ts",
			"modules/network/wifi-roaming/steer-operation.test.ts",
			"modules/network/wifi-roaming/steer-operation.ts",
			"modules/network/wifi-roaming/steer-probe.test.ts",
			"modules/network/wifi-roaming/steer-probe.ts",
			"modules/network/wifi-roaming/steer-restart.test.ts",
			"modules/network/wifi-roaming/steer-restart.ts",
			"modules/network/wifi-roaming/steer-retire.ts",
			"modules/network/wifi-roaming/steer-runner.test.ts",
			"modules/network/wifi-roaming/steer-runner.ts",
			"modules/network/wifi-roaming/steer-wiring.ts",
			"tests/helpers/steer-box.ts",
			// Names both files in its bus-transport allowlist; loads neither.
			"tests/helpers/steer-rig.ts",
			"tests/modem-control-projections.test.ts",
			"tests/wifi-roaming-actuator-guards.test.ts",
			"tests/wifi-roaming-observe-guards.test.ts",
		]);
	});
});
