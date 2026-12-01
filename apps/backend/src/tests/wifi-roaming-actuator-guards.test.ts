/*
  The roaming actuator is two files. `nm-actuator.ts` holds the request rules
  and settlement and talks to nothing. `nm-bssid-lock-r7.ts` is the one file
  that speaks to the daemon for a lock, and only through the members listed
  here. It never talks to the Wi-Fi client and names its marker key exactly
  once. Nothing in the backend loads either file until the `steer` level
  does. Each guard is checked against the real file and against an injected
  change it must catch.
*/
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

const SRC = join(import.meta.dir, "..");
const DIR = join(SRC, "modules/network/wifi-roaming");
const FILE = join(DIR, "nm-bssid-lock-r7.ts");
const ADAPTER = join(DIR, "nm-actuator.ts");
const TEXT = readFileSync(FILE, "utf8");

/** The members it may call. */
const ALLOWED_MEMBERS = [
	"Get",
	"GetAll",
	"GetAppliedConnection",
	"GetConnectionUnixProcessID",
	"GetDevices",
	"GetNameOwner",
	"Reapply",
	"RequestScan",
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
	// The Wi-Fi client.
	"fi.w1",
	"wpa_supplicant",
	"wpa_cli",
	"Roam",
	"SelectNetwork",
	"AddNetwork",
	"Reassociate",
	"Scan",
	"BSSLock",
	// Commands.
	"nmcli",
	"iw",
	"child_process",
	"execFile",
	"spawn",
	"Bun.spawn",
	"Bun.$",
];

const ALLOWED_IMPORTS = [
	"@ceralive/modem-control/transport",
	"node:fs",
	"./nm-actuator.ts",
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

/** The `member:` values of the members table, read from the syntax tree. */
function members(text: string): string[] {
	const src = ts.createSourceFile("a.ts", text, ts.ScriptTarget.Latest, true);
	const out: string[] = [];
	const visit = (n: ts.Node) => {
		if (
			ts.isPropertyAssignment(n) &&
			ts.isIdentifier(n.name) &&
			n.name.text === "member" &&
			ts.isStringLiteralLike(n.initializer)
		)
			out.push(n.initializer.text);
		ts.forEachChild(n, visit);
	};
	visit(src);
	return out.sort();
}

/** Every rule as one list of findings; empty for a file that keeps them. */
function guardHits(text: string): string[] {
	const hits: string[] = [];
	const body = code(text);
	const lits = literals(text);
	if (JSON.stringify(members(text)) !== JSON.stringify(ALLOWED_MEMBERS))
		hits.push(`members: ${members(text).join(",")}`);
	for (const name of FORBIDDEN) {
		const esc = name.replace(/[.$]/g, (c) => `\\${c}`);
		const re = new RegExp(`(^|[^\\w.-])${esc}(?![\\w-])`);
		for (const lit of lits)
			if (re.test(lit)) hits.push(`literal names ${name}: ${lit}`);
		if (/^[A-Za-z_][\w.]*\$?$/.test(name) && name.includes("."))
			if (re.test(body)) hits.push(`code names ${name}`);
	}
	for (const word of ["child_process", "spawn", "execFile"])
		if (new RegExp(`\\b${word}\\b`).test(body)) hits.push(`code names ${word}`);
	// One way out: `callMethod` at exactly one site.
	const outs = [...body.matchAll(/\.callMethod\s*\(/g)].length;
	if (outs !== 1) hits.push(`callMethod sites: ${outs}`);
	// One `Reapply` site.
	const reapplies = [...body.matchAll(/\bcall\(\s*"reapply"/g)].length;
	if (reapplies !== 1) hits.push(`reapply sites: ${reapplies}`);
	// The applied connection is read without secrets: flags 0.
	if (!/\bcall\(\s*"applied",[^)]*"u",\s*\[0\]\s*\)/.test(body))
		hits.push("GetAppliedConnection flags not 0");
	// The marker key exactly once.
	const marker = lits.filter((l) => l === "org.openstreambox.roaming").length;
	if (marker !== 1) hits.push(`marker key literals: ${marker}`);
	for (const m of body.matchAll(/\b(?:from|import)\s*(["'`])([^"'`]+)\1/g))
		if (!ALLOWED_IMPORTS.includes(m[2] as string)) hits.push(`import ${m[2]}`);
	if (/\bimport\s*\(|\brequire\s*\(/.test(body)) hits.push("dynamic load");
	return hits;
}

describe("the roaming actuator's reach", () => {
	test("the real file keeps every rule", () => {
		expect(guardHits(TEXT)).toEqual([]);
		expect(members(TEXT)).toEqual(ALLOWED_MEMBERS);
	});

	const inject = (where: string, what: string) => {
		expect(TEXT).toContain(where);
		return TEXT.replace(where, `${where}\n${what}`);
	};
	const TABLE_END = '	scan: { iface: NM_WIRELESS, member: "RequestScan" },';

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
				"export function createR7Backend(deps: R7BackendDeps): R7Backend {",
				'	void Bun.spawn(["nmcli", "c", "up", "uuid"]);\n	void deps.transport.callMethod({ destination: "x", path: "/", interface: "x", member: "x" });',
			),
		);
		expect(hits).toContainEqual(expect.stringContaining("nmcli"));
		expect(hits).toContainEqual(expect.stringContaining("Bun.spawn"));
		expect(hits).toContainEqual("callMethod sites: 2");
	});

	test("catches secrets in the applied read", () => {
		expect(
			guardHits(
				TEXT.replace(
					'call("applied", at, path, "u", [0])',
					'call("applied", at, path, "u", [1])',
				),
			),
		).toContain("GetAppliedConnection flags not 0");
	});

	test("catches an injected supplicant Roam", () => {
		const hits = guardHits(
			inject(
				TABLE_END,
				'	roam: { iface: "fi.w1.wpa_supplicant1.Interface", member: "Roam" },',
			),
		);
		expect(hits).toContainEqual(expect.stringContaining("fi.w1"));
		expect(hits).toContainEqual(expect.stringContaining("Roam"));
	});

	test("catches a second marker key", () => {
		expect(
			guardHits(`${TEXT}\nconst again = "org.openstreambox.roaming";\n`),
		).toContain("marker key literals: 2");
	});

	test("the actuator's rules talk to nothing: no import, no bus, no command", () => {
		const body = code(readFileSync(ADAPTER, "utf8"));
		expect(/\b(?:from|import|require)\s*\(?\s*["'`]/.test(body)).toBe(false);
		for (const word of [
			"callMethod",
			"transport",
			"spawn",
			"nmcli",
			"fi.w1",
			"readFileSync",
		])
			expect(body).not.toContain(word);
	});

	test("nothing in the backend loads either file but the backend module and the tests", () => {
		const hits: string[] = [];
		const scan = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) scan(path);
				else if (/\.(ts|js|mjs|cjs)$/.test(name) && path !== ADAPTER) {
					const text = readFileSync(path, "utf8");
					if (text.includes("nm-actuator") || text.includes("nm-bssid-lock"))
						hits.push(relative(SRC, path));
				}
			}
		};
		scan(SRC);
		expect(hits.sort()).toEqual([
			"modules/network/wifi-roaming/nm-actuator.test.ts",
			"modules/network/wifi-roaming/nm-bssid-lock-r7.test.ts",
			"modules/network/wifi-roaming/nm-bssid-lock-r7.ts",
			"tests/wifi-roaming-actuator-guards.test.ts",
			"tests/wifi-roaming-observe-guards.test.ts",
		]);
	});
});
