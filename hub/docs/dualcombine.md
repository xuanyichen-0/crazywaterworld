# 家园工坊（DualCombine）协议规格

> 抓取时间：2026-12-02 ｜ 协议来源：微信小游戏缓存 `wx2ea52a972ea18e5e` 版本 **79**（`_src_chunks_.wxapkg`，解出 1027 个消息类型）
> 配置来源：`work/cdn/resources/3506a8ff…/config.json`（12-02 版）
> 落盘数据：`work/dualcombine/*.json`（8 张表）

## 0. 一句话结论

游戏内部把「家园工坊合成」命名为 **DualCombine**（不是 Homeland）。它是纯协议驱动、无场景校验的棋盘玩法，**用现有工具的消息编码器即可直接调用**，不需要改底层传输。

- `Homeland*`（17 个消息）是另一套东西：庇护所建筑、放置英雄、科技、商店、拜访。
- `DualCombine*`（30 个消息）才是合成棋盘：生成器产出、合并、订单、仓库、体力。

## 1. 传输层（无需改动）

| 项 | 值 |
|---|---|
| 帧头 | `[int32 总长][int8 版本=2][int32 seq][int8 名字长度][消息名字符串][int8 flags]` |
| 消息路由 | **帧里直接带消息名字符串**，没有数字 cmd id，因此新增玩法只要名字对上就能收发 |
| 压缩 | flags=0 明文，flags=1 LZ4（`src/lz4.mjs`） |
| 编码器 | `src/codec.mjs` 的 `encode(name, seq, body)` / `decode(frame)` |

结论：**不需要改 codec，只要拿到名字和字段结构**。

## 2. 消息清单

### 2.1 拉取与同步

| 消息 | 方向 | 字段 |
|---|---|---|
| `DualCombineInfoRequest` | C→S | 空 |
| `DualCombineInfoResponse` | S→C | `cells`(1, repeated Cell)、`warehouse`(2)、`chestCount`(3)、`orders`(4, repeated Order)、`buyStaminaTimes`(5)、`slotCount`(6)、`staminaGiftPaidId`(7)、`newestPieceCfgId`(8, string)、`lastFreeStaminaTime`(9, int64) |
| `DualCombineUnlockedPiecesRequest` | C→S | 空 |
| `DualCombineUnlockedPiecesResponse` | S→C | 空（当前版本未带数据，靠 `PieceCfg.isSold` 判断） |
| `SCDualCombineUpdate` | S→C 推送 | 棋盘增量更新 |
| `SCDualCombineUpdateOrders` | S→C 推送 | 订单增量 |
| `SCDualCombineRemoveOrder` | S→C 推送 | 订单删除 |

### 2.2 核心操作

| 消息 | 字段 | 语义 |
|---|---|---|
| `DualCombineProduceRequest` | `cellId`(1) | 点一次生成器，产出棋子（消耗 `cost` 体力） |
| `DualCombineProduceResponse` | `cellId`、`newPiece`(Cell)、`produceCell`(Cell) | 返回新棋子与生成器剩余次数 |
| `DualCombineMoveRequest` | `fromCellId`(1)、`toCellId`(2) | **移动或合并**：目标格有同 `pieceCfgId` 即合并升一级 |
| `DualCombineMoveResponse` | 空 | 服务端确实会回（实测收到），但内容为空，**校验必须重新拉 Info** |
| `DualCombineUsePieceRequest` | `cellId`(1) | 双击使用（体力瓶、家园币） |
| `DualCombineSubmitOrderRequest` | `slot`(1) | 交订单，`slot` 为订单所在格 |
| `DualCombineSellRequest` / `UndoSellRequest` | `cellId` / 空 | 出售 / 撤销出售 |
| `DualCombineBuyStaminaRequest` | `isDailyFree`(1, bool) | 买体力（每日免费一次走 true） |

### 2.3 仓库与宝箱

| 消息 | 字段 |
|---|---|
| `DualCombinePutToWarehouseRequest` | `cellId`(1) |
| `DualCombineTakeFromWarehouseRequest` | `pieceUid`(1) |
| `DualCombineTakeFromChestRequest` | 空（点宝箱） |
| `DualCombineExpandWarehouseRequest` / `Response` | 空 / `warehouseCap`、`buyTimes` |

### 2.4 数据结构

| 类型 | 字段 |
|---|---|
| `DispDualCombineCell` | `cellId`(1)、`state`(2, **CellState 枚举**)、`piece`(3) |
| `DispDualCombinePiece` | `pieceCfgId`(1, string)、`uid`(2)、`produceLeft`(3)、`produceCdTs`(4, int64) |
| `DispDualCombineOrder` | `slot`(1)、`orderId`(2)、`kind`(3, 枚举待定)、`orderType`(4)、`expireTs`(5, int64)、`reqs`(repeated OrderReq) |
| `DispDualCombineOrderReq` | `pieceCfgId`(1)、`count`(2) —— 订单需求明细 |

**实测数据（2026-12-02，账号 Lv35）**：

- 棋盘 63 格，`cellId = 列号 × 100 + 行号`（101…907，列 1-9、行 1-7）。
- **`state` 就是 `DualCombineCellState` 枚举**（从游戏包读出）：`0=DCS_LOCKED 锁定`、`1=DCS_HALF_LOCKED 半锁`、`2=DCS_UNLOCKED 已解锁`。
  - 实测分布：2 格锁定、13 格半锁、48 格已解锁；**27 个空格全部是已解锁格**，锁定格上反而放有棋子（属于预置/待解锁内容）。
  - **锁定格与半锁格的棋子完全不可交互**：既不能作移动源、也不能作合并目标，服务端返回 `server prompt: cell locked`。
    实测：`201(半锁) → 107(半锁)` 被拒；`201(半锁) → 202(已解锁空格)` 仍被拒。
  - 因此任何自动合并/移动都必须先过滤 `state === 2`，否则必定失败。
  - 协议里**没有**解锁请求，配置表也没有解锁道具/价格 → 解锁只能由游戏内进度（家园等级/繁荣度）推动，脚本无法干预。
- 订单 6 条，`kind=1` 都是单需求、`kind=2` 是双需求（对应 `DCOK_FIXED/TRIGGER/RANDOM`），`orderType` 全为 0（`DCOT_NORMAL`），`expireTs=0`（无过期）。
- 生成器样例：`cell 106 = 玻璃5，produceLeft=12`（对应「海水过滤器满级可点 12 次」）。
  实测点两次产出 `水1`，落点是**已解锁空格**（405、406），每次 `produceLeft` 减 1。
- **体力只由 `DualCombineProduceRequest` 消耗；`DualCombineMoveRequest`（合并没有体力成本）** —— 这是自动化切入口。

| `DispDualCombineWarehouse` | `warehouseCap`(2)、`buyTimes`(3) |

**已确认**：`state` 见上（CellState 枚举）；`kind` = `DCOK_FIXED(0)/DCOK_TRIGGER(1)/DCOK_RANDOM(2)`；`orderType` = `DCOT_NORMAL(0)/DCOT_LIMITED(1)`。
**Move 语义已实测**：`from=405,to=406` 两个 `水1` → 源格清空、目标格变 `水2`；再 `406→204` 两个 `水2` → `水3`。
即「目标格有同 `pieceCfgId` 就合并升级，源格清空」，与界面规则一致。

## 3. 配置表（已抽取到 `work/dualcombine/`）

| 表 | 条数 | 关键字段 |
|---|---|---|
| `DualCombinePieceCfg` | 156 | `pieceGroup`（体系）、`pieceId`、`level`、`nextId`、`type`（普通/产品）、`price`、`product` |
| `DualCombineProduceCfg` | 41 | `produceid`（生成器）、`group`、`libId`、`cost`（体力）、`count`、`cd` |
| `DualCombineProduceLibCfg` | 122 | `libId`、`pieceId`、`weight`（产出权重） |
| `DualCombineParamCfg` | 12 | 棋盘 7×9、仓库初始 5、订单刷新 2 分钟、常规订单上限 6、体力单次 100 |
| `DualCombineBagCfg` | 32 | 背包/商店售价 |
| `DualCombineShopItemCfg` | 9 | 商店货架 |
| `DualCombineStaminaBuyCfg` | 3 | 体力购买档位（100/200/300 RUBY） |
| `DualCombineStaminaGiftCfg` | 6 | 体力礼包（真实支付） |

配置足以算出：某棋子从 1 级合到目标级需要多少个基础棋子（2^(level-1)），以及点哪个生成器、期望产出哪个棋子（按 weight）。

## 4. 典型调用流程

```
1) DualCombineInfoRequest            → 拉全盘：63 格状态、仓库、订单、体力相关
2) 分析：
   - 空格 → 从仓库/宝箱取棋子 或 点生成器
   - 两个同 pieceCfgId 且可合并 → DualCombineMoveRequest(from, to)
   - 订单可交（棋盘上有需求棋子）→ DualCombineSubmitOrderRequest(slot)
   - 体力瓶/家园币合到 5 级 → DualCombineUsePieceRequest(cellId)
3) 每步之后：等 SCDualCombineUpdate，或直接再拉一次 Info 对齐（强烈建议先做「拉全量」版）
```

