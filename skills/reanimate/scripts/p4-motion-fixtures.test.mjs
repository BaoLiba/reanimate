// Checks the test inputs only. Passing this test says nothing about tracker accuracy.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { ffmpegPath, readJson } from "./lib.ts";

test("P4 fixture integrity: decode all clips, verify timing, anchors, visibility and camera semantics", t => {
  const parent = mkdtempSync(join(tmpdir(), "reanimate 样例 "));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [join(import.meta.dirname, "p4-motion-fixtures.mjs"), parent],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  const [dir] = readdirSync(parent);
  const root = join(parent, dir);
  assert.deepEqual(readdirSync(root).sort(), ["blank", "camera", "cross", "mixed", "press", "turn"]);
  for (const scene of readdirSync(root)) {
    const file = name => join(root, scene, name);
    const { targets } = readJson(file("targets.json"));
    const { frames, width, height, fps } = readJson(file("truth.json"));
    assert.deepEqual([width, height, fps, frames.length], [480, 270, 30, 90]);
    const video = spawnSync(ffmpegPath(), [
      "-v", "error", "-i", file("input.mp4"), "-map", "0:v:0", "-vsync", "0",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], { maxBuffer: 48 << 20, timeout: 30000 });
    assert.equal(video.status, 0, video.error?.message ?? video.stderr.toString());
    const size = width*height*3;
    assert.equal(video.stdout.length, frames.length*size);
    for (const [i, f] of frames.entries()) {
      assert.equal(f.frame, i);
      assert.ok(Math.abs(f.tMs - i*1000/fps) < 0.001);
      assert.deepEqual(f.objects.map(o => o.id), targets.map(o => o.id));
      for (const [k, obj] of f.objects.entries()) {
        const { x, y, scale } = obj.screen;
        if (!i) assert.deepEqual(targets[k].roi, [x-26, y-18, 52, 36]);
        const r = Math.hypot(26,18)*scale;
        assert.ok(Math.min(x, y, width-x, height-y) > r, scene+" clipped at "+i);
      }
      // Count orange pixels of A on decoded frames, independently of the geometry labels.
      let orange = 0;
      for (let j = i*size; j < (i+1)*size; j += 3) {
        const rgb = video.stdout;
        if (rgb[j] > 185 && rgb[j+1] > 93 && rgb[j+1] < 191 && rgb[j+2] < 90) orange++;
      }
      if (scene === "cross" && i >= 40 && i <= 49) {
        assert.equal(f.objects[0].visibility, "hidden");
        assert.equal(orange, 0);
      } else if (f.objects[0].visibility === "visible") {
        assert.ok(orange > 650, scene+" missing target at "+i);
      }
    }
    const a = i => frames[i].objects[0].screen;
    if (scene === "press") {
      assert.equal(a(18).scale, 0.8);
      assert.ok(a(30).scale > 1.1 && a(36).scale < 1);
    }
    if (scene === "turn") assert.equal(a(81).angleDeg, 400);
    if (scene === "blank") assert.ok(frames.every(f => f.camera === null));
    if (scene === "camera") {
      assert.deepEqual(frames[0].objects[0].local, frames[89].objects[0].local);
      assert.notEqual(a(0).x, a(89).x);
      assert.deepEqual(frames[0].objects[2].screen, frames[89].objects[2].screen);
    }
  }
});
