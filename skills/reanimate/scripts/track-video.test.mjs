import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// P1 optional OpenCV video motion tracking tests.
// Run with: node --test skills/reanimate/scripts/track-video.test.mjs

const SCRIPTS_DIR = import.meta.dirname;
const REPO_ROOT = resolve(SCRIPTS_DIR, "..", "..", "..");
const FIXTURES_DIR = join(REPO_ROOT, "docs", "fixtures");

function findBun() {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) return "bun";
  if (process.platform === "win32" && process.env.USERPROFILE) {
    const fallback = join(process.env.USERPROFILE, ".bun", "bin", "bun.exe");
    if (existsSync(fallback)) return fallback;
  }
  throw new Error("bun executable not found");
}

function findPython() {
  for (const [cmd, prefix] of process.platform === "win32"
    ? [["python", []], ["py", ["-3"]], ["python3", []]]
    : [["python3", []], ["python", []]]) {
    const r = spawnSync(cmd, [...prefix, "-c", "import cv2, numpy; print(cv2.__version__)"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return { cmd, prefix, cv2: r.stdout.trim() };
  }
  return null;
}

const BUN = findBun();
const PY = findPython();

function runBun(script, args) {
  return spawnSync(BUN, [join(SCRIPTS_DIR, script), ...args], {
    encoding: "utf8",
    timeout: 120000,
    cwd: REPO_ROOT,
  });
}

test("P1: track real motion.html dot video with displacement <= 5px, timing <= 1 frame, and easing.ts integration", (t) => {
  assert.ok(PY, "OpenCV (cv2) + numpy must be installed to run P1 verification");
  const root = mkdtempSync(join(tmpdir(), "reanimate p1 测试 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Capture ground-truth dot video + DOM track.json
  const capDir = join(root, "ref");
  const cap = runBun("capture.ts", [
    "--url", join(FIXTURES_DIR, "motion.html"),
    "--out", capDir,
    "--viewport", "320x180",
    "--clock", "virtual",
    "--fps", "25",
    "--duration", "1200",
    "--track", "#dot",
  ]);
  assert.equal(cap.status, 0, `capture failed: ${cap.stderr}`);
  const videoPath = join(capDir, "video.mp4");
  assert.ok(existsSync(videoPath), "video.mp4 must exist");

  // 2. Track the 40x40 orange dot starting at (20, 70)
  const trkDir = join(root, "tracked");
  const trk = runBun("track-video.ts", [
    "--in", videoPath,
    "--roi", "20,70,40,40",
    "--out", trkDir,
    "--selector", "#dot",
    "--prop", "x",
  ]);
  assert.equal(trk.status, 0, `track-video failed: ${trk.stderr}\n${trk.stdout}`);

  const vt = JSON.parse(readFileSync(join(trkDir, "video-track.json"), "utf8"));
  assert.equal(vt.coordinateSystem.origin, "top-left");
  assert.equal(vt.coordinateSystem.positionUnit, "px");
  assert.equal(vt.coordinateSystem.timeUnit, "ms");
  assert.equal(vt.video.nominalFps, 25);
  assert.equal(vt.video.frameCount, 31);
  assert.equal(vt.video.droppedFrameCount, 0);
  assert.equal(vt.summary.unknownFrames, 0);
  assert.equal(vt.summary.trackedFrames, 31);
  assert.ok(vt.summary.meanTrackedConfidence > 0.90, `expected high confidence, got ${vt.summary.meanTrackedConfidence}`);

  // Displacement error <= 5 px (ground truth = 240 px horizontal, 0 px vertical)
  const dxErr = Math.abs(vt.summary.displacement.dx - 240);
  const dyErr = Math.abs(vt.summary.displacement.dy);
  assert.ok(dxErr <= 5, `horizontal displacement error ${dxErr}px exceeds 5px (measured ${vt.summary.displacement.dx})`);
  assert.ok(dyErr <= 2, `vertical drift ${dyErr}px exceeds 2px`);

  // Start & end time error <= 1 frame (40 ms at 25 fps) vs ground truth (200 ms -> 800 ms)
  const startErrMs = Math.abs(vt.summary.motionWindow.startMs - 200);
  const endErrMs = Math.abs(vt.summary.motionWindow.endMs - 800);
  assert.ok(startErrMs <= 40, `start time error ${startErrMs}ms exceeds 1 frame (40ms): measured ${vt.summary.motionWindow.startMs}ms`);
  assert.ok(endErrMs <= 40, `end time error ${endErrMs}ms exceeds 1 frame (40ms): measured ${vt.summary.motionWindow.endMs}ms`);

  // 3. Verify easing.ts --series (both inline JSON string and file path)
  const seriesJson = readFileSync(join(trkDir, "series-x.json"), "utf8").trim();
  const easeInline = runBun("easing.ts", ["--series", seriesJson]);
  assert.equal(easeInline.status, 0, `easing --series inline failed: ${easeInline.stderr}`);
  const easeInlineData = JSON.parse(easeInline.stdout);
  assert.equal(easeInlineData.bestFits[0].name, "linear");
  assert.ok(easeInlineData.bestFits[0].rmse < 0.03, `expected linear RMSE < 0.03, got ${easeInlineData.bestFits[0].rmse}`);

  const easeFile = runBun("easing.ts", ["--series", join(trkDir, "series-x.json")]);
  assert.equal(easeFile.status, 0, `easing --series file failed: ${easeFile.stderr}`);
  assert.deepEqual(JSON.parse(easeFile.stdout), easeInlineData);

  // 4. Verify track.json direct integration with easing.ts --track --compare-track
  const easeTrack = runBun("easing.ts", [
    "--track", join(trkDir, "track.json"),
    "--selector", "#dot",
    "--prop", "x",
    "--compare-track", join(capDir, "track.json"),
  ]);
  assert.equal(easeTrack.status, 0, `easing --track failed: ${easeTrack.stderr}`);
  const easeTrackData = JSON.parse(easeTrack.stdout);
  assert.equal(easeTrackData.bestFits[0].name, "linear");
  assert.ok(easeTrackData.compare.meanAbsDiff <= 5, `meanAbsDiff vs DOM track ${easeTrackData.compare.meanAbsDiff}px exceeds 5px`);
});

test("P1: tracking loss marks frames as unknown with null (never zero-filled) and detects dropped frames", (t) => {
  assert.ok(PY, "OpenCV (cv2) + numpy must be installed to run P1 verification");
  const root = mkdtempSync(join(tmpdir(), "reanimate p1 occlusion "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Generate a synthetic 25fps video where the target dot disappears completely on frames 12..17
  const vidPath = join(root, "occluded.avi");
  const genCode = `
import cv2, numpy as np
out = cv2.VideoWriter(r"${vidPath}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (320, 180))
for i in range(30):
    img = np.full((180, 320, 3), (54, 37, 24), dtype=np.uint8)
    if not (12 <= i <= 17):
        p = max(0.0, min(1.0, (i - 5) / 15.0))
        cx = int(round(40 + 240 * p))
        cv2.circle(img, (cx, 90), 20, (89, 186, 255), -1)
    out.write(img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", genCode], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const trkDir = join(root, "tracked-occ");
  const trk = runBun("track-video.ts", [
    "--in", vidPath,
    "--roi", "20,70,40,40",
    "--out", trkDir,
    "--selector", "#dot",
    "--prop", "x",
    "--min-confidence", "0.7",
  ]);
  assert.equal(trk.status, 0, trk.stderr);

  const vt = JSON.parse(readFileSync(join(trkDir, "video-track.json"), "utf8"));
  assert.equal(vt.summary.unknownFrames, 6);
  assert.equal(vt.summary.trackedFrames, 24);
  assert.equal(vt.summary.trackingBreaks.length, 1);
  assert.equal(vt.summary.trackingBreaks[0].fromFrame, 12);
  assert.equal(vt.summary.trackingBreaks[0].toFrame, 17);

  for (let i = 12; i <= 17; i++) {
    const obs = vt.observations[i];
    assert.equal(obs.status, "unknown");
    assert.equal(obs.x, null, "lost frame x must be null, never 0");
    assert.equal(obs.y, null, "lost frame y must be null, never 0");
    assert.equal(obs.dx, null, "lost frame dx must be null, never 0");
  }

  // track.json must emit null (not 0) on lost frames
  const trackJson = JSON.parse(readFileSync(join(trkDir, "track.json"), "utf8"));
  for (let i = 12; i <= 17; i++) {
    assert.equal(trackJson.samples[i].els["#dot"], null);
  }

  // series-x.json must omit unknown frames (24 valid samples, never fabricated zeros)
  const series = JSON.parse(readFileSync(join(trkDir, "series-x.json"), "utf8"));
  assert.equal(series.length, 24);
  for (const [, val] of series) {
    assert.ok(val >= 19, `unexpected fabricated zero or out-of-range value: ${val}`);
  }

  // Verify dropped-frame detector handles irregular PTS gaps
  const dropTest = spawnSync(
    PY.cmd,
    [
      ...PY.prefix,
      "-c",
      `import sys; sys.path.insert(0, r"${SCRIPTS_DIR}"); import track_video as tv; d = tv.detect_dropped_frames([0, 40, 80, 200, 240], 25.0); assert len(d) == 1 and d[0]["estimatedMissingFrames"] == 2, d; print("drop_ok")`,
    ],
    { encoding: "utf8" }
  );
  assert.equal(dropTest.status, 0, dropTest.stderr);
  assert.match(dropTest.stdout, /drop_ok/);
});

test("P0-B01: Chinese and space paths succeed under forced CP1252 non-UTF-8 environment", (t) => {
  assert.ok(PY, "OpenCV (cv2) + numpy must be installed to run P0-B01 regression");
  const root = mkdtempSync(join(tmpdir(), "reanimate 中文 编码 测试 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Create a short synthetic clip inside a Chinese + space path
  const vidPath = join(root, "输入 视频.avi");
  const genCode = `
import cv2, numpy as np
out = cv2.VideoWriter(r"${vidPath}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (160, 100))
for i in range(10):
    img = np.full((100, 160, 3), (30, 30, 30), dtype=np.uint8)
    cv2.circle(img, (30 + i * 8, 50), 12, (89, 186, 255), -1)
    out.write(img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", genCode], {
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
  });
  assert.equal(gen.status, 0, gen.stderr);

  // 1. Direct track_video.py invocation under forced CP1252 / PYTHONUTF8=0 (simulating Windows CI runner)
  const pyOutDir = join(root, "输出 目录 py");
  const directPy = spawnSync(
    PY.cmd,
    [...PY.prefix, join(SCRIPTS_DIR, "track_video.py"), "--in", vidPath, "--roi", "18,38,24,24", "--out", pyOutDir, "--init-frame", "1"],
    {
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "cp1252", PYTHONUTF8: "0" },
    }
  );
  assert.equal(directPy.status, 0, `direct CP1252 run failed: ${directPy.stderr}`);
  const parsedPy = JSON.parse(directPy.stdout);
  assert.ok(parsedPy.out.includes("输出 目录 py"), `expected intact UTF-8 Chinese path, got ${parsedPy.out}`);
  assert.equal(parsedPy.tracker.decodeMode, "streaming-single-frame");

  // 2. Wrapper track-video.ts invocation with polluted CP1252 parent env
  const tsOutDir = join(root, "输出 目录 ts");
  const wrapTs = spawnSync(
    BUN,
    [join(SCRIPTS_DIR, "track-video.ts"), "--in", vidPath, "--roi", "18,38,24,24", "--out", tsOutDir],
    {
      encoding: "utf8",
      cwd: REPO_ROOT,
      env: { ...process.env, PYTHONIOENCODING: "cp1252", PYTHONUTF8: "0" },
    }
  );
  assert.equal(wrapTs.status, 0, `track-video.ts under CP1252 failed: ${wrapTs.stderr}`);
  const parsedTs = JSON.parse(wrapTs.stdout);
  assert.ok(parsedTs.out.includes("输出 目录 ts"), `expected intact UTF-8 Chinese path from wrapper, got ${parsedTs.out}`);
});