## 5. 风险与校验点

1. **并发顶号**：同一账号在模拟器里操作时，脚本再登录会互踢。调试阶段必须约定「同一时间只有一端在线」。
2. **棋盘状态漂移**：合并是服务端裁决，本地算完再发请求，若期间有推送变更会错位。策略：每次操作前以最新 Info/推送为准，操作后校验。
3. **体力是硬约束**：`ProduceCfg.cost` 每点一次扣 1 点体力，不可回滚。脚本必须设置每轮体力上限，避免烧光。
4. **锁定格陷阱**：`state != 2` 的格子上即使有同级棋子也不能动，规划时必须先过滤，否则必然收到 `cell locked`。
5. **协议随时变**：版本 79 才引入，字段可能在小版本调整，脚本要容错（未知字段忽略、解码失败断开重连）。

## 6. 已落地的工具

| 工具 | 作用 |
|---|---|
| `tools/probe-dualcombine.mjs` | 只读拉盘，原始响应落盘 |
| `tools/dualcombine-plan.mjs` | 只读计划器（合并步骤、订单缺料、生成器余量） |
| `tools/dualcombine-move.mjs` | 单步移动/合并，前后对比棋盘，`--dry` 可空跑 |
| `tools/dualcombine-produce.mjs` | 点生成器（消耗体力），返回落点与剩余次数 |
| `tools/dualcombine-run.mjs` | 批量执行：拉盘 → 规划（跳过锁定格）→ 逐步发 Move → 每步重拉校验，`--dry/--max/--loop` |

## 6. 下一步

1. **只读探针**（安全，不改棋盘）：登录后发 `DualCombineInfoRequest`，把真实响应落盘，据此确认 `state`/`kind` 枚举和订单结构。
2. 只读阶段验证通过后，再实现写操作（Produce/Move/SubmitOrder），并加体力预算与失败回滚。
3. 面板层接入：在 `src/ui` 增加「家园」页签展示棋盘与订单，或先只做 CLI 输出。

## 7. 控制台接入（/homeland）

已实现，页面地址 `https://<域名>/homeland`（跟随控制台登录态；每个用户看到自己账号的棋盘）。

| 文件 | 作用 |
|---|---|
| `src/homeland.mjs` | 配置表加载、棋盘分析、`runMerges/runUnlocks/runOrders/runProduce`、`selectBestOrder/runBestOrder`；含订单占位与逐步校验 |
| `src/homeland-automation.mjs` | 主挂机家园回合：宝箱、免费体力、交单、解锁、合并、最高收益单 |
| `src/homeland-page.html` | 独立页面（9×7 棋盘、订单卡片、操作面板、日志），零外部依赖，手机可用 |
| `src/server.mjs` | 新增 `GET /homeland`、`GET /api/homeland`、`POST /api/homeland/{merge,unlock,order,produce}` |
| `hub/gateway.mjs` | 侧边工具栏新增「家园」入口（需重启网关生效） |

接口约定：

| 接口 | 入参 | 返回 |
|---|---|---|
| `GET /api/homeland` | — | 棋盘、订单、生成器、`plan{merges,unlocks,readyOrders}` |
| `POST /api/homeland/merge` | `{max}` | `{done[], failed[]}`，每步重拉校验 |
| `POST /api/homeland/unlock` | `{max}` | 同上；源格必须已解锁 |
| `POST /api/homeland/order` | `{slots[]}` | 同上；提交前复核材料 |
| `POST /api/homeland/produce` | `{cellId,times}` | 逐次返回落点与剩余次数，**扣体力** |
| `POST /api/homeland/order/auto` | `{confirm:true}` | `{selection, craft, done[], failed[], pending[], used}`，一键做最高收益单 |

写接口都要求 `confirm: true`。`order/auto` 进入账号写队列执行，和主挂机共用同一把锁，避免选单后棋盘被别的任务改动。

最高收益单的选单口径（`selectBestOrder`）：

1. 收益估算为 0 的订单直接排除（配置缺价，不值得为它烧体力）。
2. 材料已齐的订单优先（按收益降序），不耗体力。
3. 其余订单必须同时满足「当前能合出来」和「缺口体力 ≤ 当前体力」，按 `家园币 ÷ 订单全部需求的累计体力` 降序。
4. 合成后重新核对 `orderId`，槽位已补新单就取消提交，避免误交。

「没有值得做的订单」返回 `200 + {skipped:true, code:'no-order'}`，页面只提示不弹失败。

护栏（已内置）：
1. **订单优先占位**：`analyze()` 先把「当前可交订单」所需棋子从合并池里排除，避免自动合并把订单材料合掉。
2. **锁定格过滤**：`state != 2` 的棋子不参与合并，`unlocks` 只允许「已解锁 → 蛛网格」的方向。
3. **每步校验**：Move 后必须重拉，源格清空且目标格升级才记为成功，否则立即停止。
4. **体力**：只有 `produce` 扣体力，`merge/unlock` 零消耗；点生成器次数由用户显式填写。

页面改样式后无需重启实例（按 mtime 缓存），但改 `homeland.mjs` 或 `server.mjs` 需要重启实例。

## 8. 自动任务（automationTasks）

| 任务键 | 名称 | 分组 | 默认 | 行为 |
|---|---|---|---|---|
| `homelandUnlock` | 家园工坊解锁蛛网格（同款拖拽） | 家园 | 关 | 每轮最多解锁 2 格，源格必须已解锁 |
| `homelandMerge` | 家园工坊自动合并 | 家园 | 关 | 每轮最多合并 12 步，逐步重拉校验 |
| `homelandOrder` | 家园工坊自动交单 | 家园 | **开** | 每轮提交当前可交订单（≤6 笔），逐单复核材料 |
| `homelandAuto` | 家园工坊最高收益订单挂机 | 家园 | 关 | 每轮最多 1 笔：选单 → 耗体力补齐缺口 → 交原订单 |

- 执行入口：`src/loop.mjs` 中 `runHomelandRound(client, { enabled, maxUnlocks: 2, maxMerges: 12, maxOrders: 6 })`。
- `homelandUnlock`/`homelandMerge` 是零体力动作（只调 `DualCombineMoveRequest`）；`homelandOrder` 消耗棋盘材料但不耗体力；`homelandAuto` 会用现有体力点生成器补料。
- 每轮顺序：**宝箱 → 每日免费体力 → 交单 → 解锁 → 合并 → 最高收益单**。自动补料排在零体力整理之后，先释放格子、消化盘面进度，再重新拉盘选单。
- `homelandAuto` 只花现有体力，**不会**用钻石购买体力；每轮最多一单，失败或体力不足时保留已完成的合成进度，下一轮重新评估。
- 手动入口：`/homeland` 页面的「自动做最高收益单」按钮，与挂机开关共用同一套逻辑。
- 游戏 1.16.0 新增日常任务「在庇护所（原家园）工坊中消耗 20 点体力」（任务 1018，主角 20 级开放）：`src/dailies.mjs` 的驱动只读取进度并指引入口——开启 `homelandAuto` 时由合成消耗的体力自动累计，未开启时提示到「挂机配置 → 家园 → 最高收益订单挂机」开启；任务达标后的奖励由现有每日任务奖励流程领取。
- 每轮结束后在挂机摘要里输出一行；没有可执行动作时记为「跳过」并附原因，不刷错误日志。

> 开关位置：**挂机配置 → 家园**（顶级页签）。六个开关由 `automation-controls.mjs` 的 `idleModules` 映射到分组 `homeland`，配置页分组定义在 `settings-ui.js` 的 `configGroups` / `configCategories`；页签按钮在 `src/ui/settings.tsx`，改动后需 `npm run build:server-ui`。

> ⚠️ **新增任务键的必踩坑**：`DEFAULT_SETTINGS.schedule` 由 `taskSettings()` 按 `automationTasks` 自动生成，
> 而 `validateCurrentSettings` 对缺失键是**严格报错**（`缺少此设置项`），一旦报错整份配置会被判为损坏并重置。
> 因此往 `automationTasks` 加任务时，必须在 `validateCurrentSettings` 里加「缺失的 schedule 键补默认值」的兼容段
> （已在 `alliance.askDailyLimit` 之后加好）。本次就因为漏了这一步，导致 4 个用户的配置被误重置，已用
> `tools/restore-settings.mjs` 从 `automation-settings.json.corrupt-*.bak` 恢复。

## 9. 版本守卫与 /homeland 页

控制台有一层实例版本校验（`src/console-version.mjs`）：每个实例启动时生成 `cw-<uuid>-<hash>`，
所有**写请求**必须带上 `x-cw-console-version`，否则返回 `409 CLIENT_VERSION_MISMATCH`
（文案：「控制台已更新或重启，当前页面版本已过期…」）。主控制台页面靠注入 `<meta name="cw-console-version">` 满足它。

`/homeland` 是独立页面，最初漏了这一步，导致**每次实例重启后点「执行合并」都报版本过期**。已修：

| 位置 | 改动 |
|---|---|
| `src/server.mjs` | `GET /homeland` 用 `renderVersionedPage(homelandPage(), consoleVersion)` 输出，注入版本 meta |
| `src/homeland-page.html` | 页面读取该 meta，所有请求带 `x-cw-console-version` |

