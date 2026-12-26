# HA 项目交接文件（HANDOFF）

> 这是给"接手 HA 项目的 AI"看的固定入口。每次接到修改任务：先完整读完本文件 → 打开「当前任务」里的需求文件 → 逐条实现。
> 本文件长期保留，每轮只更新「当前任务」区块，不要删除或改名。

## 0. 当前任务

- 需求文件：`docs/交接/问题汇总26122603.md`（与本文件同目录；上一轮见 `问题汇总26122602.md`，已完成）
- 上一轮改动基线：git HEAD `5d6cb33`（未提交的新改动即本轮：界面交互回归 / 胶囊碰撞体 / 0.5m 体素方块与窗口寻路 / 自由投放点与 3 站点撤离 / 草树纯美观层 / 统一破坏管线）
- 本轮状态：**已追加 26122604 修正（2026-12-26，本地工作区未提交 git）**：① 接管改为第三人称越肩视角；② 修复进入任务不弹投放选点（GameSession 缺少 `awaitingDrop` 等 getter，App 读到 undefined）；③ 投放确认/呼叫返回舱改为长按 `Y` 1 秒（进度条，松开取消，不自动呼叫）；④ 修复草树不显示（装饰可见性误用 directCamera + mergeGeometries 未应用位置矩阵）；⑤ 坡度 ≤ 80°（tan≈5.6）可缓慢爬出坑，不再被陡坡卡死（移动/寻路/MapService 阈值统一）；⑥ `F1` 改名「调试模式」并实际绘制全体单位实时预定路线（玩家青色/敌方红色，depthTest 关闭）。`index.html` 已升至 `?v=52`。详情见 `问题汇总26122603.md` 与本节。

## 1. 项目地图

- 游戏本体：`game/HA/`（纯前端，无构建步骤；入口 `game/HA/index.html` → `src/main.js`）
  - `src/app/`：`App.js`（输入、指令、任务流程）、`Keybinds.js`（按键定义与改键规则）
  - `src/ui/`：`UI.js`（主菜单 / 战役 / 部署 / 兵营 / 商店 / 结算 / 设置 / 投放选点 `showDropSelect`）、`Hud.js`（战斗 HUD）、`InventoryUI.js`（仓库与配装 MC 式手持）、`ItemIcons.js`、`Minimap.js`
  - `src/map/`：`MapGenerator.js`、`MapService.js`、`BlockStore.js`（0.5m 体素方块）、`PathService.js`（按需 tile + 视野窗口 A*）、`OffsetStore.js`、`HeightField.js`
  - `src/sim/systems/DropSystem.js`：投放落点合法化与落地冲击（投放舱/返回舱参数在 `data/drop.json`）
  - `src/campaign/`：`Campaign.js`（战役存档、仓库、经济、套装）、`GameSession.js`、`MissionBuilder.js`、`SaveZip.js`
  - `src/sim/`：模拟、AI（`ai/MemberAI.js`、`ai/SquadAI.js`）、指令（`command/`）、系统（`systems/`）
  - `data/`：数值与文本表（`weapons.json`、`economy.json`、`ammo.json`、`kits.json`、`units.json`、`missions.json` 等）
  - `data/images/`：现有图片资源；`assets/`：字体；`css/`：样式
  - `tests/run.mjs`：唯一测试入口（Node 内置断言，无需 npm install）
  - `README.md`：游戏说明（操作、界面、架构、数据表）——改动操作 / 界面 / 数据后必须同步
- 仓库根 `README.md`：项目概览（也会写到玩法特色，涉及操作变化时一并核对）
- 设计原文：`Human/`（只读，不要改）
- 文档与交接：`docs/交接/`（本文件 + 每轮需求文件）
- 备份：`.backup/`（只存压缩包与旧资料，不要往里写新文档）

## 2. 执行流程（硬性）

1. 开工前先读：本文件 → 当前需求文件 → `game/HA/README.md` → 要改的源码。
2. **只做需求文件列出的改动**。不得顺手新增玩法、系统、玩家操作、HUD 按钮、快捷键、菜单入口或重构代码；需求文件没写到的地方宁可按最小改动实现，并在「执行结果」里写明假设。
3. 改完运行测试：在 `game/HA/` 下执行 `node tests/run.mjs`，末尾必须输出 `ALL_TESTS_OK`。测试失败不许收工；需求改变行为的，同步改 `tests/run.mjs` 并补用例。
4. 同步文档：`game/HA/README.md` 里过时的操作说明 / 界面说明 / 入口说明一起改；需求文件点名要清理的残留文字要清干净。
5. 前端资源有改动时，把 `game/HA/index.html` 里所有 `?v=N` 统一改成 `?v=N+1`（当前为 `?v=51`；刷新浏览器缓存；新增 JS 模块要同步加入 importmap 的版本映射，否则测试不通过）。
6. 完成后在**需求文件末尾**追加「## 执行结果（日期）」：改动文件清单、测试结果、任何假设或遗留问题。不要改需求文件正文。
7. 不要提交 git（除非用户在任务里明确要求）；不要动 `Human/`、`.backup/`。

## 3. 玩家操作边界（设计红线）

这个游戏的玩家只做极少数关键决策。除非需求文件明确要求新增，否则玩家侧只允许：

- 左键：点选 / 永久框选；右键：按当前 `M`/`N`/`B` 指令行动（移动 / 急行军 / 强制令）或攻击敌人
- `X`：观察鼠标方向；`C`：接管单个单位；`V`：切换视角；`P`：暂停；`Delete`：停止当前指令
- 镜头键、滚轮、`Q` 全选、`Tab` 循环、数字键选小队、`;`/`'` 拆分合并、`,`/`.`/`/` 调速、`F1` 视野、`F3` 调试等基础键
- 战斗中的装填、医疗、换武器、投掷、找掩体、躲避炮火、目标分配等由 AI 自主完成

**禁止再往 HUD / 键位 / 设置里加"战术指令"或"支援指令"按钮**（坚守、寻找掩体、后撤、前往撤离点、增援空投、返回舱、炮击支援——上一轮已按用户要求全部移除）。

## 4. 文档与文件约定

- 每轮需求放在 `docs/交接/问题汇总YYMMDDNN.md`（沿用 `问题汇总` 格式：`## 存在的问题-bug` / `## 性能优化` / `## 需改进`，可按需加小节）。
- 用户设计原文只在 `Human/`；备份只在 `.backup/`；不要在仓库根目录新建零散 md 文件。
- 一次性分析文档（如 `docs/PROJECT_ANALYSIS_AND_IMPROVEMENT_PLAN.md`）不作为执行依据；一切以「当前任务」指向的需求文件为准。