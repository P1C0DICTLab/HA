# 伊利卡拉（HA）项目分析与改进方案

> 版本基线：`C:\HA\game\HA`，提交 `c447798`（main 与 origin/main 同步）  
> 分析方式：源码审查、现有测试 `tests/run.mjs`、Electron-as-Node 内存模拟与六关脚本化撤离模拟。  
> 范围说明：以下结论来自静态代码与无头模拟，**未进行浏览器画面实测、GPU 性能实测或人工手感评估**。实际改动后需在浏览器中复测。

---

## 1. 项目概览

《伊利卡拉》是一个基于原生 ES Modules 的即时战术 × 搜打撤（extraction）游戏：

- 玩家在行动选择界面确认任务、编组克隆体小队、配置套装与仓库物资，然后空投进入程序化生成的地图。
- 战斗采用 2.5D RTS 视角 / 3D 观察视角 / 第一人称直接接管三种模式。
- 克隆体有分部位生命、血液动力学、失血、疼痛、创口、治疗、士气、压制与通讯链路。
- 玩家完成侦察、清除、控制、回收、坚守等目标后，带人进入撤离点或呼叫返回舱，结算资金、经验、伤员恢复、解锁与合同。
- 战役数据保存在浏览器 `localStorage`（键 `ha_campaign_v1`），可导出/导入 ZIP 存档。

### 1.1 目录结构

```
C:\HA
├─ docs\                          项目文档（本次新增）
└─ game\HA\
   ├─ index.html                  入口、importmap、加载屏、HUD 容器
   ├─ css\                        main.css / ui.css / menu.css / hud.css / debug.css
   ├─ data\                       单位、武器、弹药、医疗、爆炸物、经济、套装、任务、AI、地图等 JSON
   ├─ tests\run.mjs               无头回归测试（Node/Electron-as-Node）
   └─ src\
      ├─ main.js                 引导 App
      ├─ app\                    App.js、GameLoop.js、Keybinds.js
      ├─ audio\                  AudioManager.js（文件音效 / 程序化音效 / MIDI 序列占位）
      ├─ campaign\               Campaign.js、MissionBuilder.js、GameSession.js、SaveZip.js
      ├─ core\                   Entity.js、EventBus.js、World.js、math.js、Rng.js
      ├─ map\                    MapGenerator、MapService、PathService、地形存储
      ├─ render\                 WorldView、Renderer3D、RtsRenderer、相机、小地图依赖
      ├─ sim\                    模拟循环、AI、指挥、战斗、弹道、爆炸、医疗、任务等
      └─ ui\                     UI.js（菜单/部署/商店/设置/结算）、Hud.js、Minimap.js
```

源码共约 52 个 JS 文件、13,350 行；核心复杂度集中在 `App.js`（约 1,870 行）、`UI.js`（约 1,600 行）、`WorldView.js`（约 1,270 行）、`MemberAI.js`（约 820 行）与 `Hud.js`（约 670 行）。

### 1.2 核心数据与流程

- **战役状态**（`Campaign.state`）：资金、克隆体名册、升级、已完成行动、主行动完成表、已解锁任务、合同、统计、旧军械库、**共享仓库**、设置。
- **共享仓库**：`{ weapons:{名称:数量}, armor:{...}, ammo:{...}, items:{...} }`，目前只有摘要列表与部署时自动扣库存/不足补购，没有可视化界面。
- **克隆体装备**：`equipment = { primary, sidearm, armor, ammo:{}, items:{} }`，是部署时生成实体与部署扣除套装的唯一依据。
- **实体库存**：`spawnClone` 根据 `loadout` 生成运行时 `inventory`；交战时消耗弹药、物品，阵亡时丢失，撤离时未消耗部分由结算回收到共享仓库。
- **部署结算**：`UI.startFromDeployment()` 先扣仓库（`reserveDeploymentKits`），再调用 `App.startMission()` 扣空投费并创建 `GameSession`；结算时 `MissionSystem.finishMission()` 产出结果，`App.endMission()` 调 `applyResult` 与 `returnMissionKits`。
- **输入**：`Keybinds.js` 统一登记动作，`App.onKeyDown()` 负责战斗快捷键，`Hud.js` 提供按钮，设置页支持改键与恢复默认。
- **音频**：`AudioManager` 优先加载 `data/audio/` 下的真实文件，缺失/空文件时降级为程序化合成；当前主要只有界面点击与音乐入口接入。

### 1.3 验证基线

- 现有 `tests/run.mjs` 通过并输出 `ALL_TESTS_OK`。
- 六张主线地图均可建立 `GameSession` 并运行；脚本模拟下六关均可完成目标并成功撤离。
- 但代码与模拟同时暴露出一批经济、事务、沙盒隔离、距离判定、增援与界面可用性问题，详见第 2 节。

---

## 2. 已验证的问题与缺陷

### 2.1 仓库、商店与部署经济

