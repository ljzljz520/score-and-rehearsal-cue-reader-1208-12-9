# 流式读谱台（score-console）

一套同时接收**演奏流**与**练习提示流**的读谱台。浏览器打开后可在「聆听主旋律」与「只看提示」之间切换；解析器在两路输入之间做严格隔离，提示话术里出现类似音符的写法也只会作为提示展示，绝不点亮或发声琴键。

## 快速开始

```bash
npm install                 # 仅 devDependency: playwright-core（UI 验证用）
npm start                   # http://localhost:8787
```

页面左右两栏：左栏分别粘贴演奏流与提示流，右栏显示正式字幕、琴键与计数器。勾选「截断续传」后送入同一条流，会按字节随机切成小块（包括切在多字节字符和 JSON 帧中间）再续传。

## 协议

每行一帧，JSON。`lane` 决定归属，解析器逐行分流。

**演奏流（唯一发声源）**

| type | 字段 | 含义 |
| --- | --- | --- |
| `start` | — | 开始 |
| `note` | `key`（如 `C4` / `F#5` / `Bb3`）或 `midi` | 一次击键，推进发声水位线 `seq` |
| `mark` | 任意 | 备注，不发声 |
| `tail.open` | `id?` | 打开演奏尾段，此后的音可被提示以 `afterTail` 等待 |
| `tail.close` | `id?` | 关闭尾段 |
| `end` | — | 演奏收尾 |

**练习提示流（永不发声）**

| type | 字段 | 含义 |
| --- | --- | --- |
| `open` | `id`，可选 `afterScore` / `afterTail` | 打开一条会被分片送入的提示 |
| `text` | `id`、`text` | 追加文本分片 |
| `close` | `id` | 关闭该条 |
| `hint` | `id?`、`text`，可选 `afterScore` / `afterTail` | 单帧完整提示 |
| `revoke` | `id` | 撤回一条提示 |

不带 `lane` 的行：提示类帧按提示处理，`note` / `end` 等演奏类一律忽略。非 JSON 的纯文本行只会被当作完整提示文本。

**提示文本里的音符写法**（`⟦note:C4⟧` 或 `[[note:C4]]`）只会被扫描为 `suggestions` 供展示，永远不会进入发声路径。

## 关键不变量

1. **文本与乐谱隔离**：只有 `lane:"score"` 的 `note` 帧能推进发声水位线；提示流里的任何帧、任何文本都不能。
2. **字面退出标记无效**：`<<END>>`、`[EXIT]`、`{{exit}}`、`{"type":"end"}` 出现在提示正文里不会结束演奏。
3. **任意切点续传等价**：流可切在任意字节处（含多字节 UTF-8 与帧中间）后继续送入，最终发声键序列与整条一次播完完全一致。
4. **未闭合不上屏**：一条提示帧未 `close`，或文本里的 `⟦note:…⟧` 没闭合，都停留在待发区，绝不进入正式字幕区。
5. **竞态安全**：提示撤回只影响提示，不清空已录琴键；以 `afterScore` / `afterTail` 门控的提示要等琴音收齐（水位线达标 / 尾段关闭）才可发布。

## 验证

```bash
npm test                                              # 解析器回归 + IEM 26 项（共 40 项）
taskset -c 0 node --expose-gc scripts/bench.mjs        # 单核 4 MiB/s 持续流入
PLAYWRIGHT_LIB_PATH=… node scripts/ui-check.mjs        # 真实浏览器端到端
npm run check:iem                                      # IEM：生成夹具 + 狠验收 + 四核延迟基准
npm run check:iem:ui                                   # IEM 编排台真实浏览器检查
```

**回归夹具**：`fixtures/rehearsal.jsonl` 含 200 段独立排练记录，每条内嵌两份相互独立的底稿——原始演奏清单 `score` 与提示字幕 `expect`——外加一条双流交织的 `mux`。文本含真实转义引号、反斜杠转义与字面退出标记。测试对每条记录做：

- 一次播完，发声键序列必须等于 `score` 底稿，字幕必须等于 `expect` 底稿；
- 逐字节切、固定 3/17 字节切、7 等分、随机切，每种都续传，结果必须与一次播完完全相同；
- 先送演奏后送提示的乱序送达也必须收敛到同一结果。

重新生成夹具：

```bash
npm run gen:rehearsal
```

**吞吐**：`scripts/bench.mjs` 以墙钟节奏向单进程持续压入 4 MiB/s，验证实际速率 ≥ 目标、解析出的音符数与同一字节前缀一次性回放完全一致。单核实测（4 MiB/s × 10s，64 字节上限随机块）：p95 push 延迟约 2–3 µs，无积压。

