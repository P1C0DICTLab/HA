# HA · 伊利卡拉 — 游戏说明与开发文档

> RTS × 搜打撤 战术仿真

本目录是 HA / 伊利卡拉的游戏本体。仓库根目录的 README 只保留项目概览；玩法、操作、代码架构、数据表与设计资料集中在本文件。

游戏使用原生 ES Module 与 Three.js 编写，没有构建步骤，也没有运行时 npm 依赖。单位、武器、弹药、医疗、经济、地图与任务参数全部存放在 `data/*.json` 中，可以直接修改和扩展。

## 快速开始

### 本地运行

游戏通过 `fetch` 加载数据并使用 ES Module，因此需要从 HTTP 服务访问，不能直接双击 `index.html` 以 `file://` 打开。

```bash
cd game/HA
python3 -m http.server 12000
```

然后访问 <http://localhost:12000/>。

也可以使用项目自带的 npm 脚本（同样调用 Python 静态服务器）：

```bash
cd game/HA
npm run serve
```

环境要求：

- 支持 ES Module、Import Maps、WebGL 与 Web Audio 的现代浏览器（较新版本的 Chrome、Edge、Firefox 或 Safari）。
- 游戏本身不需要 Node.js，本地运行只需要一个静态文件服务器；`python3 -m http.server` 即可。
- 使用 npm 脚本或运行测试需要 Node.js，且不需要 `npm install`。

### 运行测试

```bash
cd game/HA
npm test
# 等价于：node tests/run.mjs
```

测试使用 Node.js 内置的 `node:assert`，会检查数据表引用、武器与弹药、单位防护、爆炸伤害、感知、AI 指令、键位、存档 ZIP 与任务目标等核心规则。调整 `data/` 下的数据或音频清单后，请同步更新 `tests/run.mjs` 中的断言。

## 操作说明

| 操作 | 按键 / 鼠标 |
| --- | --- |
| 选择单位 | 左键点选；按住左键拖拽框选；`Shift` + 左键追加 |
| 执行指令 / 攻击 | 右键 |
| 切换右键指令 | `M` 移动 · `N` 急行军 · `B` 强制令 |
| 全选小队 | `Q` |
| 接管 / 退出单位 | `C` |
| 拆分 / 合并小队 | `;` / `'`（可在设置中修改） |
| 停止当前指令 | `Delete` |
| 循环选择单位 | `Tab` |
| 装填（接管时） | `R` |
| 投掷（接管时） | `G` |
| 观察鼠标方向 | `X` |
| 切换 2.5D / 3D 视角 | `V` |
| 视野锥显示 | `F1`（固定） |
| 暂停 / 继续 | `P` |
| 调整时间流速 | `,` / `.` / `/` |
| 平移镜头 | `W` `A` `S` `D` 或按住鼠标中键拖拽 |
| 缩放镜头 | 鼠标滚轮；`Shift` 拉近 / `Space` 拉远 |
| 旋转镜头 | `[` / `]` |

