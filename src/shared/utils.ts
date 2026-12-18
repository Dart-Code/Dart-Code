import * as fs from "fs";
import * as path from "path";
import * as semver from "semver";
import { URI } from "vscode-uri";
import { executableNames, isWin } from "./constants";
import { LogCategory } from "./enums";
import { CustomScript, IAmDisposable, IAmDisposableAsync, Logger } from "./interfaces";
import { ExecutionInfo } from "./processes";

export type PromiseOr<T> = Promise<T> | T;

export function uniq<T>(array: T[]): T[] {
	return [...new Set(array)];
}

export function flatMap<T1, T2>(input: readonly T1[], f: (input: T1) => readonly T2[]): T2[] {
	return input.reduce((acc, x) => acc.concat(f(x)), [] as T2[]);
}


export function filenameSafe(input: string) {
	return input.replace(/[^a-z0-9]+/gi, "_").replace(/_{2,}/g, "_").replace(/_$/g, "").toLowerCase();
}

export function escapeRegExp(input: string): string {
	return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // $& means the whole matched string
}

export class PromiseCompleter<T> {
	public promise: Promise<T>;
	public resolve!: (value: T | PromiseLike<T>) => void;
	public reject!: (error: Error) => void;

	private _isComplete = false;
	public get isComplete() { return this._isComplete; }

	constructor() {
		this.promise = new Promise((res, rej) => {
			this.resolve = (x) => {
				this._isComplete = true;
				res(x);
			};
			this.reject = (x) => {
				this._isComplete = true;
				rej(x);
			};
		});
	}
}

export function findFileInAncestor(files: string[], startLocation: string) {
	let lastParent;
	let parent = startLocation;

	while (parent && parent.length > 1 && parent !== lastParent) {
		for (const file of files) {
			const child = path.join(parent, file);
			if (fs.existsSync(child))
				return child;
		}
		lastParent = parent;
		parent = path.dirname(parent);
	}

	return undefined;
}

function normalizeWindowsDriveLetter(filePath: string): string {
	return filePath.replace(/^\/?([A-Za-z]:)(?=$|[\\/])/, (_, drive: string) => drive.toUpperCase());
}

/**
 * Converts a `file:` URI to a local file path without a dependency on `vscode`,
 * allowing callers to specify Windows or POSIX path formatting.
 */
