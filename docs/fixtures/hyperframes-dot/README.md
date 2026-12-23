# HyperFrames Motion Rebuild (main)

- Resolution: 320x180 @ 25 fps (1240 ms)
- Motion: start 200 ms → end 800 ms (duration 600 ms), displacement (240, 0) px
- Easing: measured `linear` → GSAP `none`
- Theme: background `#182536`, dot `#ffba59` (editable in `index.html` CSS variables or via `hyperframes render --variables`)
- Provenance: docs/fixtures/motion.html verified via P0 capture + P1 OpenCV tracker (dx=240px, 200-800ms, linear)

## Local Render (Offline, No Upload)

```powershell
hyperframes check --no-craft
hyperframes render --fps 25 --workers 1 --no-browser-gpu -o render.mp4
```

## Third-Party Licenses

- **HyperFrames CLI**: Apache-2.0
- **GSAP 3.14.2**: Copyright GreenSock, subject to the [GSAP Standard License](https://gsap.com/standard-license)
- **Reanimate**: MIT
