import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { EmittingLogger, nullLogger } from "../../../shared/logging";
import { fsPath, isWithinPathOrEqual } from "../../../shared/utils/fs";
import { buildHostKind, envUtils, isInHiddenFolder, isInsideFolderNamed } from "../../../shared/vscode/utils";
import { fixPath, sb } from "../../helpers";

describe("buildHostKind", () => {
	function verify(appName: string | undefined, appHost: string | undefined, remoteName: string | undefined, expected: string | undefined) {
		assert.equal(buildHostKind({ appName, appHost, remoteName }), expected);
	}

	it("builds the correct standard Desktop string", () => {
		verify("Visual Studio Code", "desktop", undefined, undefined);
		verify("Visual Studio Code", "desktop", "", undefined);
		verify("Visual Studio Code", "", "", undefined);
	});

	it("handles misreported 'desktop' cloud IDEs", () => {
		verify("Theia", "desktop", "", "web");
		verify("Cloud Shell", "desktop", "", "web");
		verify("IDX", "desktop", "a", "web-a");
	});

	it("converts host remoteNames to top level domains", () => {
		verify("Foo", "web", "cloudthing.dev", "web-cloudthing.dev");
		verify("Foo", "web", "myapp.cloudthing.dev", "web-cloudthing.dev");
		verify("Foo", "web", "myapp.me.cloudthing.dev", "web-cloudthing.dev");
	});

	it("removes unknown server-distro hostnames", () => {
		verify("Foo", "server-distro", "my-ide.foo", "server-distro");
		verify("Foo", "server-distro-my-ide.foo", "bar", "server-distro");
		verify("Foo", "server-distro-my-ide.foo", "", "server-distro");
		verify("Foo", "server-distro-my-ide.foo", undefined, "server-distro");
		verify("Foo", "server-distro-my-ide.foo", "my-ide.foo", "server-distro");
		verify("Foo", "web", "server-distro-my-ide", "server-distro");
	});

	it("retains known server-distro hostnames", () => {
		verify("Foo", "server-distro", "my-flutter-app.cluster-12345.cloudworkstations.dev", "cloudworkstations.dev");
		verify("Foo", "server-distro-my-ide.foo", "my-flutter-app.cluster-12345.cloudworkstations.dev", "cloudworkstations.dev");
		verify("Foo", "my.coder.app", "other", "coder.app");
		verify("Foo", "foo.server-distro", "bar", "server-distro");
	});

	it("deduplicates identical appHost and remoteName values", () => {
		verify("Foo", "web", "web", "web");
		verify("Foo", "web-1.2", "web:8080", "web");
	});

	it("removes local hosts", () => {
		verify("Foo", "my-cloud-ide", "danny.local", "my-cloud-ide");
		verify("Foo", "my-cloud-ide", "localhost", "my-cloud-ide");
		verify("Foo", "my-cloud-ide", "foo-danny.local", "my-cloud-ide");
	});

	it("removes port and version numbers", () => {
		verify("Foo", "web", "cloudthing.dev:1234", "web-cloudthing.dev");
		verify("Foo", "my-cloud-ide", "143.192:8080", "my-cloud-ide");
		verify("Foo", "my-cloud-ide", "foo-143.192:8080", "my-cloud-ide-foo");
		verify("Foo", "my-cloud-ide-1.2", "foo-143.192:8080", "my-cloud-ide-foo");
	});

	it("handles only appName", () => {
		verify("appName", "", "", undefined);
		verify("appName", undefined, undefined, undefined);
	});

	it("handles only appHost", () => {
		verify("", "appHost", "", "appHost");
		verify(undefined, "appHost", undefined, "appHost");
	});

	it("handles only remoteName", () => {
		verify("", "", "remoteName", "remoteName");
		verify(undefined, undefined, "remoteName", "remoteName");
	});
});

