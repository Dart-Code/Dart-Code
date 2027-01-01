import * as vs from "vscode";
import { moreInfoAction, noRepeatPromptThreshold, pubGlobalDocsUrl } from "../../../../../src/shared/constants";
import { LogCategory, VersionStatus } from "../../../../../src/shared/enums";
import { DartSdks, Logger } from "../../../../../src/shared/interfaces";
import { getPubExecutionInfo } from "../../../../../src/shared/processes";
import { PubApi } from "../../../../../src/shared/pub/api";
import { pubVersionIsAtLeast } from "../../../../../src/shared/utils";
import { envUtils } from "../../../../../src/shared/vscode/utils";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { runToolProcess } from "../utils/processes";

export class PubGlobal {
	constructor(private readonly logger: Logger, private context: Context, private sdks: DartSdks, private pubApi: PubApi) { }

	public async installIfRequired(options: { packageName?: string; packageID: string; moreInfoLink?: string; requiredVersion?: string; updateSilently?: boolean; skipOptionalUpdates?: boolean; silent?: boolean; }): Promise<string | undefined> {
		const { packageID, requiredVersion } = options;
		const packageName = options.packageName ?? packageID;
		const silent = !!options.silent;

		let installedVersion = await this.getInstalledVersion(packageName, packageID);
		const versionStatus = await this.checkVersionStatus(packageID, installedVersion, requiredVersion);

		// If we have the latest version, or the update is not mandatory (UpdateRequired) and we were told to skip optional updates,
		// just bail and use the current version.
		if (versionStatus === VersionStatus.Valid || (options.skipOptionalUpdates && versionStatus === VersionStatus.UpdateAvailable))
			return installedVersion;

		const isNotInstalled = versionStatus === VersionStatus.NotInstalled;
		const shouldPrompt = !silent && (isNotInstalled || !options.updateSilently);
		if (shouldPrompt && !await this.promptToActivate(packageName, packageID, versionStatus, options.moreInfoLink))
			return undefined;

		const actionName = isNotInstalled ? `Activating ${packageName}` : `Updating ${packageName}`;
		const args = ["global", "activate", packageID];
		try {
			await (silent
				? this.runCommand(packageName, args)
				: this.runCommandWithProgress(packageName, `${actionName}...`, args));
			installedVersion = await this.getInstalledVersion(packageName, packageID);
			const newVersionStatus = await this.checkVersionStatus(packageID, installedVersion);
			if (newVersionStatus !== VersionStatus.Valid)
				this.logger.warn(`After installing ${packageID}, version status was ${VersionStatus[newVersionStatus]} and not Valid!`);
			return installedVersion;
		} catch (e) {
			this.logger.error(e);
			if (!silent) {
				const action = await vs.window.showErrorMessage(`${actionName} failed. Please try running 'pub global activate ${packageID}' manually.`, moreInfoAction);
				await this.openMoreInfoIfSelected(action, options.moreInfoLink);
			}
			return undefined;
		}
	}

	/** Prompts the user to install or update a package and returns whether they accepted. */
	private async promptToActivate(packageName: string, packageID: string, versionStatus: VersionStatus, moreInfoLink?: string): Promise<boolean> {
		const isNotInstalled = versionStatus === VersionStatus.NotInstalled;
		const activateForMe = isNotInstalled ? `Activate ${packageName}` : `Update ${packageName}`;
		const message = isNotInstalled
			? `${packageName} needs to be installed with 'pub global activate ${packageID}' to use this feature.`
			: versionStatus === VersionStatus.UpdateRequired
				? `${packageName} needs to be updated with 'pub global activate ${packageID}' to use this feature.`
				: `A new version of ${packageName} is available and can be installed with 'pub global activate ${packageID}'.`;

		const action = await vs.window.showWarningMessage(message, activateForMe, moreInfoAction);
		await this.openMoreInfoIfSelected(action, moreInfoLink);
		return action === activateForMe;
	}

	private async openMoreInfoIfSelected(action: string | undefined, moreInfoLink = pubGlobalDocsUrl): Promise<void> {
		if (action === moreInfoAction)
			await envUtils.openInBrowser(moreInfoLink);
	}

	public async uninstall(packageID: string): Promise<void> {
		const args = ["global", "deactivate", packageID];
		await this.runCommand(packageID, args);
	}

	public async checkVersionStatus(packageID: string, installedVersion: string | undefined, requiredVersion?: string): Promise<VersionStatus> {
		if (!installedVersion) {
			this.logger.info(`${packageID} has no installed version, returning NotInstalled`);
			return VersionStatus.NotInstalled;
		}

		// If we need a specific version, check it here.
		if (requiredVersion && !pubVersionIsAtLeast(installedVersion, requiredVersion)) {
			this.logger.info(`${packageID} version ${installedVersion} is not at least ${requiredVersion} so returning UpdateRequired`);
			return VersionStatus.UpdateRequired;
		}

		// If we haven't checked in the last 24 hours, check if there's an update available.
		const lastChecked = this.context.globalState.getPackageLastCheckedForUpdates(packageID);
		if (!lastChecked || lastChecked <= Date.now() - noRepeatPromptThreshold) {
			this.context.globalState.setPackageLastCheckedForUpdates(packageID, Date.now());
			try {
				const pubPackage = await this.pubApi.getPackage(packageID);
				if (!pubVersionIsAtLeast(installedVersion, pubPackage.latest.version)) {
					if (pubPackage.latest.retracted) {
						this.logger.info(`${packageID} version ${installedVersion} is is retracted, so even though it's newer than ${pubPackage.latest.version}, returning Valid to avoid potentially installing repeatedly`);
						return VersionStatus.Valid;
					} else {
						this.logger.info(`${packageID} version ${installedVersion} is not at least ${pubPackage.latest.version} so returning UpdateAvailable`);
						return VersionStatus.UpdateAvailable;
					}
				}
			} catch (e) {
				// If we fail to call the API to check for a new version, then we can run
				// with what we have.
				this.logger.warn(`Failed to check for new version of ${packageID}: ${String(e)}`, LogCategory.CommandProcesses);
				return VersionStatus.Valid;
			}
		}

		// Otherwise, we're installed and have a new enough version.
		this.logger.info(`${packageID} version ${installedVersion} appears to be latest so returning Valid`);
		return VersionStatus.Valid;
	}

	public async getInstalledVersion(packageName: string, packageID: string): Promise<string | undefined> {
		const output = await this.runCommand(packageName, ["global", "list"]);
		const versionMatch = new RegExp(`^${packageID} (\\d+\\.\\d+\\.\\d+[\\w.\\-+]*)(?: |$)`, "m");
		const match = versionMatch.exec(output);
		const installedVersion = match ? match[1] : undefined;
		return installedVersion;
	}

	private runCommandWithProgress(packageName: string, title: string, args: string[]): Thenable<string> {
		return vs.window.withProgress({
			location: vs.ProgressLocation.Notification,
			title,
		}, () => this.runCommand(packageName, args));
	}

	private async runCommand(packageName: string, args: string[]): Promise<string> {
		const pubExecution = getPubExecutionInfo(this.sdks.dart, args);
		const result = await runToolProcess(this.logger, undefined, pubExecution.executable, pubExecution.args);
		if (result.exitCode === 0)
			return result.stdout;
		throw new Error(`${packageName} exited with code ${result.exitCode}.\n\n${result.stdout}\n\n${result.stderr}`);
	}
}
