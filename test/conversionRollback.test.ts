import assert from "node:assert/strict";
import { writeFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { harness, LAST } from "./support/usabilityHarness.js";

test("completed conversion survives a final backup metadata save failure", async (t) => {
  const h = await harness(t, { "ready.txt": "original" });
  let completedUpdates = 0;
  h.beforeStateUpdate((key, value) => {
    if (
      key === "autoEncoding.protectedConversionBackup" &&
      value === undefined &&
      ++completedUpdates === 2
    ) {
      throw new Error("PRIVATE_EXCEPTION_DETAIL");
    }
  });
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  h.confirmations.push("Convert");
  assert.equal(
    await h.command("convertFile", h.uri("ready.txt")),
    true,
    JSON.stringify({ messages: h.messages, picks: h.shownPicks, completedUpdates }),
  );
  assert.equal(completedUpdates, 2);
  assert.deepEqual(
    await readFile(h.uri("ready.txt").fsPath),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("original")]),
  );
  const session = h.state.get("autoEncoding.lastConversionBackup") as string;
  const backupFiles = await readdir(fileURLToPath(session));
  assert.ok(backupFiles.includes("000001.bin"));
  assert.equal(
    (await readFile(path.join(fileURLToPath(session), "000001.bin"))).toString(),
    "original",
  );
  assert.ok(
    h.messages.some((message) => message.includes("Converted 1 file(s)") && message.includes("Could not save backup metadata")),
  );
  assert.ok(h.messages.every((message) => !message.includes("PRIVATE_EXCEPTION_DETAIL")));
});

const PROTECTED = "autoEncoding.protectedConversionBackup";

async function staleAfterBackupRegistration(
  t: TestContext,
  failure: (key: string, value: unknown, prev: string) => void,
) {
  const h = await harness(t, { "a.txt": "alpha", "b.txt": "beta" });
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  assert.equal(await h.command("convertFile", h.uri("a.txt")), true, JSON.stringify(h.messages));
  const prev = h.state.get(LAST) as string;
  let staled = false;
  h.beforeStateUpdate((key, value) => {
    if (!staled && key === LAST && typeof value === "string" && value !== prev) {
      staled = true;
      h.edit("b.txt", "edited");
    }
    failure(key, value, prev);
  });
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  const converted = await h.command("convertFile", h.uri("b.txt"));
  return { h, prev, converted };
}

test("stale target after backup registration keeps the previous conversion undoable when the pointer rollback keeps failing", async (t) => {
  const { h, prev, converted } = await staleAfterBackupRegistration(t, (key, value, prev) => {
    if (key === LAST && value === prev) throw new Error("PRIVATE_EXCEPTION_DETAIL");
  });
  assert.equal(converted, false);
  assert.ok(
    h.messages.some(
      (message) =>
        message.includes("Conversion failed.") &&
        message.includes("Could not save backup metadata") &&
        message.includes(fileURLToPath(prev)),
    ),
    JSON.stringify(h.messages),
  );
  assert.ok(h.messages.every((message) => !message.includes("PRIVATE_EXCEPTION_DETAIL")));
  assert.equal((await readFile(h.uri("b.txt").fsPath)).toString(), "beta");
  assert.ok((await readdir(fileURLToPath(prev))).includes("000001.bin"));
  assert.notEqual(h.state.get(LAST), prev);
  h.confirmations.push("Undo");
  await h.command("undoLastConversion");
  assert.equal((await readFile(h.uri("a.txt").fsPath)).toString(), "alpha");
  assert.equal(h.state.get(LAST), undefined);
  assert.equal(h.state.get(PROTECTED), undefined);
  await h.command("undoLastConversion");
  assert.deepEqual(await readdir(path.join(h.uri("storage").fsPath, "conversion-backups")), []);
  assert.ok(h.messages.some((message) => message.includes("No previous conversion to undo")));
});

test("second-stage protected pointer rollback failure is reported and repaired by Undo", async (t) => {
  const { h, prev, converted } = await staleAfterBackupRegistration(t, (key, value) => {
    if (key === PROTECTED && value === undefined) throw new Error("PRIVATE_EXCEPTION_DETAIL");
  });
  assert.equal(converted, false);
  assert.ok(
    h.messages.some((message) => message.includes("Could not save backup metadata")),
    JSON.stringify(h.messages),
  );
  assert.ok(h.messages.every((message) => !message.includes("PRIVATE_EXCEPTION_DETAIL")));
  assert.equal(h.state.get(LAST), prev);
  assert.notEqual(h.state.get(LAST), h.state.get(PROTECTED));
  assert.ok((await readdir(fileURLToPath(prev))).includes("000001.bin"));
  h.beforeStateUpdate(() => undefined);
  h.confirmations.push("Undo");
  await h.command("undoLastConversion");
  assert.equal((await readFile(h.uri("a.txt").fsPath)).toString(), "alpha");
  assert.equal(h.state.get(LAST), undefined);
  assert.equal(h.state.get(PROTECTED), undefined);
  assert.deepEqual(await readdir(path.join(h.uri("storage").fsPath, "conversion-backups")), []);
});