describe("exposeUrl", () => {
	describe("when asExternalUri is a no-op", () => {
		it("returns same URLs for all protocols/ports", async () => {
			await testMap("http://localhost/test", "http://localhost/test");
			await testMap("http://localhost:80/test", "http://localhost/test");
			await testMap("http://localhost:123/test", "http://localhost:123/test");
			await testMap("https://localhost/test", "https://localhost/test");
			await testMap("https://localhost:443/test", "https://localhost/test");
			await testMap("https://localhost:123/test", "https://localhost:123/test");
			await testMap("ws://localhost/test", "ws://localhost/test");
			await testMap("ws://localhost:80/test", "ws://localhost/test");
			await testMap("ws://localhost:123/test", "ws://localhost:123/test");
			await testMap("wss://localhost/test", "wss://localhost/test");
			await testMap("wss://localhost:443/test", "wss://localhost/test");
			await testMap("wss://localhost:123/test", "wss://localhost:123/test");
		});

		it("works around VS Code's incorrectly encoded URIs", async () => {
			// VS Code URIs mess up $ and [ so they're fixed up by us.
			await testMap("http://localhost/$test", "http://localhost/$test");
			await testMap("http://[::1]/test", "http://[::1]/test");

			// Nested URIs are also messed up on the querystring (which will be used when
			// DevTools moves to proper URLs).
			const encodedWsUri = encodeURIComponent("ws://localhost:1234/ABC=/ws");
			await testMap(
				`http://localhost:1234/ABCDE=/devtools/?uri=${encodedWsUri}&theme=$dark[0]`,
				`http://localhost:1234/ABCDE=/devtools/?uri=${encodedWsUri}&theme=$dark[0]`,
			);
		});
	});

	describe("when asExternalUri forces https", () => {
		beforeEach(() => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			sb.stub(vs.env, "asExternalUri").callsFake(async (uri: vs.Uri) => uri.with({
				authority: uri.authority.replace("localhost", "localhostmapped").replace(":", ":8"),
				scheme: "https",
			}));
		});
		it("returns correct secure protocols for all URLs", async () => {
			await testMap("http://localhost/test", "https://localhostmapped:880/test");
			await testMap("http://localhost:123/test", "https://localhostmapped:8123/test");
			await testMap("https://localhost/test", "https://localhostmapped:8443/test");
			await testMap("https://localhost:123/test", "https://localhostmapped:8123/test");
			await testMap("ws://localhost/test", "wss://localhostmapped:880/test");
			await testMap("ws://localhost:123/test", "wss://localhostmapped:8123/test");
			await testMap("wss://localhost/test", "wss://localhostmapped:8443/test");
			await testMap("wss://localhost:123/test", "wss://localhostmapped:8123/test");
		});
	});

	describe("when asExternalUri fails to map portless URLs", () => {
		beforeEach(() => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			sb.stub(vs.env, "asExternalUri").callsFake(async (uri: vs.Uri) => {
				// VS Code doesn't map URIs if there isn't an explicit port
				// so reproduce that here to ensure we account for it.
				if (!uri.authority.includes(":"))
					return uri;

				return uri.with({
					authority: uri.authority.replace("localhost", "localhostmapped").replace(":", ":8"),
					scheme: "https",
				});
			});
		});
		it("URLs are still exposed correctly", async () => {
			await testMap("http://localhost/test", "https://localhostmapped:880/test");
			await testMap("https://localhost/test", "https://localhostmapped:8443/test");
			await testMap("ws://localhost/test", "wss://localhostmapped:880/test");
			await testMap("wss://localhost/test", "wss://localhostmapped:8443/test");
			await testMap("http://localhost:123/test", "https://localhostmapped:8123/test");
			await testMap("https://localhost:123/test", "https://localhostmapped:8123/test");
			await testMap("ws://localhost:123/test", "wss://localhostmapped:8123/test");
			await testMap("wss://localhost:123/test", "wss://localhostmapped:8123/test");
		});
	});
});

async function testMap(url: string, expected: string): Promise<void> {
	const mappedUri = await envUtils.exposeUrl(url, nullLogger);
	assert.equal(mappedUri, expected);
}

