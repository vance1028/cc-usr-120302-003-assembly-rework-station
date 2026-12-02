# 采集资料

parts 指示测试实际覆盖各装车位置的部件号。复验看覆盖位置是否仍对应当前装车事实。各测试的兼容夹具和范围由配方给出。放行到不可逆作业须有其所需测试的当前通过证据。线边可以暂时容纳条件流转的车辆，失效后在下一不可逆工序前退回。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `line-request` | `latestMs`、`operation`、`vehicle` |
| `mount-changed` | `from`、`mountGeneration`、`slot`、`to`、`vehicle` |
| `recipe-applied` | `fixture`、`recipe` |
| `recipe-issued` | `bay`、`recipe` |
| `test-finished` | `mountGeneration`、`parts`、`recipe`、`result`、`test`、`vehicle` |
