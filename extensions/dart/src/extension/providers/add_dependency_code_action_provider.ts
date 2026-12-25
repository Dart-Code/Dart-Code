import { CancellationToken, CodeAction, CodeActionContext, CodeActionKind, CodeActionProvider, Command, Diagnostic, Range, Selection, TextDocument } from "vscode";
import { ClientCapabilities, FeatureState, StaticFeature } from "vscode-languageclient";
import { LanguageClient } from "vscode-languageclient/node";
import * as YAML from "yaml";
import { PubPackage } from "../../../../../src/shared/pub/pub_add";
import { fsPath, tryReadPubspecContent } from "../../../../../src/shared/utils/fs";
import { locateBestProjectRoot } from "../../../../../src/shared/vscode/project";
import { isAnalyzableAndInWorkspace } from "../utils";
import { getDiagnosticErrorCode } from "../utils/vscode/diagnostics";

const applicableErrorCodes = ["uri_does_not_exist", "conditional_uri_does_not_exist", "depend_on_referenced_packages"];
const packageUriSourceCodePattern = new RegExp(`r?['"]+package:([\\w\\-]+)\\/`);

export class AddDependencyCodeActionProvider implements CodeActionProvider {
	constructor(client: LanguageClient) {
		this.addMiddleware(client);
	}

	public get feature(): StaticFeature {
		return {
			clear() { },
			fillClientCapabilities(_capabilities: ClientCapabilities) { },
			getState(): FeatureState {
				return { kind: "static" };
			},
			initialize() { },
		};
	}

	private addMiddleware(client: LanguageClient) {
		const middleware = client.clientOptions.middleware ??= {};
		const previousProvideCodeActions = middleware.provideCodeActions;
		middleware.provideCodeActions = async (document, range, context, token, next) => {
			let res = await (previousProvideCodeActions
				? previousProvideCodeActions(document, range, context, token, next)
				: next(document, range, context, token)) ?? [];

			if (token.isCancellationRequested)
				return res;

			const additionalFixes = this.provideCodeActions(document, range, context, token);
			if (additionalFixes?.length)
				res = additionalFixes.concat(res);

			return res;
		};
	}

	public provideCodeActions(document: TextDocument, range: Range | Selection, context: CodeActionContext, _token: CancellationToken): Array<Command | CodeAction> | undefined {
		// If we were only asked for specific action types and that doesn't include
		// quickfix (which is all we supply), bail out.
		if (context?.only && !CodeActionKind.QuickFix.contains(context.only))
			return;

		if (!context?.diagnostics?.length || !isAnalyzableAndInWorkspace(document))
			return;

		const missingPackageDiagnostics = this.getMissingPackageDiagnostics(document, range, context.diagnostics);
		if (!missingPackageDiagnostics.size)
			return;

		const projectRoot = locateBestProjectRoot(fsPath(document.uri));
		if (!projectRoot)
			return;

		const includeDevDependencies = !(document.uri.path.includes("/lib/") || document.uri.path.includes("/bin/"));

		// Filter out any already in pubspec, as that suggests the URI is incorrect
		// for another reason (and we wouldn't want to try to add something that exists).
		const existingPackageNames = this.getDependenciesForPubspec(projectRoot, { includeDevDependencies });
		if (!existingPackageNames) // undefined = failed to parse, don't show any fixes.
			return;

		const actions = Array.from(missingPackageDiagnostics)
			.filter(([packageName]) => !existingPackageNames.has(packageName))
			.flatMap(([packageName, diagnostic]) => this.createActions(document, diagnostic, packageName, { includeDevDependencies }));

		return actions.length ? actions : undefined;
	}

	/**
	 * Collects the first matching Dart missing-package diagnostic per package name
	 * intersecting `range`, so overlapping or repeated diagnostics do not produce
	 * duplicate fixes (see https://github.com/Dart-Code/Dart-Code/issues/4896).
	 */
	private getMissingPackageDiagnostics(document: TextDocument, range: Range | Selection, diagnostics: readonly Diagnostic[]): Map<string, Diagnostic> {
		const diagnosticByPackage = new Map<string, Diagnostic>();
		for (const diagnostic of diagnostics) {
			if (diagnostic.source !== "dart" || !diagnostic.range.intersection(range))
				continue;

			const packageName = this.extractPackageNameForUriNotFoundDiagnostic(document, diagnostic);
			if (packageName && !diagnosticByPackage.has(packageName))
				diagnosticByPackage.set(packageName, diagnostic);
		}
		return diagnosticByPackage;
	}

	private getDependenciesForPubspec(projectRoot: string, { includeDevDependencies }: { includeDevDependencies: boolean }): Set<string> | undefined {
		const pubspecContent = tryReadPubspecContent(projectRoot);
		if (pubspecContent === undefined)
			return undefined;

		const existingPackageNames = new Set<string>();

		try {
			const yaml = YAML.parse(pubspecContent) as Record<string, unknown> | undefined;
			const dependencies = yaml?.dependencies && typeof yaml.dependencies === "object" ? Object.keys(yaml.dependencies) : [];
			const devDependencies = includeDevDependencies && yaml?.dev_dependencies && typeof yaml.dev_dependencies === "object" ? Object.keys(yaml.dev_dependencies) : [];
			[...dependencies, ...devDependencies].forEach((d) => existingPackageNames.add(d));
		} catch {
			return undefined;
		}

		return existingPackageNames;
	}

	/// Checks if the diagnostic is a uri_does_not_exist and the URI is a package:
	/// URI and returns the package name.
	private extractPackageNameForUriNotFoundDiagnostic(document: TextDocument, diag: Diagnostic): string | undefined {
		const errorCode = getDiagnosticErrorCode(diag);
		if (!errorCode)
			return;

		if (!applicableErrorCodes.includes(errorCode))
			return;

		// Finally, ensure the URI is a package: URI and something that exists in the pub cache list
		// we have.
		const uriSourceCode = document.getText(diag.range);
		const match = packageUriSourceCodePattern.exec(uriSourceCode);
		if (!match)
			return;

		return match[1];
	}

	private createActions(document: TextDocument, diagnostic: Diagnostic, packageName: string, { includeDevDependencies }: { includeDevDependencies: boolean }): CodeAction[] {
		const createAction = (isDevDependency: boolean) => {
			const dependencyTypeName = isDevDependency ? "dev_dependencies" : "dependencies";
			const title = `Add '${packageName}' to ${dependencyTypeName}`;
			const action = new CodeAction(title, CodeActionKind.QuickFix);
			action.command = {
				arguments: [
					[document.uri],
					{ packageNames: packageName } as PubPackage,
					isDevDependency,
				],
				command: "_dart.addDependency",
				title,
			};
			// We must attach the diagnostic because VS Code sorts things with diagnostics to the top and
			// the server ones (like "ignore") do have them.
			action.diagnostics = [diagnostic];
			return action;
		};
		const actions = [createAction(false)];

		if (includeDevDependencies)
			actions.push(createAction(true));

		return actions;
	}
}
