import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { platformEol } from "./constants";
import { LogCategory, LogSeverity } from "./enums";
import { IAmDisposable, IAmDisposableAsync, LogMessage, Logger, SpawnedProcess } from "./interfaces";
import { errorMessageWithStack } from "./utils";
import { createFolderForFile } from "./utils/fs";

class LogEmitter extends EventEmitter {
	public fire(msg: LogMessage): void {
		this.emit("log", msg);
	}
	public onLog(listener: (message: LogMessage) => void): IAmDisposable {
		this.on("log", listener);
		return {
			dispose: () => { this.removeListener("log", listener); },
		};
	}
}

export class EmittingLogger implements Logger, IAmDisposable {
	private readonly onLogEmitter = new LogEmitter();
	public readonly onLog = (listener: (message: LogMessage) => void) => this.onLogEmitter.onLog(listener);

	/**
	 * Subscribes to log messages matching `category`.
	 */
	public readonly onCategoryLog = (category: LogCategory, listener: (message: LogMessage) => void): IAmDisposable =>
		this.onLog((message) => {
			if (message.category === category)
				listener(message);
		});

	private log(message: string, severity: LogSeverity, category = LogCategory.General): void {
		this.onLogEmitter.fire(new LogMessageImpl(message, severity, category));
	}

	public info(message: string, category?: LogCategory): void {
		this.log(message, LogSeverity.Info, category);
	}
	public warn(errorOrMessage: unknown, category?: LogCategory): void {
		this.log(errorMessageWithStack(errorOrMessage), LogSeverity.Warn, category);
	}
	public error(errorOrMessage: unknown, category?: LogCategory): void {
		this.log(errorMessageWithStack(errorOrMessage), LogSeverity.Error, category);
	}

	public dispose(): void {
		this.onLogEmitter.removeAllListeners();
	}
}

class LogMessageImpl implements LogMessage {
	public readonly timestamp = Date.now();

	constructor(
		readonly message: string,
		readonly severity: LogSeverity,
		readonly category: LogCategory,
	) { }

	public toLine(maxLength: number): string {
		return formatLogLine(
			truncateLogMessage(this.message, maxLength),
			this.severity,
			this.category,
			this.timestamp,
		);
	}
}

function truncateLogMessage(message: string, maxLength: number): string {
	return (
		maxLength && message && message.length > maxLength
			? message.substring(0, maxLength) + "…"
			: (message || "<empty message>")
	).trimRight();
}

function formatLogLine(logMessage: string, severity: LogSeverity, category: LogCategory, timestamp: number): string {
	const time = `[${(new Date(timestamp)).toLocaleTimeString()}]`;
	const prefix = `[${LogCategory[category]}] [${LogSeverity[severity]}]`;
	return `${time} ${prefix} ${logMessage}`;
}

export class CategoryLogger implements Logger {
	constructor(private base: Logger, private defaultCategory: LogCategory) { }

	public info(message: string, category: LogCategory = this.defaultCategory): void {
		this.base.info(message, category);
	}
	public warn(errorOrMessage: unknown, category: LogCategory = this.defaultCategory): void {
		this.base.warn(errorOrMessage, category);
	}
	public error(errorOrMessage: unknown, category: LogCategory = this.defaultCategory): void {
		this.base.error(errorOrMessage, category);
	}
}

class NullLogger implements Logger {
	public info(): void { }
	public warn(): void { }
	public error(): void { }
}

export const nullLogger = new NullLogger();

export function logProcess(logger: Logger, category: LogCategory, process: SpawnedProcess): void {
	const prefix = `(PROC ${process.pid})`;
	logger.info(`${prefix} Logging data for process...`, category);
	process.stdout.on("data", (data) => logger.info(`${prefix} ${data}`, category));
	process.stderr.on("data", (data) => logger.info(`${prefix} ${data}`, category));
	process.on("close", (code, signal) => logger.info(`${prefix} closed (${code}, ${signal})`, category));
	process.on("error", (e) => logger.info(`${prefix} errored (${e})`, category));
	process.on("exit", (code, signal) => logger.info(`${prefix} exited (${code}, ${signal})`, category));
}