export function uriToFilePath(uri: string, returnWindowsPath: boolean = isWin): string {
	const parsed = URI.parse(uri);
	let filePath: string;
	if (parsed.scheme.toLowerCase() === "file") {
		// Preserve legacy 2-slash Windows drive URIs like `file://c:/foo` (parsed with authority `c:`)
		// even for drive roots (`file://c:/`, where `parsed.path` is `/`), while formatting real
		// authorities (e.g. `file://wsl.localhost/Ubuntu/...`) as UNC paths.
		if (returnWindowsPath && /^[A-Za-z]:$/.test(parsed.authority))
			filePath = `${parsed.authority}${parsed.path}`;
		else if (parsed.authority && parsed.path.length > 1)
			filePath = `//${parsed.authority}${parsed.path}`;
		else
			filePath = parsed.path;
	} else {
		filePath = uri;
	}

	if (returnWindowsPath)
		return normalizeWindowsDriveLetter(filePath).replace(/\//g, "\\");

	return filePath.startsWith("/") ? filePath : `/${filePath}`;
}

export function isDartSdkFromFlutter(dartSdkPath: string) {
	const possibleFlutterSdkPath = path.join(path.dirname(path.dirname(path.dirname(dartSdkPath))), "bin");
	return fs.existsSync(path.join(possibleFlutterSdkPath, executableNames.flutter));
}

export function versionIsAtLeast(inputVersion: string, requiredVersion: string): boolean {
	return semver.gte(inputVersion, requiredVersion);
}

export function pubVersionIsAtLeast(inputVersion: string, requiredVersion: string): boolean {
	// Standard semver gt/lt
	if (semver.gt(inputVersion, requiredVersion))
		return true;
	else if (semver.lt(inputVersion, requiredVersion))
		return false;

	// If the versions are equal, we need to handle build metadata like pub does.
	// https://github.com/dart-lang/pub_semver/

	// If only one of them has build metadata, it's newest.
	if (inputVersion.includes("+") && !requiredVersion.includes("+"))
		return true;
	if (!inputVersion.includes("+") && requiredVersion.includes("+"))
		return false;

	// Otherwise, since they're both otherwise equal and both have build
	// metadata we can treat the build metadata like pre-release by converting
	// it to pre-release (with -) or appending it to existing pre-release.
	inputVersion = inputVersion.replace("+", !inputVersion.includes("-") ? "-" : ".");
	requiredVersion = requiredVersion.replace("+", !requiredVersion.includes("-") ? "-" : ".");
	return versionIsAtLeast(inputVersion, requiredVersion);
}

export function usingCustomScript(binPath: string, binArgs: string[], customScript: CustomScript | undefined): ExecutionInfo {
	if (customScript?.script) {
		binPath = customScript.script;
		if (customScript.replacesArgs)
			binArgs = binArgs.slice(customScript.replacesArgs);
	}

	return { executable: binPath, args: binArgs };
}

export function errorMessage(error: unknown): string {
	if (!error)
		return "<empty error>";
	else if (error instanceof Error)
		return error.message;
	else if (typeof error === "object" && "message" in error && error.message)
		return error.message as string;
	else if (typeof error === "string")
		return error;
	else
		return `${String(error)}`; // eslint-disable-line @typescript-eslint/no-base-to-string
}

export function errorMessageWithStack(error: unknown): string {
	return errorMessage(error)
		+ (error instanceof Error && error.stack ? `\n${error.stack}` : "");
}

type BufferedLogMessage =
	{ type: "info", message: string, category?: LogCategory }
	| { type: "warn", message: unknown, category?: LogCategory }
	| { type: "error", message: unknown, category?: LogCategory };

export class BufferedLogger implements Logger {
	private buffer: BufferedLogMessage[] = [];

	public info(message: string, category?: LogCategory): void {
		this.buffer.push({ type: "info", message, category });
	}
	public warn(message: unknown, category?: LogCategory): void {
		this.buffer.push({ type: "warn", message, category });
	}
	public error(error: unknown, category?: LogCategory): void {
		this.buffer.push({ type: "error", message: error, category });
	}

	public flushTo(logger: Logger) {
		if (!this.buffer.length)
			return;

		logger.info("Flushing log messages...");
		for (const log of this.buffer) {
			switch (log.type) {
				case "info":
					logger.info(log.message, log.category);
					break;
				case "warn":
					logger.warn(log.message, log.category);
					break;
				case "error":
					logger.error(log.message, log.category);
					break;
			}
		}
		this.buffer.length = 0;
		logger.info("Done flushing log messages...");
	}
}

export type NullAsUndefined<T> = null extends T ? NonNullable<T> | undefined : T;

export function nullToUndefined<T>(value: T): NullAsUndefined<T> {
	return (value ?? undefined) as NullAsUndefined<T>;
}

export function notUndefined<T>(x: T | undefined): x is T {
	return x !== undefined;
}

function notNull<T>(x: T | null): x is T {
	return x !== null;
}

export function notNullOrUndefined<T>(x: T | null | undefined): x is T {
	return notUndefined(x) && notNull(x);
}

/**
 * Derives a human-readable test group name from a Dart filename by stripping a trailing `_test.dart`
 * or `.dart` suffix and replacing underscores with spaces.
 */
export function generateTestNameFromFileName(input: string) {
	return path.basename(input).replace(/(_test)?\.dart$/, "").replace(/_/g, " ");
}

export function escapeDartString(input: string) {
	return input.replace(/(['"\\])/g, "\\$1");
}

export function isWebDevice(deviceId: string | undefined): boolean {
	return !!deviceId?.startsWith("web") || deviceId === "chrome" || deviceId === "edge";
}

// Require an alphanumeric start so flags (leading "-") and internal prefixes (leading "_") are rejected,
// while supporting hyphenated routes/platforms and underscored extension IDs.
const validAlphanumericIdentifierRegex = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/**
 * Checks whether a value is a non-empty string starting with an ASCII alphanumeric character
 * and containing only ASCII letters, digits, underscores, or hyphens.
 */
export function isValidAlphanumericIdentifier(value: unknown): value is string {
	return typeof value === "string" && validAlphanumericIdentifierRegex.test(value);
}

/**
 * Calls dispose() on all of `disposables` which must all be synchronous disposables.
 */
export function disposeAll(disposables: IAmDisposable[], logger?: Logger): void {
	const toDispose = disposables.slice();
	disposables.length = 0;
	for (const d of toDispose) {
		try {
			d.dispose();
		} catch (e: unknown) {
			logger?.error({ message: String(e) });
			console.warn(e);
		}
	}
}

/**
 * Calls dispose() on all of `disposables`, which can include async disposables.
 *
 * Will `await` all calls to `dispose()` but time out with printing a warning if they do not complete
 * within 3s.
 */
export async function disposeAllAsync(disposables: IAmDisposableAsync[], logger?: Logger): Promise<void> {
	const toDispose = disposables.slice();
	disposables.length = 0;
	try {
		await withTimeout(
			Promise.allSettled(toDispose.map(async (d) => {
				try {
					await d.dispose();
				} catch (e: unknown) {
					logger?.error({ message: String(e) });
					console.warn(e);
				}
			})),
			"disposeAllAsync did not complete",
			3,
		);
	} catch (e) {
		console.warn(e);
	}
}

export async function withTimeout<T>(promise: Thenable<T>, message: string | (() => string), seconds = 360): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		// Set a timeout to reject the promise after the timeout period.
		const timeoutTimer = setTimeout(() => {
			const msg = typeof message === "string" ? message : message();
			reject(new Error(`${msg} within ${seconds}s`));
		}, seconds * 1000);

		// When the main promise completes (or rejects), cancel the timeout and return its result.
		promise.then(
			(result) => {
				clearTimeout(timeoutTimer);
				resolve(result);
			},
			(e: Error) => {
				clearTimeout(timeoutTimer);
				reject(e);
			},
		);
	});
}