1. **旧档迁移会把合法空仓重新灌满**：`Campaign.load()` 在缺少 `warehouse` 或 `weapons`/`ammo` 为空时调用 `seedWarehouse()`。玩家把物资用空后重载，仓库会凭空恢复默认物资。
2. **旧档迁移强制解锁 `iceRelay`**：只要解锁了 `ruins` 或 `sandstorm`，`load()` 就自动加入 `iceRelay`，绕过正常解锁链。
3. **合同数组包含已完成项**：`showMissionSelect()` 与 `applyResult()` 用 `contracts.length < 3/6` 补合同，而 `contracts` 不会移除已完成合同，导致可接合同数量逐渐变少甚至不再生成。
4. **配装/商店直接扣款但不入仓**：`UI.bindLoadout()` 切换主/副武器、护甲、弹药、物品时调用 `buyWeapon/buyArmor/buyAmmo/buyItem`，资金被直接扣掉，物资没有进入共享仓库；随后部署又按套装需求检查仓库，可能再次收费。`buyWeapon` 在目标克隆体上的弹药赠送逻辑也绕开了仓库模型。
5. **商店购买只进克隆体，不进仓库**：商店明确提示“武器/弹药/物品会直接加入目标克隆体”，缺少“买进仓库再自由分配”的统一流程。
6. **来源与成本不统一**：仓库物资、旧军械库（`state.armory`）、克隆体装备散落在三套结构中，同一件物品可能有三种获得路径；价格与库存消耗没有单一事实来源。
7. **医疗/爆炸物物品定义解析分散**：`_priceOf` 对物品价格按医疗 → 爆炸物 → 通用物品 → 战利品顺序猜测，缺少统一物品目录。
8. **负重与容量可被高级配置绕过**：配装编辑器允许任意加减弹药/物品，超重只显示警告，不阻止；容量升级存在但交互约束不足。
9. **保存失败静默**：`Campaign.save()` 吞掉 `localStorage` 异常，容量不足或隐私模式失败时玩家得不到提示。

### 2.2 部署事务与失败回滚

1. **`startMission()` 覆盖错误方法**：约 131 行 `this.fatal = false` 把 `App.fatal(err)` 方法覆盖成布尔值；`GameSession` 构造抛错时执行 `this.fatal(e)` 会产生 `TypeError: this.fatal is not a function`。
2. **扣除与创建非原子**：空投费在创建 `GameSession` 前就扣除并保存；仓库库存在 `startFromDeployment()` 已扣除；`GameSession`/`buildMission` 失败后资金与仓库均被永久扣除。
3. **购买缺失后再部署仍分两段**：`showShortageModal` 扣款补仓 → 回调再次 `startFromDeployment()`；若第二次失败仍不回滚。
4. **空投费、补给费没有统一校验**：`UI.startFromDeployment` 只校验空投费，随后 `showShortageModal` 单独校验补购费用；“现有资金 + 自动补购 + 空投”没有一次性试算与回滚点。
5. **未做事务化快照**：缺少“验证 → 预留 → 创建 → 提交/回滚”的统一入口，易出现部分状态提交。

### 2.3 沙盒隔离

1. **沙盒直接使用正式战役对象**：`GameSession` 固定接收 `this.campaign`，沙盒内购买护甲、升级或任何写操作都会修改正式资金、仓库与进度。模拟中沙盒购买护甲后正式资金从 ₡1000 降到 ₡664。
2. **沙盒战果隔离只做了一半**：`endMission` 对 `sandbox` 跳过 `applyResult`，但部署前与任务中的购买/扣款/增援仍落回正式 `campaign`。
3. **`Campaign` 无法显式禁用持久化**：构造函数使用 `storage || localStorage`，传入 `null` 仍会落回真实 `localStorage`，无法表达“内存临时战役”。
4. **沙盒接口文案与行为不一致**：界面声称“不会扣除空投费用、不会消耗仓库物资、不会写入战役战果”，但物资与购买路径未完全隔离。

### 2.4 距离判定与坐标口径

1. **`dist2` 是欧氏距离而不是平方**：`core/math.js` 中 `dist2 = Math.hypot(...)`。所有把它与平方半径/平方阈值比较的地方都严重失真，例如 `dist2(...) > z.radius`、`dist2(...) <= r * r`、`dist2(...) <= 500 * 500`、`dist2(...) > 900`。
2. **已发现的错误比较点**：
   - `MissionSystem.zoneContains()`：`> z.radius` 与水平距离比较，实际把半径当平方用；需要核对其余半径判定。
   - `MissionSystem.updateEnvironment()`：低温护卫判定 `<= r * r`。
   - `MissionSystem.updateExtraction()`：防空威胁范围 `<= 500 * 500`。
   - `MemberAI.js` 约 613 行及 `SquadCommand.requestArtillery` 的范围/距离比较需要统一复核。
