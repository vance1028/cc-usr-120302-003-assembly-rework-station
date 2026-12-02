# 车载电子返工后的工站复验与放行

一辆已做部分校验的车辆进入返工，另有待排工位车辆。测试覆盖字段列出对应装车位置，配方版本另有生效回报。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试。

`fixtures/profiles.json` 保存合成档案和规则，`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)。
