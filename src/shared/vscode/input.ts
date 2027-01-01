import * as vs from "vscode";
import { PromiseOr } from "../utils";

export type UserInputOrSettings = { value: string } | "SETTINGS";

interface DoNotAskOption {
	doNotAskNextTimeOption?: {
		currentValue: boolean,
		inverted?: boolean,
		setValue: (newValue: boolean | undefined) => PromiseOr<void>,
	},
}

export type PickableSetting = vs.QuickPickItem & DoNotAskOption & ({
	settingKind: "STRING",
	currentValue: string | undefined,
	setValue(newValue: string | undefined): PromiseOr<void>,
} | {
	settingKind: "ENUM",
	currentValue: string | undefined,
	setValue(newValue: string | undefined): PromiseOr<void>,
	enumValues: string[],
} | {
	settingKind: "BOOL",
	currentValue: string | undefined,
	setValue(newValue: boolean | undefined): PromiseOr<void>,
} | {
	settingKind: "TOGGLE",
	currentValue: string,
	setValue(): PromiseOr<void>,
} | {
	settingKind: "MULTI_ENUM",
	currentValue: string[],
	setValue(newValue: string[]): PromiseOr<void>,
	enumValues: string[],
	/** When true, accepting with no values selected is treated as a cancel. */
	requireSelection?: boolean,
});

/** An item in a settings editor menu: either an editable setting or a separator. */
export type SettingsEditorItem = PickableSetting | (vs.QuickPickItem & { kind: vs.QuickPickItemKind.Separator });