3. **玩家与敌人距离越界仍被算在范围内**：例如防空半径实际被放大为 250km，低温护卫范围被错误放大；目标圈半径也会失真。
4. **任务预览与实际地图偏移**：`MissionBuilder.reachable()` 用固定 `maxNodes: 5000`，预算耗尽返回 `null` 会被当作不可达，导致正式任务随机换撤离点；部署预览却用原始撤离点。实测预览与实际偏差：tutorial 0m、ruins 288m、sandstorm 550m、vacuum 412m、rebel 1203m、iceRelay 515m。
5. **寻路预算与可达性混淆**：`PathService.findPath()` 没有暴露“因节点预算耗尽而失败”与“确实无路”的区别，调用方无法区分。

### 2.5 增援、预备队与全灭/超时

1. **`GameSession` 缺少 `reserve` getter**：HUD 与其他调用使用 `s.reserve`（`GameSession` 实例）时得到 `undefined`，需要通过 getter 访问底层 `session.reserve`。
2. **预备队阻止失败**：地面无存活玩家但 `session.reserve.length > 0` 时，`MissionSystem.checkEnd()` 一直等待增援；超过 3600 秒仍保持 `active`，没有超时兜底。
3. **增援费用直接扣正式资金**：`App.reinforce()` 扣款并保存，但未处理增援需要的套装库存或回滚；也没有在 `reserveDeploymentKits` 中预留预备队装备。
4. **增援路径无法触达/没有收入线索**：现有 `armReinforce`/`armReturnPod`/`requestArtillery` 逻辑存在，但 HUD 几乎没有对应入口，玩家只能依赖少量按键或开发者手段。
5. **全灭/超时判定顺序**：`checkEnd` 中 `elapsed > 3600` 位于存活/全灭判断之后，有预备队或提前 return 时永远到不了超时分支。
6. **`GameSession` 缺乏 `reserve` 与增援相关集合状态**：通过 API 补齐并在 HUD 使用。

### 2.6 输入、键位与存档健壮性

1. **默认键位跨作用域冲突**：`bindConflict(keybindsFor({}), 'reload', 'q')` 返回 `null`，因为 `reload` 属 `direct` 作用域、`selectAll` 属 `command` 作用域；但 `App.onKeyDown()` 在接管模式仍优先处理 `selectAll`（全局 `q`），导致接管时按 `Q` 被全选遮蔽，无法按 `R` 之外的默认冲突键完成装填。
2. **全局/接管作用域优先级不清**：`onKeyDown` 先处理全选、调速，再处理镜头/接管；全局动作与接管动作同键时无显式路由。
3. **恢复默认单项不校验冲突**：设置页 `[data-reset]` 直接 `delete s.keybinds[action]`，不检查结果是否与其他自定义绑定冲突。
4. **导入存档绕过迁移**：`SaveZip.importSaveZip()` 只检查 `payload.state.version`；`UI.js` 导入后直接 `this.campaign.state = payload.state` 并 `save()`，绕过 `Campaign.load()` 的字段补齐、版本补丁、仓库缺省初始化与设置归一化，旧档或缺字段存档会在线崩溃。
5. **导入校验不足**：没有校验根对象类型、字段类型、数组/对象结构、版本范围；ZIP 中 `save.json` 大小、CRC 等未验证；`readZip` 未限制异常长度。
6. **导出/导入缺少原子替换与备份**：直接覆盖当前状态，失败后可能留下半初始化状态；缺少导入前快照与失败回滚。
7. **`Campaign.save()` 吞异常**：无返回值与错误反馈，存档配额失败无提示。
8. **`Keybinds.js` 注释与实现**：注释称“同作用域重复、保留键与固定键占用都会被拒绝”，但跨作用域与全局接管动作实际按键会冲突；需要明确“可配置动作不得与全局动作在同一物理键上产生未定义优先级”，或保证路由让接管键优先。

### 2.7 音频接入（E1）

- `AudioManager` 已具备 `weapon-fire`、`explosion`、`medical`、`warning`、`ui-click`、`ui-confirm` 音效与程序化合成降级，但战斗/爆炸/医疗/警告事件基本没有调用。
- `weapon-fire.wav` 与 `explosion.wav` 为真实非空文件，其余为 0 字节占位，会自动走程序化音效。
- 需要把游戏事件接入音频层，并控制高频事件（枪声）的节流，避免同时触发大量 `fetch/HEAD` 与合成节点造成卡顿。

### 2.8 HUD / 可视化管理

- `Hud.js` 仅有 `move/march/force` 指令模式、停止、视角、接管、暂停等按钮；缺少坚守、掩体、后撤、撤离、增援、返回舱、炮击等常用入口。
- 仓库与装备管理分散在“装备商店 → 克隆体下拉 → 高级配置”的细节折叠内，难以查看全貌，也无法拖拽。
- 没有角色物品栏与仓库之间的可视化双向管理。

---

## 3. 改进方案总览

按用户确认，采用 **方案①（A1～A8、B1、F5、F9）+ B2 + B3 + E1**。

### 3.1 A 类：基础正确性与数据一致性

- **A1 仓库存档语义修复**
  - `Campaign.load()` 仅在旧存档**完全缺少** `warehouse` 字段时调用 `seedWarehouse()` 初始化；合法空仓（字段存在但各表为空）必须保留。
  - 补齐各分类缺失子表（缺失子表可建空对象，不再整体判断库存）。
  - `seedWarehouse()` 只用于新战役与真正缺失仓库字段的旧档迁移。
