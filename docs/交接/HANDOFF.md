# HA 项目交接文件（HANDOFF）

> 这是给"接手 HA 项目的 AI"看的固定入口。每次接到修改任务：先完整读完本文件 → 打开「当前任务」里的需求文件 → 逐条实现。
> 本文件长期保留，每轮只更新「当前任务」区块，不要删除或改名。

## 0. 当前任务

- 需求文件：`docs/交接/问题汇总26122603.md`（与本文件同目录；上一轮见 `问题汇总26122602.md`，已完成）
- 上一轮改动基线：git HEAD `5d6cb33`（未提交的新改动即本轮：界面交互回归 / 胶囊碰撞体 / 0.5m 体素方块与窗口寻路 / 自由投放点与 3 站点撤离 / 草树纯美观层 / 统一破坏管线）
- 本轮状态：**v67 已实现（2026-12-26，本地工作区待提交）**：教程「基础与指挥」子页改为左侧 7 项具体操作纵向列表，点击切换右侧对应详情。`index.html` 升至 `?v=67`。v66 见下：：① `data/` 合并为 `manifest.json` + 5 主题模块；② 加载界面详细进度/字节/速度/时间/重试；③ 物品栏堆叠上限（常规 64、特殊 1）；④ 沙盒与正式存档完全独立且配置期间物资 ∞；⑤ 名称 `-XXXX` 最多 1000 次后重抽 A+B；⑥ 心情抖动 / 低血量字体变暗；⑦ 教程页分类 + 角色台词/血量心情/武器音效/爆炸交互预览。`index.html` 升至 `?v=66`。详情见 `问题汇总26122603.md` 的 v66 段。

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
## v56 更新（统一胶囊物理与投放整片杀伤）
- **投放点整片杀伤**：`data/drop.json` 新增 `killAllInRadius: true`，落点 15m 内所有非玩家生物（敌方/中立）直接致死，半径外只惊动不伤害；方块破坏、草树清场、杀伤结算全部延迟到投放舱触地（`finishDrop → settleDropImpact`），不再确认瞬间提前爆炸。
- **单位休眠（修复开局/ F1 提前看到角色）**：未选投放点前玩家单位带 `unit.dormant = true`，渲染、F1 视野锥/巡路路线/胶囊圆环、小地图、寻路都跳过；投放舱落地后 `finishDrop` 统一解除休眠。
- **统一胶囊物理（`MovementSystem.js`）**：所有单位使用同一套运动学——脚底位置 + 速度 + 重力 18m/s² + 站立/下蹲胶囊（0.45m 直径，站高 1.8m、蹲高 0.9m）；跳跃高度 1.2m（蹲跳约 0.6m），无摔落伤害；自动上 0.5m 台阶；头顶撞方块停止上升；支撑方块被炸毁或走出高台会自然下落；地形 ≤80° 可缓慢攀爬；空中/落地均可水平移动并受方块净空（≥0.99m 蹲行）限制。
- **单位软碰撞**：胶囊之间每帧水平轻推分离（不硬阻挡、不阻止穿过窄门，高差 >1.2m 不互推）。
- **游泳**：深水（水深 > 身高 1.8m）脚底浮在水面下约 1.05m（比之前更高，肩/头露出水面），速度 ×0.5；浅水 ×0.85；不再阻挡深水寻路与移动。
- **草树可见性**：32m 大区块；第三人称/3D 观察视角树 300m、草 165m（低画质 200/100）；战术俯视 zoom≤220 显示树、≤115 显示草；重建时清理旧网格并释放几何体/材质，`syncPods` 同步释放移除的舱体。
- **F1 调试模式**：除视野锥、巡路路线外，新增每个存活单位的胶囊底面圆环（玩家青色/敌方红色）。
- `index.html` 资源版本 `?v=56`。
## v57 更新（BlockStore 重构 + 建筑网格对齐去重叠 + 草树全图实例化）
- **BlockStore.js 重构（块 ID 与布局不变，存档兼容）**：
  - 统一 0.5m 体素整数格 API：`ixAt/izAt/spanCells/cellCenter`；内部批量写入 `_put` 默认 **跳过已存在方块**，不再覆盖已有血量/材质/归属（`overwrite:true` 才覆盖）。
  - 新增 `addColumnCells(ix, iz, iy0, iy1, feature, opts)`、`ensureFoundation(ix, iz, baseIy, ...)`、`addBoxCells(ix0, iz0, ix1, iz1, baseIy, hCells, ...)`；`addBox` 改走整数格跨度，`addRing` 改为单次按列写入（不再逐格 addBox 互相覆盖），`addPrefab` 按 `round` 对齐到格网。
