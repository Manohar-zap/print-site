'use strict';
/**
 * main.js — Electron main process
 *
 * Manual print operator console for PrintHub.
 * No automatic printing. The shopkeeper controls every job.
 *
 * Security model:
 * - contextIsolation: true, nodeIntegration: false
 * - Only the anon Supabase key is used (never a service-role key)
 * - Sessions are stored as JWT tokens via electron-store, never as plaintext passwords
 * - IPC inputs are validated before processing
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  Notification,
  shell,
  dialog,
} = require('electron');
const path   = require('path');
const fs     = require('fs');
const http   = require('http');
const Store  = require('electron-store');
const { createClient } = require('@supabase/supabase-js');
const ws     = require('ws');

const config       = require('./config');
const PrintQueue   = require('./queue/PrintQueue');
const PrinterService = require('./printer/PrinterService');

// ── Global error capture ────────────────────────────────────────────────────

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  // Don't quit — stay alive so the tray is still accessible
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

// ── Dev mode flag ────────────────────────────────────────────────────────────
const isDev = process.argv.includes('--dev');

// ── Persistent store (never stores passwords — only session tokens) ──────────
const store = new Store({
  name: 'printhub-config',
  encryptionKey: 'ph-2025-xk', // obfuscation layer; real security = OS user account
});

// ── App state ────────────────────────────────────────────────────────────────
let mainWindow     = null;
let tray           = null;
let sb             = null;
let realtimeChannel = null;
let presenceChannel = null;
let heartbeatInterval = null;
let printQueue     = null;
let printerService = null;
let currentShop    = null;

// ── Single instance lock ─────────────────────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
});

// ── Config validation ────────────────────────────────────────────────────────
const configErrors = config.validate();

// ── Window ───────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width:  1100,
    height: 720,
    minWidth:  900,
    minHeight: 600,
    backgroundColor: '#0a0a0a',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      nodeIntegration:  false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      // Prevent navigation to arbitrary URLs
      allowRunningInsecureContent: false,
    },
    show: false,
    icon: path.join(__dirname, '../assets/icon.ico'),
  });

  // Prevent renderer navigating away from the app
  mainWindow.webContents.on('will-navigate', (e, url) => {
    const appUrl = mainWindow.webContents.getURL();
    if (url !== appUrl) {
      e.preventDefault();
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          shell.openExternal(url);
        }
      } catch {}
    }
  });

  // Block new-window / window.open calls
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.loadFile(path.join(__dirname, 'renderer/index.html'));

  mainWindow.once('ready-to-show', () => mainWindow.show());
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  }, 1000);

  mainWindow.on('close', (e) => {
    if (!app.isQuiting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

// ── Tray ─────────────────────────────────────────────────────────────────────
function createTray() {
  const iconPath = process.platform === 'win32'
    ? path.join(__dirname, '../assets/icon.ico')
    : path.join(__dirname, '../assets/tray.png');
  let img;
  try {
    img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) throw new Error('empty');
    if (process.platform !== 'win32') {
      img = img.resize({ width: 16, height: 16 });
    }
  } catch {
    img = nativeImage.createEmpty();
  }
  tray = new Tray(img);

  const rebuildMenu = () => {
    const shopName = currentShop?.name || 'Not connected';
    const pending  = printQueue?.pendingCount() || 0;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `Printhub — ${shopName}`, enabled: false },
      { label: `${pending} pending order${pending !== 1 ? 's' : ''}`, enabled: false },
      { type: 'separator' },
      { label: 'Open dashboard', click: () => { mainWindow.show(); mainWindow.focus(); } },
      { label: 'Open settings',  click: () => { mainWindow.show(); mainWindow.webContents.send('nav', 'settings'); } },
      { type: 'separator' },
      { label: 'Quit Printhub', click: () => { app.isQuiting = true; app.quit(); } },
    ]));
  };

  rebuildMenu();
  tray.setToolTip('Printhub Print Dashboard');
  tray.on('double-click', () => { mainWindow.show(); mainWindow.focus(); });
  setInterval(rebuildMenu, 30_000);
}

// ── Realtime ──────────────────────────────────────────────────────────────────
function shouldTrackOrder(order) {
  return order.payment_status === 'paid' || order.payment_mode === 'offline';
}

function subscribeToShop(shopId) {
  if (realtimeChannel) sb.removeChannel(realtimeChannel);

  realtimeChannel = sb.channel(`desktop-shop-${shopId}`)
    .on('postgres_changes', {
      event: 'INSERT', schema: 'public', table: 'orders',
      filter: `shop_id=eq.${shopId}`,
    }, (payload) => {
      const order = payload.new;
      console.log('[realtime] New order:', order.token, order.file_name);
      mainWindow?.webContents.send('new-order', order);
      if (store.get('settings')?.notifications !== false) {
        showNotification(`New order ${order.token}`, `${order.file_name} — click Print when ready`);
      }
      if (shouldTrackOrder(order)) printQueue.add(order);
    })
    .on('postgres_changes', {
      event: 'UPDATE', schema: 'public', table: 'orders',
      filter: `shop_id=eq.${shopId}`,
    }, (payload) => {
      printQueue.syncOrder(payload.new);
      mainWindow?.webContents.send('order-updated', payload.new);
      // Unpaid order that just got paid → add to queue
      if (payload.new.payment_status === 'paid' && payload.old.payment_status === 'unpaid') {
        printQueue.add(payload.new);
      }
    })
    .on('postgres_changes', {
      event: 'UPDATE', schema: 'public', table: 'shops',
      filter: `id=eq.${shopId}`,
    }, (payload) => {
      currentShop = payload.new;
      mainWindow?.webContents.send('shop-loaded', currentShop);
    })
    .subscribe((status) => {
      console.log('[realtime] status:', status);
      mainWindow?.webContents.send('realtime-status', status);
    });
}

// ── Shop Presence & Live Heartbeat ─────────────────────────────────────────────
async function trackShopPresence(shop) {
  if (!shop || !sb) return;
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  if (presenceChannel) {
    try { await presenceChannel.untrack(); sb.removeChannel(presenceChannel); } catch {}
    presenceChannel = null;
  }

  try {
    // When the app is actively running, mark shop as open in database
    await sb.from('shops').update({ status: 'open' }).eq('id', shop.id);
    shop.status = 'open';
  } catch (err) {
    console.warn('[presence] Failed to update shop status to open:', err.message);
  }

  presenceChannel = sb.channel('shops-presence', {
    config: { presence: { key: shop.id } }
  });

  presenceChannel.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      try {
        await presenceChannel.track({
          shop_id: shop.id,
          name: shop.name,
          status: shop.status || 'open',
          online: true,
          updated_at: Date.now()
        });
        console.log('[presence] Shop presence active for:', shop.name, shop.id);
      } catch (err) {
        console.warn('[presence] Track error:', err.message);
      }
    }
  });

  // Active heartbeat ping every 30s while desktop app runs
  heartbeatInterval = setInterval(async () => {
    if (!currentShop || !presenceChannel) return;
    try {
      await presenceChannel.track({
        shop_id: currentShop.id,
        name: currentShop.name,
        status: currentShop.status || 'open',
        online: true,
        updated_at: Date.now()
      });
    } catch {}
  }, 30000);
}

async function releaseShopPresence() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (presenceChannel) {
    try {
      await presenceChannel.untrack();
      sb?.removeChannel(presenceChannel);
    } catch {}
    presenceChannel = null;
  }
  if (currentShop && sb) {
    try {
      console.log('[presence] Desktop app closing — marking shop offline in DB:', currentShop.id);
      await sb.from('shops').update({ status: 'offline' }).eq('id', currentShop.id);
      currentShop.status = 'offline';
    } catch (err) {
      console.warn('[presence] Failed to mark shop offline:', err.message);
    }
  }
}

// ── Notifications ─────────────────────────────────────────────────────────────
function showNotification(title, body) {
  if (Notification.isSupported()) {
    new Notification({ title, body, silent: false }).show();
  }
}

/** Show a native error dialog. Safe to call before window is visible. */
function showPrintError(title, detail) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    dialog.showMessageBox(mainWindow, {
      type: 'error', title, message: title, detail, buttons: ['OK'],
    });
  } else {
    // Fall back to a non-modal dialog when called before window is ready
    dialog.showErrorBox(title, detail);
  }
}