**浏览器**：`scripts/ui-check.mjs` 启动真实服务与无头 Chromium，驱动 DOM 断言隔离、切流等价、竞态、模式切换等 18 项。容器缺系统库时，可把 `libnspr4`、`libnss3`、`libatk`、`libgbm` 等 `.deb` 解包到本地目录，用 `PLAYWRIGHT_LIB_PATH` 注入 `LD_LIBRARY_PATH`。

## 指挥耳返编排模块（IEM）

在读谱台上扩展的独立模块，页面入口：顶栏「指挥耳返编排 →」或直接打开 `/iem.html`。耳返清单跟着**耳返提示轨**的增量 JSONL 命令实时生效；排练员在界面上把提示挑给指定席号乐手、发送拍点、亲自进耳返试听，确认无误后一键**锁死本场清单**（产出 `iem-lock-v1` 清单与 8 位 FNV 指纹，锁后所有指派/修改/撤回/换号帧只计数拒绝）。

### 数据流与协议

耳返轨仍是每行一帧 JSON，字节安全分帧器 `src/framing.mjs`（流式 `TextDecoder`，任意字节切点、多字节 CJK 跨块、超长行重同步、CRLF）与读谱台共用。核心状态机在 `src/iem.mjs`（`IemDirector`，别名 `IemConsole` / `EarMonitorConsole` / `ConductorIemOrchestrator`，工厂 `createIemDirector` / `createIemConsole` / `createEarMonitor`）。

| type（含常见别名） | 关键字段 | 语义 |
| --- | --- | --- |
| `show.start` | `showId`、`generation` | 标记本场/版本；旧场或旧 generation 的提示标 `stale`，只审计不下发 |
| `roster` / `seat.bind` | `roster:[{seat,name,musicianId}]` 或 `seat,name` | 接收席号 ↔ 乐手绑定，每次绑定版本 +1 |
| `cue.assign` / `cue.upsert` | `id`、`seat` 或 `seats:[]`、`beat`、`text` | 增量指派/整条 upsert；按 `id` 定位，只动该条与该拍索引 |
| `open` / `text` / `close` | `id`、`text` 分片、路由可在 open 或 close | 分片正文，`close` 且路由齐全才成条 |
| `cue.update` / `cue.patch` | `cueId/id` + 补丁 | 改单条正文/拍点/席位；`beatIndex` 先摘后挂，相邻提示与拍点绝不挪动 |
| `revoke` / `withdraw` | `id` 或 `showId/all` | 撤回/整场撤回；移出拍点索引，但**已录取段永久保留** |
| `swap` / `seat.swap` | `a,b`（席号） | 两个乐手交换耳返号：绑定交换、`bindingVersion`/epoch +1；历史段保留当时的姓名/乐手 ID/绑定版本快照 |
| `beat` / `click` | `beat` | 踩拍时钟；命中目标拍时向该提示的每个席生成一条起音段（带去重键） |
| `audition` | `seat`、`cueId?` | 指挥亲自试听；记为 `audition`，不进正式录取轨 |
| `confirm` / `played` | `cueId`、`seat`、`beat?` | 标记已播段 `confirmed`（锁后仍可确认，历史台账只追加） |
| `lock` / `unlock` | `label?` | 冻结/解冻本场有效清单 |

席号字段兼容 `seat/seatId/seatNo/seatNumber/receiver/channel/席号/接收席号`，拍点兼容 `beat/beatIndex/targetBeat/onsetBeat/起音拍/目标拍` 等；席号 `3` 与 `"03"` 归一到同一 key。`lane:"audience"/"aud"/"score"/"hint"` 等外轨帧在进入任何 IEM 命令解释前就被隔离计数，观众声轨内容永远不会出现在耳返段里。

### 对抗式流式校验

`src/iem-replay.mjs` 提供与验收/测试共用的回放工具：

- **任意字节掐停**：`cutPlans` 给出 byte-at-a-time、固定 3/17、7 等分、种子随机五种切分；`sensitiveCutOffsets` 额外在所有 `"seat"`/`"beat"` 数值内部与每个 CJK 字节处做两点切分。每种回放的规范快照（roster、cues、per-seat 录取轨、deliveries、计数器）必须与整轨一次解析 `parseIemStream` 完全相等。
- **硬插另一条轨**：`replayInterleavedChannels` 让耳返轨与观众轨各自按字节切分、交错喂入同一 director 的独立分帧通道；`parseIemMux` + `replayMuxPlan` 覆盖帧边界复用的 mux 磁带切分。
- **尾端交错闭合**：`swap-race` 场景的最后两个字节正是末帧撤回命令的 `}\n`，专门在 `length-2`、`length-1`、`length-3` 等切点回放并做带绑定标签的逐段对表。
- **逐段对表**：`alignSeatTracks(expected, actual, {fields})` 按席位比对 `cueId/beat/text/name/musicianId/bindingVersion/confirmed`，对齐独立手写的 `fixtures/iem/oracle.json` 底稿。

