// Run the tracked speed-fold regression through TypeScript without touching
// the ignored legacy .tmp output path. Each invocation compiles into its own
// OS temp directory (so parallel runs cannot collide) and always cleans it up.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "agenthud-speed-tests-"));
let exitCode = 0;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

try {
  const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
  const tsconfig = join(root, "scripts", "tsconfig.speed.json");
  const compiled = run(
    process.execPath,
    [tscBin, "-p", tsconfig, "--outDir", work],
  );
  if (compiled.status !== 0) {
    process.stderr.write(compiled.stdout);
    process.stderr.write(compiled.stderr);
    throw new Error(
      `TypeScript compilation failed with exit code ${compiled.status}`,
    );
  }

  // The repository is ESM ("type": "module"), while tsconfig.speed.json emits
  // CommonJS. A package boundary inside the temp directory makes Node treat
  // the emitted .js files as CommonJS on every platform.
  writeFileSync(
    join(work, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const entry = join(work, "scripts", "verify-speed-folds.js");
  const executed = run(process.execPath, [entry], { stdio: "inherit" });
  if (executed.status !== 0) {
    throw new Error(
      `Speed regression failed with exit code ${executed.status}`,
    );
  }
  console.log(
    "Speed desktop regression passed: verify-speed-folds.ts compiled as CommonJS in an isolated temp directory.",
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}

process.exitCode = exitCode;
