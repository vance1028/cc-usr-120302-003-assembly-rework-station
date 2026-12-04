# 运行手册：车载电子返工后的工站复验与生产放行

本项目把三件事接成一条可追溯的链路：

1. **实际装车**：部件序列号、安装位置、整车重装代次、装拆事件全程回查到车；
2. **工站验收**：设备上传的测试结果自带配方、夹具（含代次）、设备观测区间和**测试当时的装车身份快照**；
3. **生产放行**：工序能否放行由当前证据**实时派生**，不来自静态通过清单；支持不依赖待复验部件的先序工序正常放行、以及可撤回的条件流转和夹具窗口排产；最终交车受“现装部件完整通过证据”硬门控制。

零第三方依赖，Node.js ≥ 22（开发环境为 Node 24）。所有数据保存在本地 JSON 台账（默认 `data/workshop.json`，原子写入）。

---

## 1. 最快上手

```bash
npm test          # 既有采集资料测试 + 13 项领域规则测试 + HTTP 冒烟 + 演示子进程（共 17 项）
npm run check     # 检视 fixtures/capture.ndjson 的投递数与消息类型（可传另一个 NDJSON 路径）
npm run demo      # 用与入口完全相同的 App 走一遍完整剧本（46 项内置断言），写入 data/workshop.json
npm start         # 启动本地看板 http://127.0.0.1:8787 （默认读取 data/workshop.json）
node bin/workshop.mjs --help   # 命令行入口总览
```

推荐顺序：先 `npm run demo` 看完整故事并留下台账，再 `npm start` 打开看板浏览同一状态；也可以 `rm -f data/workshop.json` 后 `npm start` 得到“仅导入采集原件”的初始现场（car-20 已有 2 个未关复验，car-23 只有一条线请求，需要质量发起复验后才能分析争用）。

> 所有命令都可用 `--data <台账路径>` 或环境变量 `WORKSHOP_DATA` 指定独立台账；HTTP 服务也尊重 `WORKSHOP_DATA`。

---

## 2. 场景与数据映射（fixtures/）

`fixtures/profiles.json` 是**公开的工序验收档案**：

- `vehicles`：car-20（工单 op-8，初始 display-a/audio-b/loom-old）、car-23（op-9，display-c/audio-d/loom-other）；
- `routes`：工序需求测试与可逆性。`audio-trim` 仅需 `audio-self` 且可逆；`cockpit-seal` 需 `display-link+bus-pair` 且**不可逆**；`ship` 需三项全齐且不可逆；
- `recipes`：配方公开每个测试覆盖的**装车位置范围**与兼容工位。rev7 兼容 bay-a（audio-self/display-link/bus-pair）；rev8 兼容 bay-b（display-link/bus-pair，无 audio-self）；
- `fixtureWindows`：bay-b/rev8/clamp-6 的两个 maxCars=1 窗口 FW-01 `[79000,98000)`、FW-02 `[120000,150000)`（左闭右开，单位为场景基准后毫秒）。

`fixtures/capture.ndjson` 是 8 个传输封装：

| 投递 | 时刻关系 | 含义 |
| --- | --- | --- |
| d01 / retry-d01 | 同一帧 `bay-a/f1#11`，复传换投递号 | car-20 audio-self pass（g1，audio-b，rev7）；导入按帧身份去重 |
| d03 | 观测=接收 47000 | car-20 换共用线束 `loom-old→loom-new`，代次 g2 |
| d04 | 签发观测 60000 / 接收 61500 | 计划向 bay-b 签发 rev8（**签发≠应用**） |
| d05 | 应用观测 71000 / 接收 72000 | rev8 实际应用到夹具 clamp-6 |
| d02 | 观测 44000（早于换线）/ 接收 74500（晚于换线） | **迟到的 display-link pass**，快照是 g1/loom-old |
| d06/d07 | 76000/77000 | car-20→audio-trim 最晚 95000；car-23→cockpit-seal 最晚 119000 |

`config/workshop.json` 是本地运营配置：班次时钟范围、扫码码表、夹具登记与代次（clamp-6 当前 G2；clamp-5/G1 已于 70000 退役）、三条线（总装主线 work-1/seal-station/ship-gate、返工工位 A=bay-a/f1/rev7、返工工位 B=bay-b/f6/clamp-6/rev8）、换线束复验规则 `RR-LOOM-REV8`、测试工时。

---

## 3. 核心判定规则（系统的“法理”）

### 3.1 证据身份快照，而非“最新回执覆盖”