describe("openInBrowser", () => {
	it("opens http: and https: URLs via vs.env.openExternal", async () => {
		const openExternal = sb.stub(vs.env, "openExternal").resolves(true);
		const testLogger = new EmittingLogger();
		const infoSpy = sb.spy(testLogger, "info");
		const warnSpy = sb.spy(testLogger, "warn");

		const urls = [
			"http://localhost:8080",
			"http://127.0.0.1:9100/devtools/",
			"https://dartcode.org/docs/modifying-files-outside-workspace/",
			"https://api.flutter.dev/flutter/widgets/Container-class.html#widgets.Container.1",
			"http://[::1]:9100/devtools/",
			"https://[2001:db8::1]:8443/path?a=1#frag",
			"http://localhost/$test",
			`http://localhost:1234/ABCDE=/devtools/?uri=${encodeURIComponent("ws://localhost:1234/ABC=/ws")}&theme=$dark[0]`,
			`http://[::1]:9100/devtools/?uri=${encodeURIComponent("ws://[::1]:1234/ABC=/ws")}&theme=$dark[0]`,
			"http://wsl.localhost:9100/path",
			`https://9100-firebase-app.cluster-xyz.cloudworkstations.dev/devtools/?uri=${encodeURIComponent("wss://9101-firebase-app.cluster-xyz.cloudworkstations.dev/ws")}`,
			"https://my-codespace-9100.app.github.dev/?theme=dark",
			"https://my-host.coder.app/@user/workspace/proxy/9100/",
		];

		for (const url of urls) {
			openExternal.resetHistory();
			const opened = await envUtils.openInBrowser(url, testLogger);
			assert.equal(opened, true, `Expected openInBrowser to return true for ${url}`);
			assert.equal(openExternal.calledOnce, true, `Expected openExternal to be called for ${url}`);
			assert.deepStrictEqual(openExternal.firstCall.args[0], vs.Uri.parse(url, true));
		}

		assert.equal(infoSpy.callCount, urls.length);
		assert.equal(warnSpy.called, false);
	});

	it("accepts uppercase and mixed-case http/https schemes and preserves path/query", async () => {
		const openExternal = sb.stub(vs.env, "openExternal").resolves(true);

		assert.equal(await envUtils.openInBrowser("HTTP://example.com/Path?Key=Val#Frag"), true);
		assert.equal(openExternal.calledOnce, true);
		const firstUri = openExternal.firstCall.args[0];
		assert.equal(firstUri.scheme, "http");
		assert.equal(firstUri.authority, "example.com");
		assert.equal(firstUri.path, "/Path");
		assert.equal(firstUri.query, "Key=Val");
		assert.equal(firstUri.fragment, "Frag");

		openExternal.resetHistory();
		assert.equal(await envUtils.openInBrowser("Https://Example.COM"), true);
		assert.equal(openExternal.calledOnce, true);
		const secondUri = openExternal.firstCall.args[0];
		assert.equal(secondUri.scheme, "https");
		assert.equal(secondUri.authority, "Example.COM");
		assert.equal(secondUri.path, "/");
	});

	it("returns false when vs.env.openExternal returns false", async () => {
		const openExternal = sb.stub(vs.env, "openExternal").resolves(false);

		const opened = await envUtils.openInBrowser("https://example.com/");
		assert.equal(opened, false);
		assert.equal(openExternal.calledOnce, true);
	});

	it("works with URLs produced by exposeUrl", async () => {
		const encodedWsUri = encodeURIComponent("ws://localhost:1234/ABC=/ws");
		const originalUrl = `http://localhost:1234/ABCDE=/devtools/?uri=${encodedWsUri}&theme=$dark[0]`;
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep mock async like vs.env.asExternalUri.
		sb.stub(vs.env, "asExternalUri").callsFake(async (uri: vs.Uri) => uri.with({
			authority: "9100-firebase-app.cluster-xyz.cloudworkstations.dev",
			scheme: "https",
		}));
		const openExternal = sb.stub(vs.env, "openExternal").resolves(true);

		const exposedUrl = await envUtils.exposeUrl(originalUrl, nullLogger);
		const opened = await envUtils.openInBrowser(exposedUrl, nullLogger);

		assert.equal(opened, true);
		assert.equal(openExternal.calledOnce, true);
		const openedUri = openExternal.firstCall.args[0];
		assert.equal(openedUri.scheme, "https");
		assert.equal(openedUri.authority, "9100-firebase-app.cluster-xyz.cloudworkstations.dev");
		assert.equal(openedUri.path, "/ABCDE=/devtools/");
		assert.equal(openedUri.query, `uri=ws://localhost:1234/ABC=/ws&theme=$dark[0]`);
	});

	it("logs and returns false without calling openExternal for disallowed schemes", async () => {
		const openExternal = sb.stub(vs.env, "openExternal").resolves(true);
		const testLogger = new EmittingLogger();
		const warnSpy = sb.spy(testLogger, "warn");

		const disallowedUrls = [
			"file:///etc/passwd",
			"file:///C:/Windows/System32/notepad.exe",
			"file://wsl$/Ubuntu/home/user/main.dart",
			"FILE:///etc/passwd",
			"smb://server/share/file",
			"vscode://Dart-Code.dart-code/flutter/sample/test",
			"vscode-insiders://vscode.git/clone?url=https://example.com",
			"vscode-remote://wsl+Ubuntu/home/user",
			"cursor://anysphere.cursor-deeplink/mcp/install",
			"command:workbench.action.openSettings",
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"ws://localhost:1234/ws",
			"wss://localhost:1234/ws",
			"ftp://example.com/file",
			"mailto:user@example.com",
			"ms-msdt:id",
			"custom-app://open/item",
		];

		for (const url of disallowedUrls) {
			warnSpy.resetHistory();
			const opened = await envUtils.openInBrowser(url, testLogger);
			assert.equal(opened, false, `Expected openInBrowser to reject ${url}`);
			assert.equal(openExternal.called, false, `Expected openExternal not to be called for ${url}`);
			assert.equal(warnSpy.calledOnce, true, `Expected a warning to be logged for ${url}`);
		}
	});

	it("logs and returns false without calling openExternal for non-strings, empty values, and malformed URLs", async () => {
		const openExternal = sb.stub(vs.env, "openExternal").resolves(true);
		const testLogger = new EmittingLogger();
		const warnSpy = sb.spy(testLogger, "warn");

		const invalidInputs: unknown[] = [
			undefined,
			null,
			123,
			{ url: "https://example.com" },
			"",
			"   ",
			"not a url",
			"//example.com/protocol-relative",
			"\\\\server\\share\\file",
			"C:\\src\\flutter\\bin\\flutter.bat",
			"/tmp/example.html",
			" https://example.com",
			"ht\ttp://example.com",
			"http://",
			"https://",
			"http:///",
			"https:///",
			"http:example.com",
			"http:/example.com",
			"http:///example.com",
			"https:\\\\example.com",
			"http://:8080",
			"http://user@:8080",
			"http://[invalid",
			"http://example.com:99999",
		];

		for (const input of invalidInputs) {
			warnSpy.resetHistory();
			const opened = await envUtils.openInBrowser(input as string, testLogger);
			assert.equal(opened, false, `Expected openInBrowser to reject ${String(input)}`);
			assert.equal(openExternal.called, false, `Expected openExternal not to be called for ${String(input)}`);
			assert.equal(warnSpy.calledOnce, true, `Expected a warning to be logged for ${String(input)}`);
		}
	});
});

