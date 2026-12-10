import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type BashOperations,
  type EditOperations,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";

interface SshConnection {
  remote: string;
  // Undefined means "not specified explicitly"; ssh then resolves the port
  // from ~/.ssh/config.
  port: number | undefined;
  remoteCwd: string;
  remoteHome: string;
  localCwd: string;
  localHome: string;
  sshArgs: string[];
}

interface SshCaptureOptions {
  stdin?: string | Buffer;
  timeoutSeconds?: number;
  signal?: AbortSignal;
}

interface StartingShell {
  marker: string;
  stdoutChunks: Buffer[];
  stderrChunks: Buffer[];
  timeoutHandle: NodeJS.Timeout;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface RunningCommand {
  startMarker: string;
  endMarker: string;
  timeout?: number;
  onData: (chunk: Buffer) => void;
  signal?: AbortSignal;
  aborted: boolean;
  timedOut: boolean;
  timeoutHandle?: NodeJS.Timeout;
  abortHandler?: () => void;
  stdoutChunks: Buffer[];
  stderrChunks: Buffer[];
  resolve: (value: { exitCode: number | null }) => void;
  reject: (error: Error) => void;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDelimitedShellOutput(
  stdoutText: string,
  startMarker: string,
  endMarker: string,
): { output: string; exitCode: number | null } | null {
  const text = stdoutText.replace(/\r\n/g, "\n");

  // Interactive shells may emit terminal control sequences immediately before
  // markers (for example OSC 3008 shell context or DECSCUSR cursor shape).
  // The markers contain a random per-command ID, so matching them anywhere is
  // safe and avoids requiring them to begin at a clean terminal line.
  // Tolerate a bare CR after the exit code (some PTYs emit \r without \n).
  const endRegex = new RegExp(`${escapeRegex(endMarker)}:(-?\\d+)(?=[\\r\\n]|$)`);
  const endMatch = endRegex.exec(text);
  if (!endMatch) {
    return null;
  }

  const endLineStart = endMatch.index;

  const startRegex = new RegExp(escapeRegex(startMarker), "g");
  let startLineEnd = 0;
  let foundStart = false;
  while (true) {
    const startMatch = startRegex.exec(text);
    if (!startMatch) break;

    const startMarkerStart = startMatch.index;
    if (startMarkerStart >= endLineStart) break;

    foundStart = true;
    startLineEnd = startMarkerStart + startMarker.length;
    if (text[startLineEnd] === "\n") {
      startLineEnd += 1;
    }
  }

  if (!foundStart) {
    return null;
  }

  const output = text.slice(startLineEnd, endLineStart);
  const parsedExitCode = Number(endMatch[1]);
  const exitCode = Number.isNaN(parsedExitCode) ? null : parsedExitCode;
  return { output, exitCode };
}

class CommandQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

function mapLocalPathToRemote(path: string, conn: SshConnection): string {
  if (path === conn.localCwd) return conn.remoteCwd;
  if (path.startsWith(`${conn.localCwd}/`)) {
    return `${conn.remoteCwd}${path.slice(conn.localCwd.length)}`;
  }
  if (path === conn.localHome) return conn.remoteHome;
  if (path.startsWith(`${conn.localHome}/`)) {
    return `${conn.remoteHome}${path.slice(conn.localHome.length)}`;
  }
  return path;
}

function findRemotePathSeparator(value: string): number {
  const colonIndex = value.lastIndexOf(":");
  if (colonIndex === -1) {
    return -1;
  }

  const remotePath = value.slice(colonIndex + 1).trim();
  if (remotePath.startsWith("/") || remotePath === "~" || remotePath.startsWith("~/")) {
    return colonIndex;
  }

  // Preserve host:relative-path for the common single-colon form, but avoid
  // mis-parsing IPv6 literals without an explicit remote path.
  if (value.indexOf(":") === colonIndex) {
    return colonIndex;
  }

  return -1;
}

function parseSshFlag(raw: string): { remote: string; remotePath?: string } {
  const value = raw.trim();
  if (!value) {
    throw new Error("--ssh requires a value like user@host or user@host:/remote/path");
  }

  const colonIndex = findRemotePathSeparator(value);
  if (colonIndex === -1) {
    return { remote: value };
  }

  const remote = value.slice(0, colonIndex).trim();
  const remotePath = value.slice(colonIndex + 1).trim();
  if (!remote) {
    throw new Error("Invalid --ssh value: missing remote host");
  }
  if (!remotePath) {
    throw new Error("Invalid --ssh value: empty remote path");
  }
  return { remote, remotePath };
}

function parseSshPort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid SSH port: ${value}`);
  }
  return parsed;
}

function buildSshBaseArgs(port: number | undefined, sshArgs: string[] = []): string[] {
  const args = ["-o", "BatchMode=yes", ...sshArgs];
  // Keep ~/.ssh/config as the source of truth for identity, ProxyJump,
  // multiplexing, and default port. This also lets pi-ssh reuse an existing
  // ControlMaster instead of opening a competing connection.
  if (port !== undefined) {
    args.push("-p", String(port));
  }
  return args;
}

async function resolveSshMultiplexArgs(remote: string, port: number | undefined, localHome: string): Promise<string[]> {
  const result = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
    const child = spawn("ssh", [...buildSshBaseArgs(port), "-G", remote], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({
      stdout: Buffer.concat(stdout).toString("utf-8"),
      stderr: Buffer.concat(stderr).toString("utf-8").trim(),
      exitCode,
    }));
  });

  if (result.exitCode !== 0) {
    throw new Error(result.stderr || `Failed to resolve SSH configuration for ${remote}`);
  }

  const settings = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) settings.set(line.slice(0, space), line.slice(space + 1).trim());
  }

  const args: string[] = [];
  const controlMaster = settings.get("controlmaster");
  const controlPersist = settings.get("controlpersist");
  const controlPath = settings.get("controlpath");

  if (!controlMaster || ["false", "no"].includes(controlMaster)) {
    args.push("-o", "ControlMaster=auto");
  }
  if (!controlPersist || ["false", "no", "0"].includes(controlPersist)) {
    args.push("-o", "ControlPersist=600");
  }
  if (!controlPath || controlPath === "none") {
    const sshDir = `${localHome}/.ssh`;
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    args.push("-o", `ControlPath=${sshDir}/pi-ssh-%C`);
  }

  return args;
}

function buildResolveRemotePathCommand(remotePath: string): string {
  if (remotePath === "~") {
    return 'cd -- "$HOME" && pwd';
  }
  if (remotePath.startsWith("~/")) {
    return `cd -- "$HOME"/${shellQuote(remotePath.slice(2))} && pwd`;
  }
  return `cd -- ${shellQuote(remotePath)} && pwd`;
}

async function sshCapture(
  remote: string,
  port: number | undefined,
  remoteCommand: string,
  options: SshCaptureOptions = {},
  sshArgs: string[] = [],
): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [...buildSshBaseArgs(port, sshArgs), remote, remoteCommand], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timeoutHandle =
      options.timeoutSeconds && options.timeoutSeconds > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, options.timeoutSeconds * 1000)
        : undefined;

    const onAbort = () => child.kill();
    if (options.signal) {
      if (options.signal.aborted) {
        child.kill();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (error) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      reject(error);
    });

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("close", (exitCode) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        exitCode,
        timedOut,
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

async function sshExec(
  remote: string,
  port: number | undefined,
  remoteCommand: string,
  options: SshCaptureOptions = {},
  sshArgs: string[] = [],
): Promise<Buffer> {
  const result = await sshCapture(remote, port, remoteCommand, options, sshArgs);
  if (result.timedOut) {
    throw new Error(`SSH command timed out after ${options.timeoutSeconds ?? 0}s`);
  }
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf-8").trim();
    const message = stderr || (result.exitCode === 255
      ? `SSH connection to ${remote} failed with exit code 255 and no diagnostic; test with: ssh ${remote} pwd`
      : `SSH command failed with exit code ${result.exitCode}`);
    throw new Error(message);
  }
  return result.stdout;
}

// Default timeout (5 minutes) prevents a single hung command from blocking
// the entire SSH command queue forever.
const DEFAULT_EXEC_TIMEOUT_SECONDS = 300;

class PersistentRemoteShell {
  private connection: SshConnection;
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: StartingShell | null = null;
  private running: RunningCommand | null = null;
  private disposed = false;
  // Incremental streaming state: tracks how many bytes of the normalized
  // (post-start-marker) output have already been sent via onData.
  private streamedBytes = 0;
  private seenStartMarker = false;
  // Position in the raw stdout text right after the start marker line.
  private startMarkerEnd = 0;

  constructor(connection: SshConnection) {
    this.connection = connection;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.starting) {
      const starting = this.starting;
      this.cleanupStarting();
      starting.reject(new Error("Remote shell disposed"));
    }
    if (this.running) {
      this.running.reject(new Error("Remote shell disposed"));
      this.running = null;
    }
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.child = null;
  }

  exec(command: string, cwd: string, options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number }): Promise<{ exitCode: number | null }> {
    return this.execOne(command, cwd, options);
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error("Remote shell is disposed");
    }
    if (this.child && !this.child.killed) {
      return;
    }

    const child = spawn("ssh", [...buildSshBaseArgs(this.connection.port, this.connection.sshArgs), "-tt", this.connection.remote], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.on("error", (error) => {
      const nextError = error instanceof Error ? error : new Error(String(error));
      if (this.starting) {
        const starting = this.starting;
        this.cleanupStarting();
        starting.reject(nextError);
      }
      if (this.running) {
        this.running.reject(nextError);
        this.cleanupRunning();
      }
    });

    child.on("close", () => {
      if (this.starting) {
        const starting = this.starting;
        const stderr = Buffer.concat(starting.stderrChunks).toString("utf-8").trim();
        this.cleanupStarting();
        starting.reject(new Error(stderr || "SSH shell closed during startup"));
      }
      if (this.running) {
        this.running.reject(new Error("SSH shell closed unexpectedly"));
        this.cleanupRunning();
      }
      this.child = null;
    });

    child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => this.handleStderr(chunk));

    this.child = child;
    const marker = `__PI_SSH_READY_${Date.now()}_${Math.random().toString(16).slice(2)}__`;
    const ready = new Promise<void>((resolve, reject) => {
      this.starting = {
        marker,
        stdoutChunks: [],
        stderrChunks: [],
        timeoutHandle: setTimeout(() => {
          const starting = this.starting;
          if (!starting) return;
          this.cleanupStarting();
          if (this.child && !this.child.killed) this.child.kill();
          starting.reject(new Error("SSH shell startup timed out"));
        }, 15_000),
        resolve,
        reject,
      };
    });

    this.child.stdin.write(
      "stty -echo isig intr '^C' 2>/dev/null || true; unset PROMPT_COMMAND 2>/dev/null || true; PS0=''; PS1=''; PS2=''; PROMPT=''; RPROMPT=''; " +
        "export PAGER=cat; export GIT_PAGER=cat; export GIT_TERMINAL_PROMPT=0; " +
        "if [ -n \"${ZSH_VERSION-}\" ]; then precmd_functions=(); preexec_functions=(); chpwd_functions=(); unset zle_bracketed_paste 2>/dev/null || true; fi; " +
        "if [ -n \"${BASH_VERSION-}\" ]; then bind 'set enable-bracketed-paste off' 2>/dev/null || true; fi; " +
        `cd -- ${shellQuote(this.connection.remoteCwd)}; printf '\\n%s\\n' ${shellQuote(marker)}\n`,
    );
    await ready;
  }

  private handleStdout(chunk: Buffer): void {
    if (this.starting) {
      const starting = this.starting;
      starting.stdoutChunks.push(chunk);
      const text = this.normalize(Buffer.concat(starting.stdoutChunks).toString("utf-8"));
      if (text.includes(`\n${starting.marker}\n`) || text.startsWith(`${starting.marker}\n`)) {
        this.cleanupStarting();
        starting.resolve();
      }
      return;
    }

    const running = this.running;
    if (!running) return;
    running.stdoutChunks.push(chunk);
    this.streamIncremental();
    this.tryCompleteRunning();
  }

  private handleStderr(chunk: Buffer): void {
    if (this.starting) {
      this.starting.stderrChunks.push(chunk);
      return;
    }
    const running = this.running;
    if (!running) return;
    running.stderrChunks.push(chunk);
  }

  private cleanupStarting(): void {
    if (!this.starting) return;
    clearTimeout(this.starting.timeoutHandle);
    this.starting = null;
  }

  /**
   * Normalize raw PTY output the same way parseDelimitedShellOutput does:
   * replace \r\n with \n. Bare \r is left intact so byte counts match
   * the parsed output exactly.
   */
  private normalize(text: string): string {
    return text.replace(/\r\n/g, "\n");
  }

  /**
   * Stream output incrementally to onData as it arrives, rather than
   * waiting for the command to complete. This enables live progress
   * in the TUI (tool_execution_update events).
   *
   * Works on normalized text so the bytes sent match parseDelimitedShellOutput
   * output exactly, allowing correct "remaining" calculation at completion.
   */
  private streamIncremental(): void {
    const running = this.running;
    if (!running) return;

    const rawText = Buffer.concat(running.stdoutChunks).toString("utf-8");
    const text = this.normalize(rawText);

    // Wait until we've seen the start marker before streaming anything
    if (!this.seenStartMarker) {
      const markerIndex = text.indexOf(running.startMarker);
      if (markerIndex < 0) return;
      this.seenStartMarker = true;
      this.startMarkerEnd = markerIndex + running.startMarker.length;
      if (text[this.startMarkerEnd] === "\n") this.startMarkerEnd += 1;
      this.streamedBytes = 0;
    }

    // Extract the output region: everything after the start marker
    const outputSoFar = text.slice(this.startMarkerEnd);

    // Hold back the last 1-2 lines to avoid streaming partial end markers.
    // The end marker looks like: __PI_SSH_DONE_<id>__:<exitcode>
    // Find the last newline that's safe to stream up to.
    const endMarkerPrefix = "__PI_SSH_DONE_";
    let safeLen = outputSoFar.length;

    // Walk back from the end to find lines that might be (partial) end markers
    const lastNl = outputSoFar.lastIndexOf("\n");
    if (lastNl >= 0) {
      const tailLine = outputSoFar.slice(lastNl + 1);
      if (tailLine.length === 0 || tailLine.includes(endMarkerPrefix) || endMarkerPrefix.startsWith(tailLine.trimEnd())) {
        // The incomplete last line might be a marker; hold it back
        safeLen = lastNl + 1;
      }
      // Also check the last complete line
      if (safeLen === lastNl + 1) {
        const prevNl = outputSoFar.lastIndexOf("\n", lastNl - 1);
        const lastCompleteLine = outputSoFar.slice(prevNl + 1, lastNl);
        if (lastCompleteLine.includes(endMarkerPrefix)) {
          safeLen = Math.max(0, prevNl + 1);
        }
      }
    } else {
      // No newline at all yet — could be a partial marker, hold everything back
      if (outputSoFar.includes(endMarkerPrefix) || endMarkerPrefix.startsWith(outputSoFar.trimEnd())) {
        safeLen = 0;
      }
    }

    // Shell integrations may append control sequences after the complete end
    // marker, making it no longer appear to be the final line. Never stream
    // the randomized marker or anything following it.
    const completeEndMarker = outputSoFar.indexOf(running.endMarker);
    if (completeEndMarker >= 0) {
      safeLen = Math.min(safeLen, completeEndMarker);
    }

    if (safeLen > this.streamedBytes) {
      const newData = outputSoFar.slice(this.streamedBytes, safeLen);
      if (newData.length > 0) {
        running.onData(Buffer.from(newData, "utf-8"));
        this.streamedBytes = safeLen;
      }
    }
  }

  private tryCompleteRunning(): void {
    const running = this.running;
    if (!running) return;

    const rawText = Buffer.concat(running.stdoutChunks).toString("utf-8");
    const parsed = parseDelimitedShellOutput(rawText, running.startMarker, running.endMarker);
    if (!parsed) return;

    // parsed.output is the normalized output between markers.
    // Send any bytes we haven't streamed yet (the held-back tail).
    const fullOutput = parsed.output;
    if (this.streamedBytes < fullOutput.length) {
      const remaining = fullOutput.slice(this.streamedBytes);
      running.onData(Buffer.from(remaining, "utf-8"));
    }

    // Also send stderr (merged at the end, matching original behavior)
    const stderr = Buffer.concat(running.stderrChunks);
    if (stderr.length > 0) {
      running.onData(stderr);
    }

    const exitCode = parsed.exitCode;
    const timedOut = running.timedOut;
    const aborted = running.aborted;
    const timeout = running.timeout;

    this.cleanupRunning();

    if (timedOut) {
      running.reject(new Error(`timeout:${timeout}`));
      return;
    }
    if (aborted) {
      running.reject(new Error("aborted"));
      return;
    }

    running.resolve({ exitCode });
  }

  private cleanupRunning(): void {
    if (!this.running) return;
    if (this.running.timeoutHandle) clearTimeout(this.running.timeoutHandle);
    if (this.running.signal && this.running.abortHandler) {
      this.running.signal.removeEventListener("abort", this.running.abortHandler);
    }
    this.running = null;
  }

  private interruptCurrentCommand(): void {
    if (!this.child || this.child.killed) return;
    // Send Ctrl-C to remote TTY; this interrupts the foreground command
    // but keeps the SSH shell session alive.
    this.child.stdin.write("\x03");
  }

  private async execOne(
    command: string,
    cwd: string,
    options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
  ): Promise<{ exitCode: number | null }> {
    await this.ensureStarted();
    if (!this.child || this.child.killed) {
      throw new Error("Failed to start persistent SSH shell");
    }

    const unique = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const startMarker = `__PI_SSH_BEGIN_${unique}__`;
    const endMarker = `__PI_SSH_DONE_${unique}__`;
    const remoteCwd = mapLocalPathToRemote(cwd, this.connection);

    // Redirect stdin from /dev/null so commands that accidentally read from
    // stdin (e.g., bare `wc`, `read`, `cat` without args) get EOF immediately
    // instead of blocking forever on the PTY. Shell pipelines still work
    // because the pipe overrides stdin for downstream commands.
    //
    // If the command contains newlines (e.g. multi-line git commit -m "..."),
    // base64-encode it so the entire wrapper stays on a single PTY line.
    // Otherwise the PTY interprets embedded newlines as separate command
    // submissions and the end marker is never reached, hanging the session.
    const needsEncoding = command.includes("\n");
    const execPart = needsEncoding
      ? `eval "$(printf '%s' '${Buffer.from(command).toString("base64")}' | base64 -d)"`
      : `{ ${command}; }`;

    const wrappedCommand = [
      `printf '${startMarker}\\n'`,
      `if cd -- ${shellQuote(remoteCwd)}; then ${execPart} </dev/null; __pi_ec=$?; else __pi_ec=$?; fi`,
      `printf '\\n${endMarker}:%s\\n' \"$__pi_ec\"`,
    ].join("; ");

