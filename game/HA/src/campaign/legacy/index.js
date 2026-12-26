// 旧版本兼容入口（可整体删除）：App.js 只从这里注入 legacy 适配器；删除本目录与 App.js 一处 import/注入后即可对外发行。
export { legacySave } from './v1ToV2.js';