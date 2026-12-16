import assert from "node:assert/strict";
import test from "node:test";
import { WindowsProcessTreeTracker } from "../e2e/process-tree.mjs";

const proc = (pid, parentPid, createdAt = "2026-12-01T00:00:00.000Z") => ({ pid, parentPid, createdAt });

test("normal parent exit with no descendants is accepted", async () => {
  let rows = [proc(100, 1)];
  const tracker = new WindowsProcessTreeTracker({
    rootPid: 100,
    capture: async () => rows,
    terminate: async () => assert.fail("an already exited tree should not be terminated"),
    stopTimeoutMs: 50,
  });
  await tracker.sample();
  rows = [];
  await tracker.stop();
});

test("an exited parent does not hide a previously observed descendant", async () => {
  let rows = [proc(200, 1), proc(201, 200, "2026-12-01T00:00:01.000Z")];
  const terminated = [];
  const tracker = new WindowsProcessTreeTracker({
    rootPid: 200,
    capture: async () => rows,
    terminate: async (instance) => {
      terminated.push(instance.pid);
      rows = rows.filter((row) => row.pid !== instance.pid);
    },
    stopTimeoutMs: 100,
    pollIntervalMs: 5,
  });
  await tracker.sample();
  rows = [proc(201, 200, "2026-12-01T00:00:01.000Z")];
  await tracker.stop();
  assert.deepEqual(terminated, [201]);
});

test("a live parent and its descendants are terminated and verified", async () => {
  let rows = [proc(300, 1), proc(301, 300, "2026-12-01T00:00:01.000Z")];
  const terminated = [];
  const tracker = new WindowsProcessTreeTracker({
    rootPid: 300,
    capture: async () => rows,
    terminate: async (instance) => {
      terminated.push(instance.pid);
      rows = rows.filter((row) => row.pid !== instance.pid);
    },
    stopTimeoutMs: 100,
    pollIntervalMs: 5,
  });
  await tracker.sample();
  await tracker.stop();
  assert.deepEqual(terminated, [301, 300]);
});

test("cleanup reports a process tree that cannot be verified as stopped", async () => {
  const rows = [proc(400, 1)];
  const tracker = new WindowsProcessTreeTracker({
    rootPid: 400,
    capture: async () => rows,
    terminate: async () => {},
    stopTimeoutMs: 30,
    pollIntervalMs: 5,
  });
  await tracker.sample();
  await assert.rejects(tracker.stop(), /Could not confirm termination of runner process tree: 400/);
});
