# BaoLiba Reanimate 本地实施与验收

目标是让 Windows 上的 Antigravity 能在本地采集、测量和验证动效，最后把已验证的参数交给 HyperFrames。先跑通一段可重复的动画，再接入真实项目。

## 给 Antigravity 的任务

> 读取本文和 `skills/reanimate/SKILL.md`。检查当前分支、远端及未提交修改，在 `feat/baoliba-motion-verification` 上接着做。先完成 P0 的 Windows 安装、真实浏览器回归和证据记录。逐项修复实测问题，保留原有 Bun 命令与输出兼容性。P0 通过后再按顺序做 P1、P2。每个阶段单独提交，更新本文的验收表，向 BaoLiba 的同一 PR 推送。不要推到原作者仓库，不合并 main。未运行项目标为未验证，给出原因和复跑命令。

仓库根目录是开发入口。实际安装单元是 `skills/reanimate/`，运行必需文件都应放在这里。README 中原作者的安装命令会拉取上游。先在当前工作区测试，确认加载的是本分支的文件，保留本机已有配置。

## 本分支已改动

- `scripts/lib.ts` 按平台选择 ffmpeg-static 可执行文件。Windows 安装流程待实测。
- `compare.ts` 在完整轨迹上计算运动窗口。帧号从 0 起，`cloneIndex = refIndex + offset`。正负偏移都换算回参考时间。相同得分优先取绝对值更小的偏移。没有重叠时两项判定均失败。
- `sheet.ts` 从差异目录相邻的 report.json 继承偏移和帧率。显式偏移优先，若与报告冲突，隐藏旧差异及其分数。截图前等待图像解码、字体就绪和浏览器绘制。
- `gl.ts` 限制由页面数据生成的文件名。只在本次任务新建的输出目录采集，保留之前的结果。文件名检查不能替代运行环境隔离。

