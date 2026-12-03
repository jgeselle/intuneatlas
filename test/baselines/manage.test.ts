import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { loadBaselines } from "../../src/baselines/loader.js";
import { addPack, BaselineInputError, removePack, renamePack } from "../../src/baselines/manage.js";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  // One level down, so there is a real parent directory an escape attempt could land in.
  const outer = await mkdtemp(join(tmpdir(), "intuneatlas-manage-test-"));
  try {
    await run(join(outer, "baselines"));
    assert.deepEqual(
      (await import("node:fs/promises").then((fs) => fs.readdir(outer))).filter((n) => n !== "baselines"),
      [],
      "nothing may ever be written outside the baselines root",
    );
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
}

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const policy = (name: string, id: string) =>
  b64(JSON.stringify({ name, platforms: "windows10", settings: [{ settingInstance: { settingDefinitionId: id, choiceSettingValue: { value: `${id}_1`, children: [] } } }] }));

/** A .zip as a browser would upload it, deflated the way zip tools do — written here, so the test needs no zip tool. */
function zipOf(files: Record<string, string>): string {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path, "utf8");
    const data = deflateRawSync(Buffer.from(text, "utf8"));
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(Buffer.byteLength(text), 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(Buffer.byteLength(text), 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(header, name, data);
    central.push(entry, name);
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]).toString("base64");
}