    // Reset incremental streaming state for the new command
    this.streamedBytes = 0;
    this.seenStartMarker = false;
    this.startMarkerEnd = 0;

    // Apply default timeout if none specified, so a hung command can't
    // block the queue forever
    const effectiveTimeout = options.timeout ?? DEFAULT_EXEC_TIMEOUT_SECONDS;

    return new Promise((resolve, reject) => {
      const running: RunningCommand = {
        startMarker,
        endMarker,
        timeout: effectiveTimeout,
        onData: options.onData,
        signal: options.signal,
        aborted: false,
        timedOut: false,
        stdoutChunks: [],
        stderrChunks: [],
        resolve,
        reject,
      };

      if (effectiveTimeout > 0) {
        running.timeoutHandle = setTimeout(() => {
          running.timedOut = true;
          this.interruptCurrentCommand();

          // Do not wait forever for a marker from a shell whose output cannot be parsed.
          setTimeout(() => {
            if (this.running !== running) return;
            if (this.child && !this.child.killed) this.child.kill();
            this.cleanupRunning();
            running.reject(new Error(`timeout:${effectiveTimeout}`));
          }, 500);
        }, effectiveTimeout * 1000);
      }

      if (options.signal) {
        running.abortHandler = () => {
          running.aborted = true;
          this.interruptCurrentCommand();

          // A Ctrl-C over a raw PTY interrupts the foreground command, but
          // bash often aborts the rest of the `;`-joined wrapper instead of
          // continuing to the end-marker printf. Reject promptly so an
          // interrupted command cannot hang until the 300s timeout.
          setTimeout(() => {
            if (this.running !== running) return;
            this.cleanupRunning();
            running.reject(new Error("aborted"));
          }, 500);
        };

        if (options.signal.aborted) {
          running.abortHandler();
        } else {
          options.signal.addEventListener("abort", running.abortHandler, { once: true });
        }
      }

      this.running = running;
      this.child?.stdin.write(`${wrappedCommand}\n`);
    });
  }
}

