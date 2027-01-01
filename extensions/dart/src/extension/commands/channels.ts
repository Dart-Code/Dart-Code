import * as vs from "vscode";
import { SpawnedProcess } from "../../../../../src/shared/interfaces";

const channels: Record<string, vs.OutputChannel> = {};

export function getOutputChannelNames(): string[] {
	return Object.keys(channels).sort();
}

export function getLogOutputChannel(name: string, insertDivider = false): vs.LogOutputChannel {
	return getOutputChannel(name, insertDivider, true) as vs.LogOutputChannel;
}

export function getOutputChannel(name: string, insertDivider = false, useLog = false): vs.OutputChannel {
	if (!channels[name]) {
		channels[name] = useLog
			? vs.window.createOutputChannel(name, { log: true })
			: vs.window.createOutputChannel(name);
	} else if (insertDivider) {
		const ch = channels[name];
		ch.appendLine("");
		ch.appendLine("--");
		ch.appendLine("");
	}

	return channels[name];
}

export function runProcessInOutputChannel(process: SpawnedProcess, channel: vs.OutputChannel) {
	process.stdout.on("data", (data: Buffer | string) => channel.append(data.toString()));
	process.stderr.on("data", (data: Buffer | string) => channel.append(data.toString()));
	process.on("close", (code) => channel.appendLine(`exit code ${code}`));
}