describe("isInHiddenFolder", () => {
	// A workspace folder below a hidden ancestor directory, like a worktree
	// checked out below ".gemini" (https://github.com/Dart-Code/Dart-Code/issues/6299).
	const workspaceFolder = fixPath("/projects/.hidden/workspace");

	it("returns false for undefined", () => {
		assert.equal(isInHiddenFolder(undefined), false);
	});

	it("does not treat hidden ancestors of the workspace folder as hidden", () => {
		stubWorkspaceFolders([workspaceFolder]);

		assert.equal(isInHiddenFolder(path.join(workspaceFolder, "pubspec.yaml")), false);
		assert.equal(isInHiddenFolder(vs.Uri.file(path.join(workspaceFolder, "pubspec.yaml"))), false);
	});

	it("ignores files inside hidden folders in the workspace", () => {
		stubWorkspaceFolders([workspaceFolder]);

		assert.equal(isInHiddenFolder(path.join(workspaceFolder, ".dart_tool", "pubspec.yaml")), true);
		assert.equal(isInHiddenFolder(vs.Uri.file(path.join(workspaceFolder, ".dart_tool", "pubspec.yaml"))), true);
		assert.equal(isInHiddenFolder(path.join(workspaceFolder, "nested", ".config", "pubspec.yaml")), true);
	});

	it("ignores files whose own names start with a dot", () => {
		stubWorkspaceFolders([workspaceFolder]);

		assert.equal(isInHiddenFolder(path.join(workspaceFolder, ".pubspec.yaml")), true);
	});

	it("does not treat .. segments as hidden folders", () => {
		// Simulate getWorkspaceFolder returning a folder the file is not actually
		// inside (eg. due to casing differences), producing `..` segments.
		sb.stub(vs.workspace, "getWorkspaceFolder").returns({ index: 0, name: "workspace", uri: vs.Uri.file(workspaceFolder) });

		assert.equal(isInHiddenFolder(path.join(fixPath("/projects/.hidden/other"), "sub", "pubspec.yaml")), false);
	});

	it("still finds hidden folders below .. segments", () => {
		sb.stub(vs.workspace, "getWorkspaceFolder").returns({ index: 0, name: "workspace", uri: vs.Uri.file(workspaceFolder) });

		assert.equal(isInHiddenFolder(path.join(fixPath("/projects/.hidden/other"), ".config", "pubspec.yaml")), true);
	});

	it("handles multiple workspace folders", () => {
		const otherWorkspaceFolder = fixPath("/projects/other_workspace");
		stubWorkspaceFolders([workspaceFolder, otherWorkspaceFolder]);

		assert.equal(isInHiddenFolder(path.join(otherWorkspaceFolder, "pubspec.yaml")), false);
		assert.equal(isInHiddenFolder(path.join(otherWorkspaceFolder, ".dart_tool", "pubspec.yaml")), true);
	});

	it("is not confused by path case differences", () => {
		stubWorkspaceFolders([workspaceFolder]);

		// Without case normalization, path.relative() can produce `..` segments
		// for what is actually the same folder.
		assert.equal(isInHiddenFolder(path.join(workspaceFolder.replace("projects", "PROJECTS").replace("hidden", "HIDDEN"), "pubspec.yaml")), false);
	});

	it("checks only the basename when there is no workspace folder", () => {
		stubWorkspaceFolders([]);

		assert.equal(isInHiddenFolder(path.join(fixPath("/anything"), ".hidden", "pubspec.yaml")), false);
		assert.equal(isInHiddenFolder(path.join(fixPath("/anything"), ".pubspec.yaml")), true);
	});
});

