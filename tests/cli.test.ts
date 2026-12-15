import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

let tempHome: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "moltui-cli-test-"));
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

function runCli(script: string, args: string[]) {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, "run", script, ...args],
    env: { ...process.env, MOLTUI_HOME: tempHome },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("molt-task CLI", () => {
  test("prints help for --help and -h", () => {
    const res1 = runCli("src/task-cli.ts", ["--help"]);
    expect(res1.exitCode).toBe(0);
    expect(res1.stdout).toContain("molt-tasks");
    expect(res1.stdout).toContain("delete <id>");

    const res2 = runCli("src/task-cli.ts", ["-h"]);
    expect(res2.exitCode).toBe(0);
  });

  test("supports full add, list --json, wip, done, update, and delete workflow", () => {
    const addRes = runCli("src/task-cli.ts", [
      "add",
      "Ship tests",
      "--priority",
      "high",
      "--tag",
      "cli",
      "--tag",
      "qa",
      "--due",
      "2026-12-31",
    ]);
    expect(addRes.exitCode).toBe(0);

    const listRes = runCli("src/task-cli.ts", ["list", "--json"]);
    expect(listRes.exitCode).toBe(0);
    const tasks = JSON.parse(listRes.stdout) as Array<{ id: string; title: string; status: string; tags: string[]; dueDate: string }>;
    expect(tasks).toHaveLength(1);
    const id = tasks[0]!.id;
    expect(tasks[0]!.tags).toEqual(["cli", "qa"]);
    expect(tasks[0]!.dueDate).toBe("2026-12-31");

    expect(runCli("src/task-cli.ts", ["wip"]).exitCode).toBe(0);
    expect(runCli("src/task-cli.ts", ["update", id, "--title", "Shipped tests"]).exitCode).toBe(0);
    expect(runCli("src/task-cli.ts", ["done", id]).exitCode).toBe(0);

    const afterDone = JSON.parse(runCli("src/task-cli.ts", ["list", "--status", "done", "--json"]).stdout);
    expect(afterDone).toHaveLength(1);
    expect(afterDone[0].title).toBe("Shipped tests");

    const delRes = runCli("src/task-cli.ts", ["delete", id]);
    expect(delRes.exitCode).toBe(0);
    expect(JSON.parse(runCli("src/task-cli.ts", ["list", "--json"]).stdout)).toEqual([]);
  });

  test("rejects invalid dates, missing flag values, and empty updates", () => {
    const badDate = runCli("src/task-cli.ts", ["add", "Bad date", "--due", "2026-02-31"]);
    expect(badDate.exitCode).toBe(1);
    expect(badDate.stderr).toContain("Invalid due date");

    const missingVal = runCli("src/task-cli.ts", ["add", "Missing val", "--priority", "--tag", "x"]);
    expect(missingVal.exitCode).toBe(1);
    expect(missingVal.stderr).toContain("requires a value");

    const emptyUpdate = runCli("src/task-cli.ts", ["update", "some-id"]);
    expect(emptyUpdate.exitCode).toBe(1);
    expect(emptyUpdate.stderr).toContain("No fields provided");
  });
});

describe("molt-learn CLI", () => {
  test("prints help for --help and supports add, list --json, and remove with flags in any order", () => {
    const helpRes = runCli("src/learn-cli.ts", ["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("molt-learn");

    const addRes = runCli("src/learn-cli.ts", [
      "add",
      "--agent",
      "roboki",
      "--type",
      "avoid",
      "--strength",
      "5",
      "Never use hashtags",
    ]);
    expect(addRes.exitCode).toBe(0);

    const listRes = runCli("src/learn-cli.ts", ["list", "--agent", "roboki", "--json"]);
    expect(listRes.exitCode).toBe(0);
    const items = JSON.parse(listRes.stdout) as Array<{ id: string; lesson: string; strength: number }>;
    expect(items).toHaveLength(1);
    expect(items[0]!.lesson).toBe("Never use hashtags");
    expect(items[0]!.strength).toBe(5);

    const rmRes = runCli("src/learn-cli.ts", ["remove", "--agent", "roboki", items[0]!.id]);
    expect(rmRes.exitCode).toBe(0);
    expect(JSON.parse(runCli("src/learn-cli.ts", ["list", "--agent", "roboki", "--json"]).stdout)).toEqual([]);
  });

  test("rejects non-numeric and out-of-range strength values", () => {
    const nanStrength = runCli("src/learn-cli.ts", [
      "add",
      "Test lesson",
      "--agent",
      "roboki",
      "--strength",
      "high",
    ]);
    expect(nanStrength.exitCode).toBe(1);
    expect(nanStrength.stderr).toContain("Invalid strength");

    const outOfRange = runCli("src/learn-cli.ts", [
      "add",
      "Test lesson",
      "--agent",
      "roboki",
      "--strength",
      "9",
    ]);
    expect(outOfRange.exitCode).toBe(1);
    expect(outOfRange.stderr).toContain("Invalid strength");
  });
});
