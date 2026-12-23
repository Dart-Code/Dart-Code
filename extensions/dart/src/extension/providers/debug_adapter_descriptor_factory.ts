import * as path from "path";
import { DebugAdapterDescriptor, DebugAdapterDescriptorFactory, DebugAdapterExecutable, DebugAdapterExecutableOptions, DebugSession } from "vscode";
import { dartVMPath, debugAdapterPath, executableNames, flutterPath } from "../../../../../src/shared/constants";
import { DebuggerType } from "../../../../../src/shared/enums";
import { DartSdks, Logger } from "../../../../../src/shared/interfaces";
import { getDebugAdapterName } from "../../../../../src/shared/utils/debug";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import { Analytics } from "../analytics";
import { config } from "../config";
import { getToolEnv } from "../utils/processes";

export class DartDebugAdapterDescriptorFactory implements DebugAdapterDescriptorFactory {
	constructor(private readonly analytics: Analytics, private readonly sdks: DartSdks, private readonly logger: Logger, private readonly extensionContext: Context, private readonly workspaceContext: WorkspaceContext) { }

	public createDebugAdapterDescriptor(session: DebugSession): DebugAdapterDescriptor {
		return this.descriptorForType(session.configuration.debuggerType as DebuggerType, !!session.configuration.noDebug);
	}

	public descriptorForType(debuggerType: DebuggerType, noDebug?: boolean): DebugAdapterDescriptor {
		const debuggerName = getDebugAdapterName(debuggerType);
		this.logger.info(`Using ${debuggerName} debugger for ${DebuggerType[debuggerType]}`);

		const isDart = debuggerType === DebuggerType.Dart || debuggerType === DebuggerType.DartTest;
		const isFlutter = debuggerType === DebuggerType.Flutter || debuggerType === DebuggerType.FlutterTest;
		const isTest = debuggerType === DebuggerType.DartTest || debuggerType === DebuggerType.FlutterTest;

		const useSdkDap = !!this.workspaceContext.config.forceFlutterWorkspace || isDart || isFlutter;
		this.logger.info(`SDK DAP setting is ${useSdkDap} for debugger ${debuggerType}`);

		const logDebuggerStart = (sdkDap: boolean) => this.analytics.logDebuggerStart(
			DebuggerType[debuggerType],
			noDebug ? "Run" : "Debug",
			sdkDap,
		);

		const executableOptions: DebugAdapterExecutableOptions = {
			env: getToolEnv(),
		};

		const customDapPath = isDart
			? config.customDartDapPath
			: isFlutter
				? config.customFlutterDapPath
				: undefined;
		if (customDapPath) {
			const args = [customDapPath, "debug_adapter"];
			if (isTest)
				args.push("--test");

			const dapType = isDart ? "Dart" : "Flutter";
			this.logger.info(`Running custom ${dapType} debugger using Dart VM with args ${args.join("    ")} and options ${JSON.stringify(executableOptions)}`);
			return new DebugAdapterExecutable(path.join(this.sdks.dart, dartVMPath), args, executableOptions);
		}

		if (useSdkDap) {
			const executable = this.getSdkDapExecutable(isDart);
			const args = ["debug_adapter"];
			if (isTest)
				args.push("--test");

			if (this.workspaceContext.config.flutterSdkHome)
				executableOptions.cwd = this.workspaceContext.config.flutterSdkHome;

			this.logger.info(`Running SDK DAP Dart VM in ${executableOptions.cwd}: ${executable} ${args.join("    ")} and options ${JSON.stringify(executableOptions)}`);
			logDebuggerStart(true);
			return new DebugAdapterExecutable(executable, args, executableOptions);
		}

		const args = [this.extensionContext.asAbsolutePath(debugAdapterPath), debuggerName];
		this.logger.info(`Running legacy debug adapter via node with ${args.join("    ")}`);
		logDebuggerStart(false);
		return new DebugAdapterExecutable("node", args);
	}

	/**
	 * Resolves the executable path for an SDK DAP adapter (the Dart VM for Dart
	 * debuggers, or the configured Flutter tools script / SDK executable otherwise).
	 */
	private getSdkDapExecutable(isDart: boolean): string {
		if (isDart)
			return path.join(this.sdks.dart, dartVMPath);
		return this.workspaceContext.config.flutterToolsScript?.script
			?? (this.sdks.flutter ? path.join(this.sdks.flutter, flutterPath) : executableNames.flutter);
	}
}
