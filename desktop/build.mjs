import fs from "fs";
import process from "process";
import childProcess from "child_process";
import createLogger from "pino";
import { fileURLToPath } from "node:url";

const OUTPUT = "./.output";
const logger = createLogger({ transport: { target: "pino-pretty" } });

export async function run(command, args, opts) {
  const output = childProcess.spawn(command, args, opts);
  output.stdout.on("data", (data) => {
    process.stdout.write(data);
  });
  output.stderr.on("data", (data) => {
    process.stderr.write(data);
  });

  return await new Promise((resolve, reject) => {
    output.on("error", (err) => reject(err));
    output.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${signal ?? `exit ${code}`})`));
    });
  });
}

async function build() {
  const views = fs.readdirSync(".").filter((view) => {
    const expectedPath = `./${view}/package.json`;
    return fs.existsSync(expectedPath);
  });

  fs.mkdirSync(OUTPUT, { recursive: true });

  for (const view of views) {
    const loggerChild = logger.child({});
    process.chdir(`./${view}`);

    loggerChild.info(`Install deps for "${view}"`);
    await run("pnpm", ["install", "--frozen-lockfile"], {
      shell: process.platform === "win32",
    });

    loggerChild.info(`Building "${view}"`);
    await run("pnpm", ["run", "build"], {
      shell: process.platform === "win32",
      env: { ...process.env, NUXT_APP_BASE_URL: `/${view}/` },
    });

    process.chdir("..");

    fs.cpSync(`./${view}/.output/public`, `${OUTPUT}/${view}`, {
      recursive: true,
    });
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])
) {
  await build();
}
