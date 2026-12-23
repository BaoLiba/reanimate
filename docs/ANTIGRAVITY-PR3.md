# PR #3 · 从广告视频提取可编辑的多层动效

> 给 Antigravity 的执行任务。基于 [PR #2](https://github.com/BaoLiba/reanimate/pull/2) 合并点 `79da8320`，在 `BaoLiba/reanimate` 的 `feat/p4-transform-camera-multitrack` 分支连续实施 P4-3 至 P4-6，提交到同一个 Draft PR。先读本页，再读 [历史验收记录](ANTIGRAVITY.md) 和 [现有技能说明](../skills/reanimate/SKILL.md)。沿用当前分支，忽略历史文档中的旧分支指令。

本次初始提交提供实施方案、六组视频生成器及样例自检。跟踪器、拟合器、相机补偿、多目标关联和新导出器均待实现。以每段动作能独立测量、编辑、渲染、复测为交付单位。禁止把整条源视频铺底当成重建结果。

## 1. 在仓库根目录开始

保留已有未提交工作。先核对远端、分支、依赖版本和可用磁盘。Windows PowerShell 可直接执行下面的命令。WSL 使用 `bash skills/reanimate/scripts/setup.sh` 替换安装行。使用现有 Node 24、Bun、Python 3、OpenCV 和 NumPy，真实渲染优先使用本机已装的 HyperFrames。保持 HyperFrames 为可选依赖。

```powershell
git remote -v
git status --short --branch
git rev-parse HEAD
powershell -NoProfile -ExecutionPolicy Bypass -File .\skills\reanimate\scripts\setup.ps1
python -c "import cv2, numpy; print(cv2.__version__, numpy.__version__)"
node --test skills/reanimate/scripts/regression.test.mjs skills/reanimate/scripts/browser.test.mjs skills/reanimate/scripts/track-video.test.mjs skills/reanimate/scripts/p4.test.mjs
node --test skills/reanimate/scripts/p4-motion-fixtures.test.mjs
node skills/reanimate/scripts/p4-motion-fixtures.mjs
```

最后一条命令打印新目录，每次都在 `.reanimate/p4-fixtures-*/` 下新建。每组含 `input.mp4`、首帧初始化框 `targets.json`、仅评分端可读取的 `truth.json`。将视频和初始化框复制到与真值分离的临时目录，再运行待测程序。评分端在分析产物写完后读取真值。禁止按样例名、颜色、帧序号、轨迹参数或本机目录编写特例。

PR #2 的记录是双平台 CI 每平台 46 项、本机含渲染每平台 51 项。先记录当前分支实测数，新增样例自检和新算法测试单列。缺环境写明未验证项和复跑命令。每一阶段先补验收反例，再实现、复跑、提交并更新 PR 描述。完成一个阶段后继续下一阶段，前置依赖失败时保留失败证据，继续可独立完成的工作。

## 2. 已提供的输入与真值

每组 480×270、30 fps、90 帧。帧号从 0 开始，视频时长 3000 ms。参考坐标按原始图像像素计，右为 x 正方向，下为 y 正方向，顺时针为正角度。物体中心为旋转及缩放原点，初始大小 52×36。合成夹具中 A、B、H 都是任意标识符，分析代码不能根据名称推断运动或坐标系。

| 目录 | 可独立核对的现象 | 必看反例 |
| --- | --- | --- |
| `press` | 第 12～18 帧按下，缩到 0.8，保持到第 24 帧释放，之后衰减振荡 | 用单调 ease-out 代替回弹应失败 |
| `turn` | 中心移动 200 px，等比放大到 1.25，累计顺时针旋转 400° | 只转 40° 终点相同，轨迹应失败 |
| `camera` | 镜头同时平移、变焦、旋转。A 在场景内静止，B 独立移动，H 固定在屏幕 | 对 H 再施加相机矩阵应失败 |
| `cross` | 两目标交叉，A 在柱后，第 40～49 帧完全不可见，B 从柱前通过 | 交换身份、遮挡期伪造观测、永久丢失均应失败 |
| `mixed` | 变焦运镜下 A 自身缩放和旋转，B 移动，H 在屏幕上按压回弹 | 单独关闭补偿、交换 ID、删去回弹，逐项验证评分器 |
| `blank` | 纯色背景仅一个运动物体，缺乏全局参考 | 相机必须报告不可观测，保留物体屏幕坐标 |

`truth.json` 的 `frames[].camera` 为行优先 `[a,c,tx,b,d,ty]`，表示从首帧场景平面到当前屏幕的 2×3 矩阵。`null` 表示无法辨识。`objects[].screen` 是屏幕姿态，`local` 是场景姿态，屏幕层的 `local` 为 null。隐藏期间仍写入理想位置，仅用于诊断，严禁将它计为真实观测。`visibility` 分 visible、partial、hidden，完整可见帧和部分可见帧分别统计。

## 3. 先约定接口，再分步实现

下面是**待实现**的 CLI 示例。允许调整命名，同步更新说明、测试和帮助。保留现有 `track-video.ts --roi`、`track.json`、旧版 manifest、UI 专项、`compare.ts` 和 `verify` 的默认行为及原阈值。

```powershell
# $case 仅含视频和初始化框，$truth 指向评分端参考文件，$run 是新的输出目录
bun skills/reanimate/scripts/track-video.ts --in "$case/input.mp4" --targets "$case/targets.json" --motion similarity --camera auto --out "$run/analysis"
bun skills/reanimate/scripts/hyperframes-export.ts generate --motion-scene "$run/analysis/motion-scene.json" --out "$run/project"
bun skills/reanimate/scripts/hyperframes-export.ts verify --project "$run/project" --ref-motion "$truth" --out "$run/verify"
```

- `--targets` 接受 `reanimate.targets.v1`，每项 `{id, initFrame, roi:[x,y,w,h]}`，支持可选 `space: auto|screen|world`。默认 auto。拒绝重复 ID、越界框、无效时间和互斥参数。单目标允许沿用旧初始化方式。人为设置区域、帧、运动层、掩膜或参数必须进入 provenance。指定初始框属于辅助初始化。
- 新增 `motion-scene.json`，schema 建议 `reanimate.motion-scene.v1`。保存源分辨率、真实 PTS、原始帧号、镜头范围、末帧持续时间、`sourceTimeMs`、`localTimeMs`、每帧相机、按 ID 排列的观测、分段曲线和来源。使用有限数值及明确单位，未知值写 null。保留原始序列供审计。
- 每个目标记录 `id, shotId, space, status, confidence, reason, screen, local`。姿态为 `{x,y,scale,angleDeg}`。分别标记位移、角度、比例的有效性。`tracked` 才计入观测覆盖率。`predicted` 的估计值放单独字段，`unknown` 时观测为空。`shot_outside` 不跨镜继承。镜头估计失败时保留 screen，依赖补偿的 local 为空。
- 建议复用 `track-video.ts` 和 `track_video.py` 的解码、时间戳与初始化，复用 `detect_shots.py` 的镜头边界。将新跟踪、相机模型、目标关联、曲线拟合、独立评分拆成小模块，运行依赖均置于 `skills/reanimate/scripts/`。在 `hyperframes-export.ts` 按 schema 分派，避免把处理逻辑全部堆进现有入口。

## 4. 实施顺序与验收

下列数值是本 PR 新能力的初始验收目标，只用于预先定义的合成正例。真实素材逐条报告结果和局限。保留原有更严格的回归门槛。若夹具或门槛有问题，先提交证据和调整理由，保留原结果，避免根据失败样本反向放宽标准。

### P4-3 · 位置、等比缩放、旋转、按钮按压

- [x] 用单个 ROI 先跑 `turn` 和 `press`。以局部特征或光流加稳健相似变换估计为起点。低纹理可回退多尺度模板，限制候选范围。保留首帧基准避免逐帧漂移。错误匹配不得污染模板。
- [x] 输出中心、相对初始尺寸的比例、连续展开角度、旋转中心和每帧置信度。按下、保持、释放、恢复各有时间点和幅度。全局变化与局部按压暂时分开测试。缺少交互日志时仅报告视觉按压候选。
- [x] 在完整可见的合成帧上，逐目标观测覆盖率 ≥95%，中心欧氏误差均值 ≤3 px，比例相对误差均值 ≤3%，连续角度绝对误差均值 ≤3°，总转角误差 ≤5°。按压最低比例绝对误差 ≤0.03，按下和释放误差各 ≤1 帧。对对称圆形或无纹理区域无法判断方向时角度应为空。
- [x] 加入逆时针跨零、只旋转不缩放、恒定尺寸高亮、静止按钮、非首镜头和 VFR 回归。确保旋转后的外接框变宽不会被当成缩放。

### P4-4 · 弹簧回弹和非单调重建

- [x] 从可靠观测中提取极值及时间、超调量、衰减和稳定区间。按真实时间拟合阻尼振荡或分段关键帧。比较单调模型和回弹模型，保留误差、选择依据及低置信度回退。证据不足时不要强行给出物理参数。
- [x] `press` 复现按下、保持、释放、越过稳态再回摆。以稳态比例 1 为基准，首个过冲峰和后续首个反向谷的时间各误差 ≤1 帧，幅度绝对误差各 ≤0.03。稳定时间定义为进入稳态 ±0.02 后持续到片尾且至少 5 帧，误差 ≤3 帧。未稳定则输出未观测到稳定。
- [x] 新增不同频率、不同阻尼、无超调、单调 ease、短暂反光和缺峰反例。导出可编辑的 GSAP 时间轴，支持替换目标图形和单独修改幅度。随机 seek 到峰谷、起止点与顺序播放一致。

### P4-5 · 镜头运动补偿

- [x] 在每个镜头独立初始化，排除目标、固定 HUD 和动态前景，用空间分散的背景特征、稳健拟合与关键帧校正估计二维平移、缩放和旋转。报告内点数、比例、空间覆盖、重投影残差与失败原因。支持关闭补偿作对照。
- [x] 统一约定 `screen = camera × local`。世界层使用逆矩阵恢复位置并消除相机比例和角度，屏幕层单独渲染。单帧不足以判断的层保留歧义。背景不足、强视差、突变、奇异矩阵不能输出伪造的成功结果。切镜重置，禁止跨镜插值。
- [x] `camera` 与 `mixed` 中相机有效帧 ≥95%。用画面四角和中心共 5 个探针比较真值与估计矩阵，所有有效探针的重投影误差均值 ≤3 px。`camera` 的 A 补偿后中心漂移均值 ≤3 px，B 保留独立位移，H 的屏幕中心漂移均值 ≤2 px。`blank` 相机不可验证，不能把唯一前景当作镜头。
- [x] 加入纯平移、仅推拉、镜头切换、平面纹理不足、前景占满画面反例。保留关闭补偿和开启补偿的并排视频与指标。

### P4-6 · 多目标跟踪、遮挡与身份恢复

- [x] 支持至少 2～3 个初始化目标共享解码和相机估计。按外观、运动、空间和置信度做一对一关联。遮挡时冻结外观更新，重新出现时有证据才恢复同一 ID。无可靠证据保持 unknown，切镜后显式重建身份。
- [x] 在 `cross` 中 A 第 40～49 帧不得报告 tracked。A 全片真实观测覆盖率最多 80/90，不能以此否决正确的遮挡处理。分别输出全片、可见期、部分遮挡期覆盖率，完整可见帧逐 ID 覆盖率 ≥95%，身份切换为 0，最晚在重新完整可见后 3 帧内恢复，B 持续可见。目标与真值按初始化身份绑定，评分时禁止逐帧重新配对掩盖换 ID。
- [x] `mixed` 同时检验三条轨迹、相机和 HUD 回弹。每个目标单独通过，另给整体结论。补测外观近似交叉、只有一个目标离场、长遮挡、误重识别、目标出生时间不同、镜头硬切。身份无法区分时报告不确定，不虚构恢复。

## 5. 从导出到复测

1. 输出可替换的独立元素、相机父层和屏幕层。保留锚点、层级、遮挡顺序与镜头局部时间。缺少原始资产时使用原创几何代理，在报告中标识。遮挡区间不计为测量成功，重建层如使用预测必须保留来源。
2. 执行 HyperFrames check、真实 render、从渲染视频重新测量、用独立真值评分，输出 `verification-report.json` 和 `verification-report.md`。相机需要带纹理的验证背景。原始观测、拟合、渲染复测分别打分，无独立参考只报 SELF-ONLY。原图换色、代理图形的像素差与运动误差分列。
3. 复用已有完整预期时间网格和缺帧处理。按 PTS 分别计算参考、重建及有效重叠覆盖率，明确实际观测与插值。渲染偏移 0 的结果用于时序验收，自动对齐用于诊断。删除中间帧、重复时间戳、尾部截断、错误 ID、错误旋转圈数及预检超时必须有负例。预览不能作为正式验收。
4. 每次运行使用独立工作目录，保留现有输入输出冲突检查、产物归属和并发写入保护。分析数据不得读取真值。使用单独评分命令或阶段，真值、输入、输出均隔离。复用报告时不能读到上次 PASS。
5. 真实开发样本可用时按 A01/A02、D02/D03、C 类游戏 UI 顺序测试。D01 保留为负例，D04 和其余留出样本封存。保持 P3、P4 历史数据不变。缺素材时按 ID 列出缺口并完成合成验证，不用合成样例填真实广告配额。PARTIAL、UNSUPPORTED、UNVERIFIED、超时及辅助初始化单列。动效可编辑与整条素材可复用分开计数。

## 6. 在同一 PR 提交证据

- [x] 依次提交 P4-3、P4-4、P4-5、P4-6 及集成验收。每步更新本表，附提交 SHA、实测结果、失败原因和下一步。禁止提交原始广告、私有路径、缓存、大视频和运行目录。
- [x] 将样例自检和新增的快速合成测试加入 `.github/workflows/reanimate-regression.yml` 现有 Ubuntu / Windows 矩阵。当前工作流对本分支使用 `pull_request` 事件，初始 CI 不包含新夹具测试。保留旧入口、依赖策略和全部现有测试。HyperFrames 实际渲染与长基准继续在本地执行。
- [x] Windows 与 WSL2 复跑原始套件和新增测试。执行 `node --test skills/reanimate/scripts/hyperframes-export.test.mjs` 与新增真实闭环套件。检查 `git diff --check`、`git diff origin/main...HEAD -- skills/reanimate/scripts/bun.lock`。保留 1080p 270 帧原有比较器 RSS <1 GiB 的验证，另测相同尺寸下单目标、相机、三目标的耗时与峰值 RSS，注明硬件与方法，不把整条流水线和比较器混算。
- [x] 更新 `skills/reanimate/SKILL.md`、CLI 帮助和本页验收表。列出 6 组样例各自的真值对照、失败反例、环境版本、可复跑命令和本地证据相对位置。完成后停在 Draft，等待审核，不合并、不部署、不另开 PR。

### 里程碑验收总表

| 里程碑 | SHA | Windows / WSL2 | Linux / Windows CI | 独立真值与反例 | 真实素材与未验证项 |
| --- | --- | --- | --- | --- | --- |
| 基线回归 | `4235473` | Win `46/46` + HF `5/5` + 夹具 `1/1`；WSL2 `46/46` + 夹具 `1/1` | PR #2 基线双平台 46/46 PASS | `p4-motion-fixtures.test.mjs` 1/1 PASS | P3/P4 历史数据与 `D04` 保持封存未动 |
| P4-3 变换与按压 | `c9acbf5` | Win `p4-3` `4/4` PASS；WSL2 `4/4` PASS | [Run 51281505252](https://github.com/BaoLiba/reanimate/actions/runs/51281505252) PASS | `turn` 中心 `0.058px`/比例 `0.26%`/总转角误差 `0.022°`；`press` 最低比例误差 `0.0013`、按/放 `0` 帧；40° vs 400°、重复 ID/越界框、对称圆/无纹理角度空、逆时针跨零、纯旋无假缩放、恒定尺寸高亮、非首镜头、VFR 全过 | `A01` 主镜头覆盖率 `85.9% → 98.7%` 且检出视觉按压候选（`minScale=0.9194`）；`A02` 抗高亮波纹 `39.1% → 96.7%` |
| P4-4 回弹 | `7e70ea2` | Win `p4-4` `3/3` PASS；WSL2 `3/3` PASS | [Run 51282402932](https://github.com/BaoLiba/reanimate/actions/runs/51282402932) PASS | `press` 阻尼振荡峰/谷时间 `0` 帧、幅值 ≤`0.015`、稳定时间误差 ≤`1` 帧；单调 ease-out 替代反例 FAIL；高频/低阻尼未稳定/过阻尼/单调/1 帧反光/缺峰 6 组反例全过；Chromium+GSAP 3.14.2 随机 seek 差 `<1e-5` | `A01` 真实按压无二次回弹，按单调模型诚实输出（无强行物理弹簧参数） |
| P4-5 镜头补偿 | `8af56af` | Win `p4-5` `2/2` PASS；WSL2 `2/2` PASS | [Run 51283410389](https://github.com/BaoLiba/reanimate/actions/runs/51283410389) PASS | `camera`/`mixed` 相机有效帧 `100%`，5 探针重投影 `0.084px / 0.086px`；`A` 局部漂移 `0.112px`，`H` 屏幕漂移 `0.004px`；`blank` 报告不可观测（`0` 假成功）；对 `H` 施加相机矩阵反例 FAIL；纯平移/推拉/切镜重置/前景占满/强视差全过；支持 `--camera-compare-out` 并排视频 | `D02` 覆盖率 `5.9% → 26.5%`、`D03` `7.7% → 23.1%`；3D 强视差/非刚体变形下相机诚实报 `unobservable`，未伪造 2D 相机 |
| P4-6 多目标和遮挡恢复 | `e1b8b78` | Win `p4-6` `2/2` PASS；WSL2 `2/2` PASS | [Run 51284180308](https://github.com/BaoLiba/reanimate/actions/runs/51284180308) PASS | `cross`：`A` 隐藏帧 `40..49` 跟踪 `0/10`、可见帧 `100%`、部分可见 `23.1%`、全片 `66.7%`、恢复延迟 `0` 帧、身份切换 `0`，`B` `100%`；`mixed` 三目标+相机+HUD 回弹全过；换 ID/伪造遮挡/永久丢失/去补偿/去回弹反例全 FAIL；近似外观交叉报 `identity_ambiguous`、单目标离场+防误重识别、24 帧长遮挡、错峰出生、硬切全过 | C 类游戏 UI（`C01–C04`）本地无真实广告素材，已按 ID 单列缺口，未用合成夹具顶替 |
| 集成复测 | `334f055` | Win 原始 `46/46` + HF `5/5` + 夹具 `1/1` + P4-3~6 `11/11` + 真实闭环 `2/2`（总 `65/65`）；WSL2 原始 `46/46` + 夹具 `1/1` + P4-3~6 `11/11` + 真实闭环 `2/2` | [PR Run 51286829937](https://github.com/BaoLiba/reanimate/actions/runs/51286829937) & [Push Run 51286820684](https://github.com/BaoLiba/reanimate/actions/runs/51286820684) Ubuntu + Windows 双平台 58/58 PASS | 6 组官方夹具全部完成真实 `hyperframes check + render + re-track + 独立 truth.json 评分`（原始观测 / 拟合曲线 / 渲染复测三层全部 PASS）；`press` 换色代理通过；无 `--ref-motion` 严格报 `SELF-ONLY`；删帧/重复时间戳/尾截断/错 ID/错圈数/预检超时/预览降采样/复跑防陈旧 PASS 全过 | `A01` 真实广告导出 HyperFrames 工程离线实渲 `SELF-ONLY` 通过（`check=passed`, `render=rendered`, `99.1%`）；`D01` 负样本单列；`D04` 严格封存；WSL2 上原生 `/usr/bin/node` 为 Ubuntu 22.22（无 TS stripping），使用 `bun test --timeout 300000` 执行全部 60 项测试 |

### 六组官方夹具独立真值对照（隔离输入，零真值泄漏）

| 样例 | 目标 | 空间判定 | 完整可见覆盖率 | 部分/全片覆盖率 | 隐藏帧误报 | 中心均值误差 (≤3px) | 比例相对误差 (≤3%) | 连续角度误差 (≤3°) | 总转角误差 (≤5°) | 相机 5 探针 (≤3px) / 有效帧 (≥95%) | 专项指标（按压/回弹/局部/恢复） | 真实 HyperFrames 渲染复测 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| `press` | `A` | `ambiguous`（静镜） | `100.0%` | `— / 100.0%` | `0` | `0.050 px` | `0.41%` | `0.075°` | `0.012°` | `0.000 px / 100%` | 按压最低比例误差 `0.0013`、按/放 `0` 帧；回弹峰/谷/稳定全 PASS | **PASS**（含 `#2563eb` 换色代理 PASS） |
| `turn` | `A` | `ambiguous`（静镜） | `100.0%` | `— / 100.0%` | `0` | `0.058 px` | `0.26%` | `0.122°` | `0.022°` (`400°`) | `0.005 px / 100%` | 连续展开 `400°` 零跳变；旋转外接框未误判缩放 | **PASS**（无 `--ref-motion` 报 `SELF-ONLY`） |
| `camera` | `A / B / H` | `world / world / screen` | `100% / 100% / 100%` | `— / 100%` | `0` | `0.084 / 0.068 / 0.004 px` | `0.29 / 0.29 / 0.00%` | `0.143 / 0.178 / 0.021°` | `0.013 / 0.090 / 0.005°` | **`0.084 px / 100%`** | `A` 局部漂移 `0.112 px`、`B` `0.106 px`、`H` 屏幕漂移 `0.004 px` | **PASS**（纹理验证背景 + 相机/屏幕分层） |
| `cross` | `A / B` | `ambiguous`（静镜） | **`100% / 100%`** | `A: 23.1% / 66.7%`；`B: — / 100%` | **`0 / 10`** | `0.005 / 0.005 px` | `0.02 / 0.01%` | `0.017 / 0.010°` | `0.022 / 0.010°` | `0.005 px / 100%` | `A` 恢复延迟 **`0` 帧**（≤3），身份切换 **`0`**，`B` 持续可见 | **PASS**（遮挡区间隐藏不伪造观测） |
| `mixed` | `A / B / H` | `world / world / screen` | `100% / 100% / 100%` | `— / 100%` | `0` | `0.054 / 0.080 / 0.049 px` | `0.21 / 0.29 / 0.43%` | `0.119 / 0.167 / 0.084°` | `0.145 / 0.047 / 0.018°` | **`0.086 px / 100%`** | `A` 局部 `0.096 px`、`B` `0.110 px`、`H` 屏幕 `0.049 px` + 按压 `0.0032` + 回弹全 PASS | **PASS**（三目标 + 相机 + HUD 回弹闭环） |
| `blank` | `A` | `screen` | `100.0%` | `— / 100.0%` | `0` | `0.164 px` | `0.23%` | `0.065°` | `0.007°` | **不可观测 (`0%`, 0 假矩阵)** | 未把前景误当相机，完整保留物体屏幕坐标 | **PASS**（纯色背景无假相机） |

### 真实广告开发样本复跑记录（严格保持 P3/P4 历史数据不变、`D04` 及保留样本封存）

> 严格口径：所有真实样本均采用人工辅助初始框（`assisted_initial_boxes`）；单组件可编辑动效工程产出与完整广告素材级复用分开计数；`D01` 负样本与 `D04` 封存保留样本单列，不计入正式配额；缺素材按 ID 列出，不用合成夹具顶替。

| 样本 ID | 角色 / 类型 | 对比基线（P4-1 主镜头覆盖率） | PR #3 实测（全片 / 主镜头覆盖率） | 相机状态 | 动作/模型实测 | 耗时 / 峰值 RSS | 结论与局限（相对证据路径） |
| --- | --- | ---: | ---: | --- | --- | ---: | --- |
| `A01` | 开发（网页按钮交互） | `85.9%`（按压丢 6 帧） | `73.3% / 98.7%` | `observable`（`80.0%`, `0.088 px`） | `space=screen`, `press=true (minScale=0.9194)`, `monotonic` | `14.04 s / 834.4 MiB` | **PARTIAL / 单动效可编辑工程已产出**（HyperFrames `check=passed`, `render=rendered`, `SELF-ONLY 99.1%`，无真值故不标独立参考 PASS，不计整条广告复用）；证据：`pr3-real-eval/A01/` |
| `A02` | 开发（卡片 + 高亮波纹） | `39.1%`（高亮丢 84 帧） | `75.2% / 96.7%` | `unobservable`（`22.6%`, 静态/强前景） | `press=false`（未被波纹误触发）, `piecewise-keyframe-fallback` | `44.84 s / 1130.4 MiB` | **PARTIAL**（抗高亮波纹覆盖率显著提升至 `96.7%`，无独立真值）；证据：`pr3-real-eval/A02/` |
| `D02` | 开发（拉镜缩放主体） | `5.9%` | `26.5% / 26.5%` | `unobservable`（`2.9%`） | `piecewise-keyframe-fallback` | `88.32 s / 690.1 MiB` | **FAIL（3D 透视拉远与大尺度视角变化超出 2D 相似模型）**；相机诚实拒识未伪造；证据：`pr3-real-eval/D02/`（含 `camera-off-vs-on.mp4`） |
| `D03` | 开发（摇镜 + 3D 骨龙） | `7.7%` | `12.5% / 23.1%` | `unobservable`（`0.0%`） | `monotonic` | `55.82 s / 698.8 MiB` | **UNSUPPORTED / FAIL（非刚体 3D 角色变形占满画面）**；相机诚实拒识；证据：`pr3-real-eval/D03/`（含 `camera-off-vs-on.mp4`） |
| `D01` | 负样本（静态四分屏 + 反光） | `77.5%`（负样本） | `56.2% / 56.2%` | `observable`（`55.0%`, `0.425 px`） | `press=false` | `135.22 s / 593.4 MiB` | **负样本单列**（6 次大面积强反光遮挡），不计入正式配额；证据：`pr3-real-eval/D01/` |
| `C01–C04` | 开发/保留（游戏 UI 缺口） | `PENDING` | — | — | — | — | **缺口单列**：本地无 `C01`（奖励飞入）、`C02`（装备旋转入槽）、`C03`（卡牌放大回弹）、`C04`（保留：多金币交叉）真实广告素材，已由合成回归验证核心算法，未顶替真实配额 |
| `D04`（及 `A04/B04/E04`） | 保留样本（封存） | `SEALED` | `SEALED` | `SEALED` | `SEALED` | — | **严格封存未触碰、未读取、未调参、未复跑** |

### 1080p 270 帧性能与峰值 RSS 基准（与 `compare.ts` 独立分测）

- **原有比较器 `compare.ts` 基准**（保留 P4-0 原验收结果，不与跟踪流水线混算）：1080p 270 帧 WSL2 实测单对齐 `0.60 GiB`、融合双对齐 `0.77–0.83 GiB`（均 `< 1 GiB`）。
- **新增 P4 跟踪与相机补偿基准**（`node skills/reanimate/scripts/benchmark-p4-motion.mjs`，`1920×1080 @ 30fps, 270 帧`，流式单遍解码 + YUV Gauss-Newton 相似变换 + 关键帧校正 LK 相机，OS 内核峰值 RSS `GetProcessMemoryInfo` / `ru_maxrss`）：

| 环境与硬件 | 场景 | 端到端耗时 | Python 耗时 | 峰值 RSS | 覆盖率 / 相机有效率 |
| --- | --- | ---: | ---: | ---: | --- |
| Windows 10 (`i5-7500` 4C, 39.9 GiB, Node 26.13.1, Bun 1.5.0, OpenCV 5.0.0) | 单目标（无相机） | `40.45 s` | `40.12 s` | `372.30 MiB` | `100%` / `off` |
| Windows 10 (`i5-7500` 4C, 39.9 GiB) | 单目标 + 相机补偿 | `48.82 s` | `48.54 s` | `372.66 MiB` | `100%` / `100%` |
| Windows 10 (`i5-7500` 4C, 39.9 GiB) | 三目标 + 相机补偿 | `77.25 s` | `76.87 s` | `373.80 MiB` | `A/B/H 100%` / `100%` |
| WSL2 Ubuntu 26.04 (`i7-8700` 12C, 31.3 GiB, Bun 1.4.5, OpenCV 5.1.0) | 单目标（无相机） | `25.81 s` | `25.56 s` | `515.08 MiB` | `100%` / `off` |
| WSL2 Ubuntu 26.04 (`i7-8700` 12C, 31.3 GiB) | 单目标 + 相机补偿 | `37.31 s` | `36.86 s` | `520.79 MiB` | `100%` / `100%` |
| WSL2 Ubuntu 26.04 (`i7-8700` 12C, 31.3 GiB) | 三目标 + 相机补偿 | `69.33 s` | `68.91 s` | `516.71 MiB` | `A/B/H 100%` / `100%` |

### 环境版本与可复跑命令

- **Windows 原生**：Windows 10 Pro (10.0.19045)，Node `v26.13.1`，Bun `1.5.0`，Python `3.13.17`，OpenCV `5.0.0`，NumPy `2.4.4`，HyperFrames `0.10.36`
- **WSL2 Ubuntu**：Linux `6.18.58.1-microsoft-standard-WSL2`，Bun `1.4.5`，Python `3.14.4`（venv），OpenCV `5.1.0`，NumPy `2.4.4`，HyperFrames `0.10.63`
- **本地证据相对位置**：合成夹具 `.reanimate/p4-fixtures-*/`；真实样本验证 `pr3-real-eval/{A01,A02,D02,D03,D01}/`（均不入库）

```powershell
# 1. 夹具自检与生成
node --test skills/reanimate/scripts/p4-motion-fixtures.test.mjs
node skills/reanimate/scripts/p4-motion-fixtures.mjs

# 2. 全量快速回归（Windows Node 24+；WSL2 如系统 node 无 TS stripping 可改用 bun test --timeout 300000）
node --test skills/reanimate/scripts/regression.test.mjs skills/reanimate/scripts/browser.test.mjs skills/reanimate/scripts/track-video.test.mjs skills/reanimate/scripts/p4.test.mjs skills/reanimate/scripts/p4-motion-fixtures.test.mjs skills/reanimate/scripts/p4-3.test.mjs skills/reanimate/scripts/p4-4.test.mjs skills/reanimate/scripts/p4-5.test.mjs skills/reanimate/scripts/p4-6.test.mjs

# 3. 本地 HyperFrames 真实离线渲染闭环（原有 P2/P4-B + 新增 P4-3..P4-6 六夹具闭环）
node --test skills/reanimate/scripts/hyperframes-export.test.mjs skills/reanimate/scripts/p4-closedloop.test.mjs

# 4. 1080p 270 帧性能与峰值 RSS 基准 + 锁文件与空白检查
node skills/reanimate/scripts/benchmark-p4-motion.mjs
git diff --check
git diff origin/main...HEAD -- skills/reanimate/scripts/bun.lock
```
