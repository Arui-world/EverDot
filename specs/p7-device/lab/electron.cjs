// V03 probe. Run with a verified Electron binary and a disposable profile.
const { app, BrowserWindow, session } = require("electron");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const dir = mkdtempSync(join(tmpdir(), "everdot-electron-"));
app.setPath("userData", dir);
app.enableSandbox();
app.disableHardwareAcceleration();
let requests = 0;
const server = createServer((_req, res) => {
  requests++;
  res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
  res.end('<link rel="icon" href="data:,"><title>V03</title>synthetic');
});

async function run() {
  await app.whenReady();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const isolated = session.fromPartition("v03", { cache: false });
  assert.equal(isolated.isPersistent(), false);
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      session: isolated, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, webviewTag: false,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", event => event.preventDefault());
  await win.loadURL(url);
  const prefs = wc.getLastWebPreferences();
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(await wc.executeJavaScript(
    'typeof require === "undefined" && typeof process === "undefined" && typeof Buffer === "undefined"'
  ), true);
  assert.equal(await wc.executeJavaScript('window.open("/popup") === null'), true);
  const blocked = once(wc, "will-navigate");
  await wc.executeJavaScript('location.assign("/other")');
  const [event] = await blocked;
  assert.ok(event.defaultPrevented);
  assert.equal(wc.getURL(), url);
  assert.equal(requests, 1);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  if(process.argv.includes("--handoff")){
    let data="";
    for await (const chunk of process.stdin) data+=chunk;
    const {port,token,goal}=JSON.parse(data);
    assert.ok(Number.isInteger(port)&&port>0&&port<=65535);
    assert.match(token,/^[0-9a-f]{64}$/);
    await win.loadURL("http://127.0.0.1:"+port+"/");
    const same=await wc.executeJavaScript(`(async()=>{
      document.querySelector("#token").value=${JSON.stringify(token)};
      const result=new Promise(resolve=>{
        const list=document.querySelector("#tasks");
        const observer=new MutationObserver(()=>{
          if(list.querySelector("article")){
            observer.disconnect();
            resolve(list.innerText.includes(${JSON.stringify(goal)})&&list.innerText.includes("已交付"));
          }
        });
        observer.observe(list,{childList:true});
      });
      document.querySelector("#login").requestSubmit();
      return result;
    })()`);
    assert.equal(same,true);
    assert.equal(await wc.executeJavaScript('document.querySelector("#logout").click(); document.querySelector("#tasks").childElementCount'),0);
    console.log("AC03 Electron resumed delivered goal");
  }
  console.log("V03 Electron", process.versions.electron, "isolation and navigation checks passed");
  win.destroy();
}
const timer = setTimeout(() => app.exit(1), 20000);
app.on("window-all-closed", () => {});
app.on("quit", () => rmSync(dir, { recursive: true, force: true }));
run().then(() => {
  clearTimeout(timer);
  server.close();
  app.quit();
}, error => {
  console.error(error);
  app.exit(1);
});