- **据点建筑重做（MapGenerator.js）**：每据点统一底面层 `baseIy = floor(targetH/0.5)`；房屋/塔楼/货柜/沙袋/废墟全部按 0.5m 整数格尺寸生成，放置前做 2 格间距的不重叠检测；房屋外墙 1 格厚、带 2 格宽×4 格高门洞+过梁、整片 1 格厚屋顶封闭，室内净高 ≥3.5m；同据点建筑互不对齐错位/重叠。
- **草树可见性重构（WorldView.js）**：废弃 32m 分块多网格，改为全图 **1 个树 InstancedMesh + 1 个草 InstancedMesh**；direct 第三人称 / 3d 观察视角恒可见；RTS 仅按 `rts.zoom` 控制整批显隐（树 zoom≤260、草≤130）。树几何体烘焙顶点色（棕干绿冠），草保留逐实例色。
- `index.html` 资源版本 `?v=57`。

## v58 更新（性能简化 P0/P1：激活分级 + 强制命令优先级 + 命中/风沙修复）
- **敌人激活分级（新增 `src/sim/systems/ActivationSystem.js`）**：距玩家 ≤140m 为 active（全速）；140~340m 为 warm（感知/决策 5Hz）；>340m 或玩家未落地为 cold（完全冻结，不感知/不决策/不移动/不开火/不参与软碰撞）。枪声/爆炸/受击会唤醒 8~12 秒。玩家单位恒为 active。
- **感知优化（PerceptionSystem）**：空间网格（64m 格）只遍历视野半径内候选；玩家每 tick，活跃敌人 20Hz 错峰，温区敌人 5Hz 错峰；休眠跳过；休眠玩家单位不参与感知。行为规则（视野锥/距离/遮挡/数据链）保持不变。
- **指挥/移动/战斗跳过休眠**：`CommandSystem`/`MovementSystem`/`CombatSystem`/`SquadAI` 对 cold 敌人直接跳过；`SquadAI` 目标分配跳过 cold。
- **强制/移动命令优先级（MemberAI/SquadCommand）**：玩家明确移动命令（force/retreat/extract，或无弹药时 move/march/attackMove）优先于医疗、士气、压制；显式移动令期间不被士气崩溃/压制反射覆盖；`issueMove` 为每名成员记录编队落点 `orderPos`，寻路失败逐级兜底（放宽节点→就近落点→直线），不再因个别成员寻路失败直接取消整队命令；新命令重置 `nextRepathAt`，`urgent` 强制寻路绕过节流；窗口路径续算沿用 `travelCost`。
- **命中修复与简化（CombatSystem）**：
  - 修复沙暴命中 bug：原代码读取 `accuracy.sandstormAccuracyPenalty`（不存在）；现在改读 `sim.environment.sandstormAccuracyPenalty`，并加 `Number.isFinite` 兜底，终结沙暴图命中 NaN → 几百发全描边。
  - 命中公式整理为 4 个乘区：基础命中 × 距离/掩体/瞄准 × 状态合并 × 环境；玩家克隆体基础命中保底 0.88、移动/冲刺惩罚减轻、最终命中下限 0.3；敌人沿用 base 0.62 与上下限。
- **风沙视觉同源（WorldView）**：沙尘粒子改为相机/观察点附近 160m 立方体循环（原铺满整张地图导致看不见）；沙暴强度同时驱动雾浓度/雾距离收紧/背景偏黄，晴天恢复原样。
- `index.html` 资源版本 `?v=58`，import map 增加 `ActivationSystem.js`。

