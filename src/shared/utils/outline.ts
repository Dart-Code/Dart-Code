import { Range } from "vscode-languageclient";
import { Outline } from "../analysis/lsp/custom_protocol";
import { Logger } from "../interfaces";
import { parseTestNameFromOutline, TestNameSegment } from "./test";

export abstract class OutlineVisitor {
	constructor(private logger: Logger) { }

	public visit(outline: Outline) {
		this.visitNode(outline);
	}

	private visitChildren(outline: Outline) {
		if (outline.children) {
			for (const child of outline.children) {
				this.visitNode(child);
			}
		}
	}

	protected visitNode(outline: Outline) {
		switch (outline?.element?.kind) {
			case "CLASS":
				this.visitClass(outline);
				break;
			case "CLASS_TYPE_ALIAS":
				this.visitClassTypeAlias(outline);
				break;
			case "COMPILATION_UNIT":
				this.visitCompilationUnit(outline);
				break;
			case "CONSTRUCTOR":
				this.visitConstructor(outline);
				break;
			case "CONSTRUCTOR_INVOCATION":
				this.visitContructorInvocation(outline);
				break;
			case "ENUM":
				this.visitEnum(outline);
				break;
			case "ENUM_CONSTANT":
				this.visitEnumConstant(outline);
				break;
			case "EXTENSION":
				this.visitExtension(outline);
				break;
			case "FIELD":
				this.visitField(outline);
				break;
			case "FILE":
				this.visitFile(outline);
				break;
			case "FUNCTION":
				this.visitFunction(outline);
				break;
			case "FUNCTION_INVOCATION":
				this.visitFunctionInvocation(outline);
				break;
			case "FUNCTION_TYPE_ALIAS":
				this.visitFunctionTypeAlias(outline);
				break;
			case "GETTER":
				this.visitGetter(outline);
				break;
			case "LABEL":
				this.visitLabel(outline);
				break;
			case "LIBRARY":
				this.visitLibrary(outline);
				break;
			case "LOCAL_VARIABLE":
				this.visitLocalVariable(outline);
				break;
			case "METHOD":
				this.visitMethod(outline);
				break;
			case "MIXIN":
				this.visitMixin(outline);
				break;
			case "PARAMETER":
				this.visitParameter(outline);
				break;
			case "PREFIX":
				this.visitPrefix(outline);
				break;
			case "SETTER":
				this.visitSetter(outline);
				break;
			case "TOP_LEVEL_VARIABLE":
				this.visitTopLevelVariable(outline);
				break;
			case "TYPE_PARAMETER":
				this.visitTypeParameter(outline);
				break;
			case "TYPE_ALIAS":
				this.visitTypeAlias(outline);
				break;
			case "UNIT_TEST_GROUP":
				this.visitUnitTestGroup(outline);
				break;
			case "UNIT_TEST_TEST":
				this.visitUnitTestTest(outline);
				break;
			case "UNKNOWN":
				this.visitUnknown(outline);
				break;
			default:
				this.logger.error(`Unknown Outline item! ${outline?.element?.kind}`);
		}
	}

	protected visitClass(outline: Outline): void { this.visitChildren(outline); }
	protected visitClassTypeAlias(outline: Outline): void { this.visitChildren(outline); }
	protected visitCompilationUnit(outline: Outline): void { this.visitChildren(outline); }
	protected visitConstructor(outline: Outline): void { this.visitChildren(outline); }
	protected visitContructorInvocation(outline: Outline): void { this.visitChildren(outline); }
	protected visitEnum(outline: Outline): void { this.visitChildren(outline); }
	protected visitEnumConstant(outline: Outline): void { this.visitChildren(outline); }
	protected visitExtension(outline: Outline): void { this.visitChildren(outline); }
	protected visitField(outline: Outline): void { this.visitChildren(outline); }
	protected visitFile(outline: Outline): void { this.visitChildren(outline); }
	protected visitFunction(outline: Outline): void { this.visitChildren(outline); }
	protected visitFunctionInvocation(outline: Outline): void { this.visitChildren(outline); }
	protected visitFunctionTypeAlias(outline: Outline): void { this.visitChildren(outline); }
	protected visitGetter(outline: Outline): void { this.visitChildren(outline); }
	protected visitLabel(outline: Outline): void { this.visitChildren(outline); }
	protected visitLibrary(outline: Outline): void { this.visitChildren(outline); }
	protected visitLocalVariable(outline: Outline): void { this.visitChildren(outline); }
	protected visitMethod(outline: Outline): void { this.visitChildren(outline); }
	protected visitMixin(outline: Outline): void { this.visitChildren(outline); }
	protected visitParameter(outline: Outline): void { this.visitChildren(outline); }
	protected visitPrefix(outline: Outline): void { this.visitChildren(outline); }
	protected visitSetter(outline: Outline): void { this.visitChildren(outline); }
	protected visitTopLevelVariable(outline: Outline): void { this.visitChildren(outline); }
	protected visitTypeAlias(outline: Outline): void { this.visitChildren(outline); }
	protected visitTypeParameter(outline: Outline): void { this.visitChildren(outline); }
	protected visitUnitTestGroup(outline: Outline): void { this.visitChildren(outline); }
	protected visitUnitTestTest(outline: Outline): void { this.visitChildren(outline); }
	protected visitUnknown(outline: Outline): void { this.visitChildren(outline); }
}

