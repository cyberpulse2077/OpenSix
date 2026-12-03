// Electron main process of dialog-stale-ticket.mjs: loads the page in a hidden window, runs window.run() and writes its result as JSON.
//   electron dialog-main.cjs <page.html> <result.json> <profile folder>
// The profile folder belongs to the runner (inside its own temporary folder), which removes it once this process tree is stopped.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');

app.disableHardwareAcceleration();
const [pageFile, resultFile, profile] = process.argv.slice(-3);
app.setPath('userData', profile);
app.whenReady().then(async () => {
  let result;
  try {
    const window = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { webSecurity: false, contextIsolation: false, sandbox: false } });
    await window.loadFile(pageFile);
    for (let i = 0; i < 100 && !(await window.webContents.executeJavaScript('window.ready === true')); i++) await new Promise(r => setTimeout(r, 100));
    result = await window.webContents.executeJavaScript('window.run()');
  } catch (error) {
    result = { error: String(error && error.stack || error) };
  }
  fs.writeFileSync(resultFile, JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
