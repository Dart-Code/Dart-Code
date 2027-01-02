import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DartCapabilities } from "../../shared/capabilities/dart";
import { CommandSource, DART_CREATE_PROJECT_TRIGGER_FILE, ExtensionRestartReason, FLUTTER_CREATE_PROJECT_TRIGGER_FILE, alwaysOpenAction, cursorInstallMcpServer, doNotAskAgainAction, fiveSecondsInMs, flutterExtensionIdentifier, flutterSurveyDataUrl, iUnderstandAction, installFlutterExtensionPromptKey, longRepeatPromptThreshold, moreInfoAction, noAction, noRepeatPromptThreshold, notTodayAction, onlyAnalyzeProjectsWithOpenFilesDeprecationUrl, onlyAnalyzeProjectsWithOpenFilesPromptKey, openAction, recommendedSettingsUrl, sdkDeprecationInformationUrl, showRecommendedSettingsAction, skipThisSurveyAction, takeSurveyAction, twoHoursInMs, useRecommendedSettingsPromptKey, wantToTryDevToolsPrompt, yesAction } from "../../shared/constants";
import { Analytics, Logger } from "../../shared/interfaces";
import { nullLogger } from "../../shared/logging";
import { fsPath } from "../../shared/utils/fs";
import { waitFor } from "../../shared/utils/promises";
import { showDevToolsNotificationIfAppropriate, showFlutterSurveyNotificationIfAppropriate, showSdkDeprecationNoticeIfAppropriate } from "../../shared/vscode/user_prompts";
import * as vsUtils from "../../shared/vscode/utils";
import { activateWithoutAnalysis, clearAllContext, defer, flutterTestSurveyID, getRandomTempFolder, logger, privateApi, sb, setConfigForTest, waitForResult } from "../helpers";

/**
 * Clears all stored extension context state before a test and schedules an awaited reset via `defer()`.
 */
async function clearAndDeferContextReset(): Promise<void> {
	await clearAllContext(privateApi.context);
	defer("clearExtensionContext", () => clearAllContext(privateApi.context));
}

describe("DevTools notification", () => {
	beforeEach("activate", () => activateWithoutAnalysis());
	beforeEach("clearExtensionContext", clearAndDeferContextReset);

	it("is shown from a blank slate and updates context values", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(openAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools").resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		// Was asked, and launched..
		assert.equal(wantToTryPrompt.calledOnce, true);
		assert.equal(openDevToolsCommand.calledOnce, true);
		assert.equal(res.didOpen, true);

		// Flags were updated.
		const context = privateApi.context;
		assert.equal(context.profileState.devToolsNotificationDoNotShow, false);
		// Marked as shown within the last 10 seconds.
		assert.equal(context.profileState.devToolsNotificationLastShown && context.profileState.devToolsNotificationLastShown > Date.now() - 10000 && context.profileState.devToolsNotificationLastShown <= Date.now(), true);
	});

	it("shows and updates context values when already set", async () => {
		const context = privateApi.context;
		context.profileState.devToolsNotificationLastShown = Date.now() - (noRepeatPromptThreshold + twoHoursInMs);

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(openAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools").resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		// Was asked, and launched..
		assert.equal(wantToTryPrompt.calledOnce, true);
		assert.equal(openDevToolsCommand.calledOnce, true);
		assert.equal(res.didOpen, true);

		// Flags were updated.
		assert.equal(context.profileState.devToolsNotificationDoNotShow, false);
		// Marked as shown within the last 10 seconds.
		assert.equal(context.profileState.devToolsNotificationLastShown > Date.now() - 10000 && context.profileState.devToolsNotificationLastShown <= Date.now(), true);
	});

	it("does not show if shown in the last 20 hours", async () => {
		const context = privateApi.context;
		const fiveHoursInMs = 1000 * 60 * 60 * 5;
		context.profileState.devToolsNotificationLastShown = Date.now() - fiveHoursInMs;

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(openAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools").resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		// Was not asked, or launched.
		assert.equal(wantToTryPrompt.called, false);
		assert.equal(openDevToolsCommand.called, false);
		assert.equal(res.didOpen, false);
	});

	it("writes do-not-show-again flag", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(doNotAskAgainAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools", sinon.match.any).resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		// Was asked, but not launched.
		assert.equal(wantToTryPrompt.called, true);
		assert.equal(openDevToolsCommand.called, false);
		assert.equal(res.didOpen, false);

		// Flag was written.
		assert.equal(privateApi.context.profileState.devToolsNotificationDoNotShow, true);
	});

	it("does not prompt if told not to ask again", async () => {
		privateApi.context.profileState.devToolsNotificationDoNotShow = true;

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(doNotAskAgainAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools", sinon.match.any).resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		// Was not asked, or launched.
		assert.equal(wantToTryPrompt.called, false);
		assert.equal(openDevToolsCommand.called, false);
		assert.equal(res.didOpen, false);
	});

	it("does not show when DevTools is not supported", async () => {
		sb.stub(vs.env, "appName").value("Cloud Shell");
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(openAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools").resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		assert.equal(wantToTryPrompt.called, false);
		assert.equal(openDevToolsCommand.called, false);
		assert.deepStrictEqual(res, { didOpen: false });
		assert.equal(privateApi.context.profileState.devToolsNotificationLastShown, undefined);
	});

	it("does not show in remote workspaces", async () => {
		sb.stub(vsUtils, "isRunningLocally").value(false);
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(openAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools").resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		assert.equal(wantToTryPrompt.called, false);
		assert.equal(openDevToolsCommand.called, false);
		assert.deepStrictEqual(res, { didOpen: false });
		assert.equal(privateApi.context.profileState.devToolsNotificationLastShown, undefined);
	});

	it("opens DevTools and sets shouldAlwaysOpen when Always Open is selected", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(alwaysOpenAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools", { commandSource: CommandSource.onDebugPrompt }).resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		assert.equal(wantToTryPrompt.calledOnce, true);
		assert.equal(openDevToolsCommand.calledOnce, true);
		assert.deepStrictEqual(res, { didOpen: true, shouldAlwaysOpen: true });
		assert.equal(privateApi.context.profileState.devToolsNotificationDoNotShow, false);
	});

	it("does not open DevTools or set do-not-show flag when Not Today is selected", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const wantToTryPrompt = showInformationMessage.withArgs(wantToTryDevToolsPrompt, sinon.match.any).resolves(notTodayAction);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsCommand = executeCommand.withArgs("dart.openDevTools").resolves();

		const res = await showDevToolsNotificationIfAppropriate(privateApi.context);

		assert.equal(wantToTryPrompt.calledOnce, true);
		assert.equal(openDevToolsCommand.called, false);
		assert.deepStrictEqual(res, { didOpen: false });
		const context = privateApi.context;
		assert.equal(context.profileState.devToolsNotificationDoNotShow, false);
		assert.equal(context.profileState.devToolsNotificationLastShown && context.profileState.devToolsNotificationLastShown > Date.now() - 10000 && context.profileState.devToolsNotificationLastShown <= Date.now(), true);
	});
});

describe("Survey notification", () => {
	beforeEach("activate", () => activateWithoutAnalysis());
	beforeEach("clearExtensionContext", clearAndDeferContextReset);

	let fetch: sinon.SinonStub;
	beforeEach("setUpSurveyJsonMock", () => {
		fetch = sb.stub(privateApi.webClient, "fetch").callThrough();
		fetch.withArgs(flutterSurveyDataUrl).resolves(`
			{
				"_comments": [
					"uniqueId must be updated with each new survey so IDEs know to re-prompt users.",
					"title should not exceed 45 characters.",
					"startDate and endDate should follow ISO 8601 standard with a timezone offset."
				],
				"uniqueId": "${flutterTestSurveyID}",
				"title": "Help improve Flutter! Take our test survey.",
				"url": "https://example.org/",
				"startDate": "2001-01-01T09:00:00-08:00",
				"endDate": "2001-01-20T09:00:00-08:00"
			}
		`);
	});

	const mockAnalytics: Analytics = {
		logFlutterSurveyClicked: () => { },
		logFlutterSurveyDismissed: () => { },
		logFlutterSurveyShown: () => { },
	};
	let surveyClicked: sinon.SinonStub;
	let surveyDismissed: sinon.SinonStub;
	let surveyShown: sinon.SinonStub;
	beforeEach("set up analytics mock", () => {
		surveyClicked = sb.stub(mockAnalytics, "logFlutterSurveyClicked").callThrough();
		surveyDismissed = sb.stub(mockAnalytics, "logFlutterSurveyDismissed").callThrough();
		surveyShown = sb.stub(mockAnalytics, "logFlutterSurveyShown").callThrough();
	});

	const surveyIsOpenDate = new Date("2001-01-10T15:00:00Z").getTime();
	const immediatelyBeforeSurveyOpensDate = new Date("2001-01-01T08:00:00-08:00").getTime();
	const immediatelyAfterSurveyOpensDate = new Date("2001-01-01T10:00:00-08:00").getTime();
	const immediatelyBeforeSurveyClosesDate = new Date("2001-01-20T08:00:00-08:00").getTime();
	const immediatelyAfterSurveyClosesDate = new Date("2001-01-20T10:00:00-08:00").getTime();

	const matchPrompt = sinon.match((v: string) => v.startsWith("Help improve Flutter! Take our test survey."));

	it("is shown from a blank slate and updates context values", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const openSurveyPrompt = showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(takeSurveyAction);

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		// Was asked, and launched..
		assert.equal(openSurveyPrompt.calledOnce, true);
		await waitFor(() => openBrowserCommand.called);
		assert.equal(openBrowserCommand.calledOnce, true);
		assert.equal(res, true);
		assert.equal(surveyShown.calledOnce, true);
		assert.equal(surveyClicked.calledOnce, true);

		// Flags were updated.
		const context = privateApi.context;
		assert.equal(context.globalState.getFlutterSurveyNotificationDoNotShow(flutterTestSurveyID), true);
		// Marked as shown within the last 10 seconds.
		const lastShown = context.globalState.getFlutterSurveyNotificationLastShown(flutterTestSurveyID);
		assert.equal(lastShown && lastShown > Date.now() - 10000 && lastShown <= Date.now(), true);
	});

	it("URL-encodes query parameters", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(takeSurveyAction);

		sb.stub(vs.env, "appName").value("Danny's Super Editor?/Beta");
		sb.stub(privateApi.workspaceContext.sdks, "dartVersion").get(() => "3.4.0 dev+1");
		sb.stub(privateApi.workspaceContext.sdks, "flutterVersion").get(() => "3.22.0 (custom)");

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		assert.equal(res, true);
		await waitFor(() => openBrowserCommand.calledOnce);
		assert.equal(openBrowserCommand.firstCall.args[0], "https://example.org/?Source=Danny's%20Super%20Editor%3F%2FBeta&DartVersion=3.4.0%20dev%2B1&FlutterVersion=3.22.0%20(custom)");
	});

	it("shows and updates context values when already seen", async () => {
		const context = privateApi.context;
		context.globalState.setFlutterSurveyNotificationLastShown(flutterTestSurveyID, surveyIsOpenDate - (longRepeatPromptThreshold + twoHoursInMs));

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const openSurveyPrompt = showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(takeSurveyAction);

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		// Was asked, and launched..
		assert.equal(openSurveyPrompt.calledOnce, true);
		await waitFor(() => openBrowserCommand.called);
		assert.equal(openBrowserCommand.calledOnce, true);
		assert.equal(res, true);
		assert.equal(surveyShown.calledOnce, true);

		// Flags were updated.
		assert.equal(context.globalState.getFlutterSurveyNotificationDoNotShow(flutterTestSurveyID), true);
		// Marked as shown within the last 10 seconds.
		const lastShown = context.globalState.getFlutterSurveyNotificationLastShown(flutterTestSurveyID);
		assert.equal(lastShown && lastShown > Date.now() - 10000 && lastShown <= Date.now(), true);
	});

	it("does not show if shown in the last 40 hours", async () => {
		const context = privateApi.context;
		const now = surveyIsOpenDate;
		const fiveHoursInMs = 1000 * 60 * 60 * 5;
		context.globalState.setFlutterSurveyNotificationLastShown(flutterTestSurveyID, now - fiveHoursInMs);

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const openSurveyPrompt = showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(takeSurveyAction);

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), now, logger);

		// Was not asked, or launched.
		assert.equal(openSurveyPrompt.called, false);
		assert.equal(openBrowserCommand.called, false);
		assert.equal(res, false);
		assert.equal(surveyShown.called, false);
	});

	it("writes do-not-show-again flag if clicked", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const openSurveyPrompt = showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(skipThisSurveyAction);

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		// Was asked, but not launched.
		assert.equal(openSurveyPrompt.called, true);
		assert.equal(openBrowserCommand.called, false);
		assert.equal(res, true);
		assert.equal(surveyShown.calledOnce, true);
		assert.equal(surveyDismissed.calledOnce, true);

		// Flag was written.
		await waitFor(() => privateApi.context.globalState.getFlutterSurveyNotificationDoNotShow(flutterTestSurveyID));
		assert.equal(privateApi.context.globalState.getFlutterSurveyNotificationDoNotShow(flutterTestSurveyID), true);
	});

	it("does not prompt if told not to ask again", async () => {
		privateApi.context.globalState.setFlutterSurveyNotificationDoNotShow(flutterTestSurveyID, true);

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const openSurveyPrompt = showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(skipThisSurveyAction);

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		// Was not asked, or launched.
		assert.equal(openSurveyPrompt.called, false);
		assert.equal(openBrowserCommand.called, false);
		assert.equal(res, false);
		assert.equal(surveyShown.called, false);
	});

	it("does not show before survey opens", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		assert.equal(await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), immediatelyBeforeSurveyOpensDate, logger), false);
		assert.equal(showInformationMessage.called, false);
		assert.equal(surveyShown.called, false);
	});
	it("shows after survey opens", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), immediatelyAfterSurveyOpensDate, logger);
		// Let the unawaited showInformationMessage().then(...) callback settle before context teardown.
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(res, true);
		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(surveyShown.calledOnce, true);
	});
	it("shows before survey closes", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), immediatelyBeforeSurveyClosesDate, logger);
		// Let the unawaited showInformationMessage().then(...) callback settle before context teardown.
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(res, true);
		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(surveyShown.calledOnce, true);
	});
	it("does not show after survey closes", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		assert.equal(await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), immediatelyAfterSurveyClosesDate, logger), false);
		assert.equal(showInformationMessage.called, false);
		assert.equal(surveyShown.called, false);
	});

	it("does not show and logs an error when fetching survey data fails", async () => {
		fetch.withArgs(flutterSurveyDataUrl).rejects(new Error("Network error"));
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const errorSpy = sb.spy(logger, "error");

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		assert.equal(res, false);
		assert.equal(errorSpy.calledOnce, true);
		assert.equal(showInformationMessage.called, false);
		assert.equal(surveyShown.called, false);
	});

	it("does not show and logs an error when survey data is missing required fields", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const errorSpy = sb.spy(logger, "error");

		const payloads = [
			{ title: "Test Survey", url: "https://example.org/", startDate: "2001-01-01T09:00:00-08:00", endDate: "2001-01-20T09:00:00-08:00" },
			{ uniqueId: flutterTestSurveyID, url: "https://example.org/", startDate: "2001-01-01T09:00:00-08:00", endDate: "2001-01-20T09:00:00-08:00" },
			{ uniqueId: flutterTestSurveyID, title: "Test Survey", startDate: "2001-01-01T09:00:00-08:00", endDate: "2001-01-20T09:00:00-08:00" },
		];
		for (const payload of payloads) {
			errorSpy.resetHistory();
			fetch.withArgs(flutterSurveyDataUrl).resolves(JSON.stringify(payload));

			const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

			assert.equal(res, false);
			assert.equal(errorSpy.calledOnce, true);
			assert.ok(errorSpy.firstCall.args[0] instanceof Error);
			assert.ok(errorSpy.firstCall.args[0].message.includes("Survey data did not include ID, Title or URL"));
		}
		assert.equal(showInformationMessage.called, false);
		assert.equal(surveyShown.called, false);
	});

	it("appends query parameters with '&' when survey URL already contains a query string", async () => {
		fetch.withArgs(flutterSurveyDataUrl).resolves(JSON.stringify({
			endDate: "2001-01-20T09:00:00-08:00",
			startDate: "2001-01-01T09:00:00-08:00",
			title: "Help improve Flutter! Take our test survey.",
			uniqueId: flutterTestSurveyID,
			url: "https://example.org/survey?existing=1",
		}));
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(takeSurveyAction);

		sb.stub(vs.env, "appName").value("VS Code");
		sb.stub(privateApi.workspaceContext.sdks, "dartVersion").get(() => "3.4.0");
		sb.stub(privateApi.workspaceContext.sdks, "flutterVersion").get(() => "3.22.0");

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		assert.equal(res, true);
		await waitFor(() => openBrowserCommand.calledOnce);
		assert.equal(openBrowserCommand.firstCall.args[0], "https://example.org/survey?existing=1&Source=VS%20Code&DartVersion=3.4.0&FlutterVersion=3.22.0");
	});

	it("does not set do-not-show flag or open browser when notification is dismissed", async () => {
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		showInformationMessage.withArgs(matchPrompt, sinon.match.any).resolves(undefined);

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const res = await showFlutterSurveyNotificationIfAppropriate(privateApi.context, privateApi.webClient, mockAnalytics, privateApi.workspaceContext, (url) => privateApi.envUtils.openInBrowser(url), surveyIsOpenDate, logger);

		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(res, true);
		assert.equal(surveyShown.calledOnce, true);
		assert.equal(surveyClicked.called, false);
		assert.equal(surveyDismissed.called, false);
		assert.equal(openBrowserCommand.called, false);
		assert.equal(privateApi.context.globalState.getFlutterSurveyNotificationDoNotShow(flutterTestSurveyID), false);
		const lastShown = privateApi.context.globalState.getFlutterSurveyNotificationLastShown(flutterTestSurveyID);
		assert.equal(lastShown && lastShown > Date.now() - 10000 && lastShown <= Date.now(), true);
	});
});

describe("SDK deprecation notice", () => {
	let showWarningMessage: sinon.SinonStub;

	beforeEach("activate", () => activateWithoutAnalysis());
	beforeEach("set showWarningMessage stub", () => {
		showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves();
	});
	beforeEach("clearExtensionContext", clearAndDeferContextReset);


	function configure(options: {
		dartVersion?: string,
		flutterVersion?: string,
		dartIsFromFlutter?: boolean,
		isUnsupported: boolean,
		isUnsupportedSoon: boolean,
	}) {
		sb.stub(privateApi.workspaceContext.sdks, "dartVersion").get(() => "dartVersion" in options ? options.dartVersion : "1.1.1");
		sb.stub(privateApi.workspaceContext.sdks, "flutterVersion").get(() => "flutterVersion" in options ? options.flutterVersion : "2.2.2");
		sb.stub(privateApi.workspaceContext.sdks, "dartSdkIsFromFlutter").get(() => options.dartIsFromFlutter ?? false);
		sb.stub(privateApi.dartCapabilities, "isUnsupportedNow").get(() => options.isUnsupported);
		sb.stub(privateApi.dartCapabilities, "isUnsupportedSoon").get(() => options.isUnsupportedSoon);
	}

	async function testNotification(log: Logger = nullLogger, capabilities: DartCapabilities = privateApi.dartCapabilities): Promise<boolean> {
		return showSdkDeprecationNoticeIfAppropriate(log, privateApi.context, privateApi.workspaceContext, capabilities);
	}

	it("is not shown if the current SDK is supported", async () => {
		configure({
			isUnsupported: false,
			isUnsupportedSoon: false,
		});
		await testNotification();

		assert.equal(showWarningMessage.called, false);
	});

	it("is shown if the current SDK is unsupported now (Dart)", async () => {
		configure({
			isUnsupported: true,
			isUnsupportedSoon: true, // isUnsupported is always checked first.
		});
		await testNotification();

		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(showWarningMessage.firstCall.args[0], "v1.1 of the Dart SDK is not supported by this version of the Dart extension. Update to a more recent Dart SDK or switch to an older version of the extension.");
	});

	it("is shown if the current SDK is unsupported now (Flutter)", async () => {
		configure({
			dartIsFromFlutter: true,
			isUnsupported: true, // isUnsupported is always checked first.
			isUnsupportedSoon: true,
		});
		await testNotification();

		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(showWarningMessage.firstCall.args[0], "v2.2 of the Flutter SDK is not supported by this version of the Dart extension. Update to a more recent Flutter SDK or switch to an older version of the extension.");
	});

	it("is shown if the current SDK is unsupported soon (Dart)", async () => {
		configure({
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		await testNotification();


		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(showWarningMessage.firstCall.args[0], "Support for v1.1 of the Dart SDK will be removed in an upcoming release of the Dart extension. Consider updating to a more recent Dart SDK.");
	});

	it("is shown if the current SDK is unsupported soon (Flutter)", async () => {
		configure({
			dartIsFromFlutter: true,
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		await testNotification();

		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(showWarningMessage.firstCall.args[0], "Support for v2.2 of the Flutter SDK will be removed in an upcoming release of the Dart extension. Consider updating to a more recent Flutter SDK.");
	});

	it("is shown every time if the current SDK is unsupported now", async () => {
		configure({
			isUnsupported: true,
			isUnsupportedSoon: true,
		});
		await testNotification();
		await testNotification();

		assert.equal(showWarningMessage.calledTwice, true);
	});

	it("is only once if the current SDK is unsupported soon", async () => {
		configure({
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		await testNotification();
		await testNotification();

		assert.equal(showWarningMessage.calledOnce, true);
	});

	it("is shown for different major/minor SDK versions that are unsupported soon", async () => {
		configure({
			dartVersion: "1.1.1",
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		await testNotification();
		configure({
			dartVersion: "1.1.2",
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		await testNotification();
		configure({
			dartVersion: "1.2.3",
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		await testNotification();

		// Expect only two, because the first two are same major+minor
		assert.equal(showWarningMessage.calledTwice, true);
	});

	it("is not shown when Dart capabilities version is empty", async () => {
		configure({
			isUnsupported: true,
			isUnsupportedSoon: false,
		});
		const res = await testNotification(nullLogger, DartCapabilities.empty);

		assert.equal(res, false);
		assert.equal(showWarningMessage.called, false);
	});

	it("is not shown when SDK version is missing", async () => {
		const cases = [
			{ dartIsFromFlutter: false, dartVersion: undefined, flutterVersion: "2.2.2", isUnsupported: true, isUnsupportedSoon: false },
			{ dartIsFromFlutter: true, dartVersion: "1.1.1", flutterVersion: undefined, isUnsupported: true, isUnsupportedSoon: false },
			{ dartIsFromFlutter: true, dartVersion: undefined, flutterVersion: "2.2.2", isUnsupported: true, isUnsupportedSoon: false },
		];
		for (const options of cases) {
			configure(options);
			const res = await testNotification();
			assert.equal(res, false);
		}
		assert.equal(showWarningMessage.called, false);
	});

	it("opens deprecation information URL when More Info is selected", async () => {
		configure({
			isUnsupported: false,
			isUnsupportedSoon: true,
		});
		showWarningMessage.resolves(moreInfoAction);
		const openInBrowser = sb.stub(vsUtils.envUtils, "openInBrowser").resolves(true);

		const res = await testNotification();

		assert.equal(res, true);
		assert.ok(showWarningMessage.calledOnceWithExactly(
			"Support for v1.1 of the Dart SDK will be removed in an upcoming release of the Dart extension. Consider updating to a more recent Dart SDK.",
			moreInfoAction,
			iUnderstandAction,
		));
		assert.ok(openInBrowser.calledOnceWithExactly(sdkDeprecationInformationUrl));
		assert.equal(privateApi.context.globalState.getSdkDeprecationNoticeDoNotShow("1.1"), true);
	});

	it("logs an error and returns false if showing the warning fails", async () => {
		configure({
			isUnsupported: true,
			isUnsupportedSoon: false,
		});
		showWarningMessage.rejects(new Error("Warning prompt failed"));
		const errorSpy = sb.spy(logger, "error");

		const res = await testNotification(logger);

		assert.equal(res, false);
		assert.equal(errorSpy.calledOnce, true);
	});
});

describe("Startup user prompts", () => {
	let showInformationMessage: sinon.SinonStub;
	let fetchStub: sinon.SinonStub;

	beforeEach("activate", () => activateWithoutAnalysis());
	beforeEach("clearExtensionContext", clearAndDeferContextReset);
	beforeEach("set up stubs", () => {
		showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(noAction);
		privateApi.context.profileState.setHasPrompted(installFlutterExtensionPromptKey, true);
		fetchStub = sb.stub(privateApi.webClient, "fetch").resolves(JSON.stringify({
			endDate: "2001-01-20T09:00:00-08:00",
			startDate: "2001-01-01T09:00:00-08:00",
			title: "Test Survey",
			uniqueId: flutterTestSurveyID,
			url: "https://example.org/",
		}));
	});

	it("prompts for recommended settings with Dart when Flutter is not used", async () => {
		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("", null).returns({ inspect: () => undefined } as unknown as vs.WorkspaceConfiguration);
		const setHasPromptedSpy = sb.spy(privateApi.context.profileState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(() => setHasPromptedSpy.calledWithExactly(useRecommendedSettingsPromptKey, true), "Expected recommended settings prompt to settle");

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(showInformationMessage.firstCall.args[0], "Would you like to use recommended VS Code settings for Dart?");
	});

	it("prompts for recommended settings with Dart & Flutter when Flutter is used", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("", null).returns({ inspect: () => undefined } as unknown as vs.WorkspaceConfiguration);
		const setHasPromptedSpy = sb.spy(privateApi.context.profileState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(() => setHasPromptedSpy.calledWithExactly(useRecommendedSettingsPromptKey, true), "Expected recommended settings prompt to settle");

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(showInformationMessage.firstCall.args[0], "Would you like to use recommended VS Code settings for Dart & Flutter?");
	});

	it("prompts to install Dart MCP server in Cursor when Flutter is not used", async () => {
		privateApi.context.profileState.setHasPrompted(useRecommendedSettingsPromptKey, true);
		sb.stub(vs.env, "appName").value("Cursor");
		const setHasPromptedSpy = sb.spy(privateApi.context.globalState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(() => setHasPromptedSpy.calledWithExactly(cursorInstallMcpServer, true), "Expected Cursor MCP prompt to settle");

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(showInformationMessage.firstCall.args[0], "Would you like to install the Dart MCP server?");
	});

	it("prompts to install Dart and Flutter MCP server in Cursor when Flutter is used", async () => {
		privateApi.context.profileState.setHasPrompted(useRecommendedSettingsPromptKey, true);
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		sb.stub(vs.env, "appName").value("Cursor");
		const setHasPromptedSpy = sb.spy(privateApi.context.globalState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(() => setHasPromptedSpy.calledWithExactly(cursorInstallMcpServer, true), "Expected Cursor MCP prompt to settle");

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(showInformationMessage.firstCall.args[0], "Would you like to install the Dart and Flutter MCP server?");
	});

	function fastForwardFlutterInstallPromptDelay(): void {
		const origSetTimeout = global.setTimeout;
		// Only shorten the 20s startup delay in showUserPrompts (extensions/dart/src/extension/user_prompts.ts);
		// faking all timers traps VS Code's internal Memento.update() flush timers needed by clearAllContext.
		// Update this threshold if the delay in showUserPrompts changes.
		sb.stub(global, "setTimeout").callsFake(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
			origSetTimeout(fn, ms === 20000 ? 0 : ms, ...args)
		) as typeof global.setTimeout);
	}

	it("prompts to install the Flutter extension for Flutter projects and reloads when accepted", async () => {
		privateApi.context.profileState.setHasPrompted(installFlutterExtensionPromptKey, false);
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		showInformationMessage.resolves("Install Flutter Extension");

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const installExtension = executeCommand.withArgs("workbench.extensions.installExtension", sinon.match.any, sinon.match.any).resolves();
		const reloadExtension = executeCommand.withArgs("_dart.reloadExtension", sinon.match.any, sinon.match.any).resolves();
		const setHasPromptedSpy = sb.spy(privateApi.context.profileState, "setHasPrompted");

		fastForwardFlutterInstallPromptDelay();
		await privateApi.showUserPrompts();

		await waitForResult(
			() => reloadExtension.calledOnce && setHasPromptedSpy.calledWithExactly(installFlutterExtensionPromptKey, false),
			"Expected Flutter extension install and reload",
		);

		assert.ok(showInformationMessage.calledOnceWithExactly("The Flutter extension is required to work with Flutter projects.", "Install Flutter Extension"));
		assert.ok(installExtension.calledOnceWithExactly("workbench.extensions.installExtension", flutterExtensionIdentifier, { enable: true }));
		assert.ok(reloadExtension.calledOnceWithExactly("_dart.reloadExtension", ExtensionRestartReason.AfterFlutterExtensionInstall, undefined));
		assert.equal(privateApi.context.profileState.getHasPrompted(installFlutterExtensionPromptKey), false);
	});

	it("does not install or reload when the Flutter extension prompt is dismissed", async () => {
		privateApi.context.profileState.setHasPrompted(installFlutterExtensionPromptKey, false);
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		showInformationMessage.resolves(undefined);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const installExtension = executeCommand.withArgs("workbench.extensions.installExtension", sinon.match.any, sinon.match.any).resolves();
		const reloadExtension = executeCommand.withArgs("_dart.reloadExtension", sinon.match.any, sinon.match.any).resolves();
		const setHasPromptedSpy = sb.spy(privateApi.context.profileState, "setHasPrompted");

		fastForwardFlutterInstallPromptDelay();
		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(installFlutterExtensionPromptKey, false),
			"Expected Flutter extension prompt to settle",
		);

		assert.ok(showInformationMessage.calledOnceWithExactly("The Flutter extension is required to work with Flutter projects.", "Install Flutter Extension"));
		assert.equal(installExtension.called, false);
		assert.equal(reloadExtension.called, false);
		assert.equal(privateApi.context.profileState.getHasPrompted(installFlutterExtensionPromptKey), false);
	});

	it("skips all startup prompts when disableStartupPrompts is true", async () => {
		sb.stub(privateApi.workspaceContext, "config").value({
			...privateApi.workspaceContext.config,
			disableStartupPrompts: true,
		});
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

		await privateApi.showUserPrompts();

		assert.equal(showInformationMessage.called, false);
		assert.equal(showWarningMessage.called, false);
		assert.equal(privateApi.context.globalState.lastSeenVersion, undefined);
	});

	it("stops after showing the SDK deprecation notice", async () => {
		sb.stub(privateApi.dartCapabilities, "isUnsupportedNow").get(() => true);
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(iUnderstandAction);

		await privateApi.showUserPrompts();

		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(showInformationMessage.called, false);
		assert.equal(privateApi.context.globalState.lastSeenVersion, undefined);
	});

	it("stops after showing a Flutter survey", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		const now = Date.now();
		fetchStub.resolves(JSON.stringify({
			endDate: new Date(now + 86_400_000).toISOString(),
			startDate: new Date(now - 86_400_000).toISOString(),
			title: "Active Test Survey",
			uniqueId: flutterTestSurveyID,
			url: "https://example.org/",
		}));
		showInformationMessage.resolves(notTodayAction);

		await privateApi.showUserPrompts();

		assert.equal(showInformationMessage.calledOnce, true);
		assert.ok(String(showInformationMessage.firstCall.args[0]).startsWith("Active Test Survey"));
	});

	it("prompts about onlyAnalyzeProjectsWithOpenFiles deprecation and opens the GitHub issue when clicked", async () => {
		await setConfigForTest("dart", "onlyAnalyzeProjectsWithOpenFiles", true);
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves("Go to GitHub Issue");
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
		const setHasPromptedSpy = sb.spy(privateApi.context.globalState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(onlyAnalyzeProjectsWithOpenFilesPromptKey, true),
			"Expected onlyAnalyzeProjectsWithOpenFiles deprecation prompt to settle",
		);

		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(showWarningMessage.firstCall.args[1], "Go to GitHub Issue");
		assert.ok(openInBrowser.calledOnceWithExactly(onlyAnalyzeProjectsWithOpenFilesDeprecationUrl));
		assert.equal(showInformationMessage.called, false);
	});

	it("does not open the GitHub issue when onlyAnalyzeProjectsWithOpenFiles deprecation prompt is dismissed", async () => {
		await setConfigForTest("dart", "onlyAnalyzeProjectsWithOpenFiles", true);
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
		const setHasPromptedSpy = sb.spy(privateApi.context.globalState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(onlyAnalyzeProjectsWithOpenFilesPromptKey, true),
			"Expected onlyAnalyzeProjectsWithOpenFiles deprecation prompt to settle",
		);

		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(openInBrowser.called, false);
		assert.equal(showInformationMessage.called, false);
	});

	it("skips the recommended settings prompt when existing Dart settings are present", async () => {
		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("", null).returns({
			inspect: (key: string) => key === "dart" ? { globalValue: { sdkPath: "/some/sdk" } } : undefined,
		} as unknown as vs.WorkspaceConfiguration);
		sb.stub(vs.env, "appName").value("Cursor");
		const setHasPromptedSpy = sb.spy(privateApi.context.globalState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(cursorInstallMcpServer, true),
			"Expected Cursor MCP prompt to settle",
		);

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(showInformationMessage.firstCall.args[0], "Would you like to install the Dart MCP server?");
		assert.equal(privateApi.context.profileState.getHasPrompted(useRecommendedSettingsPromptKey), false);
	});

	it("writes recommended settings when accepted", async () => {
		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("", null).returns({ inspect: () => undefined } as unknown as vs.WorkspaceConfiguration);
		showInformationMessage.resolves(yesAction);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const writeRecommended = executeCommand.withArgs("dart.writeRecommendedSettings").resolves();
		const setHasPromptedSpy = sb.spy(privateApi.context.profileState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(useRecommendedSettingsPromptKey, true),
			"Expected recommended settings prompt to settle",
		);

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(writeRecommended.calledOnce, true);
	});

	it("opens recommended settings documentation when requested", async () => {
		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("", null).returns({ inspect: () => undefined } as unknown as vs.WorkspaceConfiguration);
		showInformationMessage.resolves(showRecommendedSettingsAction);
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
		const setHasPromptedSpy = sb.spy(privateApi.context.profileState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(useRecommendedSettingsPromptKey, true),
			"Expected recommended settings prompt to settle",
		);

		assert.equal(showInformationMessage.calledOnce, true);
		assert.ok(openInBrowser.calledOnceWithExactly(recommendedSettingsUrl));
	});

	it("opens Cursor MCP install deeplink when accepted", async () => {
		privateApi.context.profileState.setHasPrompted(useRecommendedSettingsPromptKey, true);
		sb.stub(vs.env, "appName").value("Cursor");
		showInformationMessage.resolves(yesAction);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const vscodeOpen = executeCommand.withArgs("vscode.open", sinon.match.any).resolves();
		const setHasPromptedSpy = sb.spy(privateApi.context.globalState, "setHasPrompted");

		await privateApi.showUserPrompts();

		await waitForResult(
			() => setHasPromptedSpy.calledWithExactly(cursorInstallMcpServer, true),
			"Expected Cursor MCP prompt to settle",
		);

		const expectedUri = "cursor://anysphere.cursor-deeplink/mcp/install?name=dart&config=eyJ0eXBlIjoic3RkaW8iLCJjb21tYW5kIjoiZGFydCBtY3Atc2VydmVyIC0tZXhwZXJpbWVudGFsLW1jcC1zZXJ2ZXIgLS1mb3JjZS1yb290cy1mYWxsYmFjayJ9";
		assert.equal(vscodeOpen.calledOnce, true);
		assert.equal((vscodeOpen.firstCall.args[1] as vs.Uri).toString(true), expectedUri);
	});

	it("displays an error message when a startup prompt rejects", async () => {
		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("", null).returns({ inspect: () => undefined } as unknown as vs.WorkspaceConfiguration);
		showInformationMessage.rejects(new Error("Prompt failed"));
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

		await privateApi.showUserPrompts();

		await waitForResult(() => showErrorMessage.calledOnce, "Expected prompt rejection error message");

		assert.ok(showErrorMessage.calledOnceWithExactly("Prompt failed"));
		assert.equal(privateApi.context.profileState.getHasPrompted(useRecommendedSettingsPromptKey), false);
	});
});

describe("New project trigger handling", () => {
	beforeEach("activate", () => activateWithoutAnalysis());
	beforeEach("defer cache reset", () => {
		defer("clear caches", () => privateApi.clearCaches());
	});
	beforeEach("fast-forward project creation end timer", () => {
		const origSetTimeout = global.setTimeout;
		// markProjectCreationEnded() delays decrementing numProjectCreationsInProgress by fiveSecondsInMs
		// so late watcher events are ignored; shorten only that timer so tests don't leak counter state.
		sb.stub(global, "setTimeout").callsFake(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
			origSetTimeout(fn, ms === fiveSecondsInMs ? 0 : ms, ...args)
		) as typeof global.setTimeout);
	});

	function createWorkspaceFolder(): string {
		const tempDir = getRandomTempFolder();
		sb.stub(vs.workspace, "workspaceFolders").get(() => [
			{ uri: vs.Uri.file(tempDir), name: path.basename(tempDir), index: 0 },
		]);
		return tempDir;
	}

	function writeFile(filePath: string, content = ""): void {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, content);
	}

	it("creates a Dart project from trigger file, fetches packages, and opens entrypoint", async () => {
		const tempDir = createWorkspaceFolder();
		const folderName = path.basename(tempDir);
		const triggerFile = path.join(tempDir, DART_CREATE_PROJECT_TRIGGER_FILE);
		const entrypoint = path.join(tempDir, "bin", `${folderName}.dart`);
		writeFile(triggerFile, JSON.stringify({
			description: "A command-line application.",
			entrypoint: "bin/__projectName__.dart",
			label: "Console Application",
			name: "console",
		}));

		let inProgressDuringCreate: number | undefined;
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const dartCreate = executeCommand.withArgs("_dart.create", sinon.match.any, sinon.match.any).callsFake(() => {
			inProgressDuringCreate = privateApi.commandState.numProjectCreationsInProgress;
			writeFile(entrypoint, "void main() {}\n");
			return Promise.resolve(0);
		});
		const getPackages = executeCommand.withArgs("dart.getPackages", sinon.match.any).resolves();
		const openCommand = executeCommand.withArgs("vscode.open", sinon.match.any).resolves();
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

		await privateApi.handleNewProjects();
		await waitForResult(() => openCommand.calledOnce, "Expected Dart entrypoint to open");
		await waitForResult(() => privateApi.commandState.numProjectCreationsInProgress === 0, "Expected project creation count to reset");

		assert.equal(fs.existsSync(triggerFile), false);
		assert.equal(inProgressDuringCreate, 1);
		assert.ok(dartCreate.calledOnceWithExactly("_dart.create", tempDir, "console"));
		assert.equal(getPackages.calledOnce, true);
		assert.equal(fsPath(getPackages.firstCall.args[1] as vs.Uri), tempDir);
		assert.ok(showInformationMessage.calledOnceWithExactly("Console Application project ready!"));
		assert.equal(fsPath(openCommand.firstCall.args[1] as vs.Uri), entrypoint);
	});

	it("deletes the trigger file and skips welcome steps when Dart project creation fails", async () => {
		const tempDir = createWorkspaceFolder();
		const triggerFile = path.join(tempDir, DART_CREATE_PROJECT_TRIGGER_FILE);
		writeFile(triggerFile, JSON.stringify({
			description: "A command-line application.",
			entrypoint: "bin/__projectName__.dart",
			label: "Console Application",
			name: "console",
		}));

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const dartCreate = executeCommand.withArgs("_dart.create", sinon.match.any, sinon.match.any).resolves(1);
		const getPackages = executeCommand.withArgs("dart.getPackages", sinon.match.any).resolves();
		const openCommand = executeCommand.withArgs("vscode.open", sinon.match.any).resolves();
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

		await privateApi.handleNewProjects();
		await waitForResult(() => privateApi.commandState.numProjectCreationsInProgress === 0, "Expected project creation count to reset");

		assert.equal(fs.existsSync(triggerFile), false);
		assert.ok(dartCreate.calledOnceWithExactly("_dart.create", tempDir, "console"));
		assert.equal(getPackages.called, false);
		assert.equal(openCommand.called, false);
		assert.equal(showInformationMessage.called, false);
	});

	it("shows an error and keeps the trigger file when Dart trigger JSON is invalid", async () => {
		const tempDir = createWorkspaceFolder();
		const triggerFile = path.join(tempDir, DART_CREATE_PROJECT_TRIGGER_FILE);
		writeFile(triggerFile, "{invalid");

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const dartCreate = executeCommand.withArgs("_dart.create", sinon.match.any, sinon.match.any).resolves(0);
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

		await privateApi.handleNewProjects();

		assert.ok(showErrorMessage.calledOnceWithExactly("Failed to get project templates to create project"));
		assert.equal(dartCreate.called, false);
		assert.equal(fs.existsSync(triggerFile), true);
	});

	it("creates a standard Flutter project from an empty trigger file and opens lib/main.dart", async () => {
		const tempDir = createWorkspaceFolder();
		const triggerFile = path.join(tempDir, FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		const entrypoint = path.join(tempDir, "lib", "main.dart");
		writeFile(triggerFile, "");

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const flutterCreate = executeCommand.withArgs("_flutter.create", sinon.match.any).callsFake(() => {
			writeFile(entrypoint, "void main() {}\n");
			return Promise.resolve(0);
		});
		const openCommand = executeCommand.withArgs("vscode.open", sinon.match.any).resolves();
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

		await privateApi.handleNewProjects();
		await waitForResult(() => openCommand.calledOnce, "Expected Flutter entrypoint to open");
		await waitForResult(() => privateApi.commandState.numProjectCreationsInProgress === 0, "Expected project creation count to reset");

		assert.equal(fs.existsSync(triggerFile), false);
		assert.ok(flutterCreate.calledOnceWithExactly("_flutter.create", {
			packageName: path.basename(tempDir),
			packagePath: tempDir,
			triggerData: undefined,
		}));
		assert.ok(showInformationMessage.calledOnceWithExactly("Your Flutter project is ready! Press F5 to start running."));
		assert.equal(fsPath(openCommand.firstCall.args[1] as vs.Uri), entrypoint);
	});

	it("creates a Flutter sample project and skips opening a missing entrypoint", async () => {
		const tempDir = createWorkspaceFolder();
		const triggerFile = path.join(tempDir, FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		const triggerData = { sample: "material.AppBar.1" };
		writeFile(triggerFile, JSON.stringify(triggerData));

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const flutterCreate = executeCommand.withArgs("_flutter.create", sinon.match.any).resolves(0);
		const openCommand = executeCommand.withArgs("vscode.open", sinon.match.any).resolves();
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

		await privateApi.handleNewProjects();
		await waitForResult(() => privateApi.commandState.numProjectCreationsInProgress === 0, "Expected project creation count to reset");

		assert.equal(fs.existsSync(triggerFile), false);
		assert.ok(flutterCreate.calledOnceWithExactly("_flutter.create", {
			packageName: "sample",
			packagePath: tempDir,
			triggerData,
		}));
		assert.ok(showInformationMessage.calledOnceWithExactly("material.AppBar.1 sample ready! Press F5 to start running."));
		assert.equal(openCommand.called, false);
	});

	it("logs and shows an error when project creation throws", async () => {
		const tempDir = createWorkspaceFolder();
		const triggerFile = path.join(tempDir, FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		writeFile(triggerFile, "");

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		executeCommand.withArgs("_flutter.create", sinon.match.any).rejects(new Error("create exploded"));
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const loggerErrorSpy = sb.spy(privateApi.logger, "error");

		await privateApi.handleNewProjects();
		await waitForResult(() => privateApi.commandState.numProjectCreationsInProgress === 0, "Expected project creation count to reset");

		assert.ok(showErrorMessage.calledOnceWithExactly("Failed to create project"));
		assert.equal(loggerErrorSpy.calledWith("Failed to create project"), true);
	});
});

