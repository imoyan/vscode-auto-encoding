import assert from "node:assert/strict";
import test from "node:test";
import {
  conversionBackupReadLimit,
  conversionBackupDisposition,
  conversionSelectionBackupBytes,
  ConversionOperationGate,
  ConversionTargetWriteError,
  protectedConversionSession,
  validStoredConversionSizes,
  writeConversionIfCurrent,
} from "../src/conversionCore.js";

test("keeps undo readable when conversion changes the file size", () => {
  assert.equal(conversionBackupReadLimit(20, 10), 20);
  assert.equal(conversionBackupReadLimit(10, 20), 20);
});

test("bounds the total conversion backup before writing", () => {
  assert.equal(conversionSelectionBackupBytes([20, 30], 50), 50);
  assert.equal(conversionSelectionBackupBytes([20, 31], 50), undefined);
  assert.equal(conversionSelectionBackupBytes([Number.MAX_SAFE_INTEGER, 1]), undefined);
  assert.equal(conversionSelectionBackupBytes([-1], 50), undefined);
});

test("rejects stored conversion sizes that can bypass undo limits", () => {
  assert.equal(validStoredConversionSizes(undefined, undefined), false);
  assert.equal(validStoredConversionSizes(100 * 1024 * 1024, 320 * 1024 * 1024), true);
  assert.equal(validStoredConversionSizes(100 * 1024 * 1024 + 1, 1), false);
  assert.equal(validStoredConversionSizes(1, 320 * 1024 * 1024 + 1), false);
  assert.equal(validStoredConversionSizes(1, undefined), false);
});

test("does not write a changed target while preparing its backup", async () => {
  const events: string[] = [];
  let current = true;
  const written = await writeConversionIfCurrent({
    writeBackup: async () => {
      events.push("backup");
      current = false;
    },
    writeRecord: async () => {
      events.push("record");
    },
    isCurrent: async () => current,
    registerBackup: async () => {
      events.push("register");
    },
    markTargetStarted: async () => {
      events.push("started");
    },
    writeTarget: async () => {
      events.push("target");
    },
    markTargetCompleted: async () => {
      events.push("completed");
    },
    recoverTarget: async () => {
      events.push("recover");
    },
    cleanupBackup: async () => {
      events.push("cleanup");
    },
  });

  assert.equal(written, false);
  assert.deepEqual(events, ["backup", "cleanup"]);
});

test("does not write a target that changes while recording its backup", async () => {
  const events: string[] = [];
  let checks = 0;
  const written = await writeConversionIfCurrent({
    writeBackup: async () => {
      events.push("backup");
    },
    writeRecord: async () => {
      events.push("record");
    },
    isCurrent: async () => {
      checks += 1;
      return checks === 1;
    },
    registerBackup: async () => {
      events.push("register");
    },
    writeTarget: async () => {
      events.push("target");
    },
    recoverTarget: async () => {
      events.push("recover");
    },
    cleanupBackup: async () => {
      events.push("cleanup");
    },
  });

  assert.equal(written, false);
  assert.deepEqual(events, ["backup", "record", "cleanup"]);
});

test("registers a backup before writing the target", async () => {
  const events: string[] = [];
  const written = await writeConversionIfCurrent({
    writeBackup: async () => {
      events.push("backup");
    },
    writeRecord: async () => {
      events.push("record");
    },
    isCurrent: async () => true,
    registerBackup: async () => {
      events.push("register");
    },
    markTargetStarted: async () => {
      events.push("started");
    },
    writeTarget: async () => {
      events.push("target");
    },
    markTargetCompleted: async () => {
      events.push("completed");
    },
    recoverTarget: async () => {
      events.push("recover");
    },
    cleanupBackup: async () => {
      events.push("cleanup");
    },
  });

  assert.equal(written, true);
  assert.deepEqual(events, [
    "backup",
    "record",
    "register",
    "started",
    "target",
    "completed",
  ]);
});

test("a writer declining changed authorization cleans up without recovery", async () => {
  for (const failCompletion of [false, true]) {
    const events: string[] = [];
    const operation = writeConversionIfCurrent({
      writeBackup: async () => { events.push("backup"); },
      writeRecord: async () => { events.push("record"); },
      registerBackup: async () => { events.push("register"); },
      isCurrent: async () => true,
      writeTarget: async () => { events.push("declined"); return false; },
      markTargetCompleted: async () => {
        events.push("completed");
        if (failCompletion && events.filter(event => event === "completed").length === 1) throw new Error("record unavailable");
      },
      recoverTarget: async () => { events.push("recover"); },
      cleanupBackup: async () => { events.push("cleanup"); },
    });
    if (failCompletion) await assert.rejects(operation, /record unavailable/);
    else assert.equal(await operation, false);
    assert.ok(!events.includes("recover"));
    assert.equal(events.at(-1), "cleanup");
  }
});