另外加了**自愈**：若仍收到 409，则从响应的 `X-CW-Console-Version` 头取新版本，更新后自动重试一次
（409 在路由执行前拦下，不会产生副作用），日志会打印「检测到控制台已重启，已自动同步版本。」
所以实例重启后**不需要手动刷新页面**。

> 注意：只有换新页面那次需要刷新一次；之后再重启实例，页面自己同步。

## 10. produceLeft 语义与「生成器不见」（已修）

`DispDualCombineCell.piece.produceLeft` 是 **int32，三种取值**：

| 值 | 含义 | 对应配置 |
|---|---|---|
| `-1` | **无限次生成器** | `DualCombineProduceCfg.count === 0`（钩/针/塑料/金属/石头 4 级起、玻璃以外的常驻生成器） |
| `> 0` | 有限次生成器，剩余可点次数 | `count > 0`（如 玻璃5=12、体力箱/存钱罐/宝箱=5） |
| `0` | 普通棋子 | 无产出能力 |

早期代码用 `produceLeft > 0` 判断生成器，把 `-1` 的无限生成器全漏了，引发两个问题：

1. **页面「生成器」列表只剩 1 个**（实际棋盘有 4 个），用户感知为「生成器老是不见」；
2. 更危险：`-1` 的棋子被当成普通棋子计入**订单材料**。若某订单要 `塑料5 ×1`，`analyze` 会判为「可交」，
   自动交单就会把这个生成器交掉 —— 真的会消失。

已修为 `isGenerator(p) = produceLeft !== 0`，并统一用在四处：生成器列表、订单材料计数、
解锁源筛选（生成器禁止作为蛛网解锁材料）、合并池。页面显示 `⚡∞` / `（无限）`，并在重绘时保留用户选中的生成器。

实测（小土兔）：修复前列表 1 个、修复后 4 个（101 塑料5 / 102 针5 / 103 钩5 均无限，106 玻璃5 剩 10），
四者均未被计入订单材料、未进入合并与解锁候选。

## 11. 体力与每日免费领取

### 当前体力
`DualCombineInfoResponse` **不含**当前体力，只有 `buyStaminaTimes` / `lastFreeStaminaTime`。体力是全局资源：

| 项 | 值 |
|---|---|
| 资源枚举 | `DUAL_COMBINE_STAMINA = 8` |
| 拉取方式 | `AllResourceRequest` → `AllResourceResponse.list[]`，取 `res === 8` 的 `amount`（int64，可能是 Long 对象） |
| 自然恢复 | 5 分钟 1 点；**≥200 停止自然恢复，但可以被奖励推高到 200 以上** |

`GET /api/homeland` 现在会在棋盘数据之外附带 `stamina: { amount, known }`；资源接口失败不影响棋盘主流程（`amount` 为 null）。

### 每日免费体力
游戏内是「看广告 → 领取」，协议层就是一次购买：

```
DualCombineBuyStaminaRequest { isDailyFree: true }   → DualCombineBuyStaminaResponse { buyStaminaTimes, lastFreeStaminaTime }
```

- `isDailyFree=false` 是花宝石买（`DualCombineStaminaBuyCfg`：100/200/300 宝石，按 `buyStaminaTimes` 限次，`ParamCfg` 单次 100 体力）。**工具不会自动花宝石。**
- 每天只能领一次，重复请求服务端返回 `daily free stamina claimed`（已翻成「今天已经领过免费体力了，明天再来」）。
- 体力满 200 时**不阻止领取**，会溢出到 200 以上；页面提示「≥200 不再自然恢复」。

接口与任务：

| 位置 | 说明 |
|---|---|
| `POST /api/homeland/stamina` | `{confirm:true, action:'dailyFree'}`；失败返回 400 + 中文原因 |
| 页面「体力」行 | 显示当前体力 + 「领每日免费体力」按钮，结果写进日志 |
| 任务 `homelandStamina` | 默认**开**；每轮先领，一天只尝试一次（成功/已领/失败都记当天，避免刷日志） |

实测：`{confirm:true,action:'dailyFree'}` → `{"ok":false,"error":"server prompt: daily free stamina claimed","before":200}`
（当天已在游戏里领过）。请求编码与服务端语义均已确认正确。

## 12. 商店与钻石买体力

### 商店协议（通用商店，type = 15）
游戏里 `DUAL_COMBINE_SHOP = 15`（ShopType 枚举），走通用商店协议：

| 用途 | 消息 | 字段 |
|---|---|---|
| 读商店 | `ShopInfoRequest` → `ShopInfoResponse` | 请求 `type`；响应 `product[]`(`DispShopProduct`)、`refreshTimes`、`nextRefreshTime` |
| 买商品 | `BuyShopProductRequest` | `type`(15)、`id`(货架 id)、`num`；**无响应包**，发完重拉商店校验 `buyTimes` |
| 刷新 | `RefreshShopRequest` | `type`(15)；价格见 `ShopRefreshCfg`（第 1、2 次免费，第 3 次 50 钻石） |

`DispShopProduct`：`id`(1)、`asset`(2, `DisplayAsset`)、`price`(3, `DisplayAsset`)、`discount`(4)、`buyTimes`(5)、`limitBuyTimes`(6)、`sort`(9)。
`DisplayAsset`：`type`(1 int32)、`id`(2 string，直接是物品名，如「体力箱1」「RUBY」)、`num`(3 int64)。

商品与价格**全部由服务端下发**，客户端配置里只有货架映射（`DualCombineShopItemCfg`：`shelfId → shopId`）。

### 钻石买体力
同一个 `DualCombineBuyStaminaRequest`，`isDailyFree=false`：

| 项 | 值 |
|---|---|
| 价格 | `DualCombineStaminaBuyCfg`：第 1/2/3 次 = 100/200/300 钻石 |
| 单次产出 | `DualCombineParamCfg` 二合体力单次购买量 = 100 体力 |
| 次数上限 | `buyStaminaTimes`（0 起算，满 3 次当天不可再买） |

### 接口与页面

| 接口 | 说明 |
|---|---|
| `GET /api/homeland` | 额外返回 `wallet{stamina, ruby}`、`buyStaminaTimes` |
| `GET /api/homeland/shop` | 商品、价格、限购、刷新次数、下次自然刷新时间 |
| `POST /api/homeland/shop/buy` | `{confirm, id, num}`；买完回传前后钱包与更新后的商品 |
| `POST /api/homeland/shop/refresh` | `{confirm}`；刷新后回传整份商店 |
| `POST /api/homeland/stamina` | `action: 'dailyFree' \| 'paid'` |

页面：统计卡新增「钻石」；操作面板「体力」行有「领每日免费体力 / 钻石购买」；新增「商店」面板（商品名×数量、限购、已买、价格、购买按钮，售罄自动禁用）+「刷新商店」。

实测（小土兔）：
- 买 `鱼皮1`（10 钻石）→ `buyTimes 0→1/5`，钻石 `22525→22515`
- 钻石买体力 → 体力 `200→300`（+100），钻石 `22515→22415`（-100），`buyStaminaTimes 0→1`
- 非法商品：`{"ok":false,"error":"商店里没有这个商品（可能已刷新）"}` 400；缺 `confirm`：400 拒绝

## 13. 指定产物一键合成

### 触发
页面「操作 → 目标合成」下拉里的清单**由当前棋盘推导**（不是固定表）：
棋盘上的生成器 × `DualCombineProduceLibCfg` 产出 × 合成链，得到「现在真的做得出来」的产物，例如
水 1-9（玻璃5）、鱼 1-9（钩5）、布 1-6（针5）、玻璃 1-4（塑料5）、鱼皮/纸等副产。

### 体力估算（关键）
产出是**加权随机**（钩5：鱼1 88%、鱼皮1 10%、鱼2 2%），所以不能按「1 次产出 1 个」估：

```
需要体力 ≈ ceil( 2^(目标等级 - 起点等级) / 命中率 ) - 棋盘上已有进度
```

- 起点 = 该生成器**能产出的最低等级**棋子（最常见的那个），避免拿 2% 的稀有产出把估算压低；
- 棋盘上已有的同链棋子按 `2^(等级-起点)` 折算成「等效基础棋子」先抵扣，因此已经合了一半的目标不会再从零烧体力；
- 上限 400 点，页面下拉直接标价（如「布6 Lv6（约 37 体力）」）。

### 执行
`POST /api/homeland/craft {confirm:true, target}` →

1. 校验：没有对应生成器 → `no-generator`；体力不足 → `stamina`；生成器次数不足 → `generator`；空格不足 → `board`；
2. 循环：先合并链上同级（只碰目标链、不超过目标等级）→ 没有再按批产出（每批 ≤6，受空格与预算限制）→ 重拉校验；
3. 断线（被顶号）立刻停止，返回「游戏连接已断开」，不会继续点生成器白烧体力；
4. 目标已在棋盘上时返回 `already:true`，消耗 0 体力。

