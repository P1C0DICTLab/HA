// main.js — 主菜单交互 + 启动游戏 + 加载 about.json
import { App } from './app/App.js';

const canvas = document.getElementById('game-canvas');
const menu = document.getElementById('main-menu');
const app = new App();
let started = false;

// 加载 about.json 并填充
fetch('data/about.json').then(r => r.json()).then(data => {
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text || '';
  };
  set('about-title', data.title);
  set('about-subtitle', data.subtitle);
  set('about-version', data.version ? ('版本 ' + data.version) : '');
  set('about-description', data.description);
  set('about-credits', data.credits);
  set('about-extra', data.extra);
}).catch(err => console.warn('about.json load failed:', err));

document.querySelectorAll('#main-menu button').forEach(btn => {
  btn.addEventListener('click', async () => {
    const action = btn.dataset.action;
    if (action === 'play') {
      if (started) return;
      started = true;
      menu.classList.add('hidden');
      canvas.classList.remove('hidden');
      try {
        await app.init(canvas);
      } catch (err) {
        console.error(err);
        document.body.innerHTML =
          '<pre style="color:#f66;padding:20px">' + err.stack + '</pre>';
      }
    } else if (action === 'settings') {
      document.getElementById('settings-panel').classList.remove('hidden');
    } else if (action === 'about') {
      document.getElementById('about-panel').classList.remove('hidden');
    }
  });
});

document.querySelectorAll('.close-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    btn.closest('.modal').classList.add('hidden');
  });
});