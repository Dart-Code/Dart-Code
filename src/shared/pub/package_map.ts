import * as fs from "fs";
import * as path from "path";
import * as url from "url";
import { Logger } from "../interfaces";
import { findFileInAncestor } from "../utils";
import { normalizeSlashes } from "../utils/fs";

export class PackageMapLoader {
	constructor(private readonly logger: Logger) { }

	public loadForProject(projectFolder: string): PackageMap {
		return PackageMap.loadForProject(this.logger, projectFolder);
	}
}

export abstract class PackageMap {
	public static findPackagesFile(entryPoint: string | undefined): string | undefined {
		if (!entryPoint)
			return undefined;

		const file = findFileInAncestor([path.join(".dart_tool/package_config.json")], entryPoint);
		return file;
	}

	public static loadForProject(logger: Logger, projectFolder: string): PackageMap {
		const packagesFile = PackageMap.findPackagesFile(projectFolder);
		try {
			return packagesFile
				? this.load(logger, packagesFile)
				: new MissingPackageMap();
		} catch (e) {
			logger.warn(`Failed to load package map at ${packagesFile}, continuing as if package map does not exist: ${String(e)}`);
			return new MissingPackageMap();
		}
	}

	public static load(
		logger: Logger,
		file: string | undefined,
		readFileSync: (itemPath: string) => string = (p) => fs.readFileSync(p, "utf8"),
	): PackageMap {
		if (!file)
			return new MissingPackageMap();
		try {
			return new PackageConfigJsonPackageMap(logger, file, readFileSync);
		} catch (e) {
			logger.error(e);
			return new MissingPackageMap();
		}
	}

	public abstract reload(): void;

	abstract get packages(): Record<string, string>;

	public getPackagePath(name: string): string | undefined {
		return this.packages[name];
	}

	public get flutterRootPath(): string | undefined {
		return undefined;
	}

	public get generatorVersion(): string | undefined {
		return undefined;
	}

	public resolvePackageUri(uri: string): string | undefined {
		if (!uri)
			return undefined;

		let name: string = uri;
		if (name.startsWith("package:"))
			name = name.substring(8);
		const index = name.indexOf("/");
		if (index === -1)
			return undefined;

		const rest = name.substring(index + 1);
		name = name.substring(0, index);

		const location = this.getPackagePath(name);
		if (location)
			return path.join(location, rest);
		else
			return undefined;
	}
}

export class MissingPackageMap extends PackageMap {
	public get packages(): Record<string, string> {
		return {};
	}
	public override getPackagePath(_name: string): string | undefined {
		return undefined;
	}
	public override resolvePackageUri(_uri: string): string | undefined {
		return undefined;
	}
	public reload() { }
}

class PackageConfigJsonPackageMap extends PackageMap {
	private map: Record<string, string> = {};
	private mapLoaded = false;
	private config?: PackageJsonConfig;

	constructor(
		private readonly logger: Logger,
		private readonly packageConfigPath: string,
		private readonly readFileSync: (itemPath: string) => string = (p) => fs.readFileSync(p, "utf8"),
	) {
		super();
		this.load();
	}

	public reload() {
		this.load();
	}

	private load() {
		this.config = undefined;
		this.map = {};
		this.mapLoaded = false;

		const json = this.readFileSync(this.packageConfigPath);
		try {
			const parsed = JSON.parse(json) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				throw new Error("Expected a JSON object");
			this.config = parsed;
		} catch (e) {
			this.logger.warn(`Failed to load package map at ${this.packageConfigPath}, continuing with empty map: ${String(e)}`);
		}
	}

	private ensureMapLoaded() {
		if (this.mapLoaded)
			return;
		this.mapLoaded = true;

		if (!Array.isArray(this.config?.packages))
			return;

		try {
			const map: Record<string, string> = {};
			const packageConfigFolderPath = path.dirname(this.packageConfigPath);
			for (const pkg of this.config.packages) {
				const packageRootPath = this.getPathForUri(pkg.rootUri);
				if (packageRootPath) {
					const packageLibPath = this.getPathForUri(pkg.packageUri);
					map[pkg.name] = path.resolve(packageConfigFolderPath, packageRootPath, packageLibPath ?? "");
				} else {
					this.logger.error(`Failed to resolve path for package ${pkg.name}, did not resolve a valid rootUri`);
				}
			}
			this.map = map;
		} catch (e) {
			this.map = {};
			this.logger.warn(`Failed to load package map at ${this.packageConfigPath}, continuing with empty map: ${String(e)}`);
		}
	}

	private getPathForUri(uri: string): string | undefined {
		if (!uri)
			return undefined;

		try {
			const parsedPath = normalizeSlashes(
				uri.startsWith("file:")
					? url.fileURLToPath(uri)
					: decodeURIComponent(uri),
			);

			return parsedPath.endsWith(path.sep) ? parsedPath : `${parsedPath}${path.sep}`;
		} catch (e) {
			// Could be an invalid path such as a package_config on Linux being run on Windows.
			// https://github.com/Dart-Code/Dart-Code/issues/5909
			// This only happens on Windows because the Linux paths with no drive letters are invalid
			// for Windows, however the opposite is not true (`file:///C:/foo` parses fine on Linux).
			this.logger.warn(`Failed to extract path from URI: ${uri}: ${String(e)}`);
			return undefined;
		}
	}

	public get packages(): Record<string, string> {
		this.ensureMapLoaded();
		return Object.assign({}, this.map);
	}

	public override get flutterRootPath(): string | undefined {
		const flutterRootUri = this.config?.flutterRoot;
		return flutterRootUri ? this.getPathForUri(flutterRootUri) : undefined;
	}

	public override get generatorVersion(): string | undefined {
		return typeof this.config?.generatorVersion === "string"
			? this.config.generatorVersion
			: undefined;
	}

	public override getPackagePath(name: string): string | undefined {
		this.ensureMapLoaded();
		return this.map[name];
	}
}

interface PackageJsonConfig {
	configVersion?: number;
	generatorVersion?: string | null;
	packages?: PackageJsonConfigPackage[];
	flutterRoot?: string;
}

interface PackageJsonConfigPackage {
	name: string;
	rootUri: string;
	packageUri: string;
}