所有键盘动作与鼠标操作都集中登记在 `src/app/Keybinds.js`，并在「设置 → 按键绑定」中分组展示。除开发者 / 系统键（`` ` ``、`F1`、`F3`、`F4`、`Esc`）为固定键外，其余按键都可以重新绑定；镜头键与接管键允许共用 `W` `A` `S` `D` `Space` `Shift`，但会遮蔽接管输入或同时生效的动作不能共用按键。任务中可按 `P` 暂停后进入「按键设置」修改键位。

接管单位后：`WASD` 移动，鼠标瞄准，左键射击，右键进入瞄准，`Space` 跳跃，`Shift` 切换姿态，`R` 装填，`G` 投掷。装填、医疗、寻找掩体、手雷、躲避炮火与目标分配等行为主要由 AI 自主完成。

## 仓库与配装

保留三个入口：行动选择页顶栏、部署页「套装与仓库」面板，以及兵营每行的「装备」按钮（会预选该克隆体）。左侧是无限容量的共享仓库，支持分类筛选与搜索；右侧选择克隆体，管理主武器、副武器、护甲三个装备槽以及弹药 / 物品背包。

- 仓库格、背包格与装备槽都显示独立占位图标（背景色与编码由分类 + 名称稳定生成），名称在下、数量角标在右下；装备槽不显示数量。
- 左键拿起整叠，再左键点击目标格放下；放到同类堆叠自动合并，放到空位则放下。
- 右键拿起堆叠的一半（至少 1 个）；手上有物品时右键目标格只放 1 个，可连续点放。
- `Shift` + 左键整叠快速转移：仓库 → 当前克隆体背包（弹药 / 物品）、背包 → 仓库、装备槽 → 仓库；仓库中的武器 / 护甲会直接装备到对应槽位。
- 也可以直接用鼠标拖拽，效果等同「左键拿起 → 左键放下（整叠）」。
- 手上有物品时按 `Esc`、点空白处或点「返回」，物品回到原处。
- 拿起只改变界面状态，放下时才调用统一仓库接口一次性结算；数量非法、库存不足、超重、武器类型不匹配或槽位不兼容会拒绝并提示，装备被换下时自动回仓。
- 沙盒模式使用独立临时战役与充足库存，所有配装操作不会写入正式存档。

## 目录结构

```text
game/HA/
├── index.html              # 游戏入口与模块映射
├── package.json            # 静态服务与测试脚本
├── src/
│   ├── app/                # 启动、主循环、键位
│   ├── audio/              # Web Audio、WAV/MP3 与 MIDI 风格序列
│   ├── campaign/           # 战役、任务构建、存档与 ZIP 导入导出
│   ├── core/               # 实体、世界、事件总线、随机数、数学工具
│   ├── map/                # 高度场、区块/偏移存储、地图生成、寻路
│   ├── render/             # Three.js 渲染、RTS/轨道相机、调试叠加层
│   ├── sim/                # 战斗、投射物、移动、感知、医疗、任务与 AI
│   ├── ui/                 # 主菜单、HUD、小地图
│   └── debug/              # 调试面板
├── data/                   # JSON 数据表与音频清单
├── assets/                 # 字体等静态资源
├── css/                    # 界面样式
├── lib/                    # 本地 Three.js
└── tests/run.mjs           # 数据与规则测试
```

## 技术架构

- **运行方式**：浏览器原生 ES Module + Import Map；`src/main.js` 启动 `App`，加载数据后进入主菜单。
- **模拟循环**：`GameLoop` 驱动固定步长模拟（`data/sim.json` 中为 40 Hz），渲染与模拟分离。
- **实体与系统**：`core/World.js` 管理实体与组件；`sim/systems/` 中的战斗、投射物、移动、感知、医疗、爆炸、任务等系统按帧更新。
- **AI 分层**：`sim/ai/SquadAI.js` 负责小队级决策，`sim/ai/MemberAI.js` 负责成员级行动；`sim/command/` 处理命令、排级命令与目标分配。
- **渲染**：`render/WorldView.js` 组织 2.5D RTS 与 3D 轨道两种视角，`render/Renderer3D.js` 与 `render/RtsRenderer.js` 分别负责场景绘制。
- **战役存档**：`campaign/Campaign.js` 使用 `localStorage` 保存进度，并提供统一仓库 / 装备转移 API 与旧档迁移；`campaign/SaveZip.js` 支持存档 ZIP 的导出与导入，并对文件数量、大小和 ZIP 结构做边界校验。
- **界面**：`ui/InventoryUI.js` 负责仓库与配装页面，`ui/Hud.js` 提供基础指令栏（暂停、视角、接管、停止）与小地图等战斗信息。
- **音频**：`audio/AudioManager.js` 优先播放 WAV/MP3；文件缺失或为空时回退到程序化音效与 `data/audio/*.json` 中的 MIDI 风格音符序列。战斗、爆炸、医疗与警告事件通过 `SfxRouter` 节流后接入音效。

## 数据驱动与扩展

游戏内容主要集中在 `data/`：

| 文件 | 内容 |
| --- | --- |
| `sim.json` | 模拟频率、视野、听觉、命中、伤害、移动、撤离与环境参数 |
| `units.json` | 单位类型、部位生命、防护、负重与默认装备 |
| `weapons.json` / `ammo.json` / `explosives.json` | 武器、弹药与爆炸物 |
| `medical.json` | 失血、血压、伤口与治疗参数 |
| `ai.json` | 压制、掩体、士气、射程、炮击与经验参数 |
| `mapgen.json` | 区块、水域、据点、道路、农田、沼泽、桥梁与废墟生成参数 |
| `missions.json` | 任务模板、目标、敌人配置与地图种子 |
| `economy.json` / `kits.json` | 经济、升级、战利品、空投与套装模板 |
| `factions.json` / `barks.json` | 阵营关系与单位台词 |
| `audio/` | 音频清单、占位音频与音乐序列 |

常见扩展方式：

- 在 `units.json` 中新增单位，并在 `weapons.json`、`ammo.json` 与 `kits.json` 中补齐引用。
- 在 `missions.json` 中新增任务，使用 `recon`、`control`、`eliminate`、`loot` 或 `survive` 目标类型。
- 替换 `data/audio/` 中的空音频文件即可启用真实音效，说明见 `data/audio/README.md`。
- 修改后运行 `npm test`，确认数据引用与规则断言仍然成立。

## 内容概览

### 任务模板

| 模板 | 名称 | 目标类型 |
| --- | --- | --- |
| `tutorial` | 锈蚀的降落点 | `recon`、`loot` |
| `ruins` | 无声的街区 | `recon`、`eliminate`、`loot` |
| `sandstorm` | 沙暴中的信标 | `control`、`loot` |
| `vacuum` | 没有空气的前哨 | `recon`、`eliminate`、`loot` |
| `rebel` | 叛军据点 | `eliminate`、`control`、`loot` |
| `iceRelay` | 冰封中继站 | `recon`、`loot`、`eliminate` |
| `procedural` | 程序化合同 | 按难度生成 |

### 阵营与单位

- 玩家阵营：伊利卡拉，机械帝国培育的克隆体部队。
- 敌对阵营：废铁群、失控集群、分裂者、雇佣兵、叛军。
- 玩家单位：IRI-1 至 IRI-8，分别承担基础步兵、医疗、指挥、无线电、飞行、重装与激光火力等角色。
- 敌方单位包含废料机器人、失控机体、分裂机体、混合体、雇佣兵、叛军与高价值目标。

## 设定与设计文档

仓库根目录的 `Human/` 收录了游戏的世界观与系统设计草案：

- `星系结构.md`、`全星系综合定位系统.md`：JHC 星系与定位网络。
- `部分兵种设计.md`、`武器参数.md`：伊利卡拉克隆人、部位生命、防护与武器表。
- `IRI3指挥决策.md`：数据链、视野、掩体与目标分配的设计思路。
- `医疗系统设计.md`：血容、血压、失血与治疗规则。
- `地图部分.md`：坐标、区块、高度场与地形生成流程。
- `部分编年史.txt`、`对话记录1.txt`、`部分设计理论依据.txt`：背景与设计记录。

这些文档属于设计资料，不一定与当前实现逐项一致；实际行为以 `data/` 与 `src/` 为准。

## 作者与制作

- 设定：伊利卡拉
- 程序：Sig、OpenHands

版本与制作信息同时记录在 `data/about.json`。

## 许可证

`game/HA/` 目录下的 HA / 伊利卡拉游戏是自由软件：你可以依据自由软件基金会发布的 **GNU 通用公共许可证第 3 版（GNU General Public License version 3，GPL-3.0，SPDX: `GPL-3.0-only`）** 的条款，自由使用、研究、修改和再分发本游戏。

分发本游戏或其修改版本时，必须遵守 GPL-3.0 的条款，包括向接收者提供完整源代码，并保留相同的许可证声明。GPL-3.0 完整协议文本见：

<https://www.gnu.org/licenses/gpl-3.0.html>

本游戏按“现状”提供，不提供任何明示或默示的担保，包括但不限于适销性与特定用途适用性的担保。详见 GPL-3.0 第 15、16 条。

以下第三方组件不受 GPL-3.0 约束，仍遵循其自身许可证：

- `lib/three.module.js`：Three.js，MIT License，版权归 Three.js Authors。
- `assets/fonts/NotoSansSC-*.woff2`：Noto Sans SC，SIL Open Font License 1.1。
- 页面中通过外部服务加载的脚本（如 Tally 反馈组件）受对应服务条款约束。

仓库内文本作品采用 CC BY-NC-SA 4.0（非 AIGC）或 CC0 1.0（AIGC），具体见根目录 [`LICENSE`](../../LICENSE)。

## 参与贡献

欢迎提交 Issue 或 Pull Request。修改游戏逻辑或数据时，请尽量保持 `data/`、`src/` 与 `tests/run.mjs` 同步，并在提交前运行测试。请勿提交存档、构建产物、编辑器配置或包含个人信息的文件。