export function logToConsole(logger: EmittingLogger): IAmDisposable {
	return logger.onLog((m) => {
		if (m.severity === LogSeverity.Error)
			console.error(m.toLine(1000));
		else if (m.severity === LogSeverity.Warn)
			console.warn(m.toLine(1000));
	});
}

export function captureLogs(logger: EmittingLogger, file: string, header: string, maxLogLineLength: number, logCategories: LogCategory[], excludeLogCategories = false): IAmDisposableAsync {
	if (!file || !path.isAbsolute(file))
		throw new Error("Path passed to logTo must be an absolute path");
	const time = (detailed = false) => detailed ? `[${(new Date()).toTimeString()}] ` : `[${(new Date()).toLocaleTimeString()}] `;
	createFolderForFile(file);
	let logStream: fs.WriteStream | undefined = fs.createWriteStream(file);
	logStream.on("error", (e) => {
		logStream = undefined;
		logger.warn(`Failed to write to log file ${file}: ${e}`);
	});
	if (header)
		logStream.write(header);

	const categoryNames = logCategories.map((c) => LogCategory[c]);
	logStream.write(`${excludeLogCategories ? "Not " : ""}Logging Categories:${platformEol}    ${categoryNames.join(", ")}${platformEol}${platformEol}`);

	logStream.write(`${(new Date()).toDateString()} ${time(true)}Log file started${platformEol}`);
	let fileLogger: IAmDisposableAsync | undefined = logger.onLog((e) => {
		if (!logStream)
			return;

		// We should log this event if:
		// - We don't have a category filter; or
		// - The category filter includes this category; or
		// - The log is WARN/ERROR (they get logged everywhere).
		const shouldLog = (excludeLogCategories
			? !logCategories.includes(e.category)
			: logCategories.includes(e.category))
			|| e.severity === LogSeverity.Warn
			|| e.severity === LogSeverity.Error;
		if (!shouldLog)
			return;

		logStream.write(`${e.toLine(maxLogLineLength)}${os.EOL}`);
	});
	return {
		async dispose(): Promise<void> {
			if (fileLogger) {
				await fileLogger.dispose();
				fileLogger = undefined;
			}
			return new Promise((resolve) => {
				if (logStream) {
					logStream.write(`${(new Date()).toDateString()} ${time(true)}Log file ended${os.EOL}`);
					logStream.once("finish", resolve);
					logStream.once("error", () => resolve());
					logStream.end();
					logStream = undefined;
				} else {
					resolve();
				}
			});
		},
	};
}

interface RingLogEntry {
	readonly category: LogCategory;
	readonly message: string;
	readonly severity: LogSeverity;
	readonly timestamp: number;
}

function formatRingLogEntry(entry: RingLogEntry): string {
	return formatLogLine(entry.message, entry.severity, entry.category, entry.timestamp);
}

export class RingLog {
	private readonly lines: Array<string | RingLogEntry>;
	private pointer = 0;

	public get rawLines(): readonly string[] {
		return this.lines.map((line) => typeof line === "string" ? line : formatRingLogEntry(line));
	}

	constructor(public readonly size: number) {
		this.lines = new Array<string | RingLogEntry>(this.size);
	}

	public log(message: string | LogMessage, maxLength = 0): void {
		this.lines[this.pointer] = typeof message === "string"
			? message
			: {
				category: message.category,
				message: truncateLogMessage(message.message, maxLength),
				severity: message.severity,
				timestamp: message.timestamp ?? Date.now(),
			};
		this.pointer = (this.pointer + 1) % this.size;
	}

	public toString(): string {
		return this.lines
			.slice(this.pointer, this.size)
			.concat(this.lines.slice(0, this.pointer))
			.filter((l): l is string | RingLogEntry => !!l)
			.map((l) => typeof l === "string" ? l : formatRingLogEntry(l))
			.join("\n");
	}
}
