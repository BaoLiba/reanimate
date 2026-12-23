import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { PNG } from "pngjs";
import { comparisonRows } from "./sheet-range.ts";
import { traceFilename } from "./gl.ts";
import { toPageUrl, formatBrowserLaunchError } from "./lib.ts";
// Run with Node 22.18+ after installing the script dependencies.

function compare(t, startA, startB, args = []) {
  const root = mkdtempSync(join(tmpdir(), "reanimate 测试 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [dir, start] of [["ref", startA], ["clone", startB]]) {
    mkdirSync(join(root, dir));
    for (let i = 0; i < 18; i++) {
      const image = new PNG({ width: 16, height: 16 });
      image.data.fill(255);
      if (i >= start && i < start + 5) {
        for (let j = 0; j < image.data.length; j += 4) image.data.fill(0, j, j + 3);
      }
      writeFileSync(join(root, dir, String(i).padStart(4, "0") + ".png"), PNG.sync.write(image));
    }
  }
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "compare.ts"),
    "--ref", "ref", "--clone", "clone", "--out", "out", "--fps", "25", ...args],
    { cwd: root, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(readFileSync(join(root, "out", "report.json"), "utf8"));
}

for (const k of [-3, 0, 3]) {
  test("auto-align " + k + " frames at 25 fps", t => {
    const r = compare(t, 6, 6 + k);
    assert.equal(r.offset, k);
    assert.equal(r.compared, 18 - Math.abs(k));
    assert.equal(r.frameDetails[6].cloneIndex, 6 + k);
    assert.deepEqual(r.motion.timingError, { startS: 0, endS: 0, peakS: 0, durationS: 0 });
    assert.deepEqual(r.pass, { pixels: true, timing: true });
  });
}
test("fixed zero offset retains a real 120 ms delay", t => {
  const r = compare(t, 6, 9, ["--offset", "0"]);
  assert.equal(r.motion.timingError.startS, 0.12);
  assert.equal(r.pass.timing, false);
  assert.equal(r.pass.pixels, false);
});
test("zero overlap cannot pass", t => {
  const r = compare(t, 6, 6, ["--offset", "30"]);
  assert.equal(r.compared, 0);
  assert.deepEqual(r.pass, { pixels: false, timing: false });
});
test("static frames do not invent a shift", t => {
  const r = compare(t, Infinity, Infinity);
  assert.equal(r.offset, 0);
  assert.equal(r.compared, 18);
  assert.equal(r.motion.clone.first, -1);
  assert.equal(r.pass.timing, true);
});
test("a moving clip and a still are not a timing match", t => {
  const r = compare(t, 6, Infinity, ["--offset", "3"]);
  assert.equal(r.motion.clone.first, -1);
  assert.equal(r.pass.timing, false);
});

test("sheet uses the report offset and keeps the last valid frame", () => {
  assert.deepEqual(comparisonRows(7, 4, -3, undefined, 0, 6, 1).idx, [3, 4, 5, 6]);
  assert.deepEqual(comparisonRows(7, 4, 1, undefined, 0, 6, 1).idx, [0, 1, 2]);
});
test("sheet honors explicit zero and rejects non-progressing ranges", () => {
  assert.deepEqual(comparisonRows(7, 4, -3, "0", 0, 6, 2), { idx: [0, 2], offset: 0 });
  assert.throws(() => comparisonRows(7, 4, 0, undefined, 0, 6, 0));
});

test("trace output accepts worker ids, shader labels and typed buffers", () => {
  for (const name of ["w2.p1-color_pass.vert", "w1.b3.Float32.bin", "t2.png", "m1.wgsl", "scene-0.json", "canvas2d-c1.txt"]) {
    assert.equal(traceFilename(name), name);
  }
});
test("trace output rejects path separators and nonportable filenames", () => {
  for (const name of ["a/b", "a\\b", "NUL.png", ".hidden", "a:b", "a.".repeat(140)]) {
    assert.throws(() => traceFilename(name), /Invalid GL/);
  }
});

test("toPageUrl preserves http/file URLs and encodes local paths with spaces and Chinese", () => {
  assert.equal(toPageUrl("http://127.0.0.1:8765/motion.html?late=1"), "http://127.0.0.1:8765/motion.html?late=1");
  assert.equal(toPageUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(toPageUrl("file:///tmp/a.html"), "file:///tmp/a.html");
  const local = toPageUrl(join("docs", "测试 目录", "motion.html"));
  assert.match(local, /^file:\/\//);
  assert.ok(local.includes("%20"), "spaces must be percent-encoded");
  assert.ok(local.includes("%E6%B5%8B%E8%AF%95"), "Chinese characters must be percent-encoded");
  if (process.platform === "win32") {
    const winAbs = toPageUrl("C:\\reanimate 测试\\motion.html");
    assert.equal(winAbs, "file:///C:/reanimate%20%E6%B5%8B%E8%AF%95/motion.html");
  }
});

test("formatBrowserLaunchError surfaces actionable setup instructions", () => {
  const err = formatBrowserLaunchError(new Error("browserType.launch: Executable doesn't exist at /x/chrome"));
  assert.match(err.message, /Playwright Chromium failed to launch/);
  assert.match(err.message, /setup\.(ps1|sh)/);
});