const PERSISTENT_WRITE_MAX_BYTES = 256 * 1024;

interface RemoteTransport {
  dispose(): Promise<void>;
  exec(
    command: string,
    cwd: string,
    options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
  ): Promise<{ exitCode: number | null }>;
  readFile(remotePath: string): Promise<Buffer>;
  ensureReadable(remotePath: string): Promise<void>;
  ensureReadableWritable(remotePath: string): Promise<void>;
  detectImageMimeType(remotePath: string): Promise<string | null>;
  mkdir(remoteDir: string): Promise<void>;
  writeFile(remotePath: string, content: Buffer): Promise<void>;
}

function remoteDirname(path: string): string {
  const slashIndex = path.lastIndexOf("/");
  if (slashIndex <= 0) return "/";
  return path.slice(0, slashIndex);
}

class SshTransport implements RemoteTransport {
  private connection: SshConnection;
  private shell: PersistentRemoteShell;
  private queue = new CommandQueue();

  constructor(connection: SshConnection) {
    this.connection = connection;
    this.shell = new PersistentRemoteShell(connection);
  }

  async dispose(): Promise<void> {
    await this.shell.dispose();
  }

  exec(
    command: string,
    cwd: string,
    options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
  ): Promise<{ exitCode: number | null }> {
    return this.queue.enqueue(() => this.shell.exec(command, cwd, options));
  }