test("cleans an unregistered backup when registration fails", async () => {
  const events: string[] = [];
  await assert.rejects(
    writeConversionIfCurrent({
      writeBackup: async () => {
        events.push("backup");
      },
      writeRecord: async () => {
        events.push("record");
      },
      isCurrent: async () => true,
      registerBackup: async () => {
        events.push("register");
        throw new Error("registration failed");
      },
      writeTarget: async () => {
        events.push("target");
      },
      recoverTarget: async () => {
        events.push("recover");
      },
      cleanupBackup: async () => {
        events.push("cleanup");
      },
    }),
    /registration failed/,
  );
  assert.deepEqual(events, ["backup", "record", "register", "cleanup"]);
});

test("recovers a failed target and preserves its registered backup", async () => {
  const events: string[] = [];
  await assert.rejects(
    writeConversionIfCurrent({
      writeBackup: async () => {
        events.push("backup");
      },
      writeRecord: async () => {
        events.push("record");
      },
      isCurrent: async () => true,
      registerBackup: async () => {
        events.push("register");
      },
      markTargetStarted: async () => {
        events.push("started");
      },
      writeTarget: async () => {
        events.push("target");
        throw new Error("partial write");
      },
      recoverTarget: async () => {
        events.push("recover");
      },
      markTargetCompleted: async () => {
        events.push("completed");
      },
      cleanupBackup: async () => {
        events.push("cleanup");
      },
    }),
    (error) =>
      error instanceof ConversionTargetWriteError &&
      !error.recoveryFailed &&
      error.message === "partial write",
  );
  assert.deepEqual(events, [
    "backup",
    "record",
    "register",
    "started",
    "target",
    "recover",
    "completed",
  ]);
});

test("reports when immediate target recovery also fails", async () => {
  await assert.rejects(
    writeConversionIfCurrent({
      writeBackup: async () => undefined,
      writeRecord: async () => undefined,
      isCurrent: async () => true,
      registerBackup: async () => undefined,
      writeTarget: async () => {
        throw new Error("write failed");
      },
      recoverTarget: async () => {
        throw new Error("recovery failed");
      },
      cleanupBackup: async () => undefined,
    }),
    (error) =>
      error instanceof ConversionTargetWriteError && error.recoveryFailed && error.phase === "write",
  );
});

test("allows only one conversion operation at a time", () => {
  const gate = new ConversionOperationGate();
  const release = gate.enter();
  assert.ok(release);
  assert.equal(gate.enter(), undefined);
  release();
  assert.equal(typeof gate.enter(), "function");
});

test("keeps only backup sessions that can still restore data", () => {
  assert.equal(
    conversionBackupDisposition(1, false, true),
    "keepNewAndDeletePrevious",
  );
  assert.equal(
    conversionBackupDisposition(0, true, true),
    "keepNewForRecovery",
  );
  assert.equal(
    conversionBackupDisposition(0, false, true),
    "restorePreviousAndDeleteNew",
  );
  assert.equal(
    conversionBackupDisposition(0, false, false),
    "deleteUnusedNew",
  );
});

test("notifies only when the last conversion session is still protected", () => {
  assert.equal(protectedConversionSession(undefined, undefined), undefined);
  assert.equal(protectedConversionSession("session-a", "session-b"), undefined);
  assert.equal(protectedConversionSession("", ""), undefined);
  assert.equal(protectedConversionSession(1, 1), undefined);
  const invalidSession = {};
  assert.equal(protectedConversionSession(invalidSession, invalidSession), undefined);
  assert.equal(
    protectedConversionSession("session-a", "session-a"),
    "session-a",
  );
});

test("rechecks after registration and the start marker without recovering untouched targets", async () => {
  for (const failure of ["register-change", "marker-change", "marker-error"]) {
    let current = true;
    let writes = 0;
    let recoveries = 0;
    let cleaned = false;
    const operation = writeConversionIfCurrent({
      writeBackup: async () => {}, writeRecord: async () => {},
      isCurrent: async () => current,
      registerBackup: async () => { if (failure === "register-change") current = false; },
      markTargetStarted: async () => {
        if (failure === "marker-change") current = false;
        if (failure === "marker-error") throw new Error("marker failed");
      },
      writeTarget: async () => { writes++; },
      recoverTarget: async () => { recoveries++; },
      cleanupBackup: async () => { cleaned = true; },
    });
    if (failure === "marker-error") await assert.rejects(operation, /marker failed/);
    else assert.equal(await operation, false);
    assert.equal(writes, 0);
    assert.equal(recoveries, 0);
    assert.equal(cleaned, true);
  }
});