- **A2 解锁链修复**
  - 移除 `load()` 中强制加入 `iceRelay` 的逻辑；仅由任务结果 `unlock` 正常解锁。
- **A3 合同归档与按未完成数补足**
  - `applyResult()` / `showMissionSelect()` 按未完成合同数量补足到目标数量（如至少 3 个可接、总上限 6 个由生成规则控制）。
  - 已完成的合同可以保留历史记录但不得占用可接名额；生成和展示以未完成合同为准。
- **A4 商店与仓库来源统一**
  - 建立统一物品目录（武器、护甲、弹药、医疗/爆炸物/通用物品）与仓库入仓/出仓方法。
  - 商店购买改为“扣款 → 入共享仓库”，不再悄悄改克隆体装备；配装只能从仓库转移，不再直接扣款（或由统一转移 API 内部处理）。
  - 旧 `state.armory` 在迁移时迁入仓库并标记兼容只读/清空，避免双重来源。
  - `buyWeapon/buyArmor/buyAmmo/buyItem` 保留为兼容包装：若传入目标克隆体，则购买入仓后即时转入该克隆体，事务失败完整回滚；否则直接入仓。
- **A5 统一转移 API（入仓、出仓、装备、卸下、数量转移）**
  - 在 `Campaign` 中提供纯数据、校验式、原子化的接口（成功才写入，失败不改状态）：
    - `warehouseStackList()` / `warehouseLayout()`：把聚合仓库展开为堆叠与按固定列数的槽位/行数据；容量无限，只返回需渲染的行。
    - `transferToClone(cloneId, kind, name, count)`：仓库 → 角色库存（用于背包物品/弹药）。
    - `transferToWarehouse(cloneId, kind, name, count)`：角色库存 → 仓库。
    - `equipFromWarehouse(cloneId, kind, name)` / `unequipToWarehouse(cloneId, kind)`：仓库 ↔ 装备槽，原装备回仓、新装备出仓；跨分类处理主/副武器、护甲。
    - `moveWarehouseStack(kind, name, targetKind, targetName, count)`：仓库内堆叠移动/合并。
    - `applyKit(cloneId, kitId)` 改为基于仓库/装备的明确语义：模板切换只整理角色当前可用的装备，差异部分通过与仓库转移完成并返回不足清单；或在界面中把套装作为快捷方案，不凭空生成物资。
  - 全部数量必须为正整数（除明确上限修正）；库存不足、超重、非法槽位、未知克隆体/物品返回 `{ok:false, reason}`，状态不变。
  - 角色库存与装备变更后同步校验负重/容量、武器类型限制与弹药匹配，并写入 `clone.equipment`。
- **A6 部署事务化**
  - 新增统一部署入口：一次性计算并校验 空投费 + 套装缺口补购费 + 仓库预扣；创建 `GameSession` 成功后才提交资金/仓库/`started` 状态；失败恢复快照并显示实际错误。
  - 修正 `this.fatal = false` 为独立标志（如 `this._inMissionStart = true` 或移除），保持 `fatal(err)` 方法可用。
  - 若玩家选择“购买缺失并继续”，在同一事务内完成“补购 + 扣库存 + 扣空投费 + 创建任务”，任何一步失败整体回滚。
  - 任务创建前不写 `localStorage`；成功后一次保存。
- **A7 沙盒完全隔离**
  - `Campaign` 构造函数改为仅当 `storage === undefined` 时回退 `localStorage`；显式传入 `null` 表示纯内存、不持久化。
  - 沙盒使用独立的临时 `Campaign` 实例（复制/构造沙盒配置：无限资金或充足资金、全部克隆体就绪、自由装备/物资充足、不读写正式存档），`GameSession` 接收该沙盒战役。
  - 沙盒中的购买、配装、增援、扣费等只作用于临时实例；退出后正式 `campaign` 的对象、资金、仓库、进度、设置均不变。
  - 沙盒不能影响正式 localStorage。
- **A8 存档错误处理与导入校验**
  - `Campaign.save()` 返回 `{ok, error}` 或布尔值，提供 `setStorage`/错误通知钩子；界面导出/保存失败可见。
  - 抽出 `normalizeLoadedState(raw)` / `validateState(raw)`：导入先校验结构、版本、类型（数字有限、数组、必需字段、键集合、字符串键、枚举值等），再走与 `load()` 相同的迁移/补齐流程。
  - 导入前保存当前状态快照；导入失败恢复原状态并保留旧存档；成功后刷新 UI/键位。
  - `SaveZip.importSaveZip()` 校验 payload 根对象、`format`（可选兼容旧档）、`version`、`state` 结构；`readZip` 做长度边界与错误格式检查，避免畸形 ZIP 导致越界或死循环。
  - 存档格式继续兼容旧版本 v1 缺失字段导入。

### 3.2 B 类：界面与可用性