  async readFile(remotePath: string): Promise<Buffer> {
    // Read files over a one-shot SSH exec so bytes are preserved exactly.
    // The persistent shell runs through a PTY and normalizes output for
    // streaming, which is fine for text commands but corrupts binary reads.
    return this.queue.enqueue(() =>
      sshExec(this.connection.remote, this.connection.port, `cat -- ${shellQuote(remotePath)}`, {
        timeoutSeconds: DEFAULT_EXEC_TIMEOUT_SECONDS,
      }, this.connection.sshArgs),
    );
  }

  async ensureReadable(remotePath: string): Promise<void> {
    await this.runChecked(`test -r ${shellQuote(remotePath)}`);
  }

  async ensureReadableWritable(remotePath: string): Promise<void> {
    await this.runChecked(`test -r ${shellQuote(remotePath)} && test -w ${shellQuote(remotePath)}`);
  }

  async detectImageMimeType(remotePath: string): Promise<string | null> {
    const result = await this.capture(`file --mime-type -b -- ${shellQuote(remotePath)} 2>/dev/null || true`);
    const mime = result.output.toString("utf-8").trim();
    if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mime)) {
      return mime;
    }
    return null;
  }

  async mkdir(remoteDir: string): Promise<void> {
    await this.runChecked(`mkdir -p -- ${shellQuote(remoteDir)}`);
  }

  async writeFile(remotePath: string, content: Buffer): Promise<void> {
    if (content.length <= PERSISTENT_WRITE_MAX_BYTES) {
      const remoteDir = remoteDirname(remotePath);
      const encodedContent = content.toString("base64");
      const command = [
        `mkdir -p -- ${shellQuote(remoteDir)}`,
        `printf '%s' ${shellQuote(encodedContent)} | base64 -d > ${shellQuote(remotePath)}`,
      ].join(" && ");

      try {
        await this.runChecked(command);
        return;
      } catch {
        // fall through to one-shot streaming fallback
      }
    }

    await this.queue.enqueue(async () => {
      const remoteDir = remoteDirname(remotePath);
      const command = [`mkdir -p -- ${shellQuote(remoteDir)}`, `cat > ${shellQuote(remotePath)}`].join(" && ");
      await sshExec(this.connection.remote, this.connection.port, command, {
        stdin: content,
      }, this.connection.sshArgs);
    });
  }

  private async capture(
    command: string,
    options: { timeout?: number; signal?: AbortSignal } = {},
  ): Promise<{ exitCode: number | null; output: Buffer }> {
    return this.queue.enqueue(async () => {
      const outputChunks: Buffer[] = [];
      const result = await this.shell.exec(command, this.connection.localCwd, {
        timeout: options.timeout,
        signal: options.signal,
        onData: (data) => {
          outputChunks.push(data);
        },
      });
      return {
        exitCode: result.exitCode,
        output: Buffer.concat(outputChunks),
      };
    });
  }

  private async runChecked(command: string, timeout?: number): Promise<Buffer> {
    const result = await this.capture(command, { timeout });
    if (result.exitCode !== 0) {
      const stderr = result.output.toString("utf-8").trim();
      throw new Error(stderr || `SSH command failed with exit code ${result.exitCode}`);
    }
    return result.output;
  }
}

function createRemoteReadOps(conn: SshConnection, transport: RemoteTransport): ReadOperations {
  return {
    readFile: async (absolutePath) => {
      const remotePath = mapLocalPathToRemote(absolutePath, conn);
      return transport.readFile(remotePath);
    },
    access: async (absolutePath) => {
      const remotePath = mapLocalPathToRemote(absolutePath, conn);
      await transport.ensureReadable(remotePath);
    },
    detectImageMimeType: async (absolutePath) => {
      const remotePath = mapLocalPathToRemote(absolutePath, conn);
      try {
        return await transport.detectImageMimeType(remotePath);
      } catch {
        return null;
      }
    },
  };
}

