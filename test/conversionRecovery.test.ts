import assert from "node:assert/strict";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { harness, LAST } from "./support/usabilityHarness.js";

const PROTECTED = "autoEncoding.protectedConversionBackup";

async function convertPair(t: TestContext) {
  const h = await harness(t, { "batch/a.txt": "alpha", "batch/b.txt": "bravo" });
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
    (items: Record<string, unknown>[]) =>
      items.sort((a, b) => String(a.label).localeCompare(String(b.label))),
  );
  h.confirmations.push("Convert");
  assert.equal(await h.command("convertFolder", h.uri("batch")), true);
  const session = h.state.get(LAST);
  assert.ok(typeof session === "string");
  const undo = () => {
    h.confirmations.push("Undo");
    return h.command("undoLastConversion");
  };
  return {
    h, session, undo,
    backup: (name: string) => path.join(fileURLToPath(session), name),
    a: h.uri("batch/a.txt").fsPath,
    b: h.uri("batch/b.txt").fsPath,
  };
}

test("missing metadata preserves the orphaned original and allows repair", async (t) => {
  const { h, session, undo, backup, a, b } = await convertPair(t);
  const metadata = backup("000002.json");
  const record = await readFile(metadata);
  await unlink(metadata);
  assert.equal(await undo(), true);
  assert.equal(await readFile(a, "utf8"), "alpha");
  assert.equal(await readFile(b, "utf8"), "\ufeffbravo");
  assert.equal(h.state.get(LAST), session);
  assert.equal(h.state.get(PROTECTED), session);
  assert.equal(await readFile(backup("000002.bin"), "utf8"), "bravo");
  assert.ok(h.messages.some((m) => m.includes(fileURLToPath(session))));
  await writeFile(metadata, record);
  assert.equal(await undo(), true);
  assert.equal(await readFile(b, "utf8"), "bravo");
  assert.equal(h.state.get(LAST), undefined);
  assert.equal(h.state.get(PROTECTED), undefined);
});

test("partial undo never offers to overwrite later edits to a restored file", async (t) => {
  const { h, undo, a, b } = await convertPair(t);
  const converted = await readFile(b);
  await writeFile(b, "later");
  assert.equal(await undo(), true);
  assert.equal(await readFile(a, "utf8"), "alpha");
  await writeFile(a, "edits");
  await writeFile(b, converted);
  assert.equal(await undo(), true);
  assert.equal(h.messages.some((m) => m.includes("Replace the current contents")), false);
  assert.equal(await readFile(a, "utf8"), "edits");
  assert.equal(await readFile(b, "utf8"), "bravo");
  assert.equal(h.state.get(LAST), undefined);
});

test("undo accepts matching backup pairs with gaps in their serial numbers", async (t) => {
  const { h, backup, undo } = await convertPair(t);
  const record = await readFile(backup("000002.json"), "utf8");
  await rename(backup("000002.bin"), backup("000003.bin"));
  await unlink(backup("000002.json"));
  await writeFile(backup("000003.json"), record.replace("000002.bin", "000003.bin"));
  assert.equal(await undo(), true);
  assert.equal(h.state.get(LAST), undefined);
});

test("an empty backup stays protected and reports its location", async (t) => {
  const { h, session, backup, undo } = await convertPair(t);
  for (const id of ["000001", "000002"]) {
    await unlink(backup(id + ".json"));
    await unlink(backup(id + ".bin"));
  }
  assert.equal(await undo(), false);
  assert.equal(h.state.get(PROTECTED), session);
  assert.ok(h.messages.some((m) => m.includes(fileURLToPath(session))));
});

for (const damage of ["missing original", "duplicate reference"]) {
  test(`undo protects an incomplete pair (${damage})`, async (t) => {
    const { h, session, backup, undo, b } = await convertPair(t);
    const metadata = backup("000002.json");
    if (damage === "missing original") {
      await unlink(backup("000002.bin"));
    } else {
      const json = await readFile(metadata, "utf8");
      await writeFile(metadata, json.replace("000002.bin", "000001.bin"));
    }
    assert.equal(await undo(), true);
    assert.equal(await readFile(b, "utf8"), "\ufeffbravo");
    assert.equal(h.state.get(LAST), session);
    assert.equal(h.state.get(PROTECTED), session);
    assert.ok(h.messages.some((m) => m.includes(fileURLToPath(session))));
  });
}

test("a completed record stays closed even if later edits match the converted bytes", async (t) => {
  const { h, undo, a, b } = await convertPair(t);
  const convertedA = await readFile(a);
  const convertedB = await readFile(b);
  await writeFile(b, "later");
  assert.equal(await undo(), true);
  await writeFile(a, convertedA);
  await writeFile(b, convertedB);
  assert.equal(await undo(), true);
  assert.deepEqual(await readFile(a), convertedA);
  assert.equal(h.state.get(LAST), undefined);
});

test("undo retains an original added between enumeration and cleanup", async (t) => {
  const { h, backup, session, undo } = await convertPair(t);
  const readDirectory = h.workspace.fs.readDirectory;
  const extra = backup("000003.bin");
  let inserted = false;
  h.workspace.fs.readDirectory = async (uri) => {
    const entries = await readDirectory(uri);
    if (!inserted && uri.fsPath === fileURLToPath(session)) {
      inserted = true;
      await writeFile(extra, "unpaired");
    }
    return entries;
  };
  assert.equal(await undo(), true);
  assert.equal(inserted, true);
  assert.equal(await readFile(extra, "utf8"), "unpaired");
  assert.equal(h.state.get(PROTECTED), session);
  assert.equal(h.state.get(LAST), session);
});
