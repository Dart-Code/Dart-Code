import { SpawnedProcess } from "../../shared/interfaces";
import { ProcessExitCodes, StdIOService } from "../../shared/services/stdio_service";
import { logger } from "../helpers";

export class FakeProcessStdIOService<T> extends StdIOService<T> {
	public readonly unhandledMessages: string[] = [];
	public readonly notifications: T[] = [];
	public readonly sentMessages: string[] = [];
	public readonly exitEvents: ProcessExitCodes[] = [];
	public notifyRequestAfterExitCount = 0;

	public get hasProcessExited(): boolean {
		return this.processExited;
	}

	constructor(treatCarriageReturnsAsNewlines = false) {
		super(logger, undefined, undefined, undefined, treatCarriageReturnsAsNewlines, undefined);
	}

	protected shouldHandleMessage(message: string): boolean {
		return message.startsWith("{") && message.trim().endsWith("}");
	}

	protected override processUnhandledMessage(message: string): void {
		this.unhandledMessages.push(message);
	}

	protected handleNotification(notification: T): void {
		this.notifications.push(notification);
	}

	protected override notifyRequestAfterExit(): void {
		this.notifyRequestAfterExitCount++;
	}

	protected override handleExit(code: number | null, signal: NodeJS.Signals | null): void {
		this.exitEvents.push({ code, signal });
		super.handleExit(code, signal);
	}

	protected override createProcess() {
		// Don't really spawn a process.
	}

	public attachFakeProcess(proc: SpawnedProcess) {
		this.process = proc;
		this.registerProcessListeners(proc);
		proc.on("error", (error) => this.handleError(error));
	}

	public callCreateProcess(binPath: string, workingDirectory?: string) {
		super.createProcess(workingDirectory, binPath, [], {});
	}

	public callSendRequest<TReq, TResp>(method: string, params?: TReq): Promise<TResp> {
		return this.sendRequest(method, params);
	}

	public callSendMessage(json: string) {
		this.sendMessage(json);
	}

	public sendStdOut(data: string | Buffer) {
		this.handleStdOut(data);
	}

	public sendStdErr(data: string | Buffer) {
		this.handleStdErr(data);
	}

	public sendExit(code: number | null, signal: NodeJS.Signals | null) {
		this.handleExit(code, signal);
	}

	public sendError(error: Error) {
		this.handleError(error);
	}
}
