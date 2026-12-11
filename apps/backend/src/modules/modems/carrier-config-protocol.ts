export interface CarrierConfig {
	readonly id: string;
	readonly name: string;
	readonly revision: string;
}

export const carrierName = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,95}$/;
export const pdcId = /^(?:[0-9a-f]{2}:){1,63}[0-9a-f]{2}$/i;

function completeList(options: CarrierConfig[], active: CarrierConfig[]) {
	const [current] = active;
	if (
		!current ||
		active.length !== 1 ||
		new Set(options.map(({ id }) => id)).size !== options.length
	)
		return undefined;
	return { options, active: current };
}

export function parseDellCarrierConfigs(raw: string) {
	const total = /^Total configurations:\s*(\d+)\s*$/m.exec(raw)?.[1];
	const blocks = raw.split(/^Configuration \d+:[ \t]*$/m).slice(1);
	if (Number(total) !== blocks.length || blocks.length > 128) return undefined;
	const options: CarrierConfig[] = [];
	const active: CarrierConfig[] = [];
	for (const block of blocks) {
		const field = (key: string) =>
			new RegExp(`^[ \\t]*${key}:[ \\t]*(.+)$`, "m").exec(block)?.[1]?.trim();
		const name = field("Description");
		const id = field("ID");
		const revision = field("Version");
		const status = field("Status");
		if (
			field("Type") !== "software" ||
			!name ||
			!carrierName.test(name) ||
			!id ||
			!pdcId.test(id) ||
			!revision ||
			!/^0x[\da-f]{1,8}$/i.test(revision) ||
			!["Active", "Inactive"].includes(status ?? "")
		)
			return undefined;
		const option = {
			id: id.toUpperCase(),
			name,
			revision: revision.slice(2).toUpperCase().padStart(8, "0"),
		};
		options.push(option);
		if (status === "Active") active.push(option);
	}
	return completeList(options, active);
}

export function parseRm520CarrierConfigs(raw: string) {
	const options: CarrierConfig[] = [];
	const active: CarrierConfig[] = [];
	const rows = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith("+QMBNCFG:"));
	if (rows.length > 128) return undefined;
	for (const row of rows) {
		const match =
			/^\+QMBNCFG: "List",\d+,([01]),([01]),"([^"]+)",0x([\da-f]{8}),\d+$/i.exec(
				row,
			);
		const name = match?.[3];
		const revision = match?.[4];
		if (!match || !name || !revision || !carrierName.test(name))
			return undefined;
		const option = { name, id: name, revision: revision.toUpperCase() };
		options.push(option);
		if (match[1] === "1" && match[2] === "1") active.push(option);
		else if (match[1] !== match[2]) return undefined;
	}
	return completeList(options, active);
}

export const RM520_AUTO_SEL = 'AT+QMBNCFG="AutoSel"';
export const RM520_LIST = 'AT+QMBNCFG="List"';
export const RM520_RESET = "AT+CFUN=1,1";

export function parseRm520AutoSel(raw: string): boolean | undefined {
	const matches = [
		...raw.matchAll(/^[ \t]*\+QMBNCFG: "AutoSel",([01])[ \t]*\r?$/gm),
	];
	return matches.length === 1 ? matches[0]?.[1] === "1" : undefined;
}

export function rm520SwitchCommands(
	config: CarrierConfig | undefined,
	autoSel: boolean,
): string[] {
	const commands: string[] = [];
	if (config) {
		if (!carrierName.test(config.name))
			throw new Error("Invalid carrier configuration name");
		commands.push(
			`${RM520_AUTO_SEL},0`,
			'AT+QMBNCFG="Deactivate"',
			`AT+QMBNCFG="Select","${config.name}"`,
		);
	}
	if (autoSel) commands.push(`${RM520_AUTO_SEL},1`);
	return [...commands, RM520_AUTO_SEL, RM520_RESET];
}

export async function executeRm520Switch(
	config: CarrierConfig | undefined,
	autoSel: boolean,
	exchange: (command: string) => Promise<string>,
): Promise<boolean> {
	for (const command of rm520SwitchCommands(config, autoSel)) {
		const reply = await exchange(command);
		if (command === RM520_AUTO_SEL && parseRm520AutoSel(reply) !== autoSel)
			return false;
	}
	return true;
}

export function qmiActivationRequested(result: {
	stdout?: string;
	stderr?: string;
	code?: number;
}): boolean {
	return /^(?:\[[^\r\n\]]+\] )?Successfully requested config activation\s*$/m.test(
		`${result.stdout ?? ""}\n${result.stderr ?? ""}`,
	);
}
