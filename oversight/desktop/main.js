const { app, BrowserWindow } = require('electron')
const path = require('path')
const { spawn } = require('child_process')
const http = require('http')

function httpOk(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume()
      resolve(res.statusCode && res.statusCode >= 200 && res.statusCode < 300)
    })
    req.on('error', () => resolve(false))
    req.setTimeout(1500, () => {
      try {
        req.destroy()
      } catch {
        // ignore
      }
      resolve(false)
    })
  })
}

async function waitForHealthy(url, timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const ok = await httpOk(url)
    if (ok) return true
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

function startBackend() {
  const port = process.env.VDO_PORT || '8000'
  const host = process.env.VDO_HOST || '127.0.0.1'

  // In packaged mode, ship backend exe under resources/assets/backend/
  const isPackaged = app.isPackaged
  const backendExe = isPackaged
    ? path.join(process.resourcesPath, 'assets', 'backend', 'backend.exe')
    : null
  const uiDir = isPackaged
    ? path.join(process.resourcesPath, 'assets', 'ui')
    : path.join(path.resolve(__dirname, '..'), 'frontend', 'out')

  if (isPackaged) {
    return spawn(backendExe, [], {
      env: { ...process.env, VDO_PORT: port, VDO_HOST: host, VDO_UI_DIR: uiDir },
      stdio: 'ignore',
      windowsHide: true,
    })
  }

  // Dev fallback: run python module entrypoint
  const repoRoot = path.resolve(__dirname, '..')
  return spawn('python', ['-m', 'backend.desktop_launcher'], {
    cwd: repoRoot,
    env: { ...process.env, VDO_PORT: port, VDO_HOST: host, VDO_UI_DIR: uiDir },
    stdio: 'inherit',
    windowsHide: true,
  })
}

let backendProc = null

async function createWindow() {
  backendProc = startBackend()

  const host = process.env.VDO_HOST || '127.0.0.1'
  const port = process.env.VDO_PORT || '8000'
  const baseUrl = `http://${host}:${port}`

  await waitForHealthy(`${baseUrl}/health`)

  const win = new BrowserWindow({
    title: 'Auden Oversight',
    width: 1280,
    height: 800,
    backgroundColor: '#020617',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  })

  await win.loadURL(baseUrl)

  win.on('closed', () => {
    try {
      if (backendProc) backendProc.kill()
    } catch {
      // ignore
    }
  })
}

app.whenReady().then(createWindow)

app.on('window-all-closed', () => {
  try {
    if (backendProc) backendProc.kill()
  } catch {
    // ignore
  }
  if (process.platform !== 'darwin') app.quit()
})
