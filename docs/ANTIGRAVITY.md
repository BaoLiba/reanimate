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

| 项目 | 初始状态 | 后续应记录 |
|---|---|---|
| 合成 PNG 与纯函数回归 | Linux 下 11 项通过 | Windows 与锁定依赖下的结果 |
| Windows 安装两次 | 待验证 | 版本、路径、耗时、退出码 |
| 同输入及延迟样例 | 待验证 | 原始及对齐报告、帧数、对比图 |
| Canvas / GL 输出 | 仅文件名函数已测试 | 真实采集及文件清单 |
| OpenCV 与 HyperFrames | 待实施 | 误差与可编辑工程 |

提交精简结论、可重复命令及自制样例。大体积帧目录、私有素材、浏览器缓存和本机绝对路径留在本地。若某阶段失败，记录最小复现、失败证据与下一步。
