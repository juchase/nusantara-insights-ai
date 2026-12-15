import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nextCli = path.join(root, "node_modules", "next", "dist", "bin", "next");
const workerEntry = path.join(root, "script", "keyword-summary-stage-worker.mjs");
const shutdownGraceMs = 85_000;

if (!existsSync(nextCli)) {
  console.error("[dev-local] Next.js belum terpasang. Jalankan npm install terlebih dahulu.");
  process.exit(1);
}
if (!existsSync(workerEntry)) {
  console.error("[dev-local] Entry point keyword worker tidak ditemukan:", workerEntry);
  process.exit(1);
}

const children = new Map();
let shuttingDown = false;
let requestedExitCode = 0;

function start(name, executable, args) {
  console.log(`[dev-local] starting ${name}`);
  const child = spawn(executable, args, {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    windowsHide: false,
  });
  children.set(name, child);
  child.once("error", (error) => {
    console.error(`[dev-local] ${name} failed to start:`, error.message);
    void shutdown(1);
  });
  child.once("exit", (code, signal) => {
    children.delete(name);
    if (!shuttingDown) {
      const exitCode = typeof code === "number" ? code : 1;
      console.error(`[dev-local] ${name} exited unexpectedly (code=${code}, signal=${signal ?? "none"})`);
      void shutdown(exitCode || 1);
    }
  });
  return child;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("exit", finish);
  });
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  requestedExitCode = exitCode;
  console.log("[dev-local] stopping local services; keyword worker gets time to drain active work...");

  const activeChildren = [...children.entries()];
  for (const [, child] of activeChildren) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }

  await Promise.all(activeChildren.map(async ([name, child]) => {
    const grace = name === "keyword-worker" ? shutdownGraceMs : 10_000;
    await waitForExit(child, grace);
    if (child.exitCode === null && child.signalCode === null) {
      console.warn(`[dev-local] ${name} did not stop within ${grace}ms; forcing termination.`);
      child.kill("SIGKILL");
      await waitForExit(child, 5_000);
    }
  }));

  console.log("[dev-local] all local services stopped.");
  process.exitCode = requestedExitCode;
}

process.once("SIGINT", () => { void shutdown(0); });
process.once("SIGTERM", () => { void shutdown(0); });

// Keep exactly one worker owner: do not also start this worker from FastAPI.
start("keyword-worker", process.execPath, ["--env-file=.env", workerEntry]);
start("next", process.execPath, [nextCli, "dev", "--turbo"]);
