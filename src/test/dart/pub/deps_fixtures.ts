import { PubDepsJson } from "../../../shared/pub/deps";

export const fakePreWorkspacePubDepsJsonBasic: PubDepsJson = {
	packages: [
		{ name: "my_package_1", version: "1.2.3", kind: "root", dependencies: ["direct1", "dev1"] },
		{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: [] },
		{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: [] },
	],
};

export const fakePreWorkspacePubDepsJsonSinglePackage: PubDepsJson = {
	packages: [
		// Out of order to verify sorting.
		{ name: "my_package_2", version: "1.2.3", kind: "root", dependencies: ["direct2", "direct1", "direct3", "dev1"] },
		{ name: "direct2", version: "1.2.3", kind: "direct", dependencies: ["transitive1"] },
		{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: [] },
		{ name: "direct3", version: "1.2.3", kind: "direct", dependencies: ["transitive2"] },
		{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: [] },
		{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: ["transitive2"] },
		{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: ["transitive3"] },
		// Circular dependency here to ensure we don't get stuck.
		{ name: "transitive3", version: "1.2.3", kind: "transitive", dependencies: ["transitive1"] },
	],
};

export const fakePostWorkspacePubDepsJsonSinglePackage: PubDepsJson = {
	packages: [
		// Out of order to verify sorting.
		{ name: "my_package_1", version: "1.2.3", kind: "root", dependencies: ["direct2", "direct1", "direct3", "dev1"], directDependencies: ["direct2", "direct1", "direct3"], devDependencies: ["dev1"] },
		{ name: "direct2", version: "1.2.3", kind: "direct", dependencies: ["transitive1"], directDependencies: ["transitive1"] },
		{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: [], directDependencies: [] },
		{ name: "direct3", version: "1.2.3", kind: "direct", dependencies: ["transitive2"], directDependencies: ["transitive2"] },
		{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: [], directDependencies: [] },
		{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: ["transitive2"], directDependencies: ["transitive2"] },
		{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: ["transitive3"], directDependencies: ["transitive3"] },
		// Circular dependency here to ensure we don't get stuck.
		{ name: "transitive3", version: "1.2.3", kind: "transitive", dependencies: ["transitive1"], directDependencies: ["transitive1"] },
	],
};

export const fakePostWorkspacePubDepsJsonWorkspace: PubDepsJson = {
	packages: [
		{ name: "workspace", version: "1.2.3", kind: "root", dependencies: ["direct1"], directDependencies: ["direct1"], devDependencies: [] },
		{ name: "my_package_2", version: "2.2.3", kind: "root", dependencies: ["direct4"], directDependencies: ["direct4"], devDependencies: [] },
		{ name: "direct4", version: "1.2.3", kind: "direct", dependencies: ["transitive4"], directDependencies: ["transitive4"] },
		{ name: "transitive4", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
		...fakePostWorkspacePubDepsJsonSinglePackage.packages,
	],
};
