# 世界 Boss 反复派遣

## 开关

设置 → 世界与挑战 → 世界Boss：

| 字段 | 默认 | 说明 |
|---|---|---|
| 世界Boss自动派遣 | 关 | 总开关，关闭后不派出舰队（伤害奖励领取独立） |
| **反复派遣** | 关 | 首战之外继续派出：舰队返航且汽油足够时再次挑战 |
| 每日最多派遣 | 0 | 含首战，按服务器当日计数；0 = 不限，只受汽油和舰队限制 |
| 检查间隔 | 60 秒 | 反复派遣时多久检查一次舰队是否返航 |

## 规则

- 每轮把「参与舰队」里勾选且符合条件的舰队一起派出；每队每次 300 汽油（`WorldParamCfg · 进攻首领消耗汽油`）。
- 只有舰队返航（`state=1`、无目标格、无驻守/寻宝）、耐久达标、汽油足够时才会派下一轮。
- 舰队在途时 `readWorldBoss` 会把它们标成「舰队正在执行其他任务」，反复派遣自动等待，不会重复出征。
- 当天的账本键：首战仍用 `world-boss:<world>:<day>`；反复的每一轮依次用 `:0`、`:1`……
  **最新一轮结果没核对完（未确认）就停在那个键上**，不会因为顺延而重复派出。
- 达到「每日最多派遣」或 `WorldBossInfo.bossId=0`（首领关闭）时停止当天派遣；
  首领暂时没开或汽油不足时放慢到 5 分钟重试，不会直接停到第二天。
- 每次派出、失败都会留下带轮次的日志；等待原因（舰队在途、汽油不足、待核对）同样记录，
  相同原因自动去重，不会每 60 秒刷屏。

## 每轮伤害记录

- 每轮派出后，下一次检查先用 `CampaignReportsRequest` 读最新战报，匹配 `type=5` 且
  `worldBoss.bossId` 相同的记录，把 `CampaignWorldBossParams.damage` 累加为本轮伤害，
  写入账本该轮详情（`damage` / `damagePieces` / `damageUids`），并输出
  「世界Boss第 N 轮战果 · 伤害 xxx」。
- 战报没有舰队编号，多轮之间按 `[本轮 sentAt, 下一轮 sentAt)` 区分；已核对轮次认领的战报
  uid 不会重复计入下一轮。
- 同一轮只上报一次；战报被清空或超过 1 小时仍未找到时，记一条「伤害无法核对」后不再请求。
- 达到每日上限或首领关闭后，若还有未核对的轮次，仍每 10 分钟收尾核对一次，
  直到补齐最后一轮伤害或进入第二天。
- 设置页「反复派遣」下方直接显示最近 10 次已核对的伤害（单位万，保留一位小数）和今日最高值，
  数据来自账本，读取时不请求游戏。

## 相关代码

- `src/world-boss.mjs`：`readWorldBoss` 计算 `nextKey` / `repeatLimit` / `stopForDay` / `rounds` / `pendingDamage`；
  `runWorldBoss` 按 `nextKey` 派发，`reconcileRoundDamage` 回读战报伤害。
- `src/loop.mjs` `checkBoss`：反复模式下按 `checkEverySeconds` 重新排期；达到上限但仍有待核对伤害时延迟 10 分钟收尾。
- `src/automation-settings.mjs`：`worldBoss.repeat` / `repeatLimit` / `checkEverySeconds` 默认值与校验；
  旧配置缺键会自动补默认值，不会触发整份配置重置。
- `src/settings-ui.js`：设置页字段，并在「反复派遣」下方显示最近 10 次伤害和最高值；
  `src/server.mjs`：`GET /api/world-boss/damage` 只读接口。
