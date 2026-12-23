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
- `ui-click.json` / `ui-confirm.json` / `warning.json` — 音效的 MIDI 风格音符序列

音频文件为空或缺失时不会报错：音效自动使用程序化合成，音乐在没有提供 mp3 时保持静音。主菜单与任务音乐的 MIDI 占位序列已移除，需要时直接放入真实音乐文件即可。