function createRemoteWriteOps(conn: SshConnection, transport: RemoteTransport): WriteOperations {
  return {
    mkdir: async (absoluteDir) => {
      const remoteDir = mapLocalPathToRemote(absoluteDir, conn);
      await transport.mkdir(remoteDir);
    },
    writeFile: async (absolutePath, content) => {
      const remotePath = mapLocalPathToRemote(absolutePath, conn);
      await transport.writeFile(remotePath, Buffer.from(content, "utf-8"));
    },
  };
}

function createRemoteEditOps(conn: SshConnection, transport: RemoteTransport): EditOperations {
  const readOps = createRemoteReadOps(conn, transport);
  const writeOps = createRemoteWriteOps(conn, transport);

  return {
    readFile: readOps.readFile,
    writeFile: writeOps.writeFile,
    access: async (absolutePath) => {
      const remotePath = mapLocalPathToRemote(absolutePath, conn);
      await transport.ensureReadableWritable(remotePath);
    },
  };
}

function createRemoteBashOps(transport: RemoteTransport): BashOperations {
  return {
    exec: (command, cwd, { onData, signal, timeout }) => {
      return transport.exec(command, cwd, { onData, signal, timeout });
    },
  };
}

async function resolveSshConnection(rawFlag: string, localCwd: string, localHome: string, port: number | undefined): Promise<SshConnection> {
  const parsed = parseSshFlag(rawFlag);
  const sshArgs = await resolveSshMultiplexArgs(parsed.remote, port, localHome);

  const remoteHomeBuffer = await sshExec(parsed.remote, port, 'printf "%s" "$HOME"', {
    timeoutSeconds: 15,
  }, sshArgs);
  const remoteHome = remoteHomeBuffer.toString("utf-8").trim();

  if (!remoteHome) {
    throw new Error("Failed to detect remote HOME");
  }

  if (!parsed.remotePath) {
    const remotePwd = await sshExec(parsed.remote, port, "pwd", { timeoutSeconds: 15 }, sshArgs);
    return {
      remote: parsed.remote,
      port,
      remoteCwd: remotePwd.toString("utf-8").trim(),
      remoteHome,
      localCwd,
      localHome,
      sshArgs,
    };
  }

  const resolvedPath = await sshExec(parsed.remote, port, buildResolveRemotePathCommand(parsed.remotePath), {
    timeoutSeconds: 15,
  }, sshArgs);

  return {
    remote: parsed.remote,
    port,
    remoteCwd: resolvedPath.toString("utf-8").trim(),
    remoteHome,
    localCwd,
    localHome,
    sshArgs,
  };
}

export type SubagentRunnerName = "pi" | "agy" | "codex" | "kilo" | "claude" | "opencode";

const SUBAGENT_RUNNERS: readonly SubagentRunnerName[] = ["pi", "agy", "codex", "kilo", "claude", "opencode"];
const SUBAGENT_READONLY_RULES = [
  "STRICT READ-ONLY DIAGNOSTIC SUBAGENT.",
  "Do NOT edit/write files, do NOT run mutating DB queries (SELECT only), do NOT restart services.",
  "Investigate the root cause on the target server and reply ONLY with concise markdown:",
  "## Root Cause",
  "## Evidence (relevant log/traceback/query snippets)",
  "## Affected Files (file paths and line numbers)",
  "## Local Repro Steps (how to reproduce and validate locally)",
].join("\n");

// ponytail: lightweight tokenizer for `/ssh-subagent [--agent=X] [--remote] [--continue|-c] <target> <prompt>`
function parseSshSubagentArgs(raw: string): {
  agent: SubagentRunnerName;
  remote: boolean;
  continueSession: boolean;
  target: string;
  prompt: string;
} {
  let agent: SubagentRunnerName = "pi";
  let remote = false;
  let continueSession = false;
  let rest = raw.trim();

  while (rest.startsWith("-")) {
    const eqMatch = rest.match(/^--agent=([^\s]+)\s*/);
    if (eqMatch) {
      const candidate = eqMatch[1] as SubagentRunnerName;
      if (!SUBAGENT_RUNNERS.includes(candidate)) {
        throw new Error(`Unknown agent "${candidate}". Supported: ${SUBAGENT_RUNNERS.join(", ")}`);
      }
      agent = candidate;
      rest = rest.slice(eqMatch[0].length);
      continue;
    }

    const spMatch = rest.match(/^(?:--agent|-a)\s+([^\s]+)\s*/);
    if (spMatch) {
      const candidate = spMatch[1] as SubagentRunnerName;
      if (!SUBAGENT_RUNNERS.includes(candidate)) {
        throw new Error(`Unknown agent "${candidate}". Supported: ${SUBAGENT_RUNNERS.join(", ")}`);
      }
      agent = candidate;
      rest = rest.slice(spMatch[0].length);
      continue;
    }

    const remoteMatch = rest.match(/^--remote(?:\s+|$)/);
    if (remoteMatch) {
      remote = true;
      rest = rest.slice(remoteMatch[0].length);
      continue;
    }

    const continueMatch = rest.match(/^(?:--continue|-c)(?:\s+|$)/);
    if (continueMatch) {
      continueSession = true;
      rest = rest.slice(continueMatch[0].length);
      continue;
    }

    break;
  }

  const targetMatch = rest.match(/^([^\s]+)\s+([\s\S]+)$/);
  if (!targetMatch) {
    throw new Error(
      `Usage: /ssh-subagent [--agent=${SUBAGENT_RUNNERS.join("|")}] [--remote] [--continue|-c] <ssh-target> <prompt>`,
    );
  }

  const target = targetMatch[1];
  const prompt = targetMatch[2].trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
  if (!prompt) {
    throw new Error("Prompt cannot be empty");
  }
  return { agent, remote, continueSession, target, prompt };
}

function getSubagentSessionPath(target: string): string {
  const dir = join(homedir(), ".pi", "agent", "sessions", "ssh-subagent");
  mkdirSync(dir, { recursive: true });
  const slug = target.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return join(dir, `${slug}.jsonl`);
}

function listSshConfigHosts(): string[] {
  try {
    const content = readFileSync(join(homedir(), ".ssh", "config"), "utf-8");
    const hosts = new Set<string>();
    for (const line of content.split(/\r?\n/)) {
      const match = line.match(/^\s*Host\s+(.+)$/i);
      if (!match) continue;
      for (const token of match[1].trim().split(/\s+/)) {
        if (!token || token.includes("*") || token.includes("?") || token.startsWith("!")) continue;
        hosts.add(token);
      }
    }
    return [...hosts];
  } catch {
    return [];
  }
}

