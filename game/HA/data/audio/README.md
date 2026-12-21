# 音频占位目录

以下文件当前为空，替换为真实音频即可被 `src/audio/AudioManager.js` 自动加载：

- `ui-click.wav` — 按钮点击
- `ui-confirm.wav` — 确认 / 部署
- `weapon-fire.wav` — 枪声占位
- `explosion.wav` — 爆炸占位
- `medical.wav` — 医疗占位
- `warning.wav` — 警告占位
- `menu-theme.mp3` — 主菜单音乐
- `mission-ambient.mp3` — 任务环境音乐
- `menu-theme.mid` — 原始 MIDI 占位（当前播放器读取 `menu-theme.json` 序列）
- `menu-theme.json` — 主菜单 MIDI 风格音符序列
- `mission-ambient.json` — 任务环境 MIDI 风格音符序列

音频文件为空或缺失时不会报错：音效自动使用程序化合成，音乐自动回退到对应 JSON 序列。