- **B1 可视化仓库与配装界面（核心新增）**
  - 新页面“仓库与配装”，从主菜单、行动选择、兵营、部署界面、商店页均可进入。
  - 左侧/主区为**无限仓库**，右侧为角色选择与角色物品栏，支持拖拽与数量转移。
  - 仓库数据仍为聚合结构，UI 层按堆叠渲染为固定列数的格子；容量无限，但只为“已占用的行 + 一个空行”生成 DOM，避免无限 DOM 与显示过少。
  - 支持搜索/分类过滤，但过滤只改变显示内容，不改变转移逻辑；提示来源/用途/重量/价格。
  - 拖拽：
    - 仓库 → 角色弹药/物品格：按堆叠转移（默认全部或数量弹窗/输入框，Shift 拆分等提示）。
    - 角色背包 → 仓库：退回对应分类。
    - 仓库 → 角色装备槽：主武器槽只收武器，副武器槽只收武器（可装备空），护甲槽只收护甲；原装备自动回仓。
    - 角色装备槽 → 仓库：卸下并回仓。
    - 仓库格子 → 另一个格子：同分类合并或移动（不同分类不兼容时拒绝）。
  - 提供点击/按钮式可访问操作作为拖拽兜底（便于触屏与测试）。
  - 数量输入与错误提示：负数、零、小数、超出库存、超重、不可用武器等全部拒绝并提示，状态不变。
  - 沙盒中仓库无限/装备自由提示，且不持久化。
- **B2 战术指令 HUD 入口与键位**
  - 为已有 `holdSelected`、`coverSelected`、`retreatSelected`、`extractSelected` 增加 HUD 按钮、快捷键与可改键位；按钮按当前选中状态禁用或提示。
  - 在 `Hud.js` 的命令栏/战术栏中体现，接入 `refreshModes/refreshKeyLabels`。
- **B3 火力/后勤支援面板**
  - 为 `armReinforce`、`armReturnPod`、`requestArtillery` 增加 HUD 入口、状态显示（预备队人数、冷却、撤离是否激活）与键位。
  - 与 `App.armCommand` 的落点选择状态、提示文案联动。
- **B4 角色物品栏（《我的世界》风格）**
  - 展示每个角色的装备槽（主武器、副武器、护甲）与背包格子（弹药、物品堆叠）。
  - 显示负重/容量条、超重警告、武器弹药适配与“容量不足”原因。
  - 支持在角色切换时实时切换右侧面板；选中部署中的克隆体或兵营中的成员都可管理。

### 3.3 E 类：音频（E1）

- 将现有 `AudioManager` 音效接入游戏事件：
  - 战斗开火：`weaponFire` / `combat` 事件 → `weapon-fire`，做节流（例如每 50–80ms 最多一次，或每帧最多 N 次），只对玩家附近/可见或一定距离内事件发声，避免全场敌我交火刷爆音频。
  - 爆炸：`explosion` 事件 → `explosion`，按规模/距离限制频率。
  - 医疗：治疗开始/完成事件 → `medical`。
  - 警告/通知：`notify` 的 warn/bad、防空/增援/撤离解锁等 → `warning`。
  - 界面确认：已有按钮点击 `ui-click`，可补充关键确认 `ui-confirm`。
- 事件源优先通过 `world.eventBus` 暴露，避免在仿真的深层代码直接依赖 DOM/音频；`App` 或 `Hud` 监听后调用 `audio.playSfx`。
- 保持 `AudioManager` 缺失文件降级与用户手势解锁逻辑；`boot()` 不因音频失败阻塞游戏。

### 3.4 F 类：路径与辅助修复

- **F5 寻路可达性/预算区分**
  - `PathService.findPath()` 支持返回结构化状态（如 `{path, reason}`）或增加 `findPathDetailed()`，区分 `found`、`blocked`、`budget`、`no-budget`；旧调用保持兼容。
  - `MissionBuilder` 的 `reachable()` 不再把预算不足直接判断为不可达；可提高/分段预算，必要时保留原撤离点并提示。让部署预览与正式 `GameSession` 使用同一地图种子、插入/撤离点位和可达性规则，消除预览偏差。
  - 提供可复用函数（如 `prepareMissionPoints`）供预览与正式任务共用。
- **F9 全灭/超时与增援恢复**
  - `GameSession` 增加 `reserve`（及增援相关）getter。
  - `MissionSystem.checkEnd()`：超时判定前置/独立；有预备队时允许等待增援，但超过 3600 秒仍判失败；没有预备队且地面全灭按失败处理；HUD 的“预备 N”读取正确层级。
  - 增援预留/扣库存逻辑与部署事务对齐；增援失败不扣款。

- **B2/B3 的历史能力保留**：`holdSelected/coverSelected/retreatSelected/extractSelected` 与 `armReinforce/armReturnPod/requestArtillery` 已存在于 `App.js`，本次补齐界面入口、按键、反馈、状态与测试覆盖。

---

## 4. 仓库与角色物品栏详细设计

### 4.1 数据模型

保持既有聚合状态兼容：

