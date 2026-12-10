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
npm test                                              # 解析器回归 + 200 段夹具
taskset -c 0 node --expose-gc scripts/bench.mjs        # 单核 4 MiB/s 持续流入
PLAYWRIGHT_LIB_PATH=… node scripts/ui-check.mjs        # 真实浏览器端到端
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

## 目录

```
src/protocol.mjs   车道、类型、默认上限
src/keys.mjs       音名 <-> MIDI
src/parser.mjs     流式分帧、UTF-8 续解码、双车道状态机、门控与撤回
public/            读谱台 UI（直接复用 src/parser.mjs）
scripts/           服务、夹具生成、吞吐基准、浏览器验证
test/              回归与边界测试
fixtures/          200 段排练夹具
```
