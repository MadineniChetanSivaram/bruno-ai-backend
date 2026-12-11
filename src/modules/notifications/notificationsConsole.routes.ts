import type { FastifyInstance } from 'fastify';

const CONSOLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bruno AI — Notifications & Push Console</title>
  <style>
    :root {
      --bg: #0d1117;
      --card: #161b22;
      --subtle: #21262d;
      --border: #30363d;
      --text: #f0f6fc;
      --muted: #8b949e;
      --accent: #f07836;
      --accent-dark: #d95d1e;
      --green: #10b981;
      --red: #ef4444;
    }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body { margin: 0; background: var(--bg); color: var(--text); min-height: 100vh; padding: 24px 16px; }
    .wrap { max-width: 920px; margin: 0 auto; display: grid; gap: 16px; }
    .topbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
    .brand { display: flex; align-items: center; gap: 10px; }
    .badge { width: 38px; height: 38px; border-radius: 12px; background: linear-gradient(135deg, #ff8a45, #d95d1e); display: grid; place-items: center; font-weight: 900; font-size: 18px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 18px; }
    .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 16px; }
    h1 { font-size: 20px; margin: 0; }
    h2 { font-size: 15px; margin: 0 0 12px; color: var(--text); }
    p.sub { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }
    label { display: block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .5px; color: var(--muted); margin-bottom: 6px; }
    input, select, textarea { width: 100%; background: var(--subtle); color: var(--text); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; font-size: 13.5px; outline: none; }
    input:focus, select:focus, textarea:focus { border-color: var(--accent); }
    textarea { min-height: 72px; resize: vertical; }
    .row { margin-bottom: 12px; }
    .row-inline { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .btn { background: var(--accent); color: #fff; border: 0; border-radius: 10px; padding: 10px 15px; font-weight: 700; font-size: 13px; cursor: pointer; }
    .btn:hover { background: var(--accent-dark); }
    .btn-ghost { background: var(--subtle); color: var(--text); border: 1px solid var(--border); }
    .btn-ghost:hover { border-color: var(--accent); }
    .btn-danger { background: rgba(239,68,68,.15); color: #fca5a5; border: 1px solid rgba(239,68,68,.35); }
    .toggle-row { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; background: var(--subtle); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 8px; }
    .toggle-row span { font-size: 13.5px; font-weight: 600; }
    .switch { width: auto; accent-color: var(--accent); transform: scale(1.2); cursor: pointer; }
    .notif-item { display: flex; justify-content: space-between; gap: 12px; padding: 12px; background: var(--subtle); border: 1px solid var(--border); border-radius: 12px; margin-bottom: 8px; }
    .notif-item.unread { border-color: var(--accent); background: rgba(240,120,54,.08); }
    .pill { display: inline-block; font-size: 10.5px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: rgba(240,120,54,.18); color: #ffb084; margin-right: 6px; }
    .status { font-size: 12.5px; margin-top: 8px; min-height: 18px; color: var(--green); }
    .status.err { color: #fca5a5; }
    .hidden { display: none; }
    a { color: var(--accent); text-decoration: none; font-size: 12.5px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="brand">
        <div class="badge">B</div>
        <div>
          <h1>Bruno AI — Notifications & Push Console</h1>
          <p class="sub">Manage reminders, Expo push devices, and test alerts on Render</p>
        </div>
      </div>
      <div class="row-inline">
        <span id="fcmBadge" class="pill hidden"></span>
        <span id="accountBadge" class="pill hidden"></span>
        <a href="/docs" target="_blank">API Swagger Docs</a>
        <button id="logoutBtn" class="btn btn-ghost hidden" onclick="logout()">Sign Out</button>
      </div>
    </div>

    <div id="authCard" class="card">
      <h2>Sign In to Manage Notifications</h2>
      <p class="sub" style="margin-bottom: 14px;">Sign in with your Bruno app email & password.</p>
      <div class="grid2">
        <div class="row">
          <label>Email</label>
          <input id="email" type="email" placeholder="alex@example.com" />
        </div>
        <div class="row">
          <label>Password</label>
          <input id="password" type="password" placeholder="Your password" />
        </div>
      </div>
      <div class="row-inline">
        <button class="btn" onclick="login()">Sign In</button>
        <span id="authStatus" class="status"></span>
      </div>
    </div>

    <div id="consoleArea" class="hidden">
      <div class="grid2">
        <div class="card">
          <h2>Notification Preferences & Schedule</h2>
          <div class="toggle-row"><span>Push Notifications Enabled</span><input id="pushEnabled" type="checkbox" class="switch" /></div>
          <div class="toggle-row"><span>Workout Reminders & PRs</span><input id="workoutReminders" type="checkbox" class="switch" /></div>
          <div class="toggle-row"><span>Diet & Meal Updates</span><input id="dietReminders" type="checkbox" class="switch" /></div>
          <div class="toggle-row"><span>Bruno AI Coaching Tips</span><input id="coachUpdates" type="checkbox" class="switch" /></div>
          <div class="grid2" style="margin-top: 10px;">
            <div class="row">
              <label>Daily Reminder Hour (0–23)</label>
              <input id="reminderHour" type="number" min="0" max="23" value="8" />
            </div>
            <div class="row">
              <label>Reminder Minute (0–59)</label>
              <input id="reminderMinute" type="number" min="0" max="59" value="0" />
            </div>
          </div>
          <div class="row">
            <label>Timezone</label>
            <input id="timezone" type="text" value="Asia/Kolkata" />
          </div>
          <div class="row-inline" style="justify-content: space-between;">
            <span id="deviceBadge" class="pill">0 Push Devices</span>
            <div class="row-inline">
              <button class="btn btn-ghost" onclick="dispatchDueDaily()">Run Due Reminders</button>
              <button class="btn" onclick="savePrefs()">Save Preferences</button>
            </div>
          </div>
          <p class="sub" style="margin-top: 8px;">Note: Match the signed-in email in Bruno App Profile &rarr; Account. Native Android FCM push wakes closed/killed APKs once <code>FIREBASE_SERVICE_ACCOUNT_JSON</code> is set on Render.</p>
          <div id="prefsStatus" class="status"></div>
        </div>

        <div class="card">
          <h2>Send Notification / Push</h2>
          <div class="row">
            <label>Target Audience</label>
            <select id="msgAudience" onchange="onAudienceChange()">
              <option value="self">My Account Only</option>
              <option value="all">All Bruno Accounts & Devices (Broadcast)</option>
            </select>
          </div>
          <div id="broadcastKeyRow" class="row hidden">
            <label>Admin Broadcast Key (Optional if signed-in account is Admin)</label>
            <input id="broadcastKey" type="password" placeholder="BROADCAST_SECRET set on Render" />
          </div>
          <div class="row">
            <label>Title</label>
            <input id="msgTitle" placeholder="Time to Train: Upper Body Power" />
          </div>
          <div class="row">
            <label>Message Body</label>
            <textarea id="msgBody" placeholder="Your session is ready. Hit your protein target today!"></textarea>
          </div>
          <div class="grid2">
            <div class="row">
              <label>Type</label>
              <select id="msgType">
                <option value="coach_tip">Coach Tip</option>
                <option value="workout_reminder">Workout Reminder</option>
                <option value="diet_update">Diet Update</option>
                <option value="streak">Streak / PR</option>
              </select>
            </div>
            <div class="row">
              <label>Target Tab</label>
              <select id="msgScreen">
                <option value="today">Home</option>
                <option value="plan">Plan / Diet</option>
                <option value="ai">Bruno AI</option>
                <option value="stats">Stats</option>
                <option value="profile">Profile</option>
              </select>
            </div>
          </div>
          <div class="row-inline">
            <button class="btn" onclick="sendCustom()">Send Notification</button>
            <button class="btn btn-ghost" onclick="sendTest()">Quick Test</button>
          </div>
          <div id="sendStatus" class="status"></div>
        </div>
      </div>

      <div class="card" style="margin-top: 16px;">
        <div class="row-inline" style="justify-content: space-between; margin-bottom: 12px;">
          <h2 style="margin:0;">Inbox (<span id="unreadSpan">0</span> unread)</h2>
          <div class="row-inline">
            <button class="btn btn-ghost" onclick="loadInbox()">Refresh</button>
            <button class="btn btn-ghost" onclick="markAllRead()">Mark All Read</button>
            <button class="btn btn-danger" onclick="clearAll()">Clear All</button>
          </div>
        </div>
        <div id="inboxList"></div>
      </div>
    </div>
  </div>

  <script>
    const TOKEN_KEY = 'bruno_notif_console_jwt';
    const BROADCAST_SECRET_KEY = 'bruno_notif_broadcast_key';
    let currentUserRole = 'user';
    const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
    const api = async (path, opts = {}) => {
      const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      const t = getToken();
      if (t) headers['Authorization'] = 'Bearer ' + t;
      const res = await fetch(path, { ...opts, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || ('HTTP ' + res.status));
      return data.data;
    };

    function setStatus(id, msg, isErr = false) {
      const el = document.getElementById(id);
      el.textContent = msg;
      el.className = 'status' + (isErr ? ' err' : '');
    }

    function onAudienceChange() {
      const audience = document.getElementById('msgAudience').value;
      const row = document.getElementById('broadcastKeyRow');
      if (audience === 'all' && currentUserRole !== 'admin') {
        row.classList.remove('hidden');
        const savedKey = localStorage.getItem(BROADCAST_SECRET_KEY) || '';
        if (savedKey && !document.getElementById('broadcastKey').value) {
          document.getElementById('broadcastKey').value = savedKey;
        }
      } else {
        row.classList.add('hidden');
      }
    }

    async function login() {
      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value;
      try {
        setStatus('authStatus', 'Signing in...');
        const data = await api('/api/v1/login', { method: 'POST', body: JSON.stringify({ email, password }) });
        localStorage.setItem(TOKEN_KEY, data.token);
        showConsole();
      } catch (e) {
        setStatus('authStatus', e.message, true);
      }
    }

    function logout() {
      localStorage.removeItem(TOKEN_KEY);
      currentUserRole = 'user';
      document.getElementById('authCard').classList.remove('hidden');
      document.getElementById('consoleArea').classList.add('hidden');
      document.getElementById('logoutBtn').classList.add('hidden');
      document.getElementById('accountBadge').classList.add('hidden');
      document.getElementById('fcmBadge').classList.add('hidden');
    }

    async function showConsole() {
      document.getElementById('authCard').classList.add('hidden');
      document.getElementById('consoleArea').classList.remove('hidden');
      document.getElementById('logoutBtn').classList.remove('hidden');
      try {
        const me = await api('/api/v1/users/me');
        if (me && me.email) {
          currentUserRole = me.role || 'user';
          const b = document.getElementById('accountBadge');
          b.textContent = me.email + (currentUserRole === 'admin' ? ' (Admin)' : '');
          b.classList.remove('hidden');
          onAudienceChange();
        }
      } catch (_) {}
      await loadInbox();
    }

    async function loadInbox() {
      try {
        const res = await api('/api/v1/notifications');
        const s = res.settings;
        document.getElementById('pushEnabled').checked = !!s.pushEnabled;
        document.getElementById('workoutReminders').checked = !!s.workoutReminders;
        document.getElementById('dietReminders').checked = !!s.dietReminders;
        document.getElementById('coachUpdates').checked = !!s.coachUpdates;
        document.getElementById('reminderHour').value = s.reminderHour ?? 8;
        document.getElementById('reminderMinute').value = s.reminderMinute ?? 0;
        document.getElementById('timezone').value = s.timezone && s.timezone !== 'UTC'
          ? s.timezone
          : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
        document.getElementById('deviceBadge').textContent = (s.registeredDeviceCount || 0) + ' Push Devices';
        const fcmBadge = document.getElementById('fcmBadge');
        fcmBadge.textContent = s.fcmConfigured ? 'FCM Active' : 'FCM Not Configured';
        fcmBadge.style.background = s.fcmConfigured ? 'rgba(16,185,129,.18)' : 'rgba(239,68,68,.18)';
        fcmBadge.style.color = s.fcmConfigured ? '#6ee7b7' : '#fca5a5';
        fcmBadge.classList.remove('hidden');
        document.getElementById('unreadSpan').textContent = String(res.unreadCount || 0);

        const list = document.getElementById('inboxList');
        if (!res.notifications.length) {
          list.innerHTML = '<p class="sub">No notifications yet.</p>';
          return;
        }
        list.innerHTML = res.notifications.map((n) => {
          const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
          return '<div class="notif-item ' + (n.isRead ? '' : 'unread') + '">'
            + '<div><div><span class="pill">' + esc(n.type) + '</span><strong>' + esc(n.title) + '</strong></div>'
            + '<p class="sub" style="margin-top:4px;">' + esc(n.body) + '</p>'
            + '<p class="sub" style="margin-top:4px;font-size:11px;">' + new Date(n.createdAt).toLocaleString() + (n.pushedAt ? ' • Remote Pushed' : ' • In-App Inbox') + '</p></div>'
            + '<div class="row-inline">'
            + (n.isRead ? '' : '<button class="btn btn-ghost" onclick="markOne(\\'' + esc(n.id) + '\\')">Read</button>')
            + '<button class="btn btn-danger" onclick="delOne(\\'' + esc(n.id) + '\\')">Delete</button>'
            + '</div></div>';
        }).join('');
      } catch (e) {
        if (String(e.message).toLowerCase().includes('unauth')) logout();
      }
    }

    async function savePrefs() {
      try {
        await api('/api/v1/notifications/preferences', {
          method: 'PUT',
          body: JSON.stringify({
            pushEnabled: document.getElementById('pushEnabled').checked,
            workoutReminders: document.getElementById('workoutReminders').checked,
            dietReminders: document.getElementById('dietReminders').checked,
            coachUpdates: document.getElementById('coachUpdates').checked,
            reminderHour: Number(document.getElementById('reminderHour').value),
            reminderMinute: Number(document.getElementById('reminderMinute').value),
            timezone: document.getElementById('timezone').value.trim(),
          }),
        });
        setStatus('prefsStatus', 'Preferences saved!');
        await loadInbox();
      } catch (e) {
        setStatus('prefsStatus', e.message, true);
      }
    }

    function describeDelivery(res) {
      const p = res && res.pushDelivery;
      if (!p) return { msg: 'Saved to in-app inbox.', err: false };
      if (p.sentCount > 0) {
        return { msg: 'Delivered to ' + p.sentCount + ' push device(s) + in-app inbox!', err: false };
      }
      if (p.registeredDeviceCount === 0) {
        return { msg: 'Saved to in-app inbox (no remote push token registered for this account yet — app syncs on open/foreground).', err: true };
      }
      return { msg: 'Saved to inbox; remote push failed (' + (p.reason || 'unknown') + ').', err: true };
    }

    async function sendCustom() {
      const title = document.getElementById('msgTitle').value.trim();
      const body = document.getElementById('msgBody').value.trim();
      const audience = document.getElementById('msgAudience').value;
      if (!title || !body) return setStatus('sendStatus', 'Enter title and message.', true);

      const payload = {
        title,
        body,
        type: document.getElementById('msgType').value,
        screen: document.getElementById('msgScreen').value,
      };

      try {
        if (audience === 'all') {
          const bKey = document.getElementById('broadcastKey').value.trim();
          if (bKey) localStorage.setItem(BROADCAST_SECRET_KEY, bKey);
          const headers = bKey ? { 'x-broadcast-key': bKey } : {};
          const res = await api('/api/v1/notifications/broadcast', {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
          });
          document.getElementById('msgTitle').value = '';
          document.getElementById('msgBody').value = '';
          const msg =
            'Broadcast queued for ' + res.targetedUsers + ' account(s). ' +
            (res.pushedDevices > 0
              ? 'Delivered remote push to ' + res.pushedDevices + ' / ' + res.registeredDevices + ' device(s)!'
              : res.registeredDevices > 0
                ? '0 remote pushes delivered (' + (res.fcmConfigured ? 'devices rejected token' : 'set FIREBASE_SERVICE_ACCOUNT_JSON on Render') + ').'
                : '0 push devices registered yet (users must install the Firebase APK).');
          setStatus('sendStatus', msg, res.pushedDevices === 0);
          await loadInbox();
          return;
        }

        const res = await api('/api/v1/notifications/send', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        document.getElementById('msgTitle').value = '';
        document.getElementById('msgBody').value = '';
        const d = describeDelivery(res);
        setStatus('sendStatus', d.msg, d.err);
        await loadInbox();
      } catch (e) {
        setStatus('sendStatus', e.message, true);
      }
    }

    async function sendTest() {
      try {
        const res = await api('/api/v1/notifications/test', { method: 'POST', body: '{}' });
        const d = describeDelivery(res);
        setStatus('sendStatus', d.msg, d.err);
        await loadInbox();
      } catch (e) {
        setStatus('sendStatus', e.message, true);
      }
    }

    async function dispatchDueDaily() {
      try {
        const res = await api('/api/v1/notifications/dispatch-daily', { method: 'POST', body: '{}' });
        setStatus('prefsStatus', 'Checked ' + res.checkedUsers + ' users, sent ' + res.sentCount + ' due reminder(s).');
        await loadInbox();
      } catch (e) {
        setStatus('prefsStatus', e.message, true);
      }
    }

    async function markOne(id) { await api('/api/v1/notifications/' + id + '/read', { method: 'PATCH', body: '{}' }); await loadInbox(); }
    async function delOne(id) { await api('/api/v1/notifications/' + id, { method: 'DELETE' }); await loadInbox(); }
    async function markAllRead() { await api('/api/v1/notifications/read', { method: 'POST', body: JSON.stringify({ all: true }) }); await loadInbox(); }
    async function clearAll() { await api('/api/v1/notifications?scope=all', { method: 'DELETE' }); await loadInbox(); }

    if (getToken()) showConsole();
  </script>
</body>
</html>`;

export async function notificationsConsoleRoutes(app: FastifyInstance): Promise<void> {
  app.get('/notifications-ui', async (_request, reply) => {
    return reply.type('text/html; charset=utf-8').send(CONSOLE_HTML);
  });
}