test("addPack: a baseline uploaded as the .zip it was downloaded as — its wrapping folder left out, only policies and baseline.yml kept", async () => {
  await withRoot(async (root) => {
    const zip = zipOf({
      "OpenIntuneBaseline-windows-v4.0.1/WINDOWS/IntuneManagement/SettingsCatalog/defender.json": Buffer.from(policy("Defender", "tamper"), "base64").toString(),
      "OpenIntuneBaseline-windows-v4.0.1/baseline.yml": "settings: {}\n",
      "OpenIntuneBaseline-windows-v4.0.1/README.md": "# docs",
      "OpenIntuneBaseline-windows-v4.0.1/../../escape.json": Buffer.from(policy("Escape", "x"), "base64").toString(),
    });
    const pack = await addPack(root, { source: "OIB", baseline: "Windows", version: "4.0.1", files: [{ path: "OpenIntuneBaseline-windows-v4.0.1.zip", contentBase64: zip }] });
    assert.equal(existsSync(join(root, pack, "WINDOWS/IntuneManagement/SettingsCatalog/defender.json")), true);
    assert.equal(existsSync(join(root, pack, "README.md")), false);
    assert.match(await readFile(join(root, pack, "baseline.yml"), "utf8"), /name: OIB Windows 4\.0\.1/);
    assert.deepEqual((await loadBaselines(root)).map((r) => r.definitionId), ["tamper"]);

    await assert.rejects(addPack(root, { source: "OIB", baseline: "Windows", version: "4.0.2", files: [{ path: "broken.zip", contentBase64: b64("not a zip") }] }), /couldn't be read as a \.zip/);
  });
});

test("addPack: writes the exported policies under source/version and makes them loadable", async () => {
  await withRoot(async (root) => {
    const pack = await addPack(root, {
      source: "OIB",
      baseline: "Windows",
      version: "v4.0",
      name: "Open Intune Baseline – Windows v4.0",
      files: [
        { path: "SettingsCatalog/defender.json", contentBase64: policy("Defender", "tamper") },
        { path: "SettingsCatalog/bitlocker.json", contentBase64: policy("BitLocker", "encrypt") },
        { path: "README.md", contentBase64: b64("# docs") },
        { path: "Scripts/run.ps1", contentBase64: b64("Write-Host hi") },
      ],
    });
    assert.equal(pack, "oib/windows-v4.0", "free text becomes safe folder names");
    assert.equal(existsSync(join(root, "oib/windows-v4.0/SettingsCatalog/defender.json")), true);
    assert.equal(existsSync(join(root, "oib/windows-v4.0/README.md")), false, "only policy files and baseline.yml are kept");
    assert.equal(existsSync(join(root, "oib/windows-v4.0/Scripts")), false);

    const rules = await loadBaselines(root);
    assert.deepEqual(rules.map((r) => [r.pack, r.source, r.definitionId]).sort(), [
      ["oib/windows-v4.0", "Open Intune Baseline – Windows v4.0", "encrypt"],
      ["oib/windows-v4.0", "Open Intune Baseline – Windows v4.0", "tamper"],
    ]);
  });
});

test("addPack: paths that try to leave the pack are dropped, never written", async () => {
  await withRoot(async (root) => {
    await addPack(root, {
      source: "s",
      baseline: "b",
      version: "v1",
      files: [
        { path: "ok.json", contentBase64: policy("OK", "a") },
        { path: "../escape.json", contentBase64: policy("Up", "b") },
        { path: "../../escape.json", contentBase64: policy("UpUp", "c") },
        { path: "sub/../../../escape.json", contentBase64: policy("Sneaky", "d") },
        { path: "C:\\Windows\\evil.json", contentBase64: policy("Drive", "e") },
        { path: "nul\u0000byte.json", contentBase64: policy("Nul", "f") },
      ],
    });
    assert.deepEqual((await loadBaselines(root)).map((r) => r.definitionId), ["a"]);
  });
});

test("addPack: refuses an upload with no Settings Catalog policy in it, and writes nothing", async () => {
  await withRoot(async (root) => {
    await assert.rejects(
      addPack(root, { source: "s", baseline: "b", version: "v1", files: [{ path: "compliance.json", contentBase64: b64(JSON.stringify({ displayName: "C" })) }, { path: "broken.json", contentBase64: b64("{ nope") }] }),
      (err: unknown) => err instanceof BaselineInputError && /Settings Catalog policy/.test(err.message),
    );
    assert.equal(existsSync(join(root, "s")), false);
  });
});

test("addPack: refuses to overwrite an existing baseline, and requires a source, a baseline and a version", async () => {
  await withRoot(async (root) => {
    const files = [{ path: "p.json", contentBase64: policy("P", "a") }];
    await addPack(root, { source: "s", baseline: "b", version: "v1", files });
    await assert.rejects(addPack(root, { source: "S", baseline: "b", version: "V1", files }), /already exists/);
    await assert.rejects(addPack(root, { source: "  ", baseline: "b", version: "v2", files }), /Source is required/);
    await assert.rejects(addPack(root, { source: "s", baseline: "b", version: "../..", files }), /Version is required/);
    await assert.rejects(addPack(root, { source: "s", baseline: "b", version: "v3", files: [] }), /No files/);
  });
});

test("addPack: a baseline.yml at the top of the upload is kept; one deeper is not treated as annotations", async () => {
  await withRoot(async (root) => {
    await addPack(root, {
      source: "s",
      baseline: "b",
      version: "v1",
      files: [
        { path: "p.json", contentBase64: policy("P", "a") },
        { path: "baseline.yml", contentBase64: b64("name: Not used\nsettings:\n  a:\n    severity: high\n") },
        { path: "nested/baseline.yml", contentBase64: b64("name: Not this\n") },
      ],
    });
    const [rule] = await loadBaselines(root);
    assert.equal(rule.source, "s b v1", "the name is what was typed, not the one in the upload");
    assert.equal(rule.severity, "high");
    assert.equal(existsSync(join(root, "s/b-v1/nested")), false);
  });
});

test("renamePack: sets the display name and keeps the setting annotations", async () => {
  await withRoot(async (root) => {
    await addPack(root, {
      source: "s",
      baseline: "b",
      version: "v1",
      files: [
        { path: "p.json", contentBase64: policy("P", "a") },
        { path: "baseline.yml", contentBase64: b64("name: Old\nsettings:\n  a:\n    severity: critical\n    rationale: Because.\n") },
      ],
    });
    await renamePack(root, "s/b-v1", "  New name  ");
    const [rule] = await loadBaselines(root);
    assert.equal(rule.source, "New name");
    assert.equal(rule.severity, "critical");
    assert.equal(rule.rationale, "Because.");
    assert.match(await readFile(join(root, "s/b-v1/baseline.yml"), "utf8"), /^name: New name/);

    await assert.rejects(renamePack(root, "s/b-v1", "   "), /A name is required/);
    await assert.rejects(renamePack(root, "s/nope", "X"), /no baseline/);
  });
});

test("removePack: deletes exactly that baseline, tidies an emptied source folder, and can't be pointed elsewhere", async () => {
  await withRoot(async (root) => {
    const files = [{ path: "p.json", contentBase64: policy("P", "a") }];
    await addPack(root, { source: "s", baseline: "b", version: "v1", files });
    await addPack(root, { source: "s", baseline: "b", version: "v2", files });

    await removePack(root, "s/b-v1");
    assert.equal(existsSync(join(root, "s/b-v1")), false);
    assert.equal(existsSync(join(root, "s/b-v2")), true, "other versions under the same source are untouched");

    for (const bad of ["..", "../..", "s", "s/b-v2/sub", "s/..", "/etc", "s\\v2", ""]) {
      await assert.rejects(removePack(root, bad), BaselineInputError, `"${bad}" must be rejected`);
    }
    assert.equal(existsSync(join(root, "s/b-v2")), true);

    await removePack(root, "s/b-v2");
    assert.equal(existsSync(join(root, "s")), false, "the now-empty source folder goes too");
    assert.equal(existsSync(root), true);
  });
});

test("addPack: with a baseline, the pack is a release — its folder made of baseline and version, the release kept in baseline.yml", async () => {
  await withRoot(async (root) => {
    const pack = await addPack(root, {
      source: "OIB",
      baseline: "Windows",
      version: "4.0",
      released: "2026-09-30",
      name: "OIB Windows 4.0",
      files: [{ path: "SettingsCatalog/defender.json", contentBase64: policy("Defender", "tamper") }],
    });
    assert.equal(pack, "oib/windows-4.0");
    const yml = await readFile(join(root, "oib/windows-4.0/baseline.yml"), "utf8");
    assert.match(yml, /^name: OIB Windows 4\.0\nbaseline: Windows\nversion: '4\.0'\nreleased: '2026-09-30'\n/, "the version stays 4.0, not the number 4");
    const [rule] = await loadBaselines(root);
    assert.deepEqual(rule.release, { baseline: "Windows", version: "4.0", released: "2026-09-30" });
  });
});

test("addPack: a release without a date is released today; a date that isn't one, or no version, is refused", async () => {
  await withRoot(async (root) => {
    const files = [{ path: "p.json", contentBase64: policy("P", "a") }];
    await addPack(root, { source: "s", baseline: "b", version: "1", files });
    const [rule] = await loadBaselines(root);
    assert.equal(rule.release?.released, new Date().toISOString().slice(0, 10));

    await assert.rejects(addPack(root, { source: "s", baseline: "b", version: "2", released: "5 Nov 2026", files }), BaselineInputError);
    await assert.rejects(addPack(root, { source: "s", baseline: "b", version: " ", files }), /Version is required/);
    await assert.rejects(addPack(root, { source: "s", baseline: " ", version: "3", files }), /Baseline is required/);
  });
});

test("renamePack: keeps the release in baseline.yml", async () => {
  await withRoot(async (root) => {
    const pack = await addPack(root, { source: "s", baseline: "b", version: "1.0", released: "2026-01-01", files: [{ path: "p.json", contentBase64: policy("P", "a") }] });
    await renamePack(root, pack, "New name");
    const [rule] = await loadBaselines(root);
    assert.equal(rule.source, "New name");
    assert.deepEqual(rule.release, { baseline: "b", version: "1.0", released: "2026-01-01" });
  });
});

test("addPack: a release without a name is called what was typed for it", async () => {
  await withRoot(async (root) => {
    await addPack(root, { source: "OIB", baseline: "Windows", version: "4.0.1", released: "2026-11-05", files: [{ path: "p.json", contentBase64: policy("P", "a") }] });
    await addPack(root, { source: "OIB", baseline: "Windows", version: "4.0", released: "2026-09-30", name: "Open Intune Baseline", files: [{ path: "p.json", contentBase64: policy("P", "a") }] });
    const names = Object.fromEntries((await loadBaselines(root)).map((rule) => [rule.pack, rule.source]));
    assert.deepEqual(names, { "oib/windows-4.0.1": "OIB Windows 4.0.1", "oib/windows-4.0": "Open Intune Baseline" });
  });
});