上游讨论包括 [Windows #4](https://github.com/NiazMorshed2007/reanimate/pull/4)、[FFmpeg #12](https://github.com/NiazMorshed2007/reanimate/pull/12)、[截图 #6](https://github.com/NiazMorshed2007/reanimate/pull/6)、[GL #8](https://github.com/NiazMorshed2007/reanimate/issues/8)、[对齐 #9](https://github.com/NiazMorshed2007/reanimate/issues/9) 和 [修复提案 #16](https://github.com/NiazMorshed2007/reanimate/pull/16)。本分支独立实现，先核对差异，避免重复合并。

## P0 · Windows 与真实浏览器

1. 记录操作系统、Node、Bun、Playwright、浏览器和 FFmpeg 版本。检查 PowerShell 下含中文和空格的工作路径。检查 `capture.ts` 对本地文件 URL 的处理。启动失败时给出具体缺失项。
2. 增加幂等的 `skills/reanimate/scripts/setup.ps1`，与 setup.sh 共用锁文件。检查每条外部命令的退出码，验证 FFmpeg 能实际执行、Chromium 能启动并退出。重复执行不重装正常依赖。同步更新 SKILL.md 的 Windows 操作说明。
3. 运行下方回归并增加真实浏览器测试。覆盖 filmstrip 和 compare 两种模式，检查首行和末行画面、偏移标签、差异列。另做一个本地 Canvas 样例验证正常的 GL 输出和目录边界。依赖缺失、空报告和零重叠不能记为通过。
4. 用同一套样例在 Windows 和 Linux 上复跑。需要 CI 时采用两平台测试矩阵，使用本地生成素材，无 API 密钥。检查 `git diff --check` 和锁文件差异。

### 首次回归

以下命令从仓库根目录在 PowerShell 中执行。Node 22.18+ 用于内置测试运行器。日常采集仍使用 Bun。依赖已经安装时可直接运行最后一行。

```powershell
Push-Location .\skills\reanimate\scripts
try {
  bun install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw 'Dependency install failed' }
  bunx playwright install chromium
  if ($LASTEXITCODE -ne 0) { throw 'Chromium install failed' }
  & .\node_modules\ffmpeg-static\ffmpeg.exe -hide_banner -version
  if ($LASTEXITCODE -ne 0) { throw 'Check ffmpeg-static installation' }
} finally { Pop-Location }
node --test .\skills\reanimate\scripts\regression.test.mjs
```

### 浏览器验收样例

从仓库根目录开一个终端运行 `python -m http.server 8765 --bind 127.0.0.1 --directory docs/fixtures`。另开 PowerShell 执行下列命令。完成后关闭本次启动的服务器。

```powershell
$s = './skills/reanimate/scripts'
$root = Join-Path ([IO.Path]::GetTempPath()) ('reanimate-' + [guid]::NewGuid())
$url = 'http://127.0.0.1:8765/motion.html'
foreach ($name in 'ref','same','late') {
  $src = if ($name -eq 'late') { $url + '?late=1' } else { $url }
  bun "$s/capture.ts" --url $src --out "$root/$name" --viewport 320x180 --clock virtual --fps 25 --duration 1200 --track '#dot'
  if ($LASTEXITCODE -ne 0) { throw "Capture failed for $name" }
}
foreach ($name in 'same','late') {
  bun "$s/compare.ts" --ref "$root/ref/frames" --clone "$root/$name/frames" --offset 0 --out "$root/check-$name"
  if ($LASTEXITCODE -ne 0) { throw 'Compare failed' }
  bun "$s/sheet.ts" compare --ref "$root/ref/frames" --clone "$root/$name/frames" --diff "$root/check-$name/diff" --out "$root/check-$name/sheets" --width 240
  if ($LASTEXITCODE -ne 0) { throw 'Sheet failed' }
  Get-Content -Raw "$root/check-$name/report.json" | ConvertFrom-Json | Select-Object compared,offset,pass,motion
}
Write-Output $root
```

样例为本仓库自制圆点，水平移动 240 px，运动持续 600 ms。相同输入要求帧数一致、全部有重叠、两项通过。late 版晚启动 120 ms，固定偏移 0 时应判定 timing 失败。再去掉 `--offset 0` 另存一轮，检查自动对齐约为 +3 帧，对齐后的误差与原始触发延迟分别记录。自动对齐不能证明触发时机正确。

## P1 · 从视频提取运动参数

参考 [re-edit](https://github.com/zakir5954b-ui/re-edit) 的运动跟踪思路。先实现单目标、指定区域和置信度输出，OpenCV 作为可选依赖。读取视频真实时间戳，记录坐标系、单位、帧率和丢帧。跟踪中断要标记未知，不能填零冒充观测。先输出已有 `easing.ts --series` 可读的毫秒与数值对，再对接 track.json。使用圆点视频验收，建议位移误差不超过 5 px，起止时间各不超过 1 帧。相机运动与多目标另测。

## P2 · 本地 HyperFrames 输出

用可编辑的 HTML 和 GSAP 时间轴重建同一圆点。记录输入分辨率、时基、起止时间、位移、曲线及参数来源。同步渲染、抽帧、比较，替换颜色后复测轨迹。将像素差异与轨迹差异分开报告。优先使用本地已安装版本，不上传素材、不依赖付费接口。保留原有 CLI，将新增依赖放在可选模块。引用第三方代码前检查许可证并保留声明。

## 验收记录

### 环境基线（Windows 原生实测）

- OS：Windows 10 Pro 10.0.19045 (Build 19045)
- Node：`v26.13.1`
- Bun：`1.5.0`
- Playwright：`1.64.1`（锁定于 `skills/reanimate/scripts/bun.lock`）
- Chromium：`156.0.8078.4`（Playwright 真实启动与退出验证通过）
- FFmpeg：`ffmpeg-static@5.3.0` 内置 `ffmpeg.exe` (`6.1.1-essentials_build-www.gyan.dev`)；系统 PATH 另有 `ffmpeg 9.0.2`
- Python / OpenCV：`Python 3.13.17`，`cv2 5.0.0`，`numpy 2.4.4`
- HyperFrames：`0.10.36`（本地 CLI，`hyperframes doctor` 全部必选项通过）

### 阶段验收表

| 项目 | 状态 | 实测结果与误差记录 |
|---|---|---|
| 合成 PNG 与纯函数回归 | P0 通过 | Windows + Node `v26.13.1` + 锁定依赖：`node --test skills/reanimate/scripts/regression.test.mjs` **13/13 通过**（2.00 s），新增 Windows 盘符/空格/中文 `toPageUrl` 与浏览器缺失诊断测试 |
| Windows 安装两次 | P0 通过 | `setup.ps1` 与 `setup.sh` 共用 `bun.lock`（`bun install --frozen-lockfile`，零锁文件改动）；冷启动验证耗时 `12.17 s`（exit 0），二次幂等复跑跳过重装耗时 `2.13 s`（exit 0），均验证 `ffmpeg.exe` 执行与 Chromium 启动退出 |
| 同输入及延迟样例 | P0 通过 | `docs/fixtures/motion.html`（25 fps，1200 ms，31 帧）：① `same`（`--offset 0`）：`compared=31`，`meanMismatch=0`，`timingError={startS:0,endS:0,peakS:0,durationS:0}`，`pass={pixels:true,timing:true}`；② `late`（+120 ms，`--offset 0`）：`compared=31`，`meanMismatch=0.0208`，`timingError.startS=+0.12s`，`pass.timing=false`；③ `late`（自动对齐）：`offset=+3`，`compared=28`，`meanMismatch=0.0006`，`timingError.startS=0s`（原始延迟与对齐误差分离记录）；④ `filmstrip`/`compare` 均验证首末行画面、差异列红像素及显式冲突偏移隐藏旧差异；⑤ 含中文与空格的本地 `file://` 路径采集通过 |
| Canvas / GL 输出 | P0 通过 | 新增本地 `docs/fixtures/canvas-gl.html`（WebGL2 + Canvas 2D），`--clock virtual --gl` 实测产出 `gl/gl.json`、`gl/draws.json`、`gl/summary.md`、`gl/shaders/p1.vert`、`gl/shaders/p1.frag`、`gl/canvas2d-c2.txt`、`gl-track.json`；`uProgress` 通道拟合 `linear`（RMSE < 0.02），`gl.ts compare` 0 failing，目录边界隔离验证通过 |
| 跨平台 CI 矩阵 | 已配置（Linux 实跑待 GitHub Actions 触发） | 已新增 `.github/workflows/reanimate-regression.yml`（`ubuntu-latest` + `windows-latest`，无 API 密钥，全本地夹具）；本机仅实测 Windows，Linux 结果待 CI 运行确认（复跑命令：`bash skills/reanimate/scripts/setup.sh && node --test skills/reanimate/scripts/regression.test.mjs skills/reanimate/scripts/browser.test.mjs`） |
| OpenCV 视频运动跟踪（P1） | P1 通过 | 新增可选模块 `track-video.ts` + `track_video.py`（OpenCV `5.0.0` + `numpy 2.4.4`，缺省依赖清晰报错不破坏主流程）。实测 `motion.html` 圆点视频（25 fps，31 帧，`timestampSource=ffmpeg_pts`，丢帧 `0`）：位移测量 `240.01 px`（误差 `0.01 px` ≤ 5 px），垂直漂移 `0.00 px`，起点 `200.0 ms`（误差 `0 ms`），终点 `840.0 ms`（误差 `+40 ms` / 1 帧，符合 25 fps 量化与 60 Hz rAF 起点对齐），平均置信度 `0.9478`；`easing.ts --series` 拟合 `linear`（RMSE `0.0221`），`--track --compare-track` 对比 DOM `track.json` 平均绝对误差 `1.74 px`。遮挡测试确认中断帧标记 `unknown` 与 `null`（绝不填零），丢帧间隔检测验证通过（`node --test skills/reanimate/scripts/track-video.test.mjs` **2/2 通过**）。相机运动与多目标跟踪列为后续扩展 |
| HyperFrames 本地输出（P2） | P2 通过 | 新增可选模块 `hyperframes-export.ts`（不改动原有 CLI，不增加 `package.json` 必选依赖），并在 `docs/fixtures/hyperframes-dot/` 提供可编辑 HTML + GSAP 3.14.2 样例工程与第三方许可证声明（HyperFrames Apache-2.0 / GSAP Standard License / Reanimate MIT）。基于本地 `hyperframes 0.10.36` 离线实测（零上传、零付费接口，`hyperframes check --no-craft --no-contrast` 0 error / 0 warning，320×180 @ 25 fps，31 帧）：① **原色版**（`#182536` / `#ffba59`）：固定 `--offset 0` 像素差异 `0.61%`（PASS）、原始时序误差 `start 0s / end -0.04s`（PASS），自动对齐 `offset -1` 像素差异 `0.41%`；OpenCV 轨迹复测位移 `240.00 px`（误差 `-0.01 px`）、起止 `200–800 ms`（误差 `0 ms / 0 ms`）、拟合 `linear`（RMSE `0`），轨迹 PASS。② **换色版**（`#f8fafc` / `#2563eb`）：像素差异 `99.74%`（按预期 FAIL；且像素自动对齐会漂移至 `offset 9`），而 OpenCV 轨迹复测位移仍为 `240.00 px`（误差 `-0.01 px`）、起止 `200–800 ms`（误差 `0 ms / 0 ms`）、`linear`（RMSE `0`），轨迹 PASS——完整验证像素差异与轨迹差异分离报告（`node --test skills/reanimate/scripts/hyperframes-export.test.mjs` **2/2 通过**） |

### 复跑命令汇总（仓库根目录）

```powershell
# P0：Windows 幂等安装 + 纯函数/合成帧回归 + 真实浏览器/Canvas/GL 回归
powershell -NoProfile -ExecutionPolicy Bypass -File .\skills\reanimate\scripts\setup.ps1
node --test .\skills\reanimate\scripts\regression.test.mjs .\skills\reanimate\scripts\browser.test.mjs

# P1：可选 OpenCV 单目标视频跟踪 + easing.ts 联调回归
node --test .\skills\reanimate\scripts\track-video.test.mjs

# P2：本地 HyperFrames 离线生成、渲染、像素/轨迹分离验证（含换色复测）
node --test .\skills\reanimate\scripts\hyperframes-export.test.mjs
```

### 已知遗留项

1. **Linux 真机复跑**：已配置 `.github/workflows/reanimate-regression.yml` 双平台（`ubuntu-latest` + `windows-latest`）CI 矩阵覆盖 P0/P1；本机仅实测 Windows 10，Linux 实跑结果待 CI 触发确认（P2 在 CI 中不强制安装 HyperFrames，保持本地可选模块定位）。
2. **P1 扩展范围**：当前完成单目标、指定区域、置信度、真实时间戳、丢帧检测及中断标 `unknown`/`null`；**相机全局运动补偿**与**多目标跟踪**按方案留作后续独立里程碑测试。
3. **HyperFrames 版本提示**：本机实测版本为 `0.10.36`（CLI 提示存在较新版本 `0.10.63`），当前优先沿用本机已安装版本完成离线验收。
4. **Windows `bun.sh/install.ps1` 与 PowerShell 5.1**：官方 Bun 安装脚本在 PS 5.1 下调用 `.NET` 三参数 `ExtractToDirectory` 会报错，已通过解压安装至 `%USERPROFILE%\.bun\bin`；`setup.ps1` 已专门规避 PS 5.1 的原生命令双引号剥离与管道提前中断退出码问题。

提交精简结论、可重复命令及自制样例。大体积帧目录、私有素材、浏览器缓存和本机绝对路径留在本地。若某阶段失败，记录最小复现、失败证据与下一步。