## v59 更新（性能与手感：寻路/视野预计算 + 激活补充 + 世界查询缓存）
- P2 寻路/视野：PathService tile 预采样坡度与地形代价值缓存并供 A* 复用；MovementSystem 的 noteVision 按小队 0.7s 节流（22m）；≤70m 只做直线检测，长距走视野窗口 A*；窗口续算沿用 travelCost。
- 激活补充：wakeEntity 支持 warm 分级，枪声/爆炸只唤醒 warm（受击/伤害仍 active）；SquadAI 敌方溃退跳过 cold；F1 调试中休眠敌人路径线与胶囊圆环灰显。
- 性能：World 每 tick 查询缓存（queryTeam/querySquad/squadMembers/squadCaptain/squadReceiver/squadCommander），tick 开始与 spawn/remove 时清空；emitGunshot 每监听者 0.3s 节流；沙尘粒子改整体平移回绕不再逐点改顶点；BlockStore 单列列快路径。
- index.html 资源版本 ?v=59。
## v60 更新（本轮续航微优化）
- World 同 tick 查询缓存 + 数据链增量知识游标（updateKnowledge 只处理新追加观察）与阵营-目标目击索引（recentTargets / recentTargetObservation O(1)），避免每 tick 扫描数千条 dataLine。
- 枪声观察每监听者 0.3s 节流；小队威胁评估只在目标分配(1Hz)或炮火评估(4Hz)时计算。
- 沙尘粒子整体平移回绕；F1 调试视图（视野锥/路径线/胶囊环）限频 10Hz 重建，降低 GC 抖动。
- index.html 资源版本 ?v=60。
## v61 修复（玩家单位总往初始默认出生点跑）
- 根因：`DropSystem.placeSquad` 投放落地时只写了拼错的 `ai.heldPos`，没有更新 `ai.holdPos`，玩家单位的驻守点仍是 `MissionBuilder` 在地图默认插入点设置的旧值；空闲时 `guardPosition` 会把单位拉回旧 `holdPos`，失去链路/停止移动/下达移动令后被取消或攻击令落空时也会回落到这个旧点。
- 修复：投放落地同步 `holdPos/home` 并清空旧命令/旧掩体/旧巡逻与目标；移动/急行军/强制令/攻击移动落点写入 `ai.holdPos`，到达后固定在该落点；停止、拆分/合并、失去通讯链路时就地驻守（holdPos 取当前坐标）；`guardPosition` 按命令落点/掩体点/驻守点判断，过远旧掩体点直接丢弃。
- index.html 资源版本 ?v=61。
## v62 修复（通讯延迟期间小队先跑去物资点又瞬间拉回）
- 根因：`SquadCommand.applySquadOrder` 在通讯延迟期间只把命令写入 `world.squadOrders`（带 `arriveAt`），成员 `ai.order` 仍为空；`MemberAI` 把未到达命令视为无命令，进入空闲分支执行 `tryAutoLoot`，每个成员按各自最近物资点规划路径（F1 路径线出现 3 人/3 人分头去不同物资点）；延迟结束命令到达后统一改为目标点，看起来像“卡一下后瞬间恢复正常”。
- 修复：`MemberAI` 以小队最新命令为准识别 `pendingOrder`，命令在途期间成员原地待命（停止空闲移动），禁止自动拾取/归队/回驻点；命令到达后按正常逻辑执行。
- index.html 资源版本 ?v=62。
## v68 更新（初始加载流程重构：自包含首屏 + 全动态模块）
- `index.html` 改为自包含启动壳（内联 CSS/JS/DOM + 压缩 importmap `?v=68`，无外链样式/静态模块/Tally 首屏请求）；新加载界面含环形/条形进度、阶段/提示、字节/速度/用时/ETA、日志终端、错误重试。
- `App.js` 去除静态 import，改为分阶段动态导入：boot 仅加载数据 + 轻量核心/UI；主菜单不加载 THREE/WorldView/Hud/GameSession；首次进入任务 `_ensureMissionModules` 动态加载重型模块并复用加载壳显示进入战场遮罩。
- `startMission` async 化，`UI.startFromDeployment` async/await 化并处理失败回滚与防重复点击；`index.html` 版本 `?v=68`。
## v69 修复（启动后 CSS 丢失）
- 内联启动壳在首帧后与 `App.js` 并行动态加载 `css/main.css`、`css/ui.css`、`css/hud.css`（`?v=69`），待样式就绪后再执行 `App.boot()` 创建主菜单；首屏仍零外部请求。`index.html` 版本升至 `?v=69`。
## v70 修复（加载界面“已接收数据”不准确）
- 总计改为 manifest + 各模块 content-length 累计和（仅全部已知且未压缩时显示）；已接收按实际响应字节累加，去掉文本重编码补差与错误的取最大值总计；指标改名「已接收数据」。`index.html` 升至 `?v=70`。
## v71 更新（加载完成「开始」门控与音频解锁）
- 加载完成后停留在启动壳并显示底部「开始」按钮；点击时同步调用 `AudioManager.unlockFromGesture()` 解锁音频上下文、重试被拦截的音乐并播放确认音效，然后淡出进入主菜单。`index.html` 升至 `?v=71`。
## v72 更新（开始按钮常驻灰态 + 主菜单动态视觉）
- 加载页「开始」按钮从首屏常驻：加载中灰色禁用、完成后点亮，只显示「开始」，无圆角无副标题。
- 主菜单加入动态网格/光晕/雷达/扫描光带/粒子背景、流光标题、面板与按钮入场及悬停动效。`index.html` 升至 `?v=72`。
## v73 更新（关于页人员列表）
- 关于页人员由独立卡片改为「头衔：名称列表」分组紧凑行，同头衔合并去重，特别感谢改为单行列表；去掉左侧重复名单。`index.html` 升至 `?v=73`。
## v74 更新（about.json 独立）
- 关于页数据从 `campaign.json` 拆到 `data/about.json`（`credits:[{role,names,desc?}]` 直接对应「头衔：名称列表」）；`manifest.json` 增加 about 模块，`campaign.json` 仅保留 economy/missions；UI 兼容旧 authors/contributors。`index.html` 升至 `?v=74`。
## v75 修复（about.json root 加载）
- `manifest.json` 的 about 模块增加 `"root": true`，`App.loadData` 对 root 模块直接将整份 JSON 挂到 `data.about`，修复“缺少字段 about”。`index.html` 升至 `?v=75`。
## v76 更新（作者条目同步）
- 同步 `data/about.json` 精简后的作者分组到两份 README（主策划 / 程序 / 测试反馈）。`index.html` 升至 `?v=76`。
## v77 修复（关于页 [object Object]）
- 旧版 `a.credits` 兜底文案只接受字符串；`credits` 数组分组不再被当作文本渲染。`index.html` 升至 `?v=77`。
## v78 更新（特别感谢自动换行）
- 关于页「特别感谢」行改为在剩余宽度内自动折行，避免长名单溢出。`index.html` 升至 `?v=78`。
## v79 更新（特别感谢逐条换行）
- 关于页 `specialThanks` 改为每条文案独占一行、自动换行，不再使用顿号等分隔符。`index.html` 升至 `?v=79`。
## v80 更新（清理界面中的过时描述与提示）
- 清理主菜单按钮副文案、行动选择提示、兵营「编制说明」、沙盒/部署说明、设置页说明与「操作提示」、关于页 `extra` 操作说明；加载页去除内部实现元信息。教程页保留。`index.html` 升至 `?v=80`。
## v81 更新（可选登录 + Supabase 云存档）
- 新增 `src/cloud/CloudService.js`（Supabase CDN 按需加载）与 `supabase/ha_cloud_saves.sql`；主菜单/设置新增「登录 / 云存档」，邮箱+密码可选登录，单账号单槽位云存档 100 KB 限额，手动上传/恢复（恢复需确认，任务中禁用）。`index.html` 升至 `?v=81`。
## v82 修复（keyup 异常 + 登录错误提示）
- `App.releaseKey` 对无 `key` 的 keyup 事件安全返回；Supabase 登录错误按 `error_code` 细分（邮箱未验证、凭据错误、密码过短、限流等）。`index.html` 升至 `?v=82`。
## v83 更新（云存档界面重构 + 多槽位 + 压缩 + 头像 + 缓存）
- `CloudService.js` 重写为多槽位 CRUD + 本地缓存 + 头像资料；新增 `SaveCodec.js` 实现 JSON/列式紧凑结构/deflate/组合编码自动对比并选最小存储；`ha_cloud_saves.sql` 迁移为 `(user_id, slot_id)` 多槽位并新增用户级 100 KB 配额触发器与 `ha_cloud_profiles.avatar_url`。
- 主菜单登录入口改为左上角固定账号组件；登录/注册页与云存档面板重做视觉与交互（槽位恢复/覆盖/改名/删除、压缩检测结果、头像预览与保存）；有缓存时打开面板不联网，仅「刷新数据」强制同步。
- 需在 Supabase SQL Editor 重新执行 `supabase/ha_cloud_saves.sql`（幂等，会保留并迁移旧单槽存档）。`index.html` 升至 `?v=83`。
## v84 更新（头像托管帮助窗 + 防误触）
- 「头像链接」旁新增带圈问号按钮（悬浮提示：点击此处查看如何使用第三方托管图像），点击后在其上层打开帮助模态窗，详细介绍第三方图床与图片直链并以 Snipboard.io 为例；帮助窗可点击空白处/Esc/关闭按钮退出。
- 云存档与登录/注册主面板移除遮罩空白处点击关闭，只保留「关闭」按钮退出。`index.html` 升至 `?v=84`。