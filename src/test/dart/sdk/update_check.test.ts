import { strict as assert } from "assert";
import * as http from "http";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DART_DOWNLOAD_URL } from "../../../shared/constants";
import { WebClient } from "../../../shared/fetch";
import { Logger } from "../../../shared/interfaces";
import { checkForStandardDartSdkUpdates, getLatestSdkVersion, UpdateCheckConfig } from "../../../shared/vscode/update_check";
import { envUtils } from "../../../shared/vscode/utils";
import { WorkspaceContext } from "../../../shared/workspace";
import { sb } from "../../helpers";

describe("update_check", () => {
	let logger: Logger & { error: sinon.SinonStub };
	let updateConfig: UpdateCheckConfig;
	let webClient: WebClient;
	let fetchStub: sinon.SinonStub;
	let showWarningMessage: sinon.SinonStub;
	let openInBrowser: sinon.SinonStub;
	let setCheckForSdkUpdates: sinon.SinonStub;
	let checkForSdkUpdatesValue: boolean;

	beforeEach(() => {
		logger = {
			error: sb.stub(),
			info: sb.stub(),
			warn: sb.stub(),
		};
		webClient = new WebClient("1.0.0");
		fetchStub = sb.stub(webClient, "fetch");
		showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		openInBrowser = sb.stub(envUtils, "openInBrowser").resolves(true);
		setCheckForSdkUpdates = sb.stub().resolves();
		checkForSdkUpdatesValue = true;
		updateConfig = {
			get checkForSdkUpdates() { return checkForSdkUpdatesValue; },
			setCheckForSdkUpdates,
		};
	});

	function createWorkspaceContext({
		dartVersion = "3.0.0",
		dartSdkIsFromFlutter = false,
		disableSdkUpdateChecks = false,
	}: {
		dartVersion?: string;
		dartSdkIsFromFlutter?: boolean;
		disableSdkUpdateChecks?: boolean;
	} = {}): WorkspaceContext {
		return new WorkspaceContext(
			{
				dart: "/sdks/dart",
				dartSdkIsFromFlutter,
				dartVersion,
				isPreReleaseSdk: false,
			},
			{
				disableSdkUpdateChecks,
			},
			false,
			false,
			true,
			false,
			undefined,
			undefined,
		);
	}

	describe("getLatestSdkVersion", () => {
		it("fetches and parses the latest version from JSON", async () => {
			fetchStub.withArgs("https://storage.googleapis.com/dart-archive/channels/stable/release/latest/VERSION")
				.resolves(JSON.stringify({ version: "3.5.0" }));

			const version = await getLatestSdkVersion(webClient);
			assert.equal(version, "3.5.0");
		});

		it("throws a descriptive error when JSON cannot be parsed", async () => {
			fetchStub.resolves("not-json");

			await assert.rejects(
				() => getLatestSdkVersion(webClient),
				/Failed to parse latest Dart SDK Version from JSON: not-json/,
			);
		});
	});

	describe("checkForStandardDartSdkUpdates", () => {
		it("does nothing when checkForSdkUpdates config is false", async () => {
			checkForSdkUpdatesValue = false;
			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext(), webClient);
			assert.equal(fetchStub.called, false);
		});

		it("does nothing when workspaceContext disables SDK update checks", async () => {
			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext({ disableSdkUpdateChecks: true }), webClient);
			assert.equal(fetchStub.called, false);
		});

		it("does nothing when Dart SDK is from Flutter", async () => {
			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext({ dartSdkIsFromFlutter: true }), webClient);
			assert.equal(fetchStub.called, false);
		});

		it("does not prompt when current SDK is up to date", async () => {
			fetchStub.resolves(JSON.stringify({ version: "3.0.0" }));
			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext({ dartVersion: "3.0.0" }), webClient);
			assert.equal(showWarningMessage.called, false);
		});

		it("prompts when a newer SDK version is available and opens downloads on action", async () => {
			fetchStub.resolves(JSON.stringify({ version: "3.5.0" }));
			showWarningMessage.resolves("Go to Dart Downloads");

			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext({ dartVersion: "3.0.0" }), webClient);

			assert.equal(showWarningMessage.calledOnce, true);
			assert.ok((showWarningMessage.firstCall.args[0] as string).includes("Version 3.5.0 of the Dart SDK is available (you have 3.0.0)."));
			assert.equal(openInBrowser.calledOnceWithExactly(DART_DOWNLOAD_URL), true);
		});

		it("disables update checks when Disable Update Checks is clicked", async () => {
			fetchStub.resolves(JSON.stringify({ version: "3.5.0" }));
			showWarningMessage.resolves("Disable Update Checks");

			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext({ dartVersion: "3.0.0" }), webClient);

			assert.equal(setCheckForSdkUpdates.calledOnceWithExactly(false), true);
		});

		it("logs errors when fetching fails", async () => {
			const error = new Error("Network failure");
			fetchStub.rejects(error);

			await checkForStandardDartSdkUpdates(logger, updateConfig, createWorkspaceContext(), webClient);

			assert.equal(logger.error.calledOnceWithExactly(error), true);
		});
	});

	describe("WebClient", () => {
		let server: http.Server | undefined;

		afterEach(() => {
			server?.closeAllConnections();
			server?.close();
			server = undefined;
		});

		async function startServer(handler: http.RequestListener): Promise<number> {
			const s = http.createServer(handler);
			server = s;
			await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
			const addr = s.address();
			if (!addr || typeof addr === "string")
				throw new Error("Expected server address info");
			return addr.port;
		}

		it("handles chunked responses, redirects, and error responses cleanly", async () => {
			const client = new WebClient("1.0.0");
			const port = await startServer((req, res) => {
				if (req.url === "/version") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.write('{"ver');
					res.end('sion": "3.6.0"}');
				} else if (req.url === "/redirect") {
					res.writeHead(302, { Location: `http://127.0.0.1:${port}/version` });
					res.end("redirecting");
				} else {
					res.writeHead(500, "Server Error");
					res.end("error body");
				}
			});

			const redirectedBody = await client.fetch(`http://127.0.0.1:${port}/redirect`);
			const parsed = JSON.parse(redirectedBody) as { version: string };
			assert.equal(parsed.version, "3.6.0");

			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/error`),
				(err: unknown) => err instanceof Error && err.message.includes("Bad status code for /error: 500"),
			);
		});

		for (const statusCode of [301, 302, 303, 307, 308]) {
			it(`follows HTTP ${statusCode} redirects with relative Location headers`, async () => {
				const client = new WebClient("1.0.0");
				const seenRequests: Array<{ method?: string; url?: string; accept?: string }> = [];
				const port = await startServer((req, res) => {
					seenRequests.push({
						accept: typeof req.headers.accept === "string" ? req.headers.accept : undefined,
						method: req.method,
						url: req.url,
					});
					switch (req.url) {
						case "/start":
							res.writeHead(statusCode, { Location: "/dir/sub" });
							res.end();
							break;
						case "/dir/sub":
							res.writeHead(statusCode, { Location: "nested/leaf" });
							res.end();
							break;
						case "/dir/nested/leaf":
							res.writeHead(statusCode, { Location: "../sibling?step=1" });
							res.end();
							break;
						case "/dir/sibling?step=1":
							res.writeHead(statusCode, { Location: "?step=2" });
							res.end();
							break;
						case "/dir/sibling?step=2":
							res.writeHead(statusCode, { Location: `//127.0.0.1:${port}/final` });
							res.end();
							break;
						case "/final":
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ ok: true }));
							break;
						case undefined:
						default:
							res.writeHead(404);
							res.end();
					}
				});

				const body = await client.fetch(`http://127.0.0.1:${port}/start`, { Accept: "application/vnd.pub.v2+json" });
				assert.deepEqual(JSON.parse(body), { ok: true });
				assert.deepEqual(seenRequests, [
					{ accept: "application/vnd.pub.v2+json", method: "GET", url: "/start" },
					{ accept: "application/vnd.pub.v2+json", method: "GET", url: "/dir/sub" },
					{ accept: "application/vnd.pub.v2+json", method: "GET", url: "/dir/nested/leaf" },
					{ accept: "application/vnd.pub.v2+json", method: "GET", url: "/dir/sibling?step=1" },
					{ accept: "application/vnd.pub.v2+json", method: "GET", url: "/dir/sibling?step=2" },
					{ accept: "application/vnd.pub.v2+json", method: "GET", url: "/final" },
				]);
			});
		}

		it("rejects HTTP 300 Multiple Choices as a non-2xx error", async () => {
			const client = new WebClient("1.0.0");
			const port = await startServer((_req, res) => {
				res.writeHead(300, "Multiple Choices", { Location: "/other" });
				res.end("Multiple Choices");
			});

			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/choices`),
				(err: unknown) => err instanceof Error && err.message.includes("Bad status code for /choices: 300"),
			);
		});

		it("rejects redirects with missing, empty, malformed, or non-HTTP Location headers", async () => {
			const client = new WebClient("1.0.0");
			const port = await startServer((req, res) => {
				if (req.url === "/missing") {
					res.writeHead(302);
					res.end();
				} else if (req.url === "/empty") {
					res.writeHead(302, { Location: "   " });
					res.end();
				} else if (req.url === "/malformed") {
					res.writeHead(302, { Location: "http://[::1" });
					res.end();
				} else if (req.url === "/file") {
					res.writeHead(302, { Location: "file:///etc/passwd" });
					res.end();
				} else {
					res.writeHead(404);
					res.end();
				}
			});

			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/missing`),
				(err: unknown) => err instanceof Error && err.message.includes("Redirect with no 'location' header for /missing: 302"),
			);
			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/empty`),
				(err: unknown) => err instanceof Error && err.message.includes("Redirect with no 'location' header for /empty: 302"),
			);
			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/malformed`),
				(err: unknown) => err instanceof Error && err.message.includes("Invalid redirect location 'http://[::1' for /malformed"),
			);
			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/file`),
				(err: unknown) => err instanceof Error && err.message.includes("Cannot fetch URL file:///etc/passwd"),
			);
		});

		it("follows redirects up to maxRedirects and rejects redirect loops", async () => {
			const client = new WebClient("1.0.0");
			let loopRequests = 0;
			const port = await startServer((req, res) => {
				if (req.url?.startsWith("/chain/")) {
					const hop = Number(req.url.slice("/chain/".length));
					if (hop < WebClient.maxRedirects) {
						res.writeHead(302, { Location: `/chain/${hop + 1}` });
						res.end();
					} else {
						res.writeHead(200);
						res.end(`reached hop ${hop}`);
					}
				} else if (req.url?.startsWith("/loop")) {
					loopRequests++;
					res.writeHead(302, { Location: `/loop?hop=${loopRequests}` });
					res.end();
				} else {
					res.writeHead(404);
					res.end();
				}
			});

			const chainBody = await client.fetch(`http://127.0.0.1:${port}/chain/0`);
			assert.equal(chainBody, `reached hop ${WebClient.maxRedirects}`);

			await assert.rejects(
				() => client.fetch(`http://127.0.0.1:${port}/loop`),
				(err: unknown) => err instanceof Error && err.message.includes(`Too many redirects (${WebClient.maxRedirects})`),
			);
			assert.equal(loopRequests, WebClient.maxRedirects + 1);
		});

		it("rejects unsupported or invalid URLs and connection errors", async () => {
			const client = new WebClient("1.0.0");
			await assert.rejects(
				() => client.fetch("/relative/only"),
				(err: unknown) => err instanceof Error && err.message.includes("Cannot fetch URL /relative/only"),
			);
			await assert.rejects(
				() => client.fetch("ftp://example.com/resource"),
				(err: unknown) => err instanceof Error && err.message.includes("Cannot fetch URL ftp://example.com/resource"),
			);
			await assert.rejects(() => client.fetch("http://127.0.0.1:1/unreachable"));
		});
	});
});