```js
state.warehouse = {
  weapons: { [name]: count },
  armor:   { [name]: count },
  ammo:    { [name]: count },
  items:   { [name]: count }
}
clone.equipment = {
  primary: string | null,
  sidearm: string | null,
  armor:   string | null,
  ammo:    { [name]: count },
  items:   { [name]: count }
}
```

- 仓库每个 `name` 对应一个堆叠（spread）：`{ id, kind, name, count, unitMass, price, desc }`。
- 仓库无限容量：不设总格数上限；显示为固定列数 `WAREHOUSE_COLS = 9`（可根据 CSS 响应式调整，但数据层固定）。
- 行数计算：`occupiedRows = ceil(stacks.length / cols)`；显示 `occupiedRows + 1` 个空行用于放置/未来物品，保证“填满当前行后再向下显示一行空区域”。
- 过滤/搜索时只对可见堆叠计算行数，仍保留至少一行空格防止“仓库已满”的误解。
- 仓库空时显示 1 行空格 + 提示。

### 4.2 转移规则与校验

- 数量一律取正整数；负数/0/NaN/小数直接拒绝。
- `count > 可用数量` 拒绝；不自动截断（除界面“全部”按钮显式取全部）。
- 角色容量/负重：
  - 转移前计算预期负重：`loadoutMass(clone)`（现有方法）与 `capacity(clone)`。
  - 超重时返回 `{ok:false, reason:'超出负重上限'}`，不写入。界面在拖拽悬停/按钮点击时清楚提示。
  - 空投/任务结算不受影响，但编辑时严格校验。
- 武器槽：
  - 主武器/副武器仅接受 `data.weapons` 中存在且属于可用武器目录的条目；`canUseGuns === false` 的克隆体只能保留其内置武器，不能从仓库装备常规枪械。
  - 主/副武器槽通用武器类型限制：原编辑器副武器槽只显示手枪类，但 `defaultLoadout` 与仓库可能有其他武器；统一规则为“副武器槽可放手枪类，主武器槽可放任意可购买/仓库武器”，若数据里有副武器为其他类别则允许放入以保持兼容？——实现取现有约束：`canUseGuns` 为假仅内置武器；普通克隆体主武器任意 `weaponPrices` 中的武器，副武器限定 `class === 'pistol'`（与现有 `loadoutEditor` 一致）。需要测试。
  - 弹匣类武器的匹配弹药：装备/转移弹药不强制只能给匹配武器（角色可携带任意弹药），但 HUD/物品栏提示推荐弹药。
  - 移动装备：仓库→槽位时，原槽位装备回到仓库（同事务），目标装备从仓库扣 1；卸下反向。
- 分类映射：
  - `weapons`：武器；`armor`：护甲；`ammo`：弹药；`items`：医疗/爆炸物/通用物品/战利品。
  - `itemInfo(kind, name)` 提供 label、price、mass、desc、category，来源为 `data.medical.treatments / explosives / economy.lootItems / economy.items`。
- 武器限制与数据完整性：名称未知或价格/质量缺失时拒绝转移并给提示，不产生 NaN。

### 4.3 界面结构

新页面（`UI.showInventory` 或独立 `src/ui/InventoryUI.js`，两处均可，组件化更利于测试）：

```
┌──────────────────────────────────────────────────────────────────────┐
│ 仓库与配装       资金 ₡xxxx   [兵营] [商店] [返回]                    │
├──────────────────────────────────────────────────────────────────────┤
│ 角色选择： [克隆体卡片/下拉] 负重 12.4/35kg [██████----]               │
├──────────────────────────────────────────────────────────────────────┤
│ 角色装备与背包（我的世界风格）          │ 共享仓库（无限容量）          │
│  装备槽：[主武器] [副武器] [护甲]        │ [分类/搜索]                   │
│  背包：3×N 网格（弹药/物品堆叠）          │ 固定 9 列网格                 │
│  每格显示图标/缩写/数量/名称提示          │ 已占行 + 1 行空格             │
│  点击/右键/按钮：转移数量                   │ 支持拖拽与点击转移             │
├──────────────────────────────────────────────────────────────────────┤
│ 操作提示：拖拽移动 · Shift 拆分？ · 点击选择数量 · 超重会拒绝           │
└──────────────────────────────────────────────────────────────────────┘
```

- 角色面板：
  - 装备槽（3 个）与背包格（弹药 + 物品，固定若干列，实际显示已占格 + 一个空行，其他物品通过仓库拖入）。
  - 每个格子 `data-kind`、`data-name`、`data-source`、`data-count`；可拖拽 `draggable`。
  - 显示名称、数量、简短属性（主武器：弹匣/伤害/射程；护甲：减伤/密封；弹药：质量/推荐武器；物品：用途）。
- 仓库面板：
  - 分类 tab/筛选：全部、武器、护甲、弹药、物品；搜索框可选（不破坏拖拽状态）。
  - 格子内容 = 堆叠；空格是投放目标（仅接收兼容物品或显示不兼容提示）。
  - 每次转移后重渲染，保持筛选条件与选中角色。