### 实测
| 场景 | 结果 |
|---|---|
| 水4（棋盘已有水2×1 + 水1×4 + 水3） | ✅ 消耗 **0** 体力，合并 4 次合出（已有进度完全抵扣） |
| 鱼3（钩5 无限） | ✅ 消耗 **4** 体力，产出 4 个鱼1，合并 3 次 |
| 体力不足（假客户端 1 点体力） | 400「体力不足：合成「海藻水」最多需要 16 点体力，当前只有 1 点，还差 15 点」 |
| 生成器次数不足（水5，玻璃5 剩 4 次） | 400「生成器次数不足：还需要约 6 次，玻璃5 只剩 4 次」 |
| 中途被顶号 | 400「游戏连接已断开（可能账号在别处登录），请点「连接」后重试」 |

## 14. 手动操作棋盘（拖拽 / 点选 / 使用）

### 页面交互
- **拖拽**：鼠标按住棋子拖到目标格松手。同款 → 合并（绿框 +「合」），空格 → 移动，不同棋子 → 交换；
- **点选**：先点棋子选中（蓝框），再点目标格；手机 / 触屏走这条路径。再点自己取消；
- **点生成器**：直接产出 1 次，扣 1 点体力（不再需要先在下拉里选）；
- **双击可使用棋子**：体力瓶 / 家园币走 `DualCombineUsePieceRequest`，收集后格子清空；
- **订单卡片「交这一单」**：只提交该 slot；
- **自动刷新**：15 秒一次，选中或拖拽时暂停，避免把正在操作的棋盘换掉。

### 渲染顺序（2026-12-02 修复）
`cellId = 列号×100 + 行号`，棋盘是 **9 列 × 7 行**。原页面用「列优先」双层循环铺 9 列网格，
CSS grid 会按行回绕，导致整盘位置错乱（自动化只用 cellId 所以一直没暴露；手动操作必须修）。
现在改为 `for row 1..7 { for col 1..9 }`，视觉位置与真实坐标一致。

### 接口
| 接口 | 说明 |
|---|---|
| `POST /api/homeland/move` | `{fromCellId, toCellId}`；**不需要 confirm**（拖拽本身就是确认）。业务失败也回 200，附带 `state` 让前端拉回真实棋盘 |
| `POST /api/homeland/use` | `{cellId}`；仅 `PieceCfg.type === '可使用'` 的棋子可用 |

`movePiece()` 的判定顺序：
1. 拉最新 Info，校验源格有棋子、源/目标 `state === 2`（蛛网/锁定格直接本地拒绝，不发请求）；
2. 记录预期：同款 `merge` / 空格 `move` / 不同棋子 `swap`；
3. `sendWatch('DualCombineMoveRequest', {window:1200})`，prompt 拒绝则翻译成中文；
4. 回读 Info 校验：合并→目标变为 `nextId` 或等级提升；移动→目标等于源棋子且源格清空；交换→两边互换；
5. 返回 `{ok, kind, note, board}`，服务端再把 board 转成页面 state（含体力/钻石）。

### 实测（2026-12-02，ssetest）
| 操作 | 结果 |
|---|---|
| 204 水4 → 401 空格 | ✅ `kind=move`，1.68s，401=水4 / 204 空 |
| 401 水4 → 204（移回） | ✅ `kind=move`，棋盘复原 |
| 目标为蛛网格（105） | 本地拦截：`locked-target`「目标格在蛛网/锁定区，先解锁再来」 |
| 空源格 / 缺参数 | 400「缺少源格或目标格编号」/「源格是空的（棋盘可能刚被托管改动，已刷新）」 |
| 离线假客户端 10 项自测 | `node tools/selftest-homeland-manual.mjs` 全通过（移动/合并/交换/锁定/使用/usable 字段） |

## 15. 道具使用：双击无应答的根因与修法

### 现象
体力瓶 / 金币堆双击没有任何反应（也不报错），但「选中后点使用」正常。

### 根因
页面每次点击都会 `renderBoard()` 重绘整盘，第二次点击落在一个**新创建的 DOM 节点**上。
浏览器的 `dblclick` 只会派发到两次点击目标的**最近公共祖先**；旧节点已脱离文档，
公共祖先退化成 `#board` / `body`，`closest('.cell[data-cell]')` 取不到格子 → 处理器直接 return，静默无响应。

### 修法（`src/homeland-page.html`）
不再依赖原生 `dblclick`，改成在 `click` 里自己判双击：

```js
let lastTap = { cellId: 0, at: 0 };
// click 处理器内
const isDouble = lastTap.cellId === cellId && now - lastTap.at < 420;
lastTap = { cellId, at: now };
if (isDouble && cell && cell.usable) { clearSelection(); useItem(cellId); return; }
```

配套改动：
- 删除原生 `dblclick` 监听（真机上会和自判双击重复触发）；
- `.cell { touch-action: manipulation; }` 关掉移动端双击缩放，否则手机上第一下被吃掉；
- 可用道具渲染橙色「用」角标（`.use`，`pointer-events:none` 不挡点击），选中条按钮直接写收益
  「使用（+15 体力）」，文案从 `PieceCfg.desc` 里用 `/收集\s*(\d+)\s*(?:点|个)?\s*(体力|家园币)/` 提取。

### 实测（2026-12-02，cw07 @17407）
| 检查 | 结果 |
|---|---|
| `?cell=206` 深链选中 3 级体力瓶 | 选中条「已选 3级体力瓶 Lv3 @206 · 双击或点右侧按钮使用，获得 15 体力」 |
| 双击体力瓶 / 金币堆 | ✅ 用户实测生效，棋子被收集、资源到账 |
| 9 个实例热加载 | 17400–17408 全部命中 `touch-action: manipulation` / 自判双击代码 |
| 公网 `https://xiaotutu.top/homeland`（带会话） | HTTP 200，页面为修后版本 |

### 常见状态：页面「无法读取棋盘 / 账号已暂停」
账号被顶号或长时间无响应后，实例会**自动暂停**（日志 `[状态] 账号已暂停，可以自行上号`），
此时所有 `/api/homeland/*` 都返回 400「账号已暂停，请先恢复托管」，页面顶部显示「读取失败」。
恢复方式：控制台点「恢复托管」，或
```bash
POST /api/accounts/pause  {"paused":false,"start":false,"exclusive":false}
```
（`start:true` 需要 confirm，会同时开始挂机；只想看棋盘用 `start:false`。）
恢复后 `state` 先为 `CONNECTING`，重连完成再拉 `/api/homeland` 即正常。

## 16. 订单金币收益 + 物品栏（仓库）取放

### 16.1 订单金币与收益比
`DualCombineOrder` 的字段只有 `reqs / slot / orderId / kind / orderType / expireTs`，**服务端不下发奖励**，
所以金币只能按棋子配置的售价合计：

```
金币 = Σ( PieceCfg.price × count ) × (1 + 限时加成)
限时加成 = DualCombineParamCfg「限时订单额外金币」（当前 0.5，仅 orderType = 1 时生效）
收益比 = 金币 / 体力（体力仍按 2^(level-1) 估算）
```

- `price` 是商店/售卖的基准金币价（布6=14、鱼6=12、水7=56…），基础棋子为 0，所以低阶单的金币会显得很低，这是配置本身决定的。
- 页面把金币标成 **+26 金币**（金色、`class="tag coin"`），并在需求行右端显示 **0.41 金币/体力**。
- `summarize()` 给每个订单补 `reward / ratio / rewardEstimated`，`orderReward()` 可单独调用。
- 由于是估算，若哪天发现和服务端结算对不上，只需改 `orderReward()` 一处（例如整体乘系数），页面不用动。

### 16.2 物品栏（仓库）
协议（第 3 章）里三个动作：

| 请求 | 字段 | 说明 |
|---|---|---|
| `DualCombinePutToWarehouseRequest` | `cellId` | 棋盘棋子 → 物品栏 |
| `DualCombineTakeFromWarehouseRequest` | `pieceUid` | 物品栏 → 棋盘，**落点由服务端挑空格**，客户端不能指定 |
| `DualCombineExpandWarehouseRequest` | 空 | 扩容（按 `DualCombineBagCfg` 花钻石，当前未接） |

`InfoResponse.warehouse = { pieces: [{piece:{uid,pieceCfgId}}], warehouseCap, buyTimes }`。
`summarize()` 把每件补成 `{uid, pieceCfgId, name, level, group, price}`，并给 `warehouse` 加 `used / full`。

页面（`/api/homeland/put`、`/api/homeland/take`）：
- 选中棋盘上的棋子 → 信息条出现「放入物品栏」（生成器不给这个按钮，进仓库就取不回来）；
- 物品栏面板每件一个「放入棋盘」，棋盘没有空格时按钮置灰并提示先合掉/交单；
- 两个动作都会先拉最新棋盘再发请求，发完回读校验（棋盘件数 / 物品栏占用变化），失败把真实状态一并返回。

### 16.3 实测（2026-12-02，cw07）
| 操作 | 结果 |
|---|---|
| 301 塑料1 → 物品栏 | ✅ `put ok`，物品栏 0/5 → 1/5，uid=1357 |
| 点界面「放入棋盘」 | ✅ toast「已放入棋盘」，物品栏回到 0/5，棋盘恢复 48 件，塑料1 回到 301 |
| 离线自测 `node tools/selftest-homeland-warehouse.mjs` | 20 项全通过（收益公式、限时加成、快照兼容、取放成功/编号不存在/无空格/空源/未解锁/物品栏满） |

