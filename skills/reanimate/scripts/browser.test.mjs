import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { PNG } from "pngjs";

// Real browser E2E regression tests using Bun + Playwright Chromium + ffmpeg-static.
// Run with: node --test skills/reanimate/scripts/browser.test.mjs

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
  throw new Error("bun executable not found on PATH; cannot run real browser regression");
}

const BUN = findBun();

function runBun(script, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(BUN, [join(SCRIPTS_DIR, script), ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timeout running ${script}`));
    }, opts.timeout ?? 120000);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function startFixtureServer() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname.replace(/^\/+/, "");
      const file = join(FIXTURES_DIR, pathname);
      if (!file.startsWith(FIXTURES_DIR) || !existsSync(file)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(file));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function countOrangeDotPixels(png, x0, x1, y0, y1) {
  let hits = 0;
  for (let y = Math.max(0, y0); y < Math.min(png.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(png.width, x1); x++) {
      const idx = (y * png.width + x) * 4;
      // #ffba59 -> RGB(255, 186, 89)
      if (png.data[idx] > 220 && png.data[idx + 1] > 150 && png.data[idx + 1] < 220 && png.data[idx + 2] > 50 && png.data[idx + 2] < 130) hits++;
    }
  }
  return hits;
}

function countRedPixels(png, x0, x1, y0, y1) {
  let red = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * png.width + x) * 4;
      if (png.data[idx] > 200 && png.data[idx + 1] < 80 && png.data[idx + 2] < 80) red++;
    }
  }
  return red;
}

test("real browser: HTTP motion fixture ref/same/late, sheets (filmstrip + compare), and auto-align vs fixed offset", async (t) => {
  const { server, baseUrl } = await startFixtureServer();
  const root = mkdtempSync(join(tmpdir(), "reanimate 浏览器测试 "));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const url = `${baseUrl}/motion.html`;
  for (const name of ["ref", "same", "late"]) {
    const src = name === "late" ? `${url}?late=1` : url;
    const r = await runBun("capture.ts", [
      "--url", src, "--out", join(root, name),
      "--viewport", "320x180", "--clock", "virtual",
      "--fps", "25", "--duration", "1200", "--track", "#dot",
    ]);
    assert.equal(r.status, 0, `capture ${name} failed: ${r.stderr}\n${r.stdout}`);
    assert.ok(existsSync(join(root, name, "video.mp4")), `${name}/video.mp4 should be written by ffmpeg-static`);
    assert.ok(existsSync(join(root, name, "frames.json")));
    assert.ok(existsSync(join(root, name, "track.json")));
  }

  // Same input at fixed offset 0: identical frames, full overlap, both checks pass
  const cmpSame = await runBun("compare.ts", [
    "--ref", join(root, "ref", "frames"), "--clone", join(root, "same", "frames"),
    "--offset", "0", "--out", join(root, "check-same"),
  ]);
  assert.equal(cmpSame.status, 0, cmpSame.stderr);
  const repSame = JSON.parse(readFileSync(join(root, "check-same", "report.json"), "utf8"));
  assert.equal(repSame.frames, 31);
  assert.equal(repSame.compared, 31);
  assert.equal(repSame.offset, 0);
  assert.ok(repSame.meanMismatch <= 0.005, `expected near-zero mismatch for same input, got ${repSame.meanMismatch}`);
  assert.deepEqual(repSame.motion.timingError, { startS: 0, endS: 0, peakS: 0, durationS: 0 });
  assert.deepEqual(repSame.pass, { pixels: true, timing: true });

  // Late input (+120ms) at fixed offset 0: must FAIL timing & pixels
  const cmpLateFixed = await runBun("compare.ts", [
    "--ref", join(root, "ref", "frames"), "--clone", join(root, "late", "frames"),
    "--offset", "0", "--out", join(root, "check-late-fixed"),
  ]);
  assert.equal(cmpLateFixed.status, 0, cmpLateFixed.stderr);
  const repLateFixed = JSON.parse(readFileSync(join(root, "check-late-fixed", "report.json"), "utf8"));
  assert.equal(repLateFixed.offset, 0);
  assert.equal(repLateFixed.compared, 31);
  assert.equal(repLateFixed.pass.timing, false);
  assert.ok(Math.abs(repLateFixed.motion.timingError.startS - 0.12) <= 0.04, `expected ~0.12s start delay, got ${repLateFixed.motion.timingError.startS}`);

  // Late input with auto-align (no --offset): must detect +3 frames offset and report aligned timing error <= 0.04s
  const cmpLateAuto = await runBun("compare.ts", [
    "--ref", join(root, "ref", "frames"), "--clone", join(root, "late", "frames"),
    "--out", join(root, "check-late-auto"),
  ]);
  assert.equal(cmpLateAuto.status, 0, cmpLateAuto.stderr);
  const repLateAuto = JSON.parse(readFileSync(join(root, "check-late-auto", "report.json"), "utf8"));
  assert.equal(repLateAuto.offset, 3);
  assert.equal(repLateAuto.compared, 28);
  assert.equal(repLateAuto.pass.timing, true);
  assert.equal(repLateAuto.pass.pixels, true);

  // Filmstrip sheet verification
  const film = await runBun("sheet.ts", [
    "filmstrip", "--frames", join(root, "ref", "frames"),
    "--out", join(root, "ref-filmstrip"), "--cols", "6", "--per-sheet", "24", "--width", "200",
  ]);
  assert.equal(film.status, 0, film.stderr);
  const filmFiles = readdirSync(join(root, "ref-filmstrip")).filter((f) => f.endsWith(".png")).sort();
  assert.equal(filmFiles.length, 2, "31 frames at 24 per sheet should produce 2 filmstrip PNGs");
  const film1 = PNG.sync.read(readFileSync(join(root, "ref-filmstrip", filmFiles[0])));
  const film2 = PNG.sync.read(readFileSync(join(root, "ref-filmstrip", filmFiles[1])));
  assert.ok(film1.width >= 1200 && film1.height >= 600, "first filmstrip sheet should fit 4 rows of 6 frames");
  assert.ok(countOrangeDotPixels(film1, 0, film1.width, 20, 180) > 100, "filmstrip sheet 1 first row must render dot");
  assert.ok(countOrangeDotPixels(film1, 0, film1.width, 430, 620) > 100, "filmstrip sheet 1 last row must render dot");
  assert.ok(countOrangeDotPixels(film2, 0, film2.width, 20, 180) > 100, "filmstrip sheet 2 first row must render dot");
  assert.ok(countOrangeDotPixels(film2, 0, 250, 160, 340) > 20, "filmstrip sheet 2 last row must render final frame");

  // Compare sheet with diffs (3 columns: ref, clone, diff) on late-fixed
  const sheetDiff = await runBun("sheet.ts", [
    "compare", "--ref", join(root, "ref", "frames"), "--clone", join(root, "late", "frames"),
    "--diff", join(root, "check-late-fixed", "diff"), "--out", join(root, "sheets-late-fixed"),
    "--width", "240", "--per-sheet", "16",
  ]);
  assert.equal(sheetDiff.status, 0, sheetDiff.stderr);
  const diffSheetFiles = readdirSync(join(root, "sheets-late-fixed")).filter((f) => f.endsWith(".png")).sort();
  assert.equal(diffSheetFiles.length, 2);
  const cmpImg1 = PNG.sync.read(readFileSync(join(root, "sheets-late-fixed", diffSheetFiles[0])));
  const cmpImg2 = PNG.sync.read(readFileSync(join(root, "sheets-late-fixed", diffSheetFiles[1])));
  assert.ok(cmpImg1.height > 1000 && cmpImg2.height > 1000, "first and last compare sheets should render all rows");
  assert.ok(countOrangeDotPixels(cmpImg1, 0, 520, 40, 240) > 100, "compare sheet 1 first row must render ref+clone frames");
  assert.ok(countOrangeDotPixels(cmpImg2, 0, 520, cmpImg2.height - 200, cmpImg2.height) > 100, "compare sheet 2 last row must render final ref+clone frames");
  // The 3rd column (diff, x roughly 500..760 at width=240) must contain red diff pixels because late differs from ref at offset 0
  const redInDiffCol = countRedPixels(cmpImg1, 500, Math.min(760, cmpImg1.width), 0, cmpImg1.height);
  assert.ok(redInDiffCol > 50, `expected red pixels in diff column of compare sheet, found ${redInDiffCol}`);

  // Compare sheet with conflicting explicit --offset overrides report.json and omits stale diff column
  const sheetOverride = await runBun("sheet.ts", [
    "compare", "--ref", join(root, "ref", "frames"), "--clone", join(root, "late", "frames"),
    "--diff", join(root, "check-late-fixed", "diff"), "--offset", "3",
    "--out", join(root, "sheets-late-override"), "--width", "240", "--per-sheet", "16",
  ]);
  assert.equal(sheetOverride.status, 0, sheetOverride.stderr);
  assert.match(sheetOverride.stderr, /omitting stale diffs/);
  const ovrImg = PNG.sync.read(readFileSync(join(root, "sheets-late-override", "compare-01.png")));
  const redInThirdCol = countRedPixels(ovrImg, 500, Math.min(760, ovrImg.width), 0, ovrImg.height);
  assert.equal(redInThirdCol, 0, "conflicting explicit offset must hide stale red diff column");

  // Zero overlap compare sheet must fail (cannot pass silently)
  const sheetEmpty = await runBun("sheet.ts", [
    "compare", "--ref", join(root, "ref", "frames"), "--clone", join(root, "same", "frames"),
    "--offset", "999", "--out", join(root, "sheets-empty"),
  ]);
  assert.notEqual(sheetEmpty.status, 0, "zero-overlap compare sheet must fail");
});

test("real browser: local file path with Chinese characters and spaces works via capture.ts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate 中文路径 测试 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localHtml = join(root, "子 目录", "motion 测试.html");
  mkdirSync(join(root, "子 目录"), { recursive: true });
  copyFileSync(join(FIXTURES_DIR, "motion.html"), localHtml);

  const outDir = join(root, "输出 目录");
  const r = await runBun("capture.ts", [
    "--url", localHtml, "--out", outDir,
    "--viewport", "320x180", "--clock", "virtual",
    "--fps", "25", "--duration", "1000", "--track", "#dot",
  ]);
  assert.equal(r.status, 0, `local Chinese/space path capture failed: ${r.stderr}\n${r.stdout}`);
  const track = JSON.parse(readFileSync(join(outDir, "track.json"), "utf8"));
  assert.ok(track.samples.length > 20, "should record track samples");
  const xs = track.samples.map((s) => s.els["#dot"]?.x).filter((v) => typeof v === "number");
  assert.ok(Math.abs((xs[xs.length - 1] - xs[0]) - 240) <= 1, `expected ~240px travel, got ${xs[xs.length - 1] - xs[0]}`);
});

test("real browser: local Canvas + WebGL2 fixture produces valid GL artifacts and respects output directory boundary", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate gl 测试 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sentinel = join(root, "sibling-sentinel.txt");
  writeFileSync(sentinel, "keep-me-intact\n");
  const outRef = join(root, "gl-ref");
  const outClone = join(root, "gl-clone");

  const fixturePath = join(FIXTURES_DIR, "canvas-gl.html");
  for (const outDir of [outRef, outClone]) {
    const r = await runBun("capture.ts", [
      "--url", fixturePath, "--out", outDir,
      "--viewport", "320x180", "--clock", "virtual", "--gl",
      "--fps", "25", "--duration", "1000",
    ]);
    assert.equal(r.status, 0, `GL capture failed: ${r.stderr}\n${r.stdout}`);
  }

  // Verify expected GL artifacts exist inside outRef/gl
  assert.ok(existsSync(join(outRef, "gl", "gl.json")));
  assert.ok(existsSync(join(outRef, "gl", "draws.json")));
  assert.ok(existsSync(join(outRef, "gl", "summary.md")));
  assert.ok(existsSync(join(outRef, "gl-track.json")));
  const shaders = readdirSync(join(outRef, "gl", "shaders")).sort();
  assert.ok(shaders.some((f) => f.endsWith(".vert")), `missing .vert shader in ${shaders}`);
  assert.ok(shaders.some((f) => f.endsWith(".frag")), `missing .frag shader in ${shaders}`);
  const glFiles = readdirSync(join(outRef, "gl"));
  assert.ok(glFiles.some((f) => /^canvas2d-.*\.txt$/.test(f)), `missing canvas2d log in ${glFiles}`);

  // Verify animated uProgress channel & gl.ts CLI
  const glTrack = JSON.parse(readFileSync(join(outRef, "gl-track.json"), "utf8"));
  const uProgKey = Object.keys(glTrack.channels).find((k) => k.endsWith("uProgress"));
  assert.ok(uProgKey, `uProgress channel not found in ${Object.keys(glTrack.channels)}`);
  assert.equal(glTrack.channels[uProgKey].kind, "transition");
  assert.equal(glTrack.channels[uProgKey].min, 0);
  assert.equal(glTrack.channels[uProgKey].max, 1);

  const glSum = await runBun("gl.ts", ["summary", outRef]);
  assert.equal(glSum.status, 0, glSum.stderr);
  assert.match(glSum.stdout, /uProgress/);

  const glCmp = await runBun("gl.ts", ["compare", "--ref", outRef, "--clone", outClone]);
  assert.equal(glCmp.status, 0, glCmp.stderr);
  assert.match(glCmp.stdout, /0 of \d+ failing/);

  const ease = await runBun("easing.ts", ["--track", join(outRef, "gl-track.json"), "--channel", "uProgress"]);
  assert.equal(ease.status, 0, ease.stderr);
  const easeJson = JSON.parse(ease.stdout);
  assert.equal(easeJson.bestFits[0].name, "linear");
  assert.ok(easeJson.bestFits[0].rmse < 0.02);

  // Verify directory boundary & isolation
  assert.equal(readFileSync(sentinel, "utf8"), "keep-me-intact\n");
  const glJson = JSON.parse(readFileSync(join(outRef, "gl", "gl.json"), "utf8"));
  for (const p of glJson.programs) {
    for (const f of Object.values(p.files ?? {})) {
      assert.ok(String(f).startsWith("gl/shaders/") && !String(f).includes(".."), `unexpected shader path: ${f}`);
    }
  }
});