test("a later conversion repairs a one-shot pointer rollback failure before replacing the previous backup", async (t) => {
  let failed = false;
  const { h, converted } = await staleAfterBackupRegistration(t, (key, value, prev) => {
    if (!failed && key === LAST && value === prev) {
      failed = true;
      throw new Error("PRIVATE_EXCEPTION_DETAIL");
    }
  });
  assert.equal(converted, false);
  assert.ok(
    h.messages.some((message) => message.includes("Could not save backup metadata")),
    JSON.stringify(h.messages),
  );
  h.beforeStateUpdate(() => undefined);
  await writeFile(h.uri("c.txt").fsPath, "gamma");
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  assert.equal(await h.command("convertFile", h.uri("c.txt")), true, JSON.stringify(h.messages));
  const sessions = await readdir(path.join(h.uri("storage").fsPath, "conversion-backups"));
  const last = fileURLToPath(h.state.get(LAST) as string);
  assert.deepEqual(sessions, [path.basename(last)]);
  assert.ok((await readdir(last)).some((name) => name.endsWith(".bin")));
});

test("a second stale conversion while the pointer is still stuck keeps the real previous conversion undoable", async (t) => {
  const { h, prev } = await staleAfterBackupRegistration(t, (key, value, prev) => {
    if (key === LAST && value === prev) throw new Error("PRIVATE_EXCEPTION_DETAIL");
  });
  const stuck = h.state.get(LAST) as string;
  await writeFile(h.uri("c.txt").fsPath, "gamma");
  let staled = false;
  h.beforeStateUpdate((key, value) => {
    if (!staled && key === LAST && typeof value === "string" && value !== prev && value !== stuck) {
      staled = true;
      h.edit("c.txt", "edited");
    }
    if (key === LAST && value === prev) throw new Error("PRIVATE_EXCEPTION_DETAIL");
  });
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  assert.equal(await h.command("convertFile", h.uri("c.txt")), false);
  assert.ok(
    h.messages.filter((message) => message.includes(fileURLToPath(prev))).length >= 2,
    JSON.stringify(h.messages),
  );
  h.confirmations.push("Undo");
  await h.command("undoLastConversion");
  assert.equal((await readFile(h.uri("a.txt").fsPath)).toString(), "alpha");
});

test("failure clearing protection after a write stops the batch and leaves it undoable", async (t) => {
  const h = await harness(t, { "batch/a.txt": "alpha", "batch/b.txt": "beta" });
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
    (items: Record<string, unknown>[]) =>
      items.sort((a, b) => String(a.label).localeCompare(String(b.label))),
  );
  h.confirmations.push("Convert");
  h.beforeStateUpdate((key, value) => {
    if (key === PROTECTED && value === undefined) throw new Error("metadata unavailable");
  });

  assert.equal(await h.command("convertFolder", h.uri("batch")), false);
  assert.ok(h.messages.some((message) =>
    message.includes("Converted 1 file(s)") &&
    message.includes("a.txt was written, but the backup metadata could not be finalized"),
  ));
  assert.ok(h.messages.every((message) => !message.includes("failed both writing")));
  assert.equal(await readFile(h.uri("batch/a.txt").fsPath, "utf8"), "\ufeffalpha");
  assert.equal(await readFile(h.uri("batch/b.txt").fsPath, "utf8"), "beta");
  const session = h.state.get(LAST);
  assert.ok(typeof session === "string");
  assert.equal(h.state.get(PROTECTED), session);
  assert.deepEqual((await readdir(fileURLToPath(session))).sort(), ["000001.bin", "000001.json"]);

  h.beforeStateUpdate(() => undefined);
  h.confirmations.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);
  assert.equal(await readFile(h.uri("batch/a.txt").fsPath, "utf8"), "alpha");
  assert.equal(h.state.get(LAST), undefined);
  assert.equal(h.state.get(PROTECTED), undefined);
});

test("an edit during restore protection skips the write and preserves a retryable backup", async (t) => {
  const h = await harness(t, { "a.txt": "alpha" });
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  assert.equal(await h.command("convertFile", h.uri("a.txt")), true);
  const session = h.state.get(LAST);
  assert.ok(typeof session === "string");
  const record = path.join(fileURLToPath(session), "000001.json");
  const before = await readFile(record);
  h.beforeStateUpdate((key, value) => {
    if (key === PROTECTED && value === session) h.edit("a.txt", "unsaved");
  });
  h.confirmations.push("Undo");
  assert.equal(await h.command("undoLastConversion"), false);
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "\ufeffalpha");
  assert.deepEqual(await readFile(record), before);
  assert.equal(h.state.get(PROTECTED), session);
  assert.equal(h.state.get(LAST), session);

  h.beforeStateUpdate(() => undefined);
  h.workspace.textDocuments = [];
  h.window.activeTextEditor = undefined;
  h.confirmations.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "alpha");
  assert.equal(h.state.get(LAST), undefined);
  assert.equal(h.state.get(PROTECTED), undefined);
});