每条 `test-finished` 记录的 `parts`（测试实际覆盖位置的部件号）与 `mountGeneration` 是**测试当时的装车身份**，永久固定。迟到回执永远按其快照解释，不会被倒推成“新部件已过站”。

`assessResult()` 对每条结果给出判定：

- `current-pass`：pass + 配方公开范围存在 + **范围内每个位置的快照部件号 === 当前实际装车序列号** + 配方/工位兼容 + 夹具代次有效 + 观测区间落在配方已实际应用任期内；
- `stale-mount`：覆盖位置含已更换/拆下部件（d02 即此类：display 仍匹配，loom-old≠loom-new）；
- `profile-time`：观测区间早于 `recipe-applied` 时刻（签发与应用的时间差陷阱，演示中 65000ms 的 rev8 回执早于 71000ms 应用）；
- `fixture-stale`：使用已退役夹具或旧夹具代次（clamp-5/G1）；
- `profile-incompatible` / `unknown-recipe` / `unknown-scope` / `failed` / `interval-invalid`。

**关键推论**：换线束后，`audio-self` 的公开覆盖范围只有 `audio`；audio-b 未换，所以 d01（g1 标签）仍证明当前 g2 装车的 audio-self。代次标签是整车重装批次，证据效力按“被覆盖位置的部件序列号”判定。

### 3.2 复验单的关联范围

- 换件事件按 `config.reworkRules`（或跨配方的位置→测试索引）自动开复验批次；每个复验项的 `scopeSlots` 取**该测试在要求配方下公开的覆盖位置**（display-link=`[display,loom]`，bus-pair=`[audio,display,loom]`），并记录 `changedSlots=[loom]` 与硬性 profile 约束 `rev8/bay-b/clamp-6/G2`。
- 同位置再次换件时，上一批未关项标记 `superseded`（历史保留）。
- 质量可随时 `reverify open` 发起新复验，可指定或不指定 profile。
- 结果只有在判定 `current-pass` **且**满足复验项的 recipe/bay/fixture/代次约束、且关联位置全部匹配时才自动关闭该项。旧部件结果、旧夹具代次结果、身份匹配但 profile 不符的结果都只留痕、不关门（`lastMatchAttempt` 记录原因）。

### 3.3 放行是派生的，不是清单

`evaluateOperation(vehicle, operation)` 每次实时计算：

- 工序 `needs` 中每个测试：若存在未关复验项，则该测试被 `open-reverification` 阻断（并列出要求的 profile 与“虽当前通过但不满足约束”的证据）；否则寻找可证明当前装车的 `current-pass` 证据作为放行依据。
- `release grant` 正常放行仅在 `ready` 时成立，放行单 `basis` 固化证据引用（结果 id、投递 id、帧键、配方/夹具、观测区间、parts、判定）——**经过的工序永久保留放行依据**，即使后续再换件，记录不被篡改（新换件会另开复验并使后续硬门重新阻断）。

### 3.4 部分放行与可撤回条件流转

- **不依赖待复验部件的后续工序**可直接正常放行：car-20 的 audio-trim 只需 audio-self，凭 d01 放行（REL-0001），不必等 loom 的 rev8 复验。
- **条件流转**（`--kind conditional` / 看板按钮）只对 `reversible: true` 的工序开放，且 `checkConditionalFlow()` 必须算出“下个工位在期限内仍能补完所缺验证”的具体路径（兼容配方→工位→夹具→窗口/即时工位→会话区间与期限），并附带：必须完成的测试与 profile、截止时刻、禁止越过的不可逆工序（cockpit-seal、ship）。
  - 对 cockpit-seal/ship 申请条件流转直接 `CONDITIONAL_DENIED`；
  - 条件单可 `release revoke` 撤回，车辆位置恢复到流转前（演示 car-31 演练了回退）；
  - 条件补齐证据后派生状态变为 `conditions-satisfied`，再办理正常放行。

### 3.5 夹具窗口争用与排产代价

`analyzeContention(a,b)` 对每辆车按未关复验分组，枚举兼容窗口与会话区间（工时取 `sessionDurationMs`），对照线请求 `latestMs` 计算期限可行性，并枚举两辆车分配到窗口的全部组合（含同窗口 maxCars=1 冲突），按“不可行数→误期数”排序给出推荐与**人可读后果**。

剧本中的数据结论：car-23 的 cockpit-seal 期限 119000ms，FW-02 最早会话 120000 开始、134000 结束必然误期；FW-01 会话 [83000,97000) 可保期限。故推荐 FW-01→car-23、FW-02→car-20 留线边等待（car-20 的 audio-trim 已先行放行，loom 复验无更近硬期限）。排产员的选择通过 `decide` 记录理由；`book` 强制执行窗口区间与容量（`WINDOW_CAPACITY_FULL` / `WINDOW_SESSION_OUT_OF_RANGE` / 时间重叠）。

