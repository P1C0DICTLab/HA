import { App } from './app/App.js';

const app = new App();
window.app = app;
app.boot().catch((e) => {
  console.error(e);
  document.body.innerHTML = `<pre style="color:#f66;padding:24px;white-space:pre-wrap">${e.stack || e}</pre>`;
});