function buildSubagentInvocation(options: {
  agent: SubagentRunnerName;
  remote: boolean;
  continueSession: boolean;
  target: string;
  prompt: string;
}): { command: string; args: string[] } {
  const { agent, remote, continueSession, target, prompt } = options;

  if (remote) {
    const fullPrompt = continueSession ? prompt : `${SUBAGENT_READONLY_RULES}\n\nTask:\n${prompt}`;
    const remoteCmdMap: Record<SubagentRunnerName, string> = {
      pi: `pi ${continueSession ? "-c" : "--no-session"} -p ${shellQuote(fullPrompt)}`,
      agy: `agy ${continueSession ? "-c " : ""}-p ${shellQuote(fullPrompt)}`,
      codex: continueSession
        ? `codex exec resume --last ${shellQuote(fullPrompt)}`
        : `codex exec -s read-only ${shellQuote(fullPrompt)}`,
      kilo: `kilo run ${continueSession ? "--continue " : ""}${shellQuote(fullPrompt)}`,
      claude: `claude ${continueSession ? "-c " : ""}-p ${shellQuote(fullPrompt)}`,
      opencode: `opencode run ${continueSession ? "--continue " : ""}${shellQuote(fullPrompt)}`,
    };
    return {
      command: "ssh",
      args: ["-o", "BatchMode=yes", target, remoteCmdMap[agent]],
    };
  }

  if (agent === "pi") {
    const sessionPath = getSubagentSessionPath(target);
    if (!continueSession) {
      try {
        unlinkSync(sessionPath);
      } catch {
        // no previous session for this target
      }
    }
    return {
      command: "pi",
      args: [
        "--ssh",
        target,
        "--ssh-readonly",
        "--session",
        sessionPath,
        "-p",
        "--append-system-prompt",
        SUBAGENT_READONLY_RULES,
        prompt,
      ],
    };
  }

  const localSshPrompt = continueSession
    ? prompt
    : [
        SUBAGENT_READONLY_RULES,
        `Target SSH host: ${target}`,
        `Run read-only diagnostic commands via: ssh -o BatchMode=yes ${target} "<command>"`,
        "",
        `Task:\n${prompt}`,
      ].join("\n");

  switch (agent) {
    case "agy":
      return { command: "agy", args: continueSession ? ["-c", "-p", localSshPrompt] : ["-p", localSshPrompt] };
    case "codex":
      return {
        command: "codex",
        args: continueSession ? ["exec", "resume", "--last", localSshPrompt] : ["exec", localSshPrompt],
      };
    case "kilo":
      return { command: "kilo", args: continueSession ? ["run", "--continue", localSshPrompt] : ["run", localSshPrompt] };
    case "claude":
      return { command: "claude", args: continueSession ? ["-c", "-p", localSshPrompt] : ["-p", localSshPrompt] };
    case "opencode":
      return {
        command: "opencode",
        args: continueSession ? ["run", "--continue", localSshPrompt] : ["run", localSshPrompt],
      };
  }
}

async function runSshSubagent(options: {
  agent: SubagentRunnerName;
  remote: boolean;
  continueSession: boolean;
  target: string;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ output: string; exitCode: number | null }> {
  const { command, args } = buildSubagentInvocation(options);
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill("SIGTERM");
      reject(new Error("ssh-subagent aborted"));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill("SIGTERM");
      reject(new Error(`ssh-subagent timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to spawn "${command}": ${error.message}`));
    });

    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();
      if (options.agent === "pi" && !options.remote && /pi-ssh failed to connect:/i.test(`${stdout}\n${stderr}`)) {
        const line = `${stdout}\n${stderr}`.split(/\r?\n/).find((l) => /pi-ssh failed to connect:/i.test(l)) ?? stderr;
        reject(new Error(line.trim()));
        return;
      }
      const output = stdout || stderr || "(no output)";
      resolve({ output, exitCode });
    });
  });
}