### 3.6 最终交车硬门

`ship` 需要三项测试对**现装部件**的当前通过证据，且任何未关复验都会阻断。演示终态中 car-20（REL-0009）与 car-23（REL-0004）的每张交车单依据都在终检中按当前台账复算为 `current-pass`；测试 `test/workshop.test.mjs` 锁定该保证。

---

## 4. 三个角色的本地入口

### 4.1 工位设备 / 返工员（CLI，可被扫码枪与设备脚本调用）

```bash
# 扫码（支持 car-20 / CAR-20 / QR:CAR-20 / URL / 工位码；运行时登记的新车也能查）
node bin/workshop.mjs scan CAR-20
node bin/workshop.mjs scan QR:BAY-B

# 报送装拆（换件；--remove 表示拆下）
node bin/workshop.mjs mount --vehicle car-20 --slot loom --from loom-old --to loom-new \
  --generation g2 --at 47000 --source line --boot work-1

# 报送测试（parts 是测试当时身份快照；--range 左闭右开，止可空）
node bin/workshop.mjs test --vehicle car-20 --test display-link --recipe rev8 --result pass \
  --parts '{"display":"display-a","loom":"loom-new"}' --mount-generation g2 \
  --bay bay-b --fixture clamp-6 --fixture-generation G2 \
  --observed-at 122000 --range 122000,122900 --at 123000 --source bay-b --boot f6 --seq 203

# 配方签发 / 实际应用（时间差分别上报）
node bin/workshop.mjs recipe-issue  --bay bay-b --recipe rev8 --at 60000
node bin/workshop.mjs recipe-apply  --recipe rev8 --fixture clamp-6 --bay bay-b --generation G2 --at 71000
```

返工员拿到另一辆车时，`scan` / `vehicle <id>` / `lines <id>` 一屏给出：实际装车代次与部件序列（含装拆历史回查）、每个未关复验的关联范围与 profile 约束、每条证据的判定原因、各工序实时可放行状态、当班三条线的可排性与最近窗口。

### 4.2 质量人员（CLI 或看板“③ 复验与放行”）

```bash
node bin/workshop.mjs reverify open --vehicle car-23 --tests display-link,bus-pair \
  --recipe rev8 --bay bay-b --fixture clamp-6 --fixture-generation G2 \
  --reason "cockpit-seal 前按 rev8 复验" --at 82800
node bin/workshop.mjs reverify list --vehicle car-20 [--open]
node bin/workshop.mjs evaluate car-20 cockpit-seal
node bin/workshop.mjs release grant car-20 audio-trim        # 正常放行（证据不足会 RELEASE_BLOCKED）
node bin/workshop.mjs release grant car-30 audio-trim --kind conditional
node bin/workshop.mjs release revoke --id REL-0005 --reason "..."
node bin/workshop.mjs release list
```

看板提供同一套表单与放行单/撤回按钮。

### 4.3 排产人员（CLI 或看板“④ 夹具排产”）

```bash
node bin/workshop.mjs windows
node bin/workshop.mjs contend car-20 car-23 --at 83000
node bin/workshop.mjs book --vehicle car-23 --window FW-01 --start 84000 \
  --tests display-link,bus-pair --at 84100
node bin/workshop.mjs booking-cancel --id BK-0001
node bin/workshop.mjs decide --vehicle car-20 --disposition wait-line-side \
  --window FW-02 --rationale "FW-01 保 car-23 的 119000 期限；car-20 audio-trim 已放行，可等 FW-02"
node bin/workshop.mjs lines car-20
```

看板“④”页自动展示争用分析、全部分配方案代价、窗口预订/取消与决策记录。

### 4.4 图形看板与 HTTP API

```bash
npm start                 # 或 node src/server.mjs --port 8787 --host 127.0.0.1
```

打开 http://127.0.0.1:8787 ：五个页签对应扫码查车、工位报送、质量复验与放行、夹具排产、台账。页面为纯原生 HTML/JS/CSS（`public/`），无 CDN、无构建。

