import * as vs from "vscode";

export type UserInputOrSettings = { value: string } | "SETTINGS";

interface DoNotAskOption {
	doNotAskNextTimeOption?: {
		currentValue: boolean,
		inverted?: boolean,
		setValue: (newValue: boolean | undefined) => Promise<void>,
	},
}

export type PickableSetting = vs.QuickPickItem & DoNotAskOption & ({
	settingKind: "STRING" | "ENUM",
	currentValue: string | undefined,
	setValue(newValue: string | undefined): Promise<void>,
	enumValues?: string[],
} | {
	settingKind: "BOOL",
	currentValue: string | undefined,
	setValue(newValue: boolean | undefined): Promise<void>,
	enumValues?: string[],
} | {
	settingKind: "MULTI_ENUM",
	currentValue: string[],
	setValue(newValue: string[]): Promise<void>,
	enumValues: string[],
	/** When true, accepting with no values selected is treated as a cancel. */
	requireSelection?: boolean,
});

/** An item in a settings editor menu: either an editable setting or a separator. */
export type SettingsEditorItem = PickableSetting | (vs.QuickPickItem & { kind: vs.QuickPickItemKind.Separator });