// ── Session helpers ───────────────────────────────────────────────────────────

/**
 * Store Supabase session tokens (access + refresh) securely.
 * Never stores the user's password.
 */
function saveSession(session) {
  if (!session) { store.delete('session'); return; }
  store.set('session', {
    access_token:  session.access_token,
    refresh_token: session.refresh_token,
    expires_at:    session.expires_at,
    user:          { id: session.user?.id, email: session.user?.email },
  });
}

function clearSession() {
  store.delete('session');
}

/**
 * After a successful login/session restore, wire up the shop, queue, and
 * realtime subscription — then notify the renderer.
 */
async function onAuthenticated(user) {
  try {
    const { data: isAdm } = await sb.rpc('is_admin');
    if (isAdm === true) {
      return { blockedAdmin: true };
    }
  } catch {}

  let { data: shop, error: shopErr } = await sb
    .from('shops')
    .select('*')
    .eq('owner_id', user.id)
    .maybeSingle();

  if (shopErr) {
    console.warn('[auth] Shop lookup error:', shopErr.message);
  }

  if (!shop) {
    console.warn('[auth] No shop found for user:', user.email, '— creating default shop');
    const defaultName = (user.user_metadata?.full_name || user.email?.split('@')[0] || 'My') + ' Print Shop';
    const defaultCode = 'SHOP-' + (user.id || '').replace(/-/g, '').slice(0, 6).toUpperCase();
    const { data: newShop, error: insertErr } = await sb
      .from('shops')
      .insert({
        owner_id: user.id,
        name: defaultName,
        address: 'Address not set',
        shop_code: defaultCode,
        status: 'open',
        is_approved: false,
      })
      .select()
      .maybeSingle();

    if (insertErr) {
      console.error('[auth] Default shop creation error:', insertErr.message);
    }

    if (newShop) {
      shop = newShop;
    } else {
      return null;
    }
  }

  currentShop = shop;
  await trackShopPresence(shop);
  subscribeToShop(shop.id);
  printQueue.setShop(shop, sb);
  mainWindow?.webContents.send('shop-loaded', shop);
  return shop;
}