主要 API（与 CLI 同一 App）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` `/api/state` `/api/config` `/api/ledger` | 时钟、总览计数、档案配置、事件台账 |
| GET | `/api/vehicles` `/api/vehicles/:id` | 车辆列表 / 完整档案 |
| POST | `/api/scan` | `{code}` 扫码解析+档案 |
| POST | `/api/mount` `/api/test` `/api/recipe-issue` `/api/recipe-apply` `/api/register` | 设备/返工报送 |
| GET/POST | `/api/reverifications` | 复验项列表 / 发起复验 |
| POST | `/api/evaluate` | `{vehicleId,operation,atMs?}` 放行评估 |
| POST | `/api/releases` | 放行（`kind:"normal"|"conditional"`） |
| POST | `/api/releases/:id/revoke` | 撤回条件流转 |
| GET | `/api/windows` `/api/contend?a=&b=` `/api/lines/:id` | 窗口、争用分析、当班线条 |
| POST | `/api/bookings` `/api/bookings/:id/cancel` `/api/decisions` | 预订/取消/决策 |
| POST | `/api/import-capture` `/api/reset` | 导入 NDJSON 路径 / 重置台账（仅本地） |

错误返回 `{error,message,details}`，领域错误码如 `RELEASE_BLOCKED`(409)、`CONDITIONAL_DENIED`(409)、`WINDOW_CAPACITY_FULL`(409)、`SCAN_UNKNOWN`(404)。

---

## 5. 代码结构

```
config/workshop.json        运营配置：班次/扫码码表/夹具代次登记/线条/换件复验规则/工时
fixtures/                   给定合成资料（profiles 公开规则 + capture.ndjson 采集原件）
docs/capture.md             采集字段约定（既有）
src/
  domain/time.mjs           场景时间与左闭右开观测区间
  domain/catalog.mjs        档案加载、索引（测试↔覆盖位置↔工序↔窗口）、扫码解析、DomainError
  domain/evidence.mjs      证据判定（身份/配方/夹具代次/应用任期）与复验匹配
  domain/planning.mjs        工序评估、条件流转路径、窗口争用、当班线条、车辆档案聚合
  store/store.mjs           JSON 台账原子持久化与 id 序列
  app.mjs                   WorkshopApp：所有入口共用的命令/查询服务 + 采集导入去重
  server.mjs                零依赖 HTTP API + 静态看板
bin/workshop.mjs            CLI 入口
public/                     中文看板（index.html/styles.css/app.js）
tools/read-capture.mjs      既有 NDJSON 读取与校验
tools/inspect-capture.mjs   npm run check
tools/demo.mjs              端到端剧本 + 46 项断言（DEMO_OK）
test/capture.test.mjs       既有采集资料测试
test/workshop.test.mjs      13 项领域规则测试
test/server.test.mjs        HTTP 冒烟（随机端口、真实 fetch）
test/demo.test.mjs          子进程运行 demo 并校验关键结果
data/workshop.json          运行台账（gitignore；demo 生成的完整剧本终态）
```

设计要点：**规则只有一份实现**——CLI、HTTP、demo、测试都调用 `WorkshopApp` 与 `src/domain/*` 纯函数；采集导入与人工报送走同一组处理器，因此复传去重、乱序迟到、身份快照等行为在所有入口一致。

## 6. 复现与验证

```bash
npm test          # 17/17 通过
npm run check     # 8 投递；test-finished=3（含 retry 帧）、mount-changed=1、recipe-issued=1、recipe-applied=1、line-request=2
npm run demo      # 46 项断言全过，输出 DEMO_OK
```

演示剧本覆盖：导入去重 → d02 迟到陷阱（stale-mount）与 d01 范围存活 → 自动复验范围/profile → car-20 audio-trim 部分放行留依据 → car-23 质量发起复验 → 争用推荐与容量拒绝 → car-23 FW-01 补证交车 → 时间差/旧夹具两条无效证据 → car-30 条件流转全生命周期与 car-31 撤回回退 → car-20 FW-02 补证交车 → 两张 ship 单依据复算。

## 7. 接入真实现场时的扩展点

- 设备网关心跳/回执可直接 POST `/api/test`（字段与 NDJSON 帧 payload 对齐，另加 `range`/`fixtureGeneration`）；若沿用 NDJSON 投递，可把文件路径交给 `/api/import-capture` 或 `WorkshopApp.importCaptureFile`，帧键 `source/boot#seq` 天然幂等。
- 新配方/新测试/新工序：只改 `fixtures/profiles.json`（公开范围与可逆性）与 `config/workshop.json`（线条、设备、夹具代次、工时、换件规则）；规则引擎按索引自动生效。
- 多班次/多线：扩展 `config.shift.windowMs` 与 `lines`；排产分析目前是确定性代价排序，可在 `recordDecision` 前接入更复杂的优化器而不影响放行硬门。
- 台账为单文件 JSON，适合本地单机；多人并发可把 `JsonStore` 替换为 SQLite/服务端存储，保持 `WorkshopApp` 方法签名不变。
