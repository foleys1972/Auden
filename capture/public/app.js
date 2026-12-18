(function () {
  let user = null;
  let page = 0;
  const pageSize = 25;
  let healthPoll = null;
  let pcapPoll = null;
  let healthRowsLocal = [];
  let healthRowsBridge = [];

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];

  async function readJsonFromResponse(res) {
    const text = await res.text();
    const trimmed = text.trim();
    if (trimmed.startsWith('<!') || trimmed.toLowerCase().startsWith('<html')) {
      throw new Error(
        'The server returned HTML instead of JSON. Use the app URL http://127.0.0.1:3030 (or the port in config/admin). Do not open index.html from disk; start the app with run.bat and browse to that address.'
      );
    }
    if (!trimmed) return {};
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('Invalid JSON from server: ' + trimmed.slice(0, 160));
    }
  }

  async function api(path, opts) {
    const o = {
      credentials: 'include',
      ...opts
    };
    if (opts && opts.body && typeof opts.body === 'string') {
      o.headers = { ...o.headers, 'Content-Type': 'application/json' };
    }
    const res = await fetch(path, o);
    const data = await readJsonFromResponse(res);
    if (res.status === 401) {
      logout();
      throw new Error('Session expired');
    }
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  function logout() {
    fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
    user = null;
    $('#login-page').classList.remove('hidden');
    $('#app-shell').classList.add('hidden');
  }

  function showBanner(id, text, isErr) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'banner ' + (isErr ? 'err' : 'ok');
    el.classList.remove('hidden');
  }

  function hideBanner(id) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }

  async function login(ev) {
    ev.preventDefault();
    hideBanner('#login-banner');
    const email = $('#login-email').value.trim();
    const password = $('#login-password').value;
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await readJsonFromResponse(res);
      if (!res.ok) {
        showBanner('#login-banner', data.error || 'Login failed', true);
        return;
      }
      user = data.user;
      $('#login-page').classList.add('hidden');
      $('#app-shell').classList.remove('hidden');
      $('#user-email').textContent = user.email;
      $('#user-role').textContent = user.role;
      setupNav();
      showView('recordings');
    } catch (e) {
      showBanner('#login-banner', String(e.message || e), true);
    }
  }

  function healthBadgeClass(st) {
    const s = String(st || '').toLowerCase();
    if (s === 'up') return 'ok';
    if (s === 'degraded') return 'degraded';
    if (s === 'down') return 'down';
    return 'hold';
  }

  function truncateDetailText(s, max) {
    const t = String(s || '');
    if (t.length <= max) return t;
    return t.slice(0, max - 1) + '…';
  }

  function openHealthDetailModal(row) {
    const title = $('#health-detail-title');
    const pre = $('#health-detail-pre');
    if (title) title.textContent = row && row.label ? row.label : 'Service details';
    if (pre) pre.textContent = JSON.stringify(row, null, 2);
    const m = $('#health-detail-modal');
    if (m) {
      m.classList.remove('hidden');
      m.setAttribute('aria-hidden', 'false');
    }
  }

  function closeHealthDetailModal() {
    const m = $('#health-detail-modal');
    if (m) {
      m.classList.add('hidden');
      m.setAttribute('aria-hidden', 'true');
    }
  }

  function renderHealthTable(tbody, services, tableKey) {
    if (!tableKey) tableKey = 'local';
    const list = services || [];
    if (tableKey === 'bridge') healthRowsBridge = list;
    else healthRowsLocal = list;
    if (!tbody) return;
    tbody.innerHTML = '';
    list.forEach(function (row, idx) {
      const tr = document.createElement('tr');
      const bc = healthBadgeClass(row.status);
      const det = row.detail != null ? String(row.detail) : '';
      const detShow = det ? truncateDetailText(det, 96) : '—';
      tr.innerHTML =
        '<td>' +
        escapeHtml(row.label) +
        '</td><td><span class="badge ' +
        bc +
        '">' +
        escapeHtml(row.status) +
        '</span></td><td class="mono small health-detail-truncate">' +
        escapeHtml(detShow) +
        '</td><td>' +
        (row.latency_ms != null ? row.latency_ms + ' ms' : '—') +
        '</td><td><button type="button" class="btn small" data-health-detail="' +
        idx +
        '" data-table="' +
        tableKey +
        '">Details</button></td>';
      const tdDet = tr.querySelector('.health-detail-truncate');
      if (tdDet && det) tdDet.title = det;
      tbody.appendChild(tr);
    });
  }

  function stopHealthPoll() {
    if (healthPoll) clearInterval(healthPoll);
    healthPoll = null;
  }

  function stopPcapPoll() {
    if (pcapPoll) clearInterval(pcapPoll);
    pcapPoll = null;
  }

  function startPcapPoll() {
    stopPcapPoll();
    const el = $('#pcap-auto');
    if (!el || !el.checked) return;
    pcapPoll = setInterval(function () {
      loadPcapIngest();
    }, 5000);
  }

  function startHealthPoll() {
    stopHealthPoll();
    const el = $('#health-auto');
    if (!el || !el.checked) return;
    healthPoll = setInterval(function () {
      loadHealth();
    }, 15000);
  }

  function renderPcapEvents(events) {
    const list = events || [];
    return list
      .map(function (ev) {
        var line = ev.ts + ' [' + (ev.phase || '') + '] ' + (ev.message || '');
        if (ev.callId) line += '\n  call-id: ' + ev.callId;
        if (ev.pcapFiles && ev.pcapFiles.length) line += '\n  pcaps: ' + ev.pcapFiles.join(', ');
        if (ev.recordingId != null) line += '\n  recording id: ' + ev.recordingId;
        if (ev.stderrTail) line += '\n  --- ffmpeg / ffprobe (stderr tail) ---\n' + ev.stderrTail;
        return line;
      })
      .join('\n\n');
  }

  function renderPcapActivityPanel(data) {
    const dirs =
      (data.scanDirsResolved && data.scanDirsResolved.length && data.scanDirsResolved.join(', ')) ||
      (data.expandedDirs && data.expandedDirs.length && data.expandedDirs.join(', ')) ||
      '(see config)';
    const w = data.watch || {};
    const watchLine =
      w.enabled === false
        ? 'Folder watch: off in config.'
        : 'Folder watch: on · debounce ' +
          (w.debounceMs != null ? w.debounceMs : '—') +
          ' ms · polling ' +
          (w.usePolling ? 'on' : 'off');
    var header =
      '— ' +
      watchLine +
      ' —\nMonitored paths: ' +
      dirs +
      '\n— Events (newest first; in-memory only, lost on restart) —\n\n';
    const evs = data.recentEvents || [];
    if (evs.length) {
      return header + renderPcapEvents(evs);
    }
    return (
      header +
      (w.enabled !== false
        ? 'No events in memory yet. After startup you should see [watch_started] here; if this line stays empty, click Refresh or open docker compose logs siprec -f. When .pcap files appear in the folders above, watch_trigger / ingest lines show here.'
        : 'No events yet. Enable recordings.watch in config and restart, or complete a SIPREC call for ingest steps.')
    );
  }

  async function loadPcapIngest() {
    hideBanner('#pcap-banner');
    try {
      const data = await api('/api/pcap-ingest');
      var dirLine = $('#pcap-dir-line');
      var hint = $('#pcap-spool-hint');
      var tbody = $('#pcap-table-body');
      if (!tbody) return;
      tbody.innerHTML = '';
      var wline = $('#pcap-watch-line');
      if (data.watch) {
        if (wline) {
          var poll = data.watch.usePolling ? 'polling on' : 'polling off';
          wline.textContent = data.watch.enabled
            ? 'Folder watch: on · ' + poll + ' (default is polling on; set CHOKIDAR_USEPOLLING=0 to disable)'
            : 'Folder watch: off (recordings.watch.enabled = false)';
        }
      }
      if (!data.configured) {
        if (dirLine) dirLine.textContent = 'No recording dirs in config.';
        if (hint) {
          hint.textContent =
            data.scanHint ||
            'Set recordings.rtpengineRecordingDirs in local.json and mount matching Docker volumes on the siprec container.';
        }
      } else {
        var dirs = data.dirs || [];
        if (dirLine) dirLine.textContent = dirs.length ? dirs.join(' · ') : data.dir || '';
        var ds = data.dirStatus || [];
        var bad = ds.filter(function (d) {
          return d.exists === false || d.error;
        });
        if (hint) {
          if (data.scanHint) {
            hint.textContent = data.scanHint;
          } else if (bad.length) {
            hint.textContent =
              'Some paths are missing or unreadable: ' +
              bad
                .map(function (d) {
                  return d.path + (d.error ? ' (' + d.error + ')' : ' (missing)');
                })
                .join('; ');
          } else {
            var n = (data.files || []).length;
            var nd = ds.length;
            if (n === 0 && nd > 0) {
              hint.textContent =
                'No .pcap / .pcapng files found (recursive scan) under ' +
                nd +
                ' director' +
                (nd === 1 ? 'y' : 'ies') +
                '. That is normal until rtpengine writes captures here. Confirm the same Docker volumes as rtpengine, PCAP path under /rtpengine-tmp/pcaps or /recordings, and that calls carry media so rtpengine can record.';
            } else {
              hint.textContent =
                n +
                ' PCAP file(s) in ' +
                nd +
                ' director' +
                (nd === 1 ? 'y' : 'ies') +
                '.';
            }
          }
        }
      }
      (data.files || []).forEach(function (f) {
        var tr = document.createElement('tr');
        var dirCell = f.dir ? escapeHtml(f.dir) : '—';
        tr.innerHTML =
          '<td class="mono small-dir">' +
          dirCell +
          '</td><td class="mono">' +
          escapeHtml(f.name) +
          '</td><td>' +
          (f.size != null ? f.size + ' B' : '—') +
          '</td><td>' +
          escapeHtml(fmtDate(f.mtime)) +
          '</td>';
        tbody.appendChild(tr);
      });
      var logEl = $('#pcap-events');
      if (logEl) {
        logEl.textContent = renderPcapActivityPanel(data);
      }
      try {
        await loadRecordingDirsState();
      } catch (e2) {
        const sum = $('#pcap-dirs-summary');
        if (sum) sum.textContent = 'Could not load folder settings: ' + String(e2.message || e2);
      }
    } catch (e) {
      showBanner('#pcap-banner', String(e.message || e), true);
    }
  }

  let pcapPendingDirs = [];
  let metaPendingDirs = [];
  let pcapCanEditDirs = false;
  let pcapBrowseLast = null;
  let pcapBrowseTarget = 'pcap';

  function addPendingPath(absPath, target) {
    if (!absPath) return;
    const isMeta = target === 'metadata';
    const arr = isMeta ? metaPendingDirs : pcapPendingDirs;
    if (arr.indexOf(absPath) !== -1) return;
    arr.push(absPath);
    if (isMeta) renderMetaDirChips();
    else renderPcapDirChips();
  }

  function renderDirChips(ulSel, arr, target) {
    const ul = $(ulSel);
    if (!ul) return;
    ul.innerHTML = '';
    if (!arr.length) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = '(none — defaults)';
      ul.appendChild(li);
      return;
    }
    arr.forEach(function (p) {
      const li = document.createElement('li');
      li.className = 'mono';
      const span = document.createElement('span');
      span.textContent = p;
      li.appendChild(span);
      if (pcapCanEditDirs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn small chip-remove';
        btn.setAttribute('aria-label', 'Remove');
        btn.textContent = '×';
        btn.addEventListener('click', function () {
          if (target === 'metadata') {
            metaPendingDirs = metaPendingDirs.filter(function (x) {
              return x !== p;
            });
            renderMetaDirChips();
          } else {
            pcapPendingDirs = pcapPendingDirs.filter(function (x) {
              return x !== p;
            });
            renderPcapDirChips();
          }
        });
        li.appendChild(document.createTextNode(' '));
        li.appendChild(btn);
      }
      ul.appendChild(li);
    });
  }

  function renderPcapDirChips() {
    renderDirChips('#pcap-dirs-selected', pcapPendingDirs, 'pcap');
  }

  function renderMetaDirChips() {
    renderDirChips('#pcap-meta-dirs-selected', metaPendingDirs, 'metadata');
  }

  async function loadRecordingDirsState() {
    const sum = $('#pcap-dirs-summary');
    const canEditEl = $('#pcap-dirs-canedit');
    const browsePcap = $('#btn-pcap-browse-pcap');
    const browseMeta = $('#btn-pcap-browse-metadata');
    const defBtn = $('#btn-pcap-dirs-defaults');
    const saveBtn = $('#btn-pcap-dirs-save');
    try {
      const data = await api('/api/recording-dirs');
      pcapCanEditDirs = !!data.canEdit;
      pcapPendingDirs = (data.pcapDirs || data.selectedDirs || []).slice();
      metaPendingDirs = (data.metadataDirs || data.selectedMetadataDirs || []).slice();
      renderPcapDirChips();
      renderMetaDirChips();
      if (sum) {
        const ep = (data.effectivePcapDirs || data.effectiveDirs || []).join(' · ');
        const emList = data.effectiveMetadataDirs || [];
        const em = emList.length ? emList.join(' · ') : '(walk-up from PCAP path only)';
        let html =
          '<strong>PCAP</strong> — ' +
          escapeHtml(ep) +
          '<br /><strong>Metadata</strong> — ' +
          escapeHtml(em);
        if (data.overrideActive) {
          html +=
            '<br /><span class="muted">Saved folder selection is active (overrides config-only paths). If the list is wrong, use <strong>Use config defaults</strong>.</span>';
        }
        sum.innerHTML = html;
      }
      if (canEditEl) {
        if (!data.canEdit) {
          canEditEl.textContent = 'Only org admins and super admins can change folder selection.';
          canEditEl.classList.remove('hidden');
        } else {
          canEditEl.classList.add('hidden');
        }
      }
      if (browsePcap) browsePcap.disabled = !data.canEdit;
      if (browseMeta) browseMeta.disabled = !data.canEdit;
      if (defBtn) defBtn.disabled = !data.canEdit;
      if (saveBtn) saveBtn.disabled = !data.canEdit;
    } catch (e) {
      if (sum) sum.textContent = String(e.message || e);
    }
  }

  function closePcapBrowseModal() {
    const m = $('#pcap-browse-modal');
    if (m) {
      m.classList.add('hidden');
      m.setAttribute('aria-hidden', 'true');
    }
    pcapBrowseLast = null;
  }

  function renderBrowseBreadcrumbs(crumbs) {
    const nav = $('#pcap-browse-breadcrumbs');
    if (!nav) return;
    nav.innerHTML = '';
    const parts = crumbs && crumbs.length ? crumbs : [{ label: 'Volumes', path: '' }];
    parts.forEach(function (c, i) {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'browse-sep';
        sep.textContent = '/';
        sep.setAttribute('aria-hidden', 'true');
        nav.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'browse-crumb';
      btn.textContent = c.label;
      btn.title = c.path || 'Volume list';
      btn.addEventListener('click', function () {
        browseTo(c.path != null ? c.path : '');
      });
      nav.appendChild(btn);
    });
  }

  async function browseTo(absPath) {
    const errEl = $('#pcap-browse-error');
    const list = $('#pcap-browse-list');
    const upBtn = $('#btn-pcap-browse-up');
    const addCur = $('#btn-pcap-browse-add-current');
    if (errEl) errEl.classList.add('hidden');
    const q = absPath ? '?path=' + encodeURIComponent(absPath) : '';
    try {
      const data = await api('/api/recording-dirs/browse' + q);
      pcapBrowseLast = data;
      if (data.error) {
        if (errEl) {
          errEl.textContent = data.error;
          errEl.classList.remove('hidden');
        }
        if (list) list.innerHTML = '';
        renderBrowseBreadcrumbs([]);
        return;
      }
      renderBrowseBreadcrumbs(data.breadcrumbs);
      if (upBtn) upBtn.disabled = !!data.atRoot;
      if (addCur) {
        addCur.disabled = !data.current;
      }
      if (list) {
        list.innerHTML = '';
        const entries = data.entries || [];
        if (!entries.length) {
          const empty = document.createElement('li');
          empty.className = 'browse-empty muted';
          empty.textContent = data.atRoot
            ? 'No volume roots are mounted on disk yet. Check Docker mounts and config.'
            : '— Empty folder — click a folder name or row below to go down, or Up / breadcrumbs to go back.';
          list.appendChild(empty);
        }
        entries.forEach(function (ent) {
          const li = document.createElement('li');
          li.className = 'browse-row';
          const main = document.createElement('div');
          main.className = 'browse-row-main';
          const icon = document.createElement('span');
          icon.className = 'browse-folder-icon';
          icon.textContent = '📁';
          icon.setAttribute('aria-hidden', 'true');
          const name = document.createElement('span');
          name.className = 'mono browse-folder-name';
          name.textContent = ent.name;
          main.appendChild(icon);
          main.appendChild(name);
          main.addEventListener('click', function () {
            browseTo(ent.path);
          });
          const addB = document.createElement('button');
          addB.type = 'button';
          addB.className = 'btn small browse-add-btn';
          addB.textContent = 'Add';
          addB.title = 'Add this folder to the selection';
          addB.addEventListener('click', function (ev) {
            ev.stopPropagation();
            addPendingPath(ent.path, pcapBrowseTarget);
          });
          li.appendChild(main);
          li.appendChild(addB);
          li.addEventListener('dblclick', function (ev) {
            if (ev.target.closest('.browse-add-btn')) return;
            browseTo(ent.path);
          });
          list.appendChild(li);
        });
      }
    } catch (e) {
      if (errEl) {
        errEl.textContent = String(e.message || e);
        errEl.classList.remove('hidden');
      }
    }
  }

  function openPcapBrowseModal(target) {
    pcapBrowseTarget = target === 'metadata' ? 'metadata' : 'pcap';
    const title = $('#pcap-browse-title');
    if (title) {
      title.textContent =
        pcapBrowseTarget === 'metadata' ? 'Pick metadata folder' : 'Pick PCAP folder';
    }
    const m = $('#pcap-browse-modal');
    if (m) {
      m.classList.remove('hidden');
      m.setAttribute('aria-hidden', 'false');
    }
    browseTo('');
  }

  async function loadHealth() {
    hideBanner('#health-banner');
    try {
      const data = await api('/api/health/dashboard');
      var meta = '';
      if (data.checked_at) meta += 'Checked ' + data.checked_at;
      if (data.summary_up != null && data.summary_total != null) {
        meta += ' · ' + data.summary_up + '/' + data.summary_total + ' up';
      }
      $('#health-meta').textContent = meta;
      renderHealthTable($('#health-local-body'), data.services, 'local');
      var bridge = data.bridge;
      var card = $('#health-bridge-card');
      if (bridge && bridge.ok && bridge.payload && bridge.payload.services && bridge.payload.services.length) {
        card.classList.remove('hidden');
        $('#health-bridge-hint').textContent =
          'Source ' + (bridge.source || '') + ' · ' + (bridge.latency_ms != null ? bridge.latency_ms + ' ms' : '');
        renderHealthTable($('#health-bridge-body'), bridge.payload.services, 'bridge');
      } else {
        card.classList.add('hidden');
      }
      var logs = data.log || [];
      var logEl = $('#health-log');
      logEl.textContent = logs.length
        ? logs
            .slice()
            .reverse()
            .map(function (e) {
              return e.ts + ' [' + e.level + '] ' + e.message;
            })
            .join('\n')
        : 'No log entries yet.';
    } catch (e) {
      showBanner('#health-banner', String(e.message || e), true);
    }
  }

  function setupNav() {
    const r = user.role;
    $('#nav-recordings').classList.remove('hidden');
    $('#nav-health').classList.remove('hidden');
    $('#nav-pcap').classList.remove('hidden');
    $('#nav-orgs').classList.toggle('hidden', !['super_admin', 'org_admin'].includes(r));
    $('#nav-users').classList.toggle('hidden', !['super_admin', 'org_admin'].includes(r));
    $('#nav-settings').classList.toggle('hidden', r !== 'super_admin');
    const orgCreate = $('#org-create-wrap');
    if (orgCreate) orgCreate.classList.toggle('hidden', r !== 'super_admin');
    const roleSel = $('#new-user-role');
    if (roleSel) {
      $$('option[value="super_admin"]', roleSel).forEach((opt) => {
        opt.disabled = r !== 'super_admin';
      });
    }
  }

  function showView(name) {
    $$('.view').forEach((v) => v.classList.add('hidden'));
    const v = $('#view-' + name);
    if (v) v.classList.remove('hidden');
    $$('.nav-btn').forEach((b) => b.classList.remove('active'));
    const nb = $('#nav-' + name);
    if (nb) nb.classList.add('active');
    if (name === 'health') {
      loadHealth();
      startHealthPoll();
    } else {
      stopHealthPoll();
    }
    if (name === 'pcap') {
      loadPcapIngest();
      startPcapPoll();
    } else {
      stopPcapPoll();
    }
    if (name === 'recordings') loadRecordings();
    if (name === 'orgs') loadOrgs();
    if (name === 'users') loadUsers();
    if (name === 'settings') loadSettings();
  }

  function escapeHtml(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString();
    } catch (e) {
      return iso;
    }
  }

  async function loadRecordings() {
    hideBanner('#rec-banner');
    const q = $('#filter-q').value.trim();
    const orgId = $('#filter-org').value;
    const from = $('#filter-from').value;
    const to = $('#filter-to').value;
    const off = page * pageSize;
    try {
      const qs = new URLSearchParams({
        q,
        limit: String(pageSize),
        offset: String(off)
      });
      if (orgId) qs.set('orgId', orgId);
      if (from) qs.set('from', new Date(from).toISOString());
      if (to) qs.set('to', new Date(to).toISOString());
      const data = await api('/api/recordings?' + qs.toString());
      const tbody = $('#rec-table-body');
      tbody.innerHTML = '';
      const recs = data.recordings || [];
      const canDl = ['auditor', 'org_admin', 'super_admin'].includes(user.role);
      const canHold = ['org_admin', 'super_admin'].includes(user.role);
      recs.forEach((rec) => {
        const tr = document.createElement('tr');
        const dl = canDl
          ? `<a class="btn small" href="/api/recordings/${rec.id}/download" download="${escapeHtml(rec.filename)}">Download</a>`
          : '';
        const hold = canHold
          ? `<button type="button" class="btn small hold-btn" data-id="${rec.id}" data-on="${rec.legal_hold ? '0' : '1'}">${rec.legal_hold ? 'Release hold' : 'Legal hold'}</button>`
          : '';
        tr.innerHTML = `
          <td>${escapeHtml(rec.filename)}</td>
          <td>${escapeHtml(rec.org_name || '')}</td>
          <td>${escapeHtml(rec.call_id || '—')}</td>
          <td>${fmtDate(rec.created_at)}</td>
          <td>${rec.legal_hold ? '<span class="badge hold">Hold</span>' : '<span class="badge ok">—</span>'}</td>
          <td class="actions">
            <button type="button" class="btn small play-btn" data-id="${rec.id}">Play</button>
            ${dl}
            ${hold}
          </td>`;
        tbody.appendChild(tr);
      });
      $('#pager-info').textContent = `Page ${page + 1} · ${recs.length} rows · ${data.total} total`;
      $('#btn-prev').disabled = page === 0;
      $('#btn-next').disabled = off + recs.length >= data.total;

      tbody.querySelectorAll('.play-btn').forEach((btn) => {
        btn.addEventListener('click', () => playRecording(btn.dataset.id));
      });
      tbody.querySelectorAll('.hold-btn').forEach((btn) => {
        btn.addEventListener('click', () => toggleHold(btn.dataset.id, btn.dataset.on === '1'));
      });

      await populateOrgFilter();
    } catch (e) {
      showBanner('#rec-banner', String(e.message || e), true);
    }
  }

  async function populateOrgFilter() {
    const sel = $('#filter-org');
    const cur = sel.value;
    try {
      const data = await api('/api/orgs');
      sel.innerHTML = '<option value="">All orgs</option>';
      (data.orgs || []).forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.name;
        sel.appendChild(opt);
      });
      sel.value = cur;
    } catch (e) {
      /* ignore */
    }
  }

  function playRecording(id) {
    const wrap = $('#player-wrap');
    const audio = $('#player-audio');
    audio.src = '/api/recordings/' + id + '/stream';
    wrap.classList.remove('hidden');
    audio.play().catch(() => {});
  }

  async function toggleHold(id, on) {
    try {
      await api('/api/recordings/' + id, {
        method: 'PATCH',
        body: JSON.stringify({ legal_hold: on })
      });
      loadRecordings();
    } catch (e) {
      alert(String(e.message || e));
    }
  }

  async function loadOrgs() {
    hideBanner('#org-banner');
    try {
      const data = await api('/api/orgs');
      const ul = $('#org-list');
      ul.innerHTML = '';
      (data.orgs || []).forEach((o) => {
        const li = document.createElement('li');
        li.innerHTML = `<strong>${escapeHtml(o.name)}</strong> · retention ${o.retention_days} days · id ${o.id}`;
        ul.appendChild(li);
      });
      const parentSel = $('#new-org-parent');
      if (parentSel) {
        parentSel.innerHTML = '<option value="">(root)</option>';
        (data.orgs || []).forEach((o) => {
          const opt = document.createElement('option');
          opt.value = o.id;
          opt.textContent = o.name;
          parentSel.appendChild(opt);
        });
      }
    } catch (e) {
      showBanner('#org-banner', String(e.message || e), true);
    }
  }

  async function loadUsers() {
    hideBanner('#users-banner');
    try {
      const data = await api('/api/users');
      const tbody = $('#users-table-body');
      tbody.innerHTML = '';
      (data.users || []).forEach((u) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${escapeHtml(u.email)}</td><td>${escapeHtml(u.role)}</td><td>${escapeHtml(u.org_name)}</td>`;
        tbody.appendChild(tr);
      });
      const orgSel = $('#new-user-org');
      const orgs = await api('/api/orgs');
      orgSel.innerHTML = '';
      (orgs.orgs || []).forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.name;
        orgSel.appendChild(opt);
      });
    } catch (e) {
      showBanner('#users-banner', String(e.message || e), true);
    }
  }

  async function loadSettings() {
    hideBanner('#settings-banner');
    try {
      const data = await api('/api/config');
      $('#cfg-drachtio-host').value = data.drachtio.host;
      $('#cfg-drachtio-port').value = data.drachtio.port;
      $('#cfg-drachtio-secret').value = data.drachtio.secret;
      $('#cfg-rtpe-host').value = data.rtpengine.remote.host;
      $('#cfg-rtpe-port').value = data.rtpengine.remote.port;
      $('#cfg-rtpe-local').value = data.rtpengine.localPort;
      $('#cfg-admin-host').value = data.admin.host;
      $('#cfg-admin-port').value = data.admin.port;
    } catch (e) {
      showBanner('#settings-banner', String(e.message || e), true);
    }
  }

  async function saveSettings(ev) {
    ev.preventDefault();
    const body = {
      drachtio: {
        host: $('#cfg-drachtio-host').value.trim(),
        port: parseInt($('#cfg-drachtio-port').value, 10),
        secret: $('#cfg-drachtio-secret').value
      },
      rtpengine: {
        remote: {
          host: $('#cfg-rtpe-host').value.trim(),
          port: parseInt($('#cfg-rtpe-port').value, 10)
        },
        localPort: parseInt($('#cfg-rtpe-local').value, 10)
      },
      admin: {
        enabled: true,
        host: $('#cfg-admin-host').value.trim(),
        port: parseInt($('#cfg-admin-port').value, 10)
      }
    };
    try {
      const data = await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
      showBanner('#settings-banner', data.message || 'Saved.', false);
    } catch (e) {
      showBanner('#settings-banner', String(e.message || e), true);
    }
  }

  async function createOrg(ev) {
    ev.preventDefault();
    try {
      await api('/api/orgs', {
        method: 'POST',
        body: JSON.stringify({
          name: $('#new-org-name').value.trim(),
          parent_id: $('#new-org-parent').value ? Number($('#new-org-parent').value) : null,
          retention_days: Number($('#new-org-retention').value) || 90
        })
      });
      $('#new-org-name').value = '';
      loadOrgs();
    } catch (e) {
      alert(String(e.message || e));
    }
  }

  async function createUser(ev) {
    ev.preventDefault();
    try {
      await api('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          email: $('#new-user-email').value.trim(),
          password: $('#new-user-password').value,
          role: $('#new-user-role').value,
          org_id: Number($('#new-user-org').value)
        })
      });
      $('#new-user-email').value = '';
      $('#new-user-password').value = '';
      loadUsers();
    } catch (e) {
      alert(String(e.message || e));
    }
  }

  function init() {
    if (window.location.protocol === 'file:') {
      document.body.innerHTML =
        '<div style="font-family:system-ui;padding:2rem;max-width:520px;margin:auto;line-height:1.6">' +
        '<h1>Wrong way to open this app</h1>' +
        '<p>Do not open <code>index.html</code> from disk. Start the SIPREC app (<code>run.bat</code>), then open:</p>' +
        '<p><strong><a href="http://127.0.0.1:3030">http://127.0.0.1:3030</a></strong> (change the port if your admin port is not 3030).</p>' +
        '</div>';
      return;
    }

    $('#login-form').addEventListener('submit', login);
    $('#btn-logout').addEventListener('click', logout);

    $('#nav-recordings').addEventListener('click', () => {
      page = 0;
      showView('recordings');
    });
    $('#nav-health').addEventListener('click', () => showView('health'));
    $('#nav-pcap').addEventListener('click', () => showView('pcap'));
    $('#nav-orgs').addEventListener('click', () => showView('orgs'));
    $('#nav-users').addEventListener('click', () => showView('users'));
    $('#nav-settings').addEventListener('click', () => showView('settings'));

    $('#btn-search').addEventListener('click', () => {
      page = 0;
      loadRecordings();
    });
    $('#btn-prev').addEventListener('click', () => {
      if (page > 0) {
        page--;
        loadRecordings();
      }
    });
    $('#btn-next').addEventListener('click', () => {
      page++;
      loadRecordings();
    });

    $('#settings-form').addEventListener('submit', saveSettings);
    $('#org-form').addEventListener('submit', createOrg);
    $('#user-form').addEventListener('submit', createUser);

    $('#btn-health-refresh').addEventListener('click', () => loadHealth());
    $('#view-health').addEventListener('click', function (ev) {
      const btn = ev.target.closest('[data-health-detail]');
      if (!btn) return;
      const idx = Number(btn.getAttribute('data-health-detail'));
      const tbl = btn.getAttribute('data-table');
      const row = tbl === 'bridge' ? healthRowsBridge[idx] : healthRowsLocal[idx];
      if (row) openHealthDetailModal(row);
    });
    const healthDetailBackdrop = $('#health-detail-backdrop');
    if (healthDetailBackdrop) healthDetailBackdrop.addEventListener('click', closeHealthDetailModal);
    const btnHealthDetailClose = $('#btn-health-detail-close');
    if (btnHealthDetailClose) btnHealthDetailClose.addEventListener('click', closeHealthDetailModal);
    $('#btn-pcap-refresh').addEventListener('click', () => loadPcapIngest());
    const btnBrowsePcap = $('#btn-pcap-browse-pcap');
    if (btnBrowsePcap) btnBrowsePcap.addEventListener('click', () => openPcapBrowseModal('pcap'));
    const btnBrowseMeta = $('#btn-pcap-browse-metadata');
    if (btnBrowseMeta) btnBrowseMeta.addEventListener('click', () => openPcapBrowseModal('metadata'));
    $('#btn-pcap-browse-close').addEventListener('click', () => closePcapBrowseModal());
    const pcapBack = $('#pcap-browse-backdrop');
    if (pcapBack) pcapBack.addEventListener('click', () => closePcapBrowseModal());
    $('#btn-pcap-browse-up').addEventListener('click', () => {
      if (!pcapBrowseLast) return;
      if (pcapBrowseLast.atRoot) return;
      if (pcapBrowseLast.parent) browseTo(pcapBrowseLast.parent);
      else browseTo('');
    });
    $('#btn-pcap-browse-add-current').addEventListener('click', () => {
      if (pcapBrowseLast && pcapBrowseLast.current) addPendingPath(pcapBrowseLast.current, pcapBrowseTarget);
    });
    $('#btn-pcap-dirs-save').addEventListener('click', async () => {
      try {
        await api('/api/recording-dirs', {
          method: 'PUT',
          body: JSON.stringify({ pcapDirs: pcapPendingDirs, metadataDirs: metaPendingDirs })
        });
        closePcapBrowseModal();
        await loadPcapIngest();
      } catch (e) {
        alert(String(e.message || e));
      }
    });
    $('#btn-pcap-dirs-defaults').addEventListener('click', async () => {
      if (!window.confirm('Clear PCAP and metadata folder overrides and use config defaults?')) return;
      try {
        await api('/api/recording-dirs', {
          method: 'PUT',
          body: JSON.stringify({ pcapDirs: [], metadataDirs: [] })
        });
        closePcapBrowseModal();
        await loadPcapIngest();
      } catch (e) {
        alert(String(e.message || e));
      }
    });
    $('#pcap-auto').addEventListener('change', () => {
      if ($('#view-pcap').classList.contains('hidden')) return;
      if ($('#pcap-auto').checked) startPcapPoll();
      else stopPcapPoll();
    });
    $('#health-auto').addEventListener('change', () => {
      if ($('#view-health').classList.contains('hidden')) return;
      if ($('#health-auto').checked) startHealthPoll();
      else stopHealthPoll();
    });

    api('/api/me')
      .then((me) => {
        user = me;
        $('#login-page').classList.add('hidden');
        $('#app-shell').classList.remove('hidden');
        $('#user-email').textContent = me.email;
        $('#user-role').textContent = me.role;
        setupNav();
        showView('recordings');
      })
      .catch(() => {
        $('#login-page').classList.remove('hidden');
        $('#app-shell').classList.add('hidden');
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