### 16.4 展示口径：原名（类型）Lv?
订单需求和商店商品原来只显示配置 id（`布6`、`鱼皮3`），看不出是什么东西。现在统一成
**原名（类型）Lv?**，例如 `救生衣（布）Lv6`、`鱼油（鱼皮）Lv3`、`鱼丸（鱼）Lv4`。

- 数据侧：
  - `summarize()` 的 `orders[].need[]` 用 `pieceInfo()` 补 `name / group / type / level`（原来是 `levelOf()`）；
  - `fetchShop()` 的 `normalizeAsset()` 对 `asset.type === 0`（棋子）补同样四个字段，`type === 1`（RUBY 等货币）不查表。
- 展示侧：`pieceLabel(item)` 拼 `name +（group）+ Lv`；
  **分组和名字同名时**（`体力箱`/`存钱罐`/`宝箱`）退回棋子类别，所以显示成「体力箱（生产器）Lv1」而不是「体力箱（体力箱）Lv1」。
- 悬停仍能看到配置 id（`title`），方便和游戏内对表。
- 物品栏条目也换成同一套标签。

实测（2026-12-02，cw03）：订单 `烤鱼（鱼）Lv6 0/1`；商店 `体力箱（生产器）Lv1 100 钻石`、`苏打水（水）Lv4 430 钻石`、`鱼胶汤（鱼皮）Lv5 140 钻石`。

### 16.5 体力口径修正：副产品 ≠ 二级产物
之前 `staminaOf()` 一律按 `2^(level-1)` 算，等于假设「每个 1 级棋子只要 1 点体力」。这只对主产物成立，
对**副产品**（鱼皮 / 纸 / 玩具）错得离谱——它们没有自己的生成器，只能靠主产物生成器「副带」掉落。

从 `DualCombineProduceCfg` + `DualCombineProduceLibCfg` 反推真实单价：

```
单价(分组) = 生成器单次体力 cost ÷ 该 1 级棋子的掉落率
副产品的判定 = 掉落率 < 50%
```

| 分组 | 生成器 | 1 级掉落率 | 折算单价 | 结论 |
|---|---|---|---|---|
| 鱼 / 布 / 家具 / 水 / 珍珠 | 钩4 / 针4 / 金属5 / 玻璃5 / 石头5 | 100% | 1 体力 | 主产物 |
| 玻璃 | 塑料5 | 98% | 1.02 | 主产物 |
| 鱼皮 / 纸 / 玩具 | 钩5 / 针5 / 金属6 | 10% | 10 体力 | **副产品** |
| 体力 / 金币 | 体力箱1 / 存钱罐1 | 40% | 2.5 | 特殊产出 |

所以 `鱼皮3` 从 4 体力变成 **40**，`鱼皮5` 从 16 变成 **160**；`鱼6`、`水7` 这些主产物不变。

**二级产物**（鱼2 / 布2 / 玻璃2，生成器有 2% 概率直接掉）**不算副产品**：它们的 1 级单价仍是 1，
合成两个 1 级就得到，`staminaOf` 走正常翻倍（鱼2 = 2），比等掉落（约 50 体力）便宜得多。
判定依据是「该 1 级棋子的掉落率」，与等级无关，所以 `玻璃2` 不掉进副产品分支。

配套：
- `pieceInfo()` 增加 `byproduct` 与 `dropRate`，订单需求 / 商店商品都带上；
- 页面用紫色「副产品」小标签标出来（`em.byp`，悬停解释「只能副带掉落」），避免把它当普通材料；
- `craftTargets()` 现在对生成器能掉的**每个 1 级产物**各起一条链（以前只从最常见的那一个起链），
  所以「一键合成」下拉里也能选到鱼皮 / 纸 / 玩具，成本同样是 10 倍口径；
- 「目标合成」下拉一并改成 `原名（类型）Lv?（约 N 体力）`。

实测（2026-12-02，cw03）：订单 `烤鱼（鱼）Lv6` 约 32 体力 / +12 金币 / 0.38；商店 `鱼胶汤（鱼皮）Lv5` 带「副产品」标签；
一键合成下拉 `玻璃（普通）Lv1（约 2 体力）`。

### 16.6 二级产物：水要摊掉「海水过滤器」的前置成本
水的产出链是 **塑料5（简易打捞网）→ 玻璃1..5 → 玻璃5（海水过滤器）→ 水**。
`玻璃5` 是 `type=生产器` 的棋子，`desc` 写着「这个棋子已达最高等级。使用完后消失。」，
`ProduceCfg` 里 `count = 12` —— 它只有 **12 次**产出机会，用完就没了。

所以水的单点体力不是 1，而是：

```
单次产出成本 = ProduceCfg.cost + 生成器棋子自身造价 / 使用次数
海水过滤器造价 = 16 个玻璃1 × 1.02 ≈ 16.32 体力（玻璃1 来自塑料5，98% 掉落）
水1 单价 = 1 + 16.32 / 12 ≈ 2.36 体力
```

`ProduceCfg.count = 0` 表示无限次（钩5/针5/金属5/塑料5/石头5 都是 0），这类不摊前置；
`count > 0` 的只有 玻璃5(12)、钩9(10)、体力箱1(5)、存钱罐1(5)、宝箱1(5)。

实现（`tables()` 里缓存的 `baseCost`）：
- `unitCostOf(group)`：对每个能产出该组 1 级棋子的生成器算 `(cost + amort) / 掉落率`，取最小值；
- `amort = craftCostOf(gen.produceid) / count`（count>0 时）；
- `craftCostOf(piece) = 2^(level-1) × unitCostOf(piece.group)`，根分组（钩/针/金属/塑料/石头）返回 0；
- 递归有环保护（`resolving` 集合）。

结果对照：

| 棋子 | 旧口径 | 新口径 |
|---|---|---|
| 水1 | 1 | 2 |
| 水4（苏打水） | 8 | 19 |
| 水5（海藻水） | 16 | 38 |
| 水7（海藻酒） | 64 | 151 |
| 水10 | 512 | 1209 |
| 鱼6 / 布6 | 32 | 32（不变，生成器无限次） |
| 鱼皮3 | 4 → 40（16.5 的副产品口径） | 40 |

**一键合成**的估算也跟着改：`craftTargets()` 遇到 `count > 0` 的生成器时，
会按「剩余次数不够就要再造几台」补上 `craftCostOf`，所以水7 显示约 162 体力
（162 = 64 次产出 + 6 台过滤器 × 16.32），和订单侧的 151 基本对齐（订单按满次数摊，合成按当前剩余次数算）。

实测（2026-12-02，cw03）：水单 `海藻水 Lv5 + 苏打水 Lv4` = 57 体力 / 38 金币 / **0.67 金币/体力**
（旧口径是 24 体力 / 1.58，明显高估）。

## 17. 目标合成与订单的交互升级

### 17.1 两级选择
「目标合成」原来是单层下拉，棋盘能合成 30~40 种产物时要翻很久。现在拆成两级：
先选**类别**（`pieceGroup`，如 布 / 水 / 鱼 / 玻璃 / 鱼皮），再选该类别下的产物。
两级下拉都带签名缓存（选项内容没变就不重建 DOM），换类别时第二级重置到该类第一项。

### 17.2 前置产物自动补全
`craftToTarget()` 原来只在「棋盘上已有能产出目标的那台生成器」时才会开工，
要水却没有海水过滤器就直接报「没有能产出水的生成器」。现在多了 `generatorForGroup()`：

- 找不到目标链 → 反查该分组由哪台生成器产出（水 ← 玻璃5、珍珠 ← 石头5、鱼 ← 钩4 …）；
- 先把那台生成器合出来（递归一层，`depth` 防环），再回头做目标；
- 生成器本身也造不出来时，把前置的失败原因一并带回来（`code: 'prerequisite'`）。

### 17.3 订单一键补齐
`POST /api/homeland/order/craft { slot, budget }` → `craftOrder()`：
按订单 `reqs` 逐项检查棋盘现有数量，缺什么合什么（`want = 需要 - 已有`，支持一件订单要 2 个同款）。
只合成不交单——交单会吃掉材料，是否交由人点。页面上每个缺料订单多了「一键补齐」按钮。

### 17.4 订单按价值期望排序
`ratio` 的口径从「金币 ÷ 全量体力」改成「金币 ÷ **还需**体力」：棋盘上已有的棋子不花体力，
所以 `remainStamina = Σ 单价 × max(0, 需求 - 已有)`。订单列表按 `ratio` 降序，可直交的排最前。
实测 cw10：slot6 0.61 / slot2 0.40 / slot5 0.33 / slot3 0.31 / slot1 0.16 / slot4 0.15。

### 17.5 用实测数据校正期望值
静态 `weight` 只是设计值，活动/保底会让实际掉率偏移。新增 `src/homeland-stats.mjs`：