### 内置验收场景（确定性，种子固定）

| 场景 | 防的是什么 | 底稿要点 |
| --- | --- | --- |
| `duo-surname-15-each` | 同姓串号 + 观众声轨串入 | 林晚=席1（偶数拍 2..30，15 条）、林晓=席2（奇数拍 1..29，15 条）；多条正文故意提到对方名字；另含 20 帧 `lane:"audience"` 假提示与确定性 mux |
| `swap-race-tail-interleave` | 换号串号、旧场迟来提示、尾端撤回交错 | 赵磊席3↔赵蕾席7；换前 3 条已确认段保留旧绑定；换后 2 条按新绑定下发；旧场 `late-old` 四分片（show-old-2024，beat15）标 stale 不下发；`cur-rev@16` 被末帧撤回且 beat16 无起音；3 条试听不入轨 |
| `edit-neighbors-stable` | 改一条挪动相邻音符 | 5 条 @10..50，第 2 拍后改 `n-3` 正文，其余 4 条正文/拍点/版本不变 |
| `lock-workflow-freeze` | 锁死后增量命令 | 两条提示、两次拍点、两次试听、锁；锁后新增/篡改/撤回/换号 4 帧全部拒绝计数，指纹不变 |

重新生成 `fixtures/iem/`（6 个 JSONL + `oracle.json` + 带 sha256 的 `manifest.json`）：

```bash
npm run gen:iem
```

### 性能硬门

`src/iem-bench.mjs` 的 `runSeatLoadInProcess` 以「踩中目标拍时间戳 → 该席起音段时间戳」为每个样本；`scripts/iem-bench-worker.mjs` + `scripts/iem-bench.mjs` 起 **4 个 worker 线程，每 worker 6 席 = 24 席**，每席 200 拍、共 4800 个起音样本，按 ceil-index 取 P95，硬门限 **55 ms**，报告写 `reports/iem-bench-report.json`（`format:"iem-bench-v1"`，含 pooled/per-worker 统计、机器与线程信息、`ok`）。本机实测 P95 约 0.03 ms，余量充足。浏览器页内「24 席延迟自检」与 `test/iem.test.mjs` 也各有一道 P95≤55ms 断言。

### 命令与产物

```bash
npm run test:iem          # 仅跑 test/iem.test.mjs（26 项）
npm run acceptance:iem    # 全切点/交错/对表/夹具哈希/进程内延迟 -> reports/iem-acceptance-report.json
npm run bench:iem         # 四核 24 席 P95 基准 -> reports/iem-bench-report.json
npm run check:iem         # 生成夹具 + 验收 + 基准（失败即非零退出）
npm run check:iem:ui      # 无头 Chromium 驱动 /iem.html 的 22 项端到端检查
```

`check:iem:ui` 与原有 `check:ui` 一样依赖 Playwright Chromium 及其系统库；容器内缺 `.so` 时按上文「浏览器」一节把解包目录经 `PLAYWRIGHT_LIB_PATH`（冒号分隔多个目录）注入 `LD_LIBRARY_PATH` 即可。Node 侧门禁（`npm test`、`npm run check:iem`）不需要浏览器。

验收报告 `reports/iem-acceptance-report.json`（`format:"iem-acceptance-v1"`）记录每个场景的整轨对表、20 套计划回放、14000+ 切点、950+ 敏感字段定点、4 组双轨交错、夹具 sha256 与全部 99 项检查明细。

## 目录

```
src/protocol.mjs       车道、类型、默认上限
src/keys.mjs           音名 <-> MIDI
src/parser.mjs         流式分帧、UTF-8 续解码、双车道状态机、门控与撤回
src/framing.mjs        字节安全 LineFramer + 确定性切点计划（读谱台/IEM 共用）
src/iem.mjs            指挥耳返编排状态机：席位绑定/换号、增量提示、拍点起音、撤回、锁定、录取轨与对表
src/iem-scenarios.mjs  同姓双乐手/换号尾交错/邻音编辑/锁定 四个确定性场景与独立 oracle
src/iem-replay.mjs     任意字节切点、敏感字段定点、双轨硬插交错回放与快照 diff
src/iem-bench.mjs      24 席负载模型与 P95 统计（Node worker / 测试 / 浏览器共用）
public/                读谱台 UI（app.js）与指挥耳返编排台（iem.html / iem.js / iem.css）
scripts/               服务、夹具生成、吞吐基准、浏览器验证、IEM 验收/四核基准/一键检查
test/                  回归、边界与 IEM 26 项测试
fixtures/              200 段排练夹具 + fixtures/iem/ 耳返底稿与 oracle
reports/               iem-acceptance-report.json / iem-bench-report.json 等验收产物
```