export default function piSshExtension(pi: ExtensionAPI): void {
  pi.registerFlag("ssh", {
    description: "SSH target as user@host or user@host:/absolute/remote/path",
    type: "string",
  });
  pi.registerFlag("ssh-port", {
    description: "SSH port (default: from ~/.ssh/config, else 22)",
    type: "string",
  });
  pi.registerFlag("ssh-readonly", {
    description: "Restrict SSH workspace to read-only tools (ssh_read, ssh_bash)",
    type: "boolean",
  });

  const localCwd = process.cwd();
  const localHome = homedir();

  const localRead = createReadTool(localCwd);
  const localWrite = createWriteTool(localCwd);
  const localEdit = createEditTool(localCwd);
  const localBash = createBashTool(localCwd);

  let connection: SshConnection | null = null;
  let transport: SshTransport | null = null;
  let remoteContextSection = "";
  let previousActiveTools: string[] | null = null;
  const sshCommandQueue = new CommandQueue();

  const remoteToolNames = [
    "ssh_read", "ssh_write", "ssh_edit", "ssh_bash",
    "local_read", "local_write", "local_edit", "local_bash",
  ];
  const remoteReadonlyToolNames = ["ssh_read", "ssh_bash"];
  const remoteToolNameSet = new Set(remoteToolNames);
  const localWorkspaceToolNames = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);
  const requireRemote = (): { connection: SshConnection; transport: SshTransport } => {
    if (!connection || !transport) {
      throw new Error("SSH workspace is not connected");
    }
    return { connection, transport };
  };

  const latestUserText = (ctx: { sessionManager: { getBranch(): readonly unknown[] } }): string => {
    const entries = ctx.sessionManager.getBranch();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (entry.type !== "message" || entry.message?.role !== "user") continue;
      const content = entry.message.content;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .filter((item): item is { type: string; text?: string } =>
          typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text")
        .map((item) => item.text ?? "")
        .join("\n");
    }
    return "";
  };

  const requireLocalPathRequest = (ctx: { sessionManager: { getBranch(): readonly unknown[] } }, path: string) => {
    const userText = latestUserText(ctx);
    if (!/\blokal\b/i.test(userText)) {
      throw new Error("local_* requires the word 'lokal' in the latest user request");
    }
    if (!isAbsolute(path)) {
      throw new Error("local_* requires an absolute local path");
    }
    if (!userText.includes(path)) {
      throw new Error(`local_* requires the exact path in the latest user request: ${path}`);
    }
  };

  const requireLocalCommandRequest = (ctx: { sessionManager: { getBranch(): readonly unknown[] } }, command: string) => {
    const userText = latestUserText(ctx);
    if (!/\blokal\b/i.test(userText)) {
      throw new Error("local_bash requires the word 'lokal' in the latest user request");
    }
    const commandPaths = [...command.matchAll(/\/[^\s\"'`|;&<>]+/g)]
      .map((match) => match[0].replace(/[),;]+$/, ""))
      .filter(isAbsolute);
    if (!commandPaths.some((path) => userText.includes(path))) {
      throw new Error("local_bash requires an absolute path shared by the latest user request and command");
    }
  };

  pi.registerTool({
    ...localRead,
    name: "local_read",
    label: "local read",
    defaultActive: false,
    description: "Read a file from the local machine while an SSH workspace is active.",
    promptSnippet: "Read a file from the local machine while working in an SSH workspace",
    promptGuidelines: [
      "Use local_read only when the latest user request contains the word lokal and the exact absolute local path. Use ssh_read otherwise.",
    ],
    async execute(id, params, signal, onUpdate, ctx) {
      requireLocalPathRequest(ctx, params.path);
      return localRead.execute(id, params, signal, onUpdate, ctx);
    },
  });

  pi.registerTool({
    ...localWrite,
    name: "local_write",
    label: "local write",
    defaultActive: false,
    description: "Write a file on the local machine while an SSH workspace is active.",
    promptSnippet: "Write a file on the local machine while working in an SSH workspace",
    promptGuidelines: [
      "Use local_write only when the latest user request contains the word lokal and the exact absolute local path. Use ssh_write otherwise.",
    ],
    async execute(id, params, signal, onUpdate, ctx) {
      requireLocalPathRequest(ctx, params.path);
      return localWrite.execute(id, params, signal, onUpdate, ctx);
    },
  });

  pi.registerTool({
    ...localEdit,
    name: "local_edit",
    label: "local edit",
    defaultActive: false,
    description: "Edit a file on the local machine while an SSH workspace is active.",
    promptSnippet: "Edit a file on the local machine while working in an SSH workspace",
    promptGuidelines: [
      "Use local_edit only when the latest user request contains the word lokal and the exact absolute local path. Use ssh_edit otherwise.",
    ],
    async execute(id, params, signal, onUpdate, ctx) {
      requireLocalPathRequest(ctx, params.path);
      return localEdit.execute(id, params, signal, onUpdate, ctx);
    },
  });

  pi.registerTool({
    ...localBash,
    name: "local_bash",
    label: "local bash",
    defaultActive: false,
    description: "Run a shell command on the local machine while an SSH workspace is active.",
    promptSnippet: "Run a shell command on the local machine while working in an SSH workspace",
    promptGuidelines: [
      "Use local_bash only when the latest user request contains the word lokal and an absolute path also present in the command. Use ssh_bash otherwise.",
    ],
    async execute(id, params, signal, onUpdate, ctx) {
      requireLocalCommandRequest(ctx, params.command);
      return localBash.execute(id, params, signal, onUpdate, ctx);
    },
  });

  pi.registerTool({
    ...localRead,
    name: "ssh_read",
    label: "read",
    defaultActive: false,
    promptSnippet: "Read a file from the active SSH workspace",
    promptGuidelines: ["Use ssh_read instead of read for files in the active SSH workspace."],
    async execute(id, params, signal, onUpdate) {
      const remote = requireRemote();
      const tool = createReadTool(localCwd, { operations: createRemoteReadOps(remote.connection, remote.transport) });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localWrite,
    name: "ssh_write",
    label: "write",
    defaultActive: false,
    promptSnippet: "Write a file in the active SSH workspace",
    promptGuidelines: ["Use ssh_write instead of write for files in the active SSH workspace."],
    async execute(id, params, signal, onUpdate) {
      const remote = requireRemote();
      const tool = createWriteTool(localCwd, { operations: createRemoteWriteOps(remote.connection, remote.transport) });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localEdit,
    name: "ssh_edit",
    label: "edit",
    defaultActive: false,
    promptSnippet: "Edit a file in the active SSH workspace",
    promptGuidelines: ["Use ssh_edit instead of edit for files in the active SSH workspace."],
    async execute(id, params, signal, onUpdate) {
      const remote = requireRemote();
      const tool = createEditTool(localCwd, { operations: createRemoteEditOps(remote.connection, remote.transport) });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localBash,
    name: "ssh_bash",
    label: "bash",
    defaultActive: false,
    promptSnippet: "Run a shell command in the active SSH workspace",
    promptGuidelines: [
      "Use ssh_bash instead of bash for commands in the active SSH workspace.",
      "Use ssh_bash for remote searching and listing because local grep, find, and ls are disabled in SSH mode.",
    ],
    async execute(id, params, signal, onUpdate) {
      const remote = requireRemote();
      const tool = createBashTool(localCwd, { operations: createRemoteBashOps(remote.transport) });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  const notify = (ctx: ExtensionContext, message: string, level: "info" | "error" = "info") => {
    if (ctx.hasUI) ctx.ui.notify(message, level);
    else console.log(message);
  };

  const loadRemoteContext = async (conn: SshConnection, nextTransport: SshTransport, ctx: ExtensionContext): Promise<string> => {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      try {
        const content = (await nextTransport.readFile(`${conn.remoteCwd}/${name}`)).toString("utf-8").trim();
        if (!content) continue;
        if (ctx.hasUI) ctx.ui.notify(`Loaded remote context file: ${name}`, "info");
        return `\n\n# Remote Project Context\n\n## ${conn.remoteCwd}/${name}\n\n${content}\n`;
      } catch {
        // not found, try next
      }
    }
    return "";
  };

  const connect = async (target: string, port: number | undefined, ctx: ExtensionContext) => {
    const nextConnection = await resolveSshConnection(target, localCwd, localHome, port);
    const nextTransport = new SshTransport(nextConnection);

    try {
      const nextRemoteContextSection = await loadRemoteContext(nextConnection, nextTransport, ctx);
      const oldTransport = transport;

      const readonlyMode = Boolean(pi.getFlag("ssh-readonly"));
      const activeRemoteTools = readonlyMode ? remoteReadonlyToolNames : remoteToolNames;

      if (!previousActiveTools) previousActiveTools = pi.getActiveTools();
      connection = nextConnection;
      transport = nextTransport;
      remoteContextSection = nextRemoteContextSection;
      pi.setActiveTools([
        ...previousActiveTools.filter((name) => !localWorkspaceToolNames.has(name) && !remoteToolNameSet.has(name)),
        ...activeRemoteTools,
      ]);

      if (oldTransport) await oldTransport.dispose();

      const portSuffix = nextConnection.port !== undefined ? ` (port ${nextConnection.port})` : "";
      const message = `pi-ssh enabled: ${nextConnection.remote}:${nextConnection.remoteCwd}${portSuffix}`;
      if (ctx.hasUI) {
        ctx.ui.setStatus(
          "pi-ssh",
          ctx.ui.theme.fg("accent", `SSH ${nextConnection.remote}:${nextConnection.remoteCwd}${portSuffix}`),
        );
      }
      notify(ctx, message);
    } catch (error) {
      await nextTransport.dispose();
      throw error;
    }
  };

  const disconnect = async (ctx: ExtensionContext, announce = true) => {
    if (transport) await transport.dispose();
    transport = null;
    connection = null;
    remoteContextSection = "";
    if (previousActiveTools) {
      pi.setActiveTools(previousActiveTools);
      previousActiveTools = null;
    }
    if (ctx.hasUI) ctx.ui.setStatus("pi-ssh", undefined);
    if (announce) notify(ctx, "pi-ssh disabled; local workspace tools restored");
  };

  pi.registerTool({
    name: "ssh_subagent",
    label: "ssh subagent",
    description:
      "Spawn an isolated read-only diagnostic subagent targeting a remote SSH host and return a structured root-cause report for local validation.",
    promptSnippet: "Investigate a root cause on a remote SSH host in an isolated read-only subagent",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "SSH host alias from ~/.ssh/config or user@host[:/path]" },
        prompt: { type: "string", description: "Diagnostic question or issue to investigate on the remote host" },
        agent: {
          type: "string",
          enum: [...SUBAGENT_RUNNERS],
          description: "Subagent CLI runner (default: pi)",
        },
        remote: {
          type: "boolean",
          description: "Run the selected agent binary directly on the remote host over SSH (default: false)",
        },
        continue: {
          type: "boolean",
          description: "Continue the previous subagent session for this target (default: false)",
        },
      },
      required: ["target", "prompt"],
    } as any,
    async execute(
      _id,
      params: { target: string; prompt: string; agent?: SubagentRunnerName; remote?: boolean; continue?: boolean },
      signal,
    ) {
      const agent = params.agent ?? "pi";
      if (!SUBAGENT_RUNNERS.includes(agent)) {
        throw new Error(`Unknown agent "${agent}". Supported: ${SUBAGENT_RUNNERS.join(", ")}`);
      }
      const result = await runSshSubagent({
        agent,
        remote: Boolean(params.remote),
        continueSession: Boolean(params.continue),
        target: params.target,
        prompt: params.prompt,
        signal,
      });
      const header = `[ssh-subagent agent=${agent}${params.remote ? " remote" : ""}${params.continue ? " continue" : ""} target=${params.target} exit=${result.exitCode ?? "null"}]`;
      return {
        content: [{ type: "text" as const, text: `${header}\n\n${result.output}` }],
        details: {
          agent,
          remote: Boolean(params.remote),
          continue: Boolean(params.continue),
          target: params.target,
          exitCode: result.exitCode,
        },
      };
    },
  });

  pi.registerCommand("ssh-subagent", {
    description: "Run an isolated read-only diagnostic subagent against an SSH host",
    getArgumentCompletions: (prefix) => {
      const candidates = prefix.startsWith("-")
        ? [...SUBAGENT_RUNNERS.map((name) => `--agent=${name}`), "--continue", "--remote"]
        : listSshConfigHosts();
      const matched = candidates.filter((value) => value.startsWith(prefix));
      return matched.length > 0 ? matched.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      let parsed: ReturnType<typeof parseSshSubagentArgs>;
      try {
        parsed = parseSshSubagentArgs(args);
      } catch (error) {
        notify(ctx, error instanceof Error ? error.message : String(error), "error");
        return;
      }

      const modeLabel = `${parsed.agent}${parsed.remote ? ":remote" : ""}${parsed.continueSession ? ":continue" : ""}`;
      notify(ctx, `ssh-subagent [${modeLabel}] -> ${parsed.target} running...`);

      try {
        const result = await runSshSubagent(parsed);
        const header = `### SSH Subagent Report (${modeLabel} -> ${parsed.target}, exit=${result.exitCode ?? "null"})`;
        pi.sendMessage(
          {
            customType: "pi-ssh-subagent",
            content: `${header}\n\n${result.output}`,
            display: true,
          },
          { triggerTurn: false },
        );
        notify(ctx, `ssh-subagent [${modeLabel}] -> ${parsed.target} done`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notify(ctx, `ssh-subagent failed: ${message}`, "error");
      }
    },
  });

  pi.registerCommand("ssh", {
    description: "Connect to, inspect, or leave an SSH workspace",
    getArgumentCompletions: (prefix) => {
      const items = ["status", "off"].filter((value) => value.startsWith(prefix));
      return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      await sshCommandQueue.enqueue(async () => {
        const value = args.trim().replace(/^(['"])(.*)\1$/, "$2");

        if (!value || value === "status") {
          if (!connection) {
            notify(ctx, "pi-ssh status: local workspace");
            return;
          }
          const portSuffix = connection.port !== undefined ? ` (port ${connection.port})` : "";
          notify(ctx, `pi-ssh status: ${connection.remote}:${connection.remoteCwd}${portSuffix}`);
          return;
        }

        if (["off", "disconnect", "local"].includes(value)) {
          await disconnect(ctx);
          return;
        }

        try {
          notify(ctx, `pi-ssh connecting: ${value}`);
          await connect(value, undefined, ctx);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          notify(ctx, `pi-ssh failed to connect: ${message}`, "error");
        }
      });
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const flag = pi.getFlag("ssh") as string | undefined;
    if (!flag) return;

    try {
      await sshCommandQueue.enqueue(() =>
        connect(flag, parseSshPort(pi.getFlag("ssh-port") as string | undefined), ctx),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(ctx, `pi-ssh failed to connect: ${message}`, "error");
      throw error;
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await sshCommandQueue.enqueue(() => disconnect(ctx, false));
  });

  pi.on("user_bash", () => {
    if (!transport) return;
    return { operations: createRemoteBashOps(transport) };
  });

  pi.on("before_agent_start", async (event) => {
    const conn = connection;
    if (!conn) return;

    const localPrefix = `Current working directory: ${localCwd}`;
    const remotePrefix = `Current working directory: ${conn.remoteCwd} (via SSH ${conn.remote}${conn.port !== undefined ? `, port ${conn.port}` : ""})`;

    if (!event.systemPrompt.includes(localPrefix)) return;
    let modified = event.systemPrompt.replace(localPrefix, remotePrefix);
    if (remoteContextSection) {
      modified += remoteContextSection;
    }
    return {
      systemPrompt: modified,
    };
  });
}