export class TestOutlineVisitor extends OutlineVisitor {
	constructor(logger: Logger, private readonly file: string) {
		super(logger);
	}

	public readonly tests: TestOutlineInfo[] = [];
	public readonly testsByLine: Record<number, TestOutlineInfo[]> = {};

	private readonly segments: TestNameSegment[] = [];

	private topLevelMain: Outline | undefined;
	private isInsideTopLevelMain = false;

	public override visit(outline: Outline) {
		this.tests.length = 0;
		this.segments.length = 0;
		this.topLevelMain = undefined;
		for (const line of Object.keys(this.testsByLine)) {
			delete this.testsByLine[parseInt(line)];
		}

		super.visit(outline);
	}

	protected override visitCompilationUnit(outline: Outline) {
		this.topLevelMain = outline.children?.find(
			(child) => child.element.kind === "FUNCTION" && child.element.name === "main",
		);
		super.visitCompilationUnit(outline);
	}

	protected override visitFunction(outline: Outline) {
		const wasInsideTopLevelMain = this.isInsideTopLevelMain;
		this.isInsideTopLevelMain = outline === this.topLevelMain;
		try {
			super.visitFunction(outline);
		} finally {
			this.isInsideTopLevelMain = wasInsideTopLevelMain;
		}
	}

	protected override visitUnitTestTest(outline: Outline) {
		this.addTest(outline, super.visitUnitTestTest.bind(this));
	}
	protected override visitUnitTestGroup(outline: Outline) {
		this.addTest(outline, super.visitUnitTestGroup.bind(this));
	}

	private addTest(outline: Outline, base: (outline: Outline) => void) {
		const parsedName = parseTestNameFromOutline(outline.element.name);
		if (!parsedName || !outline.element.range)
			return;
		const isGroup = outline.element.kind === "UNIT_TEST_GROUP";
		if (!parsedName.name && !isGroup)
			return;

		this.segments.push(parsedName);
		try {
			// Skip recording unnamed `group('', ...)` wrappers while keeping their empty segment
			// so child full names still match `package:test` runtime names and `--name` filters.
			if (parsedName.name) {
				const segments = this.segments.slice();
				const fullName = segments.map((segment) => segment.name).join(" ");
				const isDynamic = segments.some((segment) => segment.isDynamic);
				const range = outline.codeRange || outline.range || (outline.element ? outline.element.range : undefined);
				const info = {
					isDynamic,
					segments,
					isOutlineNodeNotFromMainFunction: !this.isInsideTopLevelMain,
					file: this.file,
					fullName,
					isGroup,
					range,
				};
				this.tests.push(info);
				if (range) {
					if (!this.testsByLine[range.start.line])
						this.testsByLine[range.start.line] = [];
					this.testsByLine[range.start.line].push(info);
				}
			}
			base.bind(this)(outline);
		} finally {
			this.segments.pop();
		}
	}
}

export interface TestOutlineInfo {
	isDynamic?: boolean;
	segments?: TestNameSegment[];
	isOutlineNodeNotFromMainFunction: boolean;
	fullName: string;
	file: string;
	isGroup: boolean;
	range: Range;
}

export class ClassOutlineVisitor extends OutlineVisitor {
	public readonly classes: ClassInfo[] = [];
	protected override visitClass(outline: Outline) {
		this.addClass(outline);
		super.visitClass(outline);
	}

	protected override visitMixin(outline: Outline) {
		this.addClass(outline);
		super.visitMixin(outline);
	}

	private addClass(outline: Outline) {
		if (!outline.element?.range || !outline.element.name)
			return;
		this.classes.push({
			className: outline.element.name,
			codeRange: outline.codeRange,
			elementKind: outline.element.kind,
			range: outline.range,
		});
	}
}

interface ClassInfo {
	className: string;
	elementKind: string;
	range: Range;
	codeRange: Range;
}

