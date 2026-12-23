// Development fixtures only. No tracker, fitter, or HyperFrames imports.
// node skills/reanimate/scripts/p4-motion-fixtures.mjs [output-parent]
// Every invocation creates a fresh directory. Only input.mp4 + targets.json go to the tracker.
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ffmpegPath, writeJson } from "./lib.ts";

const width = 480, height = 270, fps = 30, frameCount = 90;
const halfW = 26, halfH = 18;
const radians = degrees => degrees * Math.PI / 180;
const clamp = x => Math.max(0, Math.min(1, x));
const scenes = ["press", "turn", "camera", "cross", "mixed", "blank"];

function cameraAt(scene, i) {
  if (scene === "blank") return null; // The uniform background provides no camera evidence.
  if (scene !== "camera" && scene !== "mixed") return [1, 0, 0, 0, 1, 0];
  const u = i / (frameCount - 1);
  const s = 1 + 0.16 * u, rad = radians(6 * Math.sin(2 * Math.PI * u));
  const a = s * Math.cos(rad), b = s * Math.sin(rad);
  // Reference plane to screen. Zoom/roll around the center, then pan.
  return [a, -b, 240 + 30*u - 240*a + 135*b, b, a, 135 - 12*u - 240*b - 135*a];
}

function objectsAt(scene, i, camera) {
  function object(id, x, y, scale = 1, angleDeg = 0, space = "world", visibility = "visible") {
    const local = space === "world" ? { x, y, scale, angleDeg } : null;
    const [a, c, tx, b, d, ty] = space === "world" ? camera : [1, 0, 0, 0, 1, 0];
    return { id, space, visibility, local, screen: {
      x: a*x + c*y + tx, y: b*x + d*y + ty, scale: scale * Math.hypot(a,b),
      angleDeg: angleDeg + Math.atan2(b,a) * 180 / Math.PI,
    }};
  }
  const t = (i - 24) / fps;
  const z = i < 24 ? 1 - 0.2*clamp((i-12)/6) :
    1 - 0.2*Math.exp(-3*t)*(Math.cos(16*t) + 3/16*Math.sin(16*t));
  const u = clamp((i-6)/75);
  switch (scene) {
    case "press": return [object("A", 240, 135, z, 0, "screen")];
    case "turn": return [object("A", 130+200*u, 135, 1+0.25*u, 400*u)];
    case "camera":
      return [object("A", 150, 115), object("B", 275+40*u, 175), object("H", 413, 45, 1, 0, "screen")];
    case "mixed":
      return [object("A", 148+50*u, 112, 1+0.2*u, 100*u), object("B", 308-25*u, 179),
        object("H", 413, 45, z, 0, "screen")];
    case "cross": {
      const x = 62+4*i;
      const visibility = x-halfW >= 194 && x+halfW <= 286 ? "hidden" :
        x+halfW <= 194 || x-halfW >= 286 ? "visible" : "partial";
      return [object("A", x, 135, 1, 0, "world", visibility), object("B", 418-4*i, 135)];
    }
    case "blank": return [object("A", 110+220*u, 135, 1, 0, "screen")];
    default: throw new Error("Unknown fixture");
  }
}

function background(frame, camera) {
  if (!camera) return frame.fill(42);
  const [a, c, tx, b, d, ty] = camera, det = a*d - b*c;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const dx = x + 0.5 - tx, dy = y + 0.5 - ty;
    const col = Math.floor((d*dx-c*dy)/det/13), row = Math.floor((a*dy-b*dx)/det/13);
    const seed = Math.imul(col, 73856093) ^ Math.imul(row, 19349663);
    const luma = (Math.imul(seed ^ (seed >>> 13), 1597334677) >>> 26);
    const p = (y*width+x)*3;
    frame[p] = 18+luma; frame[p+1] = 30+luma; frame[p+2] = 48+luma;
  }
}

function paint(frame, obj) {
  const { x, y, scale, angleDeg } = obj.screen;
  const c = Math.cos(radians(angleDeg))/scale, s = Math.sin(radians(angleDeg))/scale;
  const color = { A: [245,147,34], B: [14,201,193], H: [193,121,242] }[obj.id];
  const r = Math.ceil(scale * Math.hypot(halfW,halfH));
  for (let j = Math.max(0, Math.floor(y-r)); j < Math.min(height, y+r); j++) {
    for (let k = Math.max(0, Math.floor(x-r)); k < Math.min(width, x+r); k++) {
      const dx = k+0.5-x, dy = j+0.5-y;
      const u = c*dx+s*dy, v = -s*dx+c*dy;
      if (Math.abs(u) >= halfW || Math.abs(v) >= halfH) continue;
      // Asymmetric fiducials make orientations 180 degrees apart distinguishable.
      const white = (u+15)**2+(v+8)**2 < 25 || (u > 8 && u < 19 && v > 7 && v < 11);
      const dark = Math.abs(v) < 3 && u > -6 && u < 17;
      frame.set(white ? [255,255,255] : dark ? [25,31,42] : color, (j*width+k)*3);
    }
  }
}

function generate(root, scene) {
  const dir = join(root, scene);
  mkdirSync(dir);
  const bytes = width*height*3;
  const pixels = Buffer.alloc(bytes*frameCount);
  const frames = [];
  for (let i = 0; i < frameCount; i++) {
    const camera = cameraAt(scene, i);
    const objects = objectsAt(scene, i, camera);
    const rgb = pixels.subarray(i*bytes, (i+1)*bytes);
    background(rgb, camera);
    paint(rgb, objects[0]);
    if (scene === "cross") {
      // Opaque post in front of A and behind B. A is fully hidden on frames 40..49.
      for (let y = 68; y < 202; y++) rgb.fill(110, (y*width+194)*3, (y*width+286)*3);
    }
    for (const obj of objects.slice(1)) paint(rgb, obj);
    frames.push({ frame: i, tMs: i*1000/fps, camera, objects });
  }
  const targets = frames[0].objects.map(({ id, screen }) => ({
    id, initFrame: 0, roi: [screen.x-halfW, screen.y-halfH, 2*halfW, 2*halfH],
  }));
  const result = spawnSync(ffmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-n", "-f", "rawvideo", "-pix_fmt", "rgb24",
    "-s", width+"x"+height, "-framerate", String(fps), "-i", "pipe:0", "-an",
    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", join(dir, "input.mp4"),
  ], { input: pixels });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(scene + ": " + result.stderr.toString());
  writeJson(join(dir, "targets.json"), { schema: "reanimate.targets.v1", targets });
  writeJson(join(dir, "truth.json"), {
    schema: "reanimate.motion-fixture.v1", scene, width, height, fps, frameCount,
    durationMs: 1000*frameCount/fps, frames,
  });
}

if (import.meta.main) {
  const parent = resolve(process.argv[2] || ".reanimate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "p4-fixtures-"));
  console.log(root);
  for (const scene of scenes) generate(root, scene);
}