- 每次点生成器（`runProduce`、`craftToTarget`）把「实际掉出什么」记进 `<data>/homeland-stats.json`；
- **按 `libId` 归并**（塑料6~11 共用 塑料5 的 lib，按生成器记会互相看不见，这是踩过的坑）；
- 样本 ≥ 20 时用实测频率替代配置权重，`baseCost` 会自动重算（`statsVersion` 变化触发）；
- 单台最多 5000 条，超出按比例折半，避免文件无限长；写入 3 秒防抖。

页面底部会显示「掉落采样 N 次 / M 台生成器；实测生效：玻璃 1.25 体力…」，
`state.costModel` 里也带 `observed/samples` 供排查。

新增接口：`POST /api/homeland/order/craft`（订单一键补齐）。
状态新增字段：`orders[].remainStamina`、`costModel[]`、`stats{generators,samples,updatedAt}`。

## 18. 目标合成清单补全（全部分组 + 不可合成也显示）

### 18.1 问题：布的副产物看不到
`craftTargets()` 原来只遍历「棋盘上现有的生成器」× `libId === 生成器 id` 的产出表。
这有两个洞：

1. **掉落表挂在 libId 上，不在生成器 id 上**。钩7~11 共用 `钩6` 的表、针7~11 共用 `针6`、
   金属8~11 共用 `金属7`、塑料6~11 共用 `塑料5`、石头8~11 共用 `石头7`。
   直接拿生成器 id 去比会整台匹配不到 → **棋盘上升级过的生成器等于不存在**，
   鱼皮 / 纸 / 玩具 这些副产物自然一起消失（本次「布缺副产物」就是这么来的）。
2. 没有生成器的分组（钩 / 针 / 金属 / 塑料 / 石头 / 体力箱 / 存钱罐 / 宝箱）压根不进列表，
   用户看不到「为什么没有」，只看到类别里少东西。

### 18.2 现在的做法
`craftTargets()` 改成**按配置里的 19 个分组全量展开**（`DualCombinePieceCfg` 里每个 `pieceGroup` 的整条链，
共 156 个产物），每条都带：

| 字段 | 含义 |
|---|---|
| `craftable` | 当前棋盘能不能合（有直接生成器，或能先合出前置生成器） |
| `blocked` | 不能点的原因；空串表示可点 |
| `reason` | 不能合成时的说明（缺哪台生成器 / 只能从宝箱商店获取） |
| `cost` | 体力估算（可合成时有值；前置生成器成本已计入） |
| `requiresGenerator` / `requiresGeneratorName` | 需要先合出的生成器 |
| `byproduct` | 1 级掉落率 < 50%（鱼皮 / 纸 / 玩具） |

- **直接**：棋盘上的生成器按 `genLib` 映射查 libId，取该分组最便宜的一台；
- **前置**：没有直接生成器时，递归找该分组的生成器（水 ← 玻璃5 ← 塑料5），
  把它本身的合成成本摊进单价（无限次生成器单列 `setup`，一次性计入估算）；
- **都没有**：`craftable=false` + `reason`，仍然列出整条链。

排序：可合成的类别在前，不可合成的沉到后面；组内按等级升序。

### 18.3 页面
- 类别下拉显示全部 19 个分组，整组都不可点时标 `（不可合成）`，只是超上限的标 `（超出上限）`；
- 产物下拉把每一级都列出来，选项后缀 `（已有）/（约 N 体力）/（副产品，约 N 体力）`，
  不可点的追加 `（不可合成）` 或 `（超出单次上限）`；
- 下拉下方的提示行会说明原因，例如
  `「粗纸」棋盘上没有「线团」，也合不出它（针 组缺少生成器）`；
- 切换类别立即重绘（原来要等 15 秒自动刷新），选中项变化即时更新提示与按钮状态；
- 单次合成成本 > 400 的不允许点（`CRAFT_COST_LIMIT`），避免点下去白烧体力。

### 18.4 实测（2026-12-03，cw10）
棋盘生成器 `针4 / 玻璃5(剩1) / 钩5 / 塑料5`：156 条目标 / 19 个分组，可点 37 条；
布 9/14（布10 起超 400），水 8/10，鱼 9/15，玻璃 5/5，鱼皮 6/7；
纸 0/7、家具 0/11、玩具 0/7、珍珠 0/12、钩针金属塑料石头与宝箱类全部 0，均带原因显示。

## 19. 操作结果不再「成功 + 失败」同时报

`runOrders` / `runMerges` / `runUnlocks` 在校验失败时原来会**同时**往 `done` 和 `failed` 里写一条：

```js
done.push({ ...step, ok });                 // ok 可能是 false
if (!ok) failed.push({ ...step, error });   // 又进 failed
```

页面 `act()` 只判断 `step.slot !== undefined` 就打 `✓ 交单 slot N`，于是同一个失败动作
既显示「✓ 交单」又显示「✗ 提交后订单仍在」，toast 还会变成「成功 1，失败 1」。

现在的约定：**`done` 只放真正成功的步骤，`failed` 只放失败的**。具体：

- `runOrders`：提交后校验仍在 → 只进 `failed`；校验通过 → 只进 `done`。
  另外校验失败时 `sleep(400)` 再拉一次，避免服务端还没同步完就把成功误判成失败。
- `runMerges` / `runUnlocks`：校验不通过只进 `failed`，不再先塞进 `done`。
- 页面 `act()` 额外过滤 `ok === false` 的 `done` 条目（防御旧格式），
  toast 改成「成功 N」「失败 M」或「成功 N，失败 M」，只有真正混合时才同时显示两个数字。

实测（2026-12-03，cw03）：缺料订单直接提交 → `done 0 / failed 1`（`材料不足：水4 0/1 布7 0/1`），
页面只出现一条 ✗ 与红色 toast；模拟提交成功 → `done 1 / failed 0`。

## 20. 右侧操作栏被窗口边缘裁掉（按钮「靠边被挡住」）

### 20.1 原因：grid 的隐式列按内容撑开
`.actions`（以及 `.orders`、`.bag`）原来是 `display: grid` 但没写 `grid-template-columns`。
隐式列是 `auto`，而 **grid 项默认 `min-width: auto` = min-content**。
「目标合成」下拉里有 `渔夫帽（布）Lv7（约 64 体力）` 这类长选项时，
`<select>` 的 min-content 宽度能到 **434px**，于是整列被撑到 434，比 340px 的面板还宽：

- 右栏内容越过面板右边距，被窗口边缘裁掉（按钮只露一半）；
- body 出现横向滚动条，整页可以左右拖。

纯 `flex-wrap` 救不了：换行只在**项与项之间**发生，单个项本身比容器还宽时不会缩。

### 20.2 改法
```css
.actions, .orders, .bag { grid-template-columns: minmax(0, 1fr); }  /* 列不再被内容撑开 */
.actions .line { min-width: 0; }
.actions select { flex: 1 1 110px; min-width: 0 !important; max-width: 100%; }
.actions input { flex: 0 0 74px; width: 74px; }
.actions .line > button { flex: 0 0 auto; }
```
- 去掉三个 `<select>` 上的内联 `min-width`（88/120/150），改由上面的 `flex-basis` 控制；
- `#craftGroup` 固定 96px，`#craftSel` / `#genSel` 按剩余宽度伸缩，选项文字过长就自己截断；
- 断点 `max-width: 980px` 起整栏堆叠（原来 1080，1080~1160 这段双栏太挤）。

### 20.3 验证（2026-12-03，无头 Edge + 真实 cw03 数据）
480 / 820 / 960 / 1000 / 1040 / 1100 / 1180 / 1280 / 1440 逐一量 `document.scrollWidth`，
全部等于 `clientWidth`（修复前 1100 下是 **1160/1100**）；1100 下右栏按钮自动换行，没有裁切。

## 21. 交单判定：按 orderId，而不是「slot 还在不在」

### 21.1 为什么明明交成功了却报失败
上一版用 `orders.some(o => o.slot === slot)` 判断「订单还在」。
但**槽位交掉后会立刻补一张新单**，slot 号不变、内容全变——于是成功提交也被判成失败：

```
✓ 点了交单 → 服务端已扣材料、发金币
✗ 校验拉到的棋盘里 slot 6 仍在（已经是另一张单）
→ 提示「失败 1」
```

还有一种相反的情况：订单刚被自动托管交掉，页面状态还是旧的，点交单直接返回
「订单已不存在」，也记成失败——但用户看到的结果是「单没了」，体感就是成功。

`DispDualCombineOrder` 协议里本来就有 `orderId`（uint32，字段 2），之前没用上。

### 21.2 现在的判定
1. `analyze()` 的订单增加 `orderId`（页面也能看到）；
2. 提交前记下 `before.orderId`，提交后**只认这个 id**：
   ```js
   const sameOrder = (board) => board.orders.some(o => Number(o.orderId) === before.orderId);
   ```
   - 槽位补了新单（orderId 不同）→ 成功；
   - 旧协议没下发 orderId（=0）→ 退回「slot + 需求内容」比对；
3. 服务端刷新有延迟，连拉 5 次（0 / 250 / 400 / 700 / 1000ms），任意一次发现旧单不在就算成功；
4. 提交前订单就已经不在了 → `done` 里记 `skipped:true` + 说明，**按已完成处理**，不再算失败。