- 交互：
  - HTML5 拖拽（`dragstart`/`dragover`/`drop`/`dragend`）设置 `dataTransfer.setData('text/plain', JSON.stringify({source, kind, name, cloneId}))`，兼容鼠标拖拽；同时提供移动端点击方案：点选格子 → 弹出数量面板/快捷按钮（全部 / 一半 / 1 / 输入数量）→ 选择目标槽位或仓库。
  - 为满足无浏览器测试，数据层转移逻辑全部放在 `Campaign` 中并可独立测试；DOM 绑定可以只做事件接线。
  - 错误提示使用 `ui.toast` 并保持原状态（接受失败结果后只重渲染）。
- 入口：
  - 主菜单“继续/新战役”后的行动选择顶栏加“仓库与配装”；
  - 部署界面顶部与右侧“套装与仓库”面板内加按钮；
  - 兵营页顶栏；
  - 装备商店页顶栏；
  - 沙盒进入部署时同样可进入（操作作用于沙盒临时战役）。

### 4.4 沙盒数据策略

- `Campaign` 支持 `new Campaign(data, null)`（不持久化）与 `createSandboxCampaign(data, options)`（静态或实例方法）：
  - 克隆体列表：优先复制正式战役中所有克隆体（包含正在恢复的），全部 `status='ready'`、`recoveryMissions=0`，避免污染正式；如果参数要求可生成默认全套/所有单位类型，保证能自由测试。
  - 资金：`999999` 或足够大；或购买免费（但为复用统一购买/转移逻辑，设无限资金也可以显示为“∞”）；仓库初始给予充足但非无限（比如每种物品 999 或提供 `sandboxInfinite` 规则），并且所有转移/扣库存不报缺货。用户要求“无限资金、自由装备、全就绪克隆体、不持久化”，因此沙盒 `campaign.sandbox = true`，`money` 显示为 ∞/₡∞，`buy*`/补货免费，仓库按需自动补足或直接允许自由装备。
  - 更简单可靠：沙盒 `Campaign` 使用内存 storage：`sandbox: true` 标记；`spend(cost)` 对沙盒不扣资金即视为成功；`sandboxStock(kind, name)` 在仓库不足时补足到需求（或给仓库超大库存并配合自动补货），确保自由装备。
  - 所有写操作只写临时 `state`，不调用真实 localStorage。
- `UI.startSandbox` 改为进入选择后创建/复用沙盒战役并装饰 `this.campaignForSetup`？实现上：`UI` 在 `startSandbox` 时 `this._sandboxCampaign = Campaign.createSandbox(...)`，`showDeployment(mission, sandboxCampaign)` 期间 `UI.campaign` 指向沙盒临时战役，或在部署页用独立的 `this.deployCampaign`；退出沙盒返回主菜单/设置时切回正式 `this.campaign`。必须非常小心不把沙盒写到正式存档。更安全的做法：进入沙盒时保存 `this.mainCampaign = this.campaign`、`this.campaign = sandboxCampaign`，并在所有退出沙盒路径（showMainMenu、bindBack 等）恢复 `this.campaign = this.mainCampaign`。`App.campaign` 仍为正式，`App.startMission` 接收 `deployment.campaign` 或 `sandboxCampaign` 用于 `GameSession`；`endMission` 对沙盒跳过 `applyResult/returnMissionKits`，且 `App` 永远不把沙盒战役写入正式存储。
  - 需确保部署页面显示“沙盒”资金/库存，购买与装备作用在沙盒战役。
  - 正式 `localStorage` 在沙盒前后做快照对比测试。

---

## 5. 推荐实施步骤与风险/工作量

| 步骤 | 内容 | 预估工作量 | 风险点 |
|---|---|---|---|
| 1 | 创建本分析文档 | 已完成 | 无 |
| 2 | `Campaign.js` 数据层：存档迁移、解锁、合同、统一物品目录、原子转移 API、沙盒构造、部署/增援事务与回滚、保存错误 | 大（核心） | 旧档兼容、数量类型、事务快照完整性 |
| 3 | 距离与寻路：`dist2` 使用口径、`MissionSystem`/`SquadCommand`/`MemberAI` 修正、`PathService` 可达性结果、任务预览/正式共用点位 | 中 | 半径语义回归、性能预算 |
| 4 | 输入与存档：键位路由（接管优先/全局）、默认恢复冲突校验、`SaveZip` 校验、`UI` 导入迁移与回滚 | 中 | 键位默认表与测试断言变化 |
| 5 | 新“仓库与配装”界面 + 角色物品栏 + 入口 + 拖拽/点击转移 + 动态无限仓库 DOM | 大 | DOM 拖拽与高频重渲染、移动端兜底、容量限制 |
| 6 | 战术指令与支援 HUD/键位（B2/B3）、`GameSession.reserve`、全灭/超时、增援 | 中 | HUD 绑定与 180ms 重建竞争 |
| 7 | 音效事件接入与节流（E1） | 小～中 | 高频声音节点、无人声/无音频环境降级 |
| 8 | 回归测试与浏览器验证 | 中 | 需覆盖数据层、事务、沙盒隔离、键位、距离边界 |

