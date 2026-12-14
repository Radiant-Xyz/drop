import { spawn } from "node:child_process";
import { readCasProcessLines } from "./process-lines.ts";

/** The helper owns an OS-backed pool lease through both its commands and the
 * parent's database publication. EOF releases it; a surviving child keeps it. */
export async function openCasWriterSession(
  binary: string,
  store: string,
  wait = false,
) {
  const child = spawn(
    binary,
    ["cas", "session", "--store", store, ...(wait ? ["--wait"] : [])],
    { shell: false, stdio: ["pipe", "pipe", "pipe"] },
  );
  let failure: Error | undefined;
  let exitError: Error | undefined;
  let pending:
    | {
        resolve: (lines: string[]) => void;
        reject: (error: Error) => void;
        output: (line: string) => void;
        lines: string[];
      }
    | undefined;
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  let ready = false;
  let closed = false;
  const prepared = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const errors: string[] = [];
  const stop = (error: Error) => {
    failure = error;
    child.kill("SIGTERM");
  };
  const exited = new Promise<void>((resolve) => {
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code, signal) => {
      closed = true;
      const error =
        failure ??
        new Error(
          `CAS writer stopped (${signal ?? code}): ${errors.slice(-5).join(" | ")}`,
        );
      if (code !== 0 || signal) exitError = error;
      if (!ready) readyReject(error);
      pending?.reject(error);
      pending = undefined;
      resolve();
    });
  });
  const line = (line: string) => {
    try {
      if (line === "CAS_SESSION_READY") {
        ready = true;
        readyResolve();
        return;
      }
      if (line.startsWith("CAS_SESSION_RESULT ")) {
        if (!pending) throw new Error("Unexpected CAS session result");
        const result = JSON.parse(line.slice(19));
        const request = pending;
        pending = undefined;
        if (result.ok === true) request.resolve(request.lines);
        else
          request.reject(
            new Error(
              typeof result.error === "string"
                ? result.error
                : "CAS command failed",
            ),
          );
        return;
      }
      if (pending) {
        pending.lines.push(line);
        pending.output(line);
      } else {
        errors.push(line);
        if (errors.length > 5) errors.shift();
      }
    } catch (error) {
      stop(
        error instanceof Error ? error : new Error("Invalid CAS writer output"),
      );
    }
  };
  readCasProcessLines(child.stdout, line).on("error", stop);
  readCasProcessLines(child.stderr, line).on("error", stop);
  child.stdin.on("error", stop);
  await prepared;
  return {
    child,
    get running() {
      return pending !== undefined;
    },
    run(
      args: string[],
      input: string | undefined,
      output: (line: string) => void,
    ): Promise<string[]> {
      if (closed)
        return Promise.reject(new Error("CAS writer is no longer available"));
      if (pending)
        return Promise.reject(
          new Error("CAS writer already has a command in progress"),
        );
      const encoded = JSON.stringify({ args, input });
      if (Buffer.byteLength(encoded) > 1024 * 1024)
        return Promise.reject(new Error("CAS command exceeds 1 MiB"));
      return new Promise((resolve, reject) => {
        pending = { resolve, reject, output, lines: [] };
        child.stdin.write(encoded + "\n");
      });
    },
    async close() {
      if (!closed) child.stdin.end();
      await exited;
      if (failure) throw failure;
      if (exitError) throw exitError;
    },
  };
}
