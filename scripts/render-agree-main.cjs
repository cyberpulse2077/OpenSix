// Electron main process of scripts/render-agree.mjs: loads render-agree.html in a hidden window, runs it with the config file and writes the result as JSON.
//   electron render-agree-main.cjs <config.json> <result.json>
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Software WebGL (SwiftShader): the same pixels on any machine, whatever its graphics card.
app.commandLine.appendSwitch('use-angle', 'swiftshader');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.disableHardwareAcceleration();
// Its own profile folder: two Electron processes (this one and the app under test) must not wait for each other's profile lock.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'opensix-render-'));
app.setPath('userData', profile);

const [configFile, resultFile] = process.argv.slice(-2);
app.whenReady().then(async () => {
  let result;
  try {
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const window = new BrowserWindow({ show: false, width: 800, height: 800, webPreferences: { webSecurity: false, contextIsolation: false, sandbox: false } });
    await window.loadFile(path.join(__dirname, 'render-agree.html'));
    for (let i = 0; i < 100 && !(await window.webContents.executeJavaScript('window.ready === true')); i++) await new Promise(r => setTimeout(r, 100));
    result = await window.webContents.executeJavaScript('window.run(' + JSON.stringify(config) + ')');
  } catch (error) {
    result = { error: String(error && error.stack || error) };
  }
  fs.writeFileSync(resultFile, JSON.stringify(result));
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* the profile is in use until the process ends */ }
  app.exit(result.error ? 1 : 0);
});