### 21.3 实测（2026-12-03）
- mock：槽位换新单 → `done 1 / failed 0`；旧单延迟两轮后消失 → `done 1`；旧单一直在 → `failed 1`；
  提交前已不存在 → `done 1（skipped）`。
- 线上 cw03：`orders` 里 `orderId` 正常下发（slot1=7232、slot2=6514…）。
- 页面日志：跳过时打 `· 交单 slot N：订单已不存在…`，成功才打 `✓`。

## 22. 价值期望、一键补齐与交单判定的再修正（2026-12-03）

### 22.1 价值期望的分母改成「订单全部需求的累计体力」
`analyze()` 原来用 `remainStamina`（扣掉棋盘已有）做比值，棋盘上刚好有材料时订单会显得特别值，
同一张单在不同时刻排名跳来跳去。现在：

- `stamina`：订单全部需求 × 单价，累计体力（分母）；
- `remainStamina`：还差多少体力（仅展示缺口）；
- `ratio = reward / stamina`，排序仍按 ratio 降序，可直交的排最前。

页面标签从「还需 X 体力」改为「所需 X 体力（还差 Y）」，期望值与标签口径一致。

### 22.2 一键补齐：不再卡 400 预算，已有目标直接成功
- `CRAFT_COST_LIMIT` 400 → 5000：长裤（约 582 体力）、海藻鸡尾酒（约 290）等深链目标不再被
  「超出单次上限」拦住。只有棋盘上**没有**的目标才会提示上限；`owned` 项不标 blocked，始终可点。
- `craftToTarget` 把「棋盘上已有足够数量」的判断提到可合成性检查之前：
  已有目标直接返回 `already`，不消耗体力，即使配置里没有对应生成器也能点。
- `craftToTarget` / `craftOrder` / 两个 HTTP 路由都去掉 300/400 的固定预算，
  默认用 `Infinity`，由「体力是否足够」兜底；一条订单的多个需求共用同一份体力预算。
- 深链递归 `depth === 0` → `depth < 3`（水 ← 玻璃5 ← 塑料5 这种要多层前置）。
- 生产循环上限从固定 40 轮改为按 `needPieces` 计算，582 体力的目标也能一次跑完。
- `present` 只统计已解锁格（`CELL_UNLOCKED`），与订单「已有」口径一致，避免把锁定格算成可用。

### 22.3 交单：本地缺料不再拦，旧单仍在改记「待确认」
- `runOrders` 删除 `!before.ready → 材料不足` 的本地预检：仓库材料、锁定格、服务端口径都可能和
  本地分析不同，直接把请求交给服务器；被拒时 `sendWatch` 抛出真实原因才记 `failed`。
- 提交后旧 `orderId` 仍在（最多等约 8 秒）→ 进 `pending`（`pending:true`），不再进 `failed`；
  页面显示「… 交单 slot N：请求已发送，界面还未刷新」和黄色提示，不计失败。
- 旧协议没有 orderId 时，除 `slot + 需求内容` 外再比对 `expireTs`：需求相同但到期时间变了 = 新单。
- `orderId` / `expireTs` 统一走 `toNumber()`，兼容 protobuf Long，避免 `Number(Long)=NaN` 退回旧比对。
- 自动托管把 `pending` 计入「交单待确认」，仍算本轮有动作，不标失败。

实测（2026-12-03，cw03 摘要）：订单 `stamina` 48/150/128/309/331/512，`ratio` 0.42/0.37/0.34/0.31/0.26/0.16；
`craftToTarget('鱼9')` 棋盘已有 → `already`，消耗 0 体力；新增 5 项订单自测全部通过。

## 23. 生成器次数、同款并存与满盘自救（2026-12-06）

### 23.1 生成器次数不足 → 现场补造一台
海水过滤器（玻璃5）只有 `count=12` 次，7 级水需要 64 次产出，因此必然要 5 台以上。
旧逻辑在 `craftToTarget` 里直接 `plan.generatorLeft < needPieces → 报错「生成器次数不足」`，
一键合成到一半就失败。现在：

- 删除该拦截。主循环每次进入先取 `liveGenerators(group, board)`，用完（`left=0` 或已消失）
  就递归 `craftToTarget(生成器id, {duplicate:true})` 造一台新的，再继续产出。
- `duplicate` 让「已有台数」不算完成：`needCount = startCount + wantN`，且只统计
  `produceLeft !== 0` 的可用台数（`produceLeft=0` 的残骸不算）。
- 服务端不允许同款并存时，同级合并会被拒，`mergeChainStep` 把失败原因回传，
  外层返回 `code:'duplicate'` 并说明「先把现有这台用完」，不会白点上游生成器。
- 补造递归的预算不按外层剩余次数截断（外层 limit 数的是产出点击，造机器是另一笔账），
  兜底靠内层体力检查 + `builtGens<=8` + `depth<=4`。

### 23.2 同组多台生成器合计
`boardPlanOfGroup` 改为 `generatorsOfGroup` 聚合：同一分组可能同时有「玻璃5 有限次」和
「塑料5 无限次」，剩余次数**相加**，有无限台则视为无限。
`craftTargets` 输出的 `generatorLeft` 因此变成合计值，`unlimited` 也是聚合结果——
否则「玻璃5 剩 6 次」会把 64 次的 7 级水判成合不了。

### 23.3 副产物挤满棋盘 → 先合并腾格
- 新增 `compactBoard(client, {need, exclude})`：反复 `analyze(board).merges[0]` 合并同款，
  直到空格够用；`exclude` 排除目标链上的棋子，避免把订单要交的目标合掉。
- `free < 2` 时先 `compactBoard(need:2)`，合并成功就继续生产，仍无空位才报错。
- 生产批次上限 `min(free-1, limit-used, genLeft, 6)`，同时不超过当前生成器剩余次数，
  避免批次中途生成器耗尽导致整批失败。

### 23.4 页面提示
选中目标后，若有限次生成器剩余次数小于体力估算，提示
「当前生成器只剩 N 次，不够会自动补造新的（可多台并存，体力估算已含）」。

实测（2026-12-06，cw05 么么哒6599，体力 187）：`POST /api/homeland/craft {target:'水6'}` →
`ok=true, used=36, merged=34, builtGenerators=3`，体力 187→106，棋盘出现 6 级水；
新增 `tools/selftest-homeland-generators.mjs` 4 项全部通过（含 7 级水需补 5 台、满盘自救）。

## 24. 棋盘左上角宝箱：先下放再自动入栏（2026-12-06）

### 24.1 协议
- 宝箱数量来自 `DualCombineInfoResponse.chestCount`（左上角图标）。
- 取出用单向通知 `DualCombineTakeFromChestRequest`（无字段），物品**直接落到棋盘空格**，
  不是直接进物品栏；再用 `DualCombinePutToWarehouseRequest{cellId}` 存入物品栏。
- 取出前后各拉一次棋盘，用 `piece.uid` 差集找出新落的格子——不依赖服务端返回体
  （该请求没有对应 Response 消息）。

### 24.2 动作
- `takeFromChest(client)`：取一个宝箱，返回 `{cells:[{cellId,pieceCfgId,name}], chestCount}`；
  棋盘没空格或 `chestCount=0` 时不动。
- `drainChests(client,{max})`：循环「取出 → 逐件入库」，遇到**物品栏满**或**棋盘没空格**
  就停下并保留剩余宝箱，返回 `{items, stored, failed}`。物品栏满时不硬塞，避免占棋盘。

### 24.3 挂机与页面
- 新开关 `homelandChest`（默认开启，零体力），`runHomelandRound` 把它放在**最前面**：
  宝箱占格会让后面的合并/交单误判「空格不足」，先清干净再分析棋盘。
- `loop.mjs` 的家园触发条件加入该开关。
- `/homeland` 物品栏标题旁加「拾取宝箱（N）」按钮，显示 `左上角宝箱 N 个`；
  按钮在无宝箱或物品栏满时禁用。
- `POST /api/homeland/chest`：`{max?:10, one?:true}`，返回 `state` 便于页面直接刷新。

### 24.4 验证
实测 2026-12-06 02:29，cw03 小土兔：重启后挂机自动处理 2 个宝箱，
物品栏出现 `钩1#9530`、`宝箱1#9532`（宝箱开出的「宝箱1」也能正常入库），棋盘无残留。
新增 `tools/selftest-homeland-chest.mjs` 5 项：下放后入库、物品栏满即停、无空格不下放、
单次取箱、无宝箱不发请求。

## 25. 双击使用与生成器拖动（2026-12-06）

### 25.1 双击用不了（体力瓶 / 金币堆）
根因在 `endDrag`：`pointerup` 时先执行 `renderBoard()` 再派发 `click`，而 `renderBoard` 用
`innerHTML` 重建整个棋盘，`click` 的 target 已被移出 DOM，**第二次点击收不到**，
所以「双击使用」和「点同款合并」都失效（用户只能改用拖拽）。

修复：未真正拖动（`wasActive=false`）时直接 `return`，不重绘——没有状态变化，不需要刷新 DOM。

### 25.2 生成器拖不动（海水过滤器等）
`pointerdown` 之前有 `el.dataset.gen === '1' → return`，生成器被排除在拖拽源之外。
现在：

- 生成器可以作为拖拽源；**单击仍然是产出**（未拖动时 `click` 走 `produce`），
  拖动时 `pointerup` 会设 `suppressClickUntil`，不会误触产出。
- `markTargets`：生成器只高亮**空格**，不给合并目标。
- `endDrag`：生成器拖到有棋子的格 → 提示「生成器只能拖到空格（不能合并或交换）」，
  不发无效请求。

实测（2026-12-06，cw03 小土兔）：双击 `体力瓶1@106` → 体力 389→391、道具消失；
双击 `金币4@505` → 道具消失；拖动 `塑料5@401 → 601` → 「✓ 塑料5 已移动到 601」；
单击 601 生成器仍正常产出（`玻璃1 @502`）；生成器拖到有棋子的格被拦截并提示。

## 26. 家园金币显示与积分赛挑战券自动购买（2026-12-09）

### 26.1 家园页面显示金币
- 金币是全局资源 `ResourceCfg.GOLD`（AllResource `res=3`），订单奖励、金币道具使用都加到这里。
- `pullWallet` 增加 `gold` 字段，`/homeland` 顶部统计新增「金币」一列（体力 / 金币 / 钻石）。

### 26.2 竞技场 vs 积分赛挑战券
- 竞技场（Arena）：`res=5`（ARENA_POINT）。实测 `CommonBuyGoodsRequest{itemId:'ARENA_POINT'}`
  以及 0~24 各商店类型都返回 `invalid item`，**服务端没有开放购买接口**；
  `ItemPriceCfg` 里的 50 钻只是价格表，没有可用的购买协议。
- 积分赛（League）：`res=6`（LEAGUE_POINT），有官方买点协议
  `LeagueBuyPointRequest{count}` + `LeagueBuyPointResponse{dailyPointTimes}`，
  价格取自 `LeagueBuyPointCfg`（times=1 → 50 钻/张）。实测 3→4 张、钻石 -50。

### 26.3 积分赛自动买券
- 新设置 `league.buyTicket`（开关，默认关）、`league.buyTicketLimit`（每日上限，默认 3 张）。
- `runLeagueChallenge`：券不足且开关开启时先买 1 张再重读状态；额度、钻石、价格、
  服务端拒绝都在 `buyLeagueTicket` 内校验，失败不占用每日额度。
- 买后 60 秒内不重复购买（等待到账），避免连读不到新券时反复扣钻。
- 竞技场的开关不加：没有购买接口的开关只会造成误导，其帮助文案里明确说明不作用于竞技场。

### 26.4 设置 schema 升级（重要）
新增字段必须同步升 `SETTINGS_SCHEMA_VERSION` 并补迁移，否则旧配置在严格校验下会被判
「缺少此设置项」→ 触发「挂机配置损坏，已恢复默认设置并关闭自动挂机」。

本次：`71 → 72`，新增 `migrateVersion71Settings`（给 `league` 补两个默认值），
并在 `validateCurrentSettings` 的迁移链里调用。

## 27. 竞技场挑战券自动购买（2026-12-09 晚，更正第 26.2 节结论）

### 27.1 更正：竞技场挑战券是可以买的
第 26.2 节当初判定「服务端没有购买接口」，原因是参数写错：把 `itemId` 填成了 `ARENA_POINT`。
实测正确写法是**只给 `resource` 和 `num`，`itemId` 必须留空**：

```
CommonBuyGoodsRequest { goods: [ { resource: 5, num: 1 } ] }
→ CommonBuyGoodsResponse { reward: { asset: [ { type: 1, id: 'ARENA_POINT', num: 1 } ] } }
```

真实账号实测（小土兔 c06a7a1f…，挑战券 0 张）：

| 写法 | 结果 |
|---|---|
| `{goods:[{itemId:'ARENA_POINT', num:1}]}` | `server prompt: invalid item` |
| `{goods:[{itemId:'ARENA_POINT', resource:4/5/6, num:1}]}` | `invalid item` |
| `{goods:[{resource:5, num:1}]}` | ✅ 券 0→1，钻石 57570→57520（−50） |

`resource` 就是 `AllResource` 的资源槽位编号（5 = ARENA_POINT），价格取自
`ItemPriceCfg[itemId='ARENA_POINT'].rubyPrice`（50 钻/张）。
`ResourceRecoveryRequest{res:5}` 只能刷新恢复计时（返回 `nextTime`），不产生购买。

### 27.2 触发时机
`evaluateArena` 在所有「已完成/次数用尽/名单未更新」判定之后、`tickets === 0` 处：

- 开关开着且额度、钻石、价格、冷却都通过 → 返回 `status:'ready'`，动作带
  `request:'CommonBuyGoodsRequest'`、`costs:[{id:'RUBY',num:price}]`、
  `counters:{arenaTicketBuys:1}`、`arenaBuyTicket:true`。
- 买一张后券变 1，下一轮 survey 自然进入正常挑战；本轮不再重复买。

### 27.3 额度与付费策略
- 新设置：`arena.buyTicket`（默认关）、`arena.buyTicketLimit`（默认 3 张）。
- **开关本身即授权这笔钻石花费**，不受「允许自动花钻石」总开关限制，
  但仍校验钻石余额与 `resources.diamondThreshold` 保留量。
  实现：`automation-policy.automaticDiamondsAllowed` 对 `arenaBuyTicket` 动作
  只看 `schedule.arena && arena.buyTicket`；`actionCounters` 把成本记到
  `arenaTicketDiamonds`，不占用 `diamonds` 每日额度。
- 每日上限走 `usageLimits.arenaTicketBuys`，由 `budgetPreview` / `guard.before` 统一记账。
  `runBuyArenaTicket` **不再二次 reserve**，否则每日上限会被双倍消耗。
- 买到后 60 秒冷却（`buyCooldown`）：回执未确认或资源列表没刷新时不会连买。
- 回执必须含 `ARENA_POINT` 且数量 ≥1，否则按“待确认”处理并进入冷却。

### 27.4 验证
- 新增 `tools/selftest-arena-buy-ticket.mjs`：11 项全过（开关、成功购买、额度、钻石不足、
  回执缺失、服务端拒绝、planTicketPurchase 生成动作、预算预检放行与拦截、
  评估器券 0 → 买券动作 / 开关关 → 等待 / 有券 → 不买）。
- 真机：`CommonBuyGoods{goods:[{resource:5,num:1}]}` 成功，券 0→1、钻石 −50。
- 设置页「日常 → 竞技场」出现「挑战券不足时自动购买」与「每日自动购买上限」。
- schema 73：新增 `migrateVersion72Settings`，9 个账号配置校验通过、`recovery=none`，
  用户原值（如 challengeLimit=25/3）保持不变。

## 28. 家园币口径修正：不是全局金币（2026-12-10）

### 28.1 问题
第 26.1 节把「家园币」当成了全局资源 `AllResource.res=3`（`ResourceCfg.GOLD`），
页面顶部因此显示 1,859,143 —— 那是**全局金币**，与家园系统无关。

### 28.2 正确来源
家园币是**背包物品**，不是资源槽位：

- `ItemCfg.id = '家园币'`（type=通用，desc「家园工坊完成订单获得」，橙色货币图标）
- 数量在 `AllItemResponse.items[]` 里 `itemId === '家园币'` 的 `num`
- `ResourceCfg` 里**没有**家园币，所以 `AllResource` 永远取不到它
- 消耗方：家园订单、`DualCombinePieceCfg.product`（金币棋子产出）、
  `HomelandShopCfg.price`、`HomelandTechCfg.unlockCost`、`HomelandCleanTaskCfg.cost`
- `ItemJumpCfg` 把「家园币」跳转到「家园工坊」，可佐证它属于家园玩法货币

实测（白玉京授长生 / role:2346a577…，2026-12-10 01:5x）：`homeCoin = 44`，
同一时刻 `AllResource.res=3 = 1,859,143`（全局金币），两者毫无关系。

### 28.3 实现
- `pullWallet(client, { withHomeCoin })`：体力/钻石仍走 `AllResource`；
  只有 `withHomeCoin` 为真时才多请求一次 `AllItemRequest` 并取「家园币」，
  避免买体力、商店结算等路径无谓拉整个背包。
- `stateOf()` 传 `withHomeCoin: true`，失败兜底 `homeCoin: null`（页面显示「—」）。
- 页面统计条：`剩余体力 / 家园币 / 钻石`；订单收益与性价比文案统一改成「家园币」。
- `CURRENCY` 增加 `HOME_COIN` 与 `家园币` 两个键（商店价格目前实际用 RUBY）。

### 28.4 验证
- 接口：`GET /api/homeland` → `wallet = {stamina:172, ruby:63994, homeCoin:44}`。
- 页面统计条渲染为「172 剩余体力 | 44 家园币 | 63994 钻石」，无 JS 报错。
- 家园自测回归全过（订单 5 项、生成器 4 项、宝箱 5 项、manual、warehouse）。