// ── IPC: Auth ─────────────────────────────────────────────────────────────────

ipcMain.handle('auth:login', async (_, { email, password }) => {
  if (typeof email !== 'string' || typeof password !== 'string') {
    return { ok: false, error: 'Invalid credentials format' };
  }
  try {
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return { ok: false, error: error.message };

    saveSession(data.session);
    const shop = await onAuthenticated(data.user);
    if (shop?.blockedAdmin) {
      clearSession();
      await sb.auth.signOut();
      return { ok: false, error: 'Admin account cannot use the Shopkeeper desktop app. Use a shopkeeper account.' };
    }
    if (!shop) {
      clearSession();
      await sb.auth.signOut();
      return { ok: false, error: 'No shop found for this account. Ask your admin to register your shop.' };
    }
    return { ok: true, shop, user: { id: data.user.id, email: data.user.email } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

let authBridgeServer = null;
let authCallbackServer = null;

function stopAuthBridge() {
  if (authBridgeServer) {
    try { authBridgeServer.close(); } catch {}
    authBridgeServer = null;
  }
  if (authCallbackServer) {
    try { authCallbackServer.close(); } catch {}
    authCallbackServer = null;
  }
}

function getCallbackHtml() {
  const candidates = [
    path.join(__dirname, 'desktop-callback.html'),
    path.join(__dirname, '../printhub-user/desktop-callback.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return '<!doctype html><html><body style="background:#0a0a0a;color:#fff;font-family:sans-serif;text-align:center;padding:40px"><h2>Connecting to PrintHub Desktop...</h2><script>(async()=>{const h=new URLSearchParams(location.hash.slice(1)),q=new URLSearchParams(location.search);const access_token=h.get("access_token")||q.get("access_token"),refresh_token=h.get("refresh_token")||q.get("refresh_token"),code=q.get("code");if((access_token&&refresh_token)||code){await fetch("http://127.0.0.1:45678/auth-bridge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(code?{code}:{access_token,refresh_token})});document.body.innerHTML="<h2>Signed in! Return to PrintHub Desktop.</h2>";}})();</script></body></html>';
}

ipcMain.handle('auth:google', async () => {
  try {
    const { data: authData, error: authErr } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: {
        skipBrowserRedirect: true,
        redirectTo: 'http://localhost:3000/desktop-callback.html',
        queryParams: { prompt: 'select_account' }
      }
    });

    if (authErr) {
      const msg = authErr.message || '';
      if (msg.includes('not enabled') || msg.includes('Unsupported provider')) {
        return { ok: false, error: 'Google provider is not enabled in your Supabase project. Please enable Google in Supabase Dashboard → Auth → Providers, or sign in with Email.' };
      }
      return { ok: false, error: msg };
    }

    if (!authData?.url) {
      return { ok: false, error: 'Failed to generate Google authentication URL.' };
    }

    stopAuthBridge();

    return new Promise((resolve) => {
      let resolved = false;
      const timeoutHandle = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          stopAuthBridge();
          resolve({ ok: false, error: 'Google sign-in timed out. Please try again or use Email login.' });
        }
      }, 180000);

      const finish = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutHandle);
        stopAuthBridge();
        resolve(result);
      };

      // Serve desktop-callback.html on port 3000 if no local dev server is running
      authCallbackServer = http.createServer((req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        if (reqPath === '/desktop-callback.html' || reqPath === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(getCallbackHtml());
          return;
        }
        res.writeHead(404);
        res.end();
      });
      authCallbackServer.on('error', (err) => {
        // EADDRINUSE means a local dev server is already serving localhost:3000
        if (err.code !== 'EADDRINUSE') {
          console.warn('[auth-callback] Server warning:', err.message);
        }
        authCallbackServer = null;
      });
      authCallbackServer.listen(3000, '127.0.0.1');

      authBridgeServer = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const parsedUrl = new URL(req.url, 'http://127.0.0.1:45678');
        if (parsedUrl.pathname === '/auth-bridge') {
          let body = '';
          req.on('data', chunk => {
            body += chunk;
            if (body.length > 16384) req.destroy();
          });
          req.on('end', async () => {
            try {
              let payload = {};
              if (body) {
                payload = JSON.parse(body);
              } else {
                payload = {
                  access_token: parsedUrl.searchParams.get('access_token'),
                  refresh_token: parsedUrl.searchParams.get('refresh_token'),
                  code: parsedUrl.searchParams.get('code'),
                };
              }

              const hasTokens = typeof payload.access_token === 'string' && payload.access_token.length > 0
                && typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0;
              const hasCode = typeof payload.code === 'string' && payload.code.length > 0;

              if (hasTokens || hasCode) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));

                if (!resolved) {
                  const authResult = payload.code
                    ? await sb.auth.exchangeCodeForSession(payload.code)
                    : await sb.auth.setSession({
                        access_token: payload.access_token,
                        refresh_token: payload.refresh_token,
                      });

                  const { data, error } = authResult;
                  if (error || !data?.session) {
                    return finish({ ok: false, error: error?.message || 'Failed to establish session' });
                  }

                  saveSession(data.session);
                  const shop = await onAuthenticated(data.user);
                  if (shop?.blockedAdmin) {
                    clearSession();
                    await sb.auth.signOut().catch(() => {});
                    return finish({ ok: false, error: 'Admin account cannot use the Shopkeeper desktop app. Use a shopkeeper account.' });
                  }
                  if (!shop) {
                    return finish({ ok: false, error: 'Signed in, but no shop is linked to this account.' });
                  }

                  if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.show();
                    mainWindow.focus();
                  }

                  return finish({ ok: true, shop, user: { id: data.user.id, email: data.user.email } });
                }
              } else {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Missing tokens' }));
              }
            } catch (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        res.writeHead(404);
        res.end();
      });

      authBridgeServer.on('error', (err) => {
        finish({ ok: false, error: `Auth bridge failed to listen: ${err.message}` });
      });

      authBridgeServer.listen(45678, '127.0.0.1', () => {
        console.log('[auth-bridge] Listening for browser callback on http://127.0.0.1:45678/auth-bridge');
      });

      // Open the user's real default browser (Chrome, Edge, etc.)
      shell.openExternal(authData.url);
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('auth:logout', async () => {
  await releaseShopPresence();
  clearSession();
  await sb.auth.signOut().catch(() => {});
  currentShop = null;
  if (realtimeChannel) sb.removeChannel(realtimeChannel);
  printQueue.clear();
  return { ok: true };
});

/** Returns stored session metadata (no password, no plaintext secret). */
ipcMain.handle('auth:saved-session', () => {
  const s = store.get('session');
  if (!s) return null;
  return { user: s.user, expires_at: s.expires_at };
});

// ── IPC: Queue ────────────────────────────────────────────────────────────────

ipcMain.handle('queue:get',         () => printQueue.getAll());
ipcMain.handle('queue:get-pending', () => printQueue.getPending());
ipcMain.handle('queue:get-history', () => printQueue.getHistory());

// ── IPC: Orders ───────────────────────────────────────────────────────────────

ipcMain.handle('order:print', async (_, { orderId, printOptions }) => {
  if (typeof orderId !== 'string') return { ok: false, error: 'Invalid orderId' };
  const result = await printQueue.printOrder(orderId, printOptions || {});
  if (!result.ok) showPrintError('Print failed', result.error);
  return result;
});

ipcMain.handle('order:preview', async (_, orderId) => {
  if (typeof orderId !== 'string') return { ok: false, error: 'Invalid orderId' };
  const res = await printQueue.preview(orderId);
  if (!res.ok) showPrintError('Preview failed', res.error);
  return res;
});

ipcMain.handle('order:cancel', async (_, orderId) => {
  if (typeof orderId !== 'string') return { ok: false, error: 'Invalid orderId' };
  return printQueue.cancel(orderId);
});

ipcMain.handle('order:reprint', async (_, { orderId, printOptions }) => {
  if (typeof orderId !== 'string') return { ok: false, error: 'Invalid orderId' };
  const result = await printQueue.reprint(orderId, printOptions || {});
  if (!result.ok) showPrintError('Reprint failed', result.error);
  return result;
});

ipcMain.handle('order:delete', async (_, orderId) => {
  if (typeof orderId !== 'string') return { ok: false, error: 'Invalid orderId' };
  return printQueue.deleteOrder(orderId);
});

// ── IPC: Printers ─────────────────────────────────────────────────────────────

ipcMain.handle('printers:list', async () => printerService.listPrinters());
ipcMain.handle('printers:get-default', () => store.get('defaultPrinter') || null);
ipcMain.handle('printers:set-default', (_, name) => {
  if (typeof name !== 'string') return { ok: false, error: 'Invalid printer name' };
  store.set('defaultPrinter', name);
  return { ok: true };
});
ipcMain.handle('printers:get-settings', () => (
  store.get('printerSettings') || {
    paperSize: 'A4', copies: 1, colorMode: 'bw', sides: 'single', orientation: 'portrait',
  }
));
ipcMain.handle('printers:save-settings', (_, settings) => {
  if (typeof settings !== 'object' || settings === null) {
    return { ok: false, error: 'Invalid settings' };
  }
  store.set('printerSettings', settings);
  return { ok: true };
});

// ── IPC: App settings ─────────────────────────────────────────────────────────

ipcMain.handle('settings:get', () => store.get('settings') || { notifications: true });
ipcMain.handle('settings:save', (_, s) => {
  if (typeof s !== 'object' || s === null) return { ok: false, error: 'Invalid settings' };
  store.set('settings', s);
  return { ok: true };
});
ipcMain.handle('logs:open', () => shell.openPath(app.getPath('userData')));
ipcMain.handle('app:version', () => app.getVersion());

// ── IPC: Shop ─────────────────────────────────────────────────────────────────

ipcMain.handle('shop:get', () => currentShop);
ipcMain.handle('shop:set-status', async (_, status) => {
  const VALID_STATUSES = ['open', 'busy', 'paused', 'offline'];
  if (!VALID_STATUSES.includes(status)) return { ok: false, error: 'Invalid status' };
  if (!currentShop) return { ok: false, error: 'Not logged in' };
  const { error } = await sb.from('shops').update({ status }).eq('id', currentShop.id);
  if (error) return { ok: false, error: error.message };
  currentShop.status = status;
  if (presenceChannel) {
    if (status === 'offline') {
      await presenceChannel.untrack().catch(() => {});
    } else {
      await presenceChannel.track({
        shop_id: currentShop.id,
        name: currentShop.name,
        status: status,
        online: true,
        updated_at: Date.now()
      }).catch(() => {});
    }
  }
  return { ok: true };
});

// ── App lifecycle ─────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  // Validate config before doing anything else
  if (configErrors.length > 0) {
    const msg = [
      'PrintHub cannot start because the Supabase configuration is missing or invalid.',
      '',
      'Issues found:',
      ...configErrors.map(e => `  • ${e}`),
      '',
      'To fix this:',
      '1. Copy .env.example to .env in the app folder',
      '2. Fill in your SUPABASE_URL and SUPABASE_ANON_KEY',
      '3. Restart the application',
    ].join('\n');
    dialog.showErrorBox('Configuration Error', msg);
    app.quit();
    return;
  }

  // Initialise Supabase
  sb = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
    realtime: { transport: ws },
    auth: { autoRefreshToken: true, persistSession: false /* we manage this ourselves */ },
  });

  // Listen for session changes to keep our token store in sync
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'TOKEN_REFRESHED' && session) saveSession(session);
    if (event === 'SIGNED_OUT') clearSession();
  });

  printerService = new PrinterService(store);
  printQueue = new PrintQueue(sb, printerService, store, {
    onJobStart:    (job)      => mainWindow?.webContents.send('job-start', job),
    onJobDone:     (job)      => {
      mainWindow?.webContents.send('job-done', job);
      if (store.get('settings')?.notifications !== false) {
        showNotification(`Printed ${job.token}`, job.file_name);
      }
    },
    onJobFailed:   (job, err) => {
      mainWindow?.webContents.send('job-failed', { job, error: err });
      showPrintError(`Print failed — ${job.token}`, err);
    },
    onQueueChange: ()         => mainWindow?.webContents.send('queue-changed', printQueue.getAll()),
  });

  createWindow();
  createTray();

  // Attempt silent session restore using stored tokens (no password needed)
  const savedSession = store.get('session');
  if (savedSession?.refresh_token) {
    try {
      const { data, error } = await sb.auth.setSession({
        access_token:  savedSession.access_token,
        refresh_token: savedSession.refresh_token,
      });
      if (!error && data?.session && data?.user) {
        saveSession(data.session); // update with refreshed tokens
        const shop = await onAuthenticated(data.user);
        if (shop?.blockedAdmin) {
          clearSession();
          await sb.auth.signOut().catch(() => {});
        } else {
          console.log('[auth] Session restored for:', data.user.email);
        }
      } else {
        console.warn('[auth] Session restore failed:', error?.message);
        clearSession();
      }
    } catch (e) {
      console.warn('[auth] Session restore error:', e.message);
      clearSession();
    }
  }
});

// Keep app alive when all windows close (tray app)
app.on('window-all-closed', () => {});

let isReleasingOnQuit = false;
app.on('before-quit', (event) => {
  if (isReleasingOnQuit) return;
  app.isQuiting = true;
  if (currentShop && sb) {
    event.preventDefault();
    isReleasingOnQuit = true;
    releaseShopPresence()
      .catch(() => {})
      .finally(() => {
        if (realtimeChannel) sb?.removeChannel(realtimeChannel);
        printerService?.destroy();
        app.quit();
      });
    return;
  }
  if (realtimeChannel) sb?.removeChannel(realtimeChannel);
  printerService?.destroy();
});

process.on('SIGINT', async () => {
  await releaseShopPresence();
  app.exit(0);
});

process.on('SIGTERM', async () => {
  await releaseShopPresence();
  app.exit(0);
});