风险与注意事项：

- **兼容性**：现有存档、现有测试对 `Campaign` 私有行为（如 `returnMissionKits`、`buyAmmo`、`applyKit`）有直接断言，改动需保持或同步更新其语义，不能破坏已有测试意图。
- **原子性**：所有多表修改（资金、仓库、克隆体装备）先校验后写入，或使用快照回滚；避免中途 return 留下半更新。
- **数量健壮性**：JSON 导入或界面输入可能带来字符串/负数/NaN/极大数，所有入口统一规范化并限制合理上限。
- **性能**：仓库动态 DOM 仅渲染有限行，事件委托绑定；拖拽不触发仿真循环。
- **测试环境**：`tests/run.mjs` 通过 `ELECTRON_RUN_AS_NODE=1` 运行；DOM 逻辑不在无头测试内，数据层必须可独立测试。
- **未验证项**：最终仍需在浏览器实际检查界面布局、拖拽体验、GPU 性能、光标/指针锁与音频播放策略。

---

## 6. 测试计划

扩展现有 `tests/run.mjs`，覆盖：

1. **仓库/存档迁移**
   - 合法空仓加载后保持为空，不再被默认物资灌满。
   - 缺少整个 `warehouse` 字段的旧档才补种。
   - 解锁 `ruins`/`sandstorm` 不再凭空加入 `iceRelay`。
2. **合同**
   - 完成合同后未完成合同数量按规则补足，不因已完成项占位而变少。
3. **统一转移 API**
   - 仓库 ↔ 角色弹药/物品转移成功；数量不足、非正数、NaN、超重、未知物品/克隆体均拒绝且状态不变。
   - 仓库 ↔ 装备槽（主/副/护甲）成功、原装备回仓、非法槽位/武器类型/`canUseGuns=false` 拒绝。
   - 仓库内堆叠移动/合并；合计数量守恒。
4. **动态仓库数据**
   - 固定列数下，堆叠数刚好占满整行 → 多返回一行空格；有剩余空间时也是“已占行 + 1 行”；空仓 1 行。
   - 无限容量：超过一屏/数十个堆叠仍可计算行数，不截断堆叠。
5. **部署事务**
   - `GameSession` 创建失败时资金、仓库、`started` 全部恢复，并显示/返回真实错误，不因 `fatal` 被覆盖而抛错。
   - 空投费 + 缺口补购统一结算成功与失败两种路径。
   - 增援库存不足/异常不扣款。
6. **沙盒隔离**
   - 通过 `Campaign(data, null)` 无持久化。
   - 沙盒购买/装备/转移后正式战役资金、仓库、roster、localStorage 完全不变；沙盒状态不落盘。
7. **距离边界**
   - `zoneContains` 在半径内/外、高度范围内的精确边界。
   - 防空威胁 500m 边界、低温护卫 coldGuard 半径边界、炮击 900m 边界（通过可导出函数或纯函数测试，避免重型实体）。
8. **增援/全灭/超时**
   - 有预备队且地面全灭：未超时保持活动；超时 3600s 判失败。
   - `GameSession.reserve` 正确映射底层预备队。
9. **键位与存档**
   - 接管模式按键优先于全局同键动作；冲突检测不放过会遮蔽接管键的绑定。
   - 单项恢复默认时若与现有自定义冲突则拒绝/恢复安全。
   - `SaveZip` 对畸形 ZIP/无效 JSON/类型错误/版本错误拒绝；合法存档导入经过统一迁移（空仓保持、设置补齐）。
   - 导入失败保留原状态。
10. **音频**
    - 事件到音效映射存在；高频枪声触发节流不报错；无 `AudioContext` 环境静默降级。

测试完成后在 `C:\HA\game\HA` 运行现有测试命令，确认 `ALL_TESTS_OK`，并检查 `git diff` 无意外改动。

---

## 7. 验收标准

- 新文档存在且内容完整（本文件）。
- 仓库容量理论无限；界面仅渲染已占行 + 一个空行；仓库可视化页面可从所有主要入口到达。
- 每个角色有《我的世界》风格物品栏/背包（装备槽 + 背包格），支持拖拽与点击数量转移。
- 仓库 ↔ 角色、装备 ↔ 仓库、仓库内堆叠移动均经过统一原子 API，错误输入有提示且不改变状态。
- 商店与仓库来源统一，每次物资只收费一次；部署失败完整回滚并显示真实错误。
- 沙盒完全使用独立临时战役，正式资金、仓库、进度与存档不受影响。
- B2 战术指令与 B3 火力/后勤支援有 HUD 入口、键位与反馈。
- E1 现有音效接入战斗/爆炸/医疗/警告并做节流。
- 距离、增援/全灭/超时、键位冲突、恢复默认与存档校验问题修复。
- 现有测试与新增回归测试全部通过，且文档注明未做浏览器实测的边界。