describe("isInsideFolderNamed", () => {
	const workspaceFolder = fixPath("/projects/.hidden/workspace");

	beforeEach(() => {
		stubWorkspaceFolders([workspaceFolder]);
	});

	it("returns false for undefined", () => {
		assert.equal(isInsideFolderNamed(undefined, "build"), false);
	});

	it("matches a build folder inside the workspace", () => {
		assert.equal(isInsideFolderNamed(path.join(workspaceFolder, "build", "pubspec.yaml"), "build"), true);
		assert.equal(isInsideFolderNamed(vs.Uri.file(path.join(workspaceFolder, "build", "pubspec.yaml")), "build"), true);
	});

	it("does not match folders whose names merely contain the name", () => {
		assert.equal(isInsideFolderNamed(path.join(workspaceFolder, "build_tools", "pubspec.yaml"), "build"), false);
	});

	it("does not match folders outside the workspace folder", () => {
		assert.equal(isInsideFolderNamed(path.join(fixPath("/projects/other"), "build", "pubspec.yaml"), "build"), false);
	});
});

function stubWorkspaceFolders(folders: string[]) {
	sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri: vs.Uri) => {
		const folder = folders.find((f) => isWithinPathOrEqual(fsPath(uri), f));
		return folder ? { index: 0, name: path.basename(folder), uri: vs.Uri.file(folder) } : undefined;
	});
}
