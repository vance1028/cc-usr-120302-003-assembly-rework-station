# 车载电子返工后的工站复验与放行（Node.js，零第三方依赖）

总装线外有两个车载电子返工工位。同一辆车会分次更换接线束或电子单元，工位缓存的成功回执可能迟到——本项目用 Node.js 把**实际装车代次 → 工站验收证据（配方/夹具/观测区间/测试当时装车身份）→ 复验范围 → 工序放行与条件流转 → 夹具窗口排产 → 最终交车硬门**接成一条可回查、可演示、可测试的链路。

要求 Node.js 22 或更新（开发验证用 Node 24），无需 `npm install`（运行时无第三方依赖；`node_modules/` 为空也可运行）。

## 本地入口（工位设备 / 质量 / 排产 / 返工员共用）

```bash
npm test          # 17 项测试：既有采集资料 + 领域规则 + HTTP 冒烟 + 端到端剧本
npm run check     # 检视默认采集文件的消息类型与数量（可传入另一个 NDJSON 路径）
npm run demo      # 跑完整当班剧本并内置 46 项断言，生成 data/workshop.json
npm start         # 启动本地看板 http://127.0.0.1:8787 （扫码查车/报送/复验/放行/排产/台账）
node bin/workshop.mjs --help   # CLI：scan / mount / test / recipe-* / reverify / release / contend / book / decide / lines / ledger / serve
```

三种使用方式：

- **工位设备**：扫码枪/设备脚本调用 `node bin/workshop.mjs scan <车码>` 查询，用 `mount` 报送装拆、`test` 报送带配方/夹具/观测区间/parts 身份的结果、`recipe-issue`/`recipe-apply` 分别记录配方签发与夹具实际应用。
- **质量人员**：`reverify open` 发起新复验（可指定要求配方/工位/夹具/代次）；`evaluate` 实时评估；`release grant` 办理正常放行或 `--kind conditional` 可撤回条件流转；`release revoke` 撤回。看板“③ 复验与放行”提供同等界面。
- **排产/返工员**：`contend car-20 car-23` 分析唯一兼容夹具窗口的争用代价（留线边等待 vs 带限制流转），`book` 预订窗口（容量/区间硬约束），`decide` 记录决策；`scan <车>` 或 `lines <车>` 可查到**实际装车代次、每个未关复验的关联范围、当班还能排在哪条线**。

完整规则语义、CLI/API 参考与剧本 walkthrough 见 [docs/runbook.md](docs/runbook.md)。

## 核心规则速览

- 测试结果固定记录**测试当时的装车身份快照**（`parts` 各位置部件号 + `mountGeneration`）；迟到回执按快照判定，绝不倒推成新件过站。
- 是否仍能证明当前装车，按配方公开的**测试覆盖位置范围**逐位比对当前部件序列号：换共用线束后，只覆盖 `audio` 的 `audio-self` 旧结果仍有效；覆盖 `loom` 的 `display-link`/`bus-pair` 旧结果失效并开新复验。
- 配方签发与夹具应用可有时间差：观测区间必须落在配方实际应用任期内；已拆下部件、退役/旧代次夹具的结果永久保留为历史，但不能关闭新复验。
- 放行从证据实时派生：不依赖待复验部件的可逆工序可先放行并保留依据；条件流转仅限可逆工序且下一验证路径可行、不得越过不可逆工序，可撤回并回退车辆；`ship` 交车必须对应现装部件的完整通过证据。
- 两车争用 `bay-b/rev8/clamp-6` 的 maxCars=1 窗口时，系统给出等待/条件流转两种分配的期限与冲突代价，决策留痕；预订强制容量与区间。

## 给定资料（本次任务的合成采集资料）

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试与本项目新增测试。

`fixtures/profiles.json` 保存合成档案和规则（车辆初始装车、工序需求与可逆性、配方覆盖范围与兼容工位、夹具窗口），`fixtures/capture.ndjson` 记录采集原件（8 个投递、7 个唯一帧，含复传与乱序迟到）。字段约定见 [采集资料](docs/capture.md)，业务剧本与判定示例见 [运行手册](docs/runbook.md)。

## 目录

```
bin/workshop.mjs      CLI 入口
src/app.mjs           统一应用服务（CLI/HTTP/demo/测试共用）
src/domain/           证据判定、放行/条件流转、争用排产、线条与档案聚合（纯逻辑）
src/server.mjs        零依赖 HTTP API + 静态看板
public/               中文看板（原生 JS，无构建）
tools/demo.mjs        端到端剧本（npm run demo）
test/                 node:test 测试
config/workshop.json  线条/扫码/夹具代次/换件复验规则/工时
data/                 本地台账（运行时生成，已 gitignore）
```
