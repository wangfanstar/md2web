(function () {
  'use strict';

  var state = { config: null, csrf: '', authenticated: false, editable: false, busy: false, user: null,
    credentials: {}, defaultCredential: { configured: false, username: '' }, authFingerprint: '', dirty: false, jsonDirty: false, syncStatus: {} };
  function layout(method) { if (window.ConfigLayout && window.ConfigLayout[method]) return window.ConfigLayout[method].apply(null, Array.prototype.slice.call(arguments, 1)); }

  function query(selector, root) {
    return (root || document).querySelector(selector);
  }

  function all(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (char) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char];
    });
  }

  function setStatus(text, isError) {
    if(window.ConfigLayout){layout('notify',text,isError);return;}
    var node = query('[data-status]');
    if (!node) {
      return;
    }
    node.hidden = !text;
    node.className = 'status' + (isError ? ' error' : ' ok');
    node.textContent = text || '';
    var profileStatus = query('[data-profile-status]');
    if (profileStatus) {
      profileStatus.hidden = !text;
      profileStatus.className = node.className;
      profileStatus.textContent = text || '';
    }
  }

  function api(path, options, keepConfig) {
    var requestIdentity=state.authFingerprint;
    var headers = Object.assign({ 'Content-Type': 'application/json' }, (options && options.headers) || {});
    if (state.csrf) {
      headers['X-CSRF-Token'] = state.csrf;
    }
    return fetch(path, Object.assign({}, options, { headers: headers })).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (payload) {
        if((path.indexOf('__config')===0||path.indexOf('__admin/')===0)&&requestIdentity!==state.authFingerprint){var stale=new Error('登录身份已变化，忽略旧请求结果');stale.stale=true;throw stale;}
        if (!response.ok || payload.ok === false) {
          var error = new Error(payload.error || ('HTTP ' + response.status));
          error.status = response.status;
          if((response.status===401||response.status===403)&&path.indexOf('__auth/')!==0&&window.SiteAuth)window.SiteAuth.refresh();
          throw error;
        }
        if (!keepConfig && options && /POST|PUT|DELETE/.test(options.method || '') && path.indexOf('__admin/') === 0) {
          return fetch('__config', {cache:'no-store', headers:headers}).then(function(r){return r.ok?r.json():null;}).then(function(fresh){
            if(fresh&&fresh.config&&state.editable&&state.authFingerprint===requestIdentity){state.config=fresh.config;if(state.draft){state.draft.base.authorization=fresh.config.authorization;state.draft.base.credentials=fresh.config.credentials;state.draft.base.expectedConfigVersion=fresh.config.expectedConfigVersion;captureDraft();}}
            return payload;
          }).catch(function(){return payload;});
        }
        return payload;
      });
    });
  }

  var recordsData=null, recordsIdentity='', recordsPending=false, recordsGeneration=0;
  function clearRecords(){recordsGeneration++;recordsData=null;recordsIdentity='';recordsPending=false;var host=query('[data-records-content]');if(host)host.textContent='';}
  function recordPathCell(path) {
    if (!path) return '—';
    var parts = path.replace(/^\//, '').split('/');
    if (parts.some(function (part) { return !part || part === '.' || part === '..'; }) && path !== '/') {
      return escapeHtml(path);
    }
    var encoded = parts.map(encodeURIComponent).join('/');
    var href = '';
    if (/^md\/.+\.md$/i.test(path)) href = 'html/index_all.html#/' + encoded;
    else if (path === '/') href = 'index.html';
    else if (path.charAt(0) === '/' && /\.html?$/i.test(path)) href = './' + encoded;
    if (!href) return escapeHtml(path);
    var label = path === '/' || path === '/index.html' ? '站点首页' :
      parts[parts.length - 1].replace(/\.md$/i, '');
    return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener" title="' +
      escapeHtml(path) + '">' + escapeHtml(label) + '</a>' +
      '<small class="record-path">' + escapeHtml(path) + '</small>';
  }

  var recordEvents = {
    article_visit: '阅读文章', site_visit: '访问页面', login: '账号登录', admin_login: '管理员登录'
  };

  function renderRecords() {
    var host = query('[data-records-content]');
    if (!state.editable || recordsIdentity !== state.authFingerprint) { host.textContent = ''; return; }
    if (!recordsData) return;
    var terms = query('[data-records-query]').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    var view = query('[data-records-view]').value;
    var scope = query('[data-records-audience]').value;
    var event = query('[data-records-event]').value;
    query('[data-records-detail-filters]').hidden = view !== 'details';
    query('[data-records-rank-filter]').hidden = view !== 'ranking';
    function matches(row) {
      var searchable = [row.client_ip, row.username, row.source, row.path, recordEvents[row.action],
        row.action, row.path === '/' || row.path === '/index.html' ? '站点首页' : ''].join(' ').toLowerCase();
      return terms.every(function (term) { return searchable.indexOf(term) >= 0; });
    }
    function cell(row, key) {
      var value = row[key];
      if (key === 'path') return recordPathCell(value);
      if (key === 'last_at') value = formatTime(value);
      if (key === 'action') value = recordEvents[value] || value;
      if (key === 'result' && value === 'ok') value = '成功';
      return escapeHtml(value === null || value === undefined || value === '' ? '—' : value);
    }
    function table(title, columns, rows) {
      var page = 0, pageSize = 50, pageCount = Math.ceil(rows.length / pageSize);
      var section = document.createElement('section'), heading = document.createElement('h3');
      var body = document.createElement('div'), controls = document.createElement('div');
      heading.textContent = title + '（' + rows.length + ' 条）';
      body.className = 'table-scroll';
      controls.className = 'records-pagination';
      controls.innerHTML = '<button type="button">上一页</button><span role="status"></span><button type="button">下一页</button>';
      var previous = controls.firstElementChild, next = controls.lastElementChild;
      function draw() {
        if (!rows.length) { body.textContent = '没有符合条件的记录。'; return; }
        var offset = page * pageSize;
        body.innerHTML = '<table><thead><tr>' + columns.map(function (column) {
          return '<th scope="col">' + escapeHtml(column[1]) + '</th>';
        }).join('') + '</tr></thead><tbody>' + rows.slice(offset, offset + pageSize).map(function (row) {
          return '<tr>' + columns.map(function (column) {
            return '<td>' + cell(row, column[0]) + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table>';
        controls.children[1].textContent = '第 ' + (page + 1) + ' / ' + pageCount + ' 页';
        previous.disabled = page === 0;
        next.disabled = page + 1 >= pageCount;
      }
      previous.onclick = function () { page--; draw(); };
      next.onclick = function () { page++; draw(); };
      section.appendChild(heading);
      section.appendChild(body);
      if (pageCount > 1) section.appendChild(controls);
      host.appendChild(section);
      draw();
    }
    host.textContent = '';
    if (view === 'details') {
      var rows = recordsData.ips.filter(function (row) {
        return (scope === 'all' || (scope === 'anonymous' ? !!row.anonymous : !row.anonymous)) &&
          (event === 'all' || event === row.action) && matches(row);
      });
      var ipCount = new Set(rows.map(function (row) { return row.client_ip; }).filter(Boolean)).size;
      table('活动明细 · ' + ipCount + ' 个 IP', [['last_at', '最近活动'], ['username', '用户'],
        ['client_ip', 'IP 地址'], ['action', '事件'], ['path', '访问页面 / 文章'],
        ['count', '次数'], ['result', '结果'], ['source', '认证源']], rows);
    } else if (view === 'articles') {
      table('文章访问排行', [['path', '文章'], ['visits', '访问次数'], ['readers', '阅读人数'],
        ['last_at', '最近阅读']], recordsData.articles.filter(matches));
    } else {
      var key = query('[data-records-sort]').value;
      function rank(rows) {
        return rows.slice().sort(function (a, b) {
          return (Number(b[key]) || 0) - (Number(a[key]) || 0) || (Number(b.visits) || 0) - (Number(a.visits) || 0) ||
            String(a.client_ip || a.username || '').localeCompare(String(b.client_ip || b.username || ''));
        }).map(function (row, index) { return Object.assign({ rank: index + 1 }, row); }).filter(matches);
      }
      var columns = [['rank', '排名'], ['username', '用户'], ['source', '认证源'], ['logins', '登录次数'],
        ['visits', '访问次数'], ['articles', '文章总数'], ['last_at', '最近活动']];
      table('IP 排行榜', [columns[0], ['client_ip', 'IP 地址']].concat(columns.slice(1)), rank(recordsData.ip_ranking || []));
      table('账号排行榜', columns, rank(recordsData.users));
    }
  }
  function loadRecords(force){
    if(!state.editable)return;
    if(!force&&recordsIdentity===state.authFingerprint&&recordsData){renderRecords();return;}
    if(recordsPending)return;recordsPending=true;recordsData=null;var generation=recordsGeneration;
    query('[data-records-content]').textContent='正在加载…';
    api('__admin/user-records',{cache:'no-store'}).then(function(data){if(generation!==recordsGeneration)return;recordsIdentity=state.authFingerprint;recordsData=data;renderRecords();}).catch(function(e){if(!e.stale&&generation===recordsGeneration){query('[data-records-content]').textContent='加载失败：'+e.message;}}).finally(function(){if(generation===recordsGeneration)recordsPending=false;});
  }
  if(query('[data-records-refresh]'))query('[data-records-refresh]').onclick=function(){loadRecords(true);};
  if(query('[data-records-query]'))query('[data-records-query]').oninput=renderRecords;
  all('[data-records-view], [data-records-sort], [data-records-audience], [data-records-event]').forEach(function (control) {
    control.onchange = renderRecords;
  });

  function showPanels() {
    var fileMode = window.location.protocol === 'file:';
    query('[data-config-file]').hidden = !fileMode;
    all('[data-config-main]').forEach(function (panel) { panel.hidden = fileMode; });
    query('[data-config-login]').hidden = fileMode || state.authenticated;
    var hint = query('[data-edit-hint]');
    if (hint) {
      hint.hidden = state.editable;
    }
    all('[data-action="save"], [data-action="sync"], [data-action="add-repo"],'
      + ' [data-action="health-all"], [data-action="health-site"],'
      + ' [data-action="repair-site"], [data-action="recreate-site"],'
      + ' [data-action="auth-save"], [data-action="auth-test"],'
      + ' [data-action="default-credential"],'
      + ' [data-action="verify-account"], [data-action="verify-switch"]').forEach(function (button) {
      button.disabled = !state.editable;
    });
    layout('refresh');
  }

  var managementInstalled = false;
  function renderPolicyFields() {
    if(!state.config)return;
    var fields=[['auth','rememberSessionDays','保持登录天数',30],['auth','rememberIdleDays','闲置有效天数',7],
      ['cache','metadataTtlSeconds','元数据缓存秒数',60],['cache','maxEntries','缓存条目上限',256],
      ['cache','maxBytes','缓存容量上限（MiB）',33554432],['uploads','maxFileMB','单文件上传上限（MB，1–500）',500]];
    all('[data-policy-fields]').forEach(function(host){host.innerHTML=fields.filter(function(f){return f[0]===host.getAttribute('data-policy-fields');}).map(function(f){var value=(state.config[f[0]]||{})[f[1]]||f[3];if(f[1]==='maxBytes')value=value/1048576;return '<label>'+f[2]+'<input type="number" min="1"'+(f[0]==='uploads'?' max="500" step="1"':'')+' data-policy="'+f[0]+'.'+f[1]+'" value="'+escapeHtml(value)+'"></label>';}).join('');});
  }
  function installManagement() {
    if (managementInstalled) return;
    managementInstalled = true;
    var panel = query('[data-user-panel]');
    if(!panel)return;
    var cursor = 0, version = '';
    function users() {
      var identity=state.authFingerprint;
      api('__admin/users?cursor=' + cursor + '&query=' + encodeURIComponent(query('[data-user-query]', panel).value)).then(function (data) {
        if(!state.editable||identity!==state.authFingerprint)return;
        version = data.expectedConfigVersion;
        query('[data-users-list]', panel).innerHTML = data.users.map(function (user, index) {
          return '<p data-user-index="' + index + '"><strong>' + escapeHtml(user.username) + '</strong> · '
            + escapeHtml(user.authSourceId) + ' · 最近登录 ' + escapeHtml(user.lastLoginAt || '—')
            + ' · 会话 ' + user.sessionCount + ' <select data-user-role><option value="user"' + (user.role === 'user' ? ' selected' : '')
            + '>普通用户</option><option value="admin"' + (user.role === 'admin' ? ' selected' : '') + '>管理员</option></select>'
            + ' <label><input type="checkbox" data-user-enabled' + (user.enabled ? ' checked' : '') + '>启用</label>'
            + ' <button type="button" data-user-save>保存权限</button> <button type="button" data-user-revoke>强制退出</button></p>';
        }).join('') || '没有匹配用户';
        query('[data-users-next]', panel).hidden = !data.nextCursor;
        query('[data-users-next]', panel).onclick = function () { cursor = data.nextCursor; users(); };
        all('[data-user-index]', panel).forEach(function (row) {
          var user = data.users[Number(row.getAttribute('data-user-index'))];
          function save(revoke) {
            api('__admin/users/' + (revoke ? 'revoke-sessions' : 'permission'), {method: 'POST', body: JSON.stringify({
              authSourceId: user.authSourceId, username: user.username, expectedConfigVersion: version,
              role: query('[data-user-role]', row).value, enabled: query('[data-user-enabled]', row).checked
            })}).then(function () { setStatus('已保存到当前 JSON 方案，权限立即生效'); users(); if(window.SiteAuth)window.SiteAuth.refresh(); }).catch(function (error) { setStatus(error.message, true); });
          }
          query('[data-user-save]', row).onclick = function () { save(false); };
          query('[data-user-revoke]', row).onclick = function () { save(true); };
        });
      }).catch(function (error) { setStatus(error.message, true); });
    }
    query('[data-users-refresh]', panel).onclick = function () { cursor = 0; users(); };
    state.loadUsers = function(){cursor=0;return users();};
    document.addEventListener('click', function (event) {
      var button = event.target.closest('[data-rename-repository]');
      if (!button) return;
      var repo = (state.config.repositories || []).filter(function (r) { return r.id === button.getAttribute('data-rename-repository'); })[0];
      if (!repo) return;
      var name = button.parentNode.querySelector('[data-rename-name]').value.trim();
      if (!name || name === repo.mount.split('/').pop()) return;
      if (!window.confirm(repo.mount + ' → ' + repo.mount.slice(0, repo.mount.lastIndexOf('/') + 1) + name + '\n将同步更新文档历史与旧链接。继续？')) return;
      var bytes = new Uint8Array(16); window.crypto.getRandomValues(bytes);
      api('__admin/repository-rename', {method: 'POST', body: JSON.stringify({repositoryId: repo.id,
        newName: name, expectedMount: repo.mount, expectedConfigVersion: state.config.expectedConfigVersion,
        requestId: Array.prototype.map.call(bytes, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('')
      })}).then(function (data) { setStatus(data.rebuilt ? '文件夹已重命名' : '名称已修改，页面待重建；请保存配置重建'); window.location.reload(); })
        .catch(function (error) { setStatus(error.message, true); });
    });
  }

  function formatBytes(bytes) {
    var value = Number(bytes) || 0;
    if (value < 1024) {
      return value + ' B';
    }
    var units = ['KB', 'MB', 'GB', 'TB'];
    var index = -1;
    do {
      value = value / 1024;
      index += 1;
    } while (value >= 1024 && index < units.length - 1);
    return (value >= 100 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[index];
  }

  function formatTime(value) {
    if (!value) {
      return '';
    }
    var text = String(value);
    var parsed = new Date(text);
    if (!isNaN(parsed.getTime())) {
      return parsed.toLocaleString('zh-CN', { hour12: false });
    }
    return text.replace('T', ' ').replace('Z', '').slice(0, 16);
  }

  function latestUpdateCell(folder) {
    var update = (folder && folder.latestUpdate) || null;
    if (!update) {
      return '<span class="hint">—</span>';
    }
    var author = update.author ? escapeHtml(update.author) : '<span class="hint">—</span>';
    var note = update.source === 'publish'
      ? (update.path ? '最近提交：' + update.path : '最近发布记录')
      : '没有发布记录，按最新文件修改时间';
    return author + '<br><span class="hint" title="' + escapeHtml(note) + '">'
      + escapeHtml(formatTime(update.at)) + '</span>';
  }

  function syncCell(id) {
    var info = state.syncStatus[id];
    if (!state.editable) return '登录管理员后查看';
    if (!info) return '尚无同步记录';
    var frequency = Number(info.intervalSeconds) > 0 ? '每 ' + info.intervalSeconds + ' 秒' : '仅手动更新';
    var status = info.state === 'running' ? '正在同步…' : (info.error ? '更新失败 / 有冲突' : (info.lastSuccessAt ? '已同步' : '尚未同步'));
    return escapeHtml(frequency) + '<br>' + escapeHtml(status) + '<br>' + escapeHtml(formatTime(info.lastSuccessAt) || '尚未成功同步')
      + (info.revision ? '<br><span class="hint">r' + escapeHtml(info.revision) + '</span>' : '')
      + (info.error ? '<br><span class="hint">最近尝试异常：' + escapeHtml(info.error) + '</span>' : '');
  }

  function refreshSyncStatus() {
    if (!state.editable) return Promise.resolve();
    return api('__config/sync-status').then(function (result) {
      state.syncStatus = result.repositories || {};
      all('[data-sync-id]').forEach(function (cell) { cell.innerHTML = syncCell(cell.getAttribute('data-sync-id')); });
    }).catch(function () {
      all('[data-sync-id]').forEach(function (cell) { cell.textContent = '同步记录读取失败，请刷新'; });
    });
  }

  function loadProfiles() {
    var panel = query('[data-profile-panel]');
    if (!panel) return Promise.resolve();
    panel.hidden = !state.editable;
    if (!state.editable) return Promise.resolve();
    return api('__config/profiles').then(function (result) {
      query('[data-profile-select]').innerHTML = result.profiles.map(function (item) {
        var label = item.label && item.label !== item.name ? item.label + '（' + item.name + '）' : item.name;
        return '<option value="' + escapeHtml(item.name) + '"' + (item.name === result.active ? ' selected' : '')
          + '>' + escapeHtml(label) + (item.name === result.active ? ' · 当前默认' : '') + '</option>';
      }).join('');
      var active = result.profiles.filter(function (item) { return item.name === result.active; })[0] || {};
      query('[data-profile-info]').textContent = '当前：docs/html/' + result.active
        + ' · 保存时间：' + (formatTime(active.updatedAt) || '尚未保存');
      query('[data-action="profile-restore"]').disabled = !active.hasPrevious;
    });
  }

  function changeProfile(action) {
    if (!state.editable || state.busy) return;
    if(action==='preview'){
      var selected=query('[data-profile-select]').value;
      return api('__config/profile-content?name='+encodeURIComponent(selected)).then(function(result){layout('preview',result.data,selected);}).catch(function(error){setStatus('预览失败：'+error.message,true);});
    }
    if (action === 'read') {
      if(state.dirty||state.pendingCredentials){setStatus('普通表单或同步凭据仍有待保存修改，请先保存或放弃，再进入 JSON 编辑。',true);return;}
      if (state.jsonDirty && !window.confirm('重新读取将替换编辑框中未保存的 JSON，继续？')) return;
      api('__config/profile-content').then(function (result) {
        query('[data-profile-json]').value = JSON.stringify(result.data, null, 2);
        state.jsonDirty = false;
        layout('jsonMode', true);
        setStatus('已读取当前 JSON；编辑后点击「保存 JSON 并应用」。');
      }).catch(function (error) { setStatus(error.message, true); });
      return;
    }
    if (state.dirty) { setStatus('请先保存当前修改，再切换、复制或恢复方案。', true); return; }
    if (state.jsonDirty && action !== 'write') { setStatus('请先保存 JSON 编辑框中的修改，或重新读取后再切换。', true); return; }
    var name = query(action === 'create' ? '[data-profile-name]' : '[data-profile-select]').value.trim();
    if (action === 'create' && name && name.indexOf('md2web_config') !== 0) name = 'md2web_config_' + name.replace(/\.json$/i, '') + '.json';
    var payload = { action: action, name: name, expectedConfigVersion: (state.config || {}).expectedConfigVersion };
    if (action === 'reload') payload = { action: 'select', name: state.config.profileName, expectedConfigVersion: state.config.expectedConfigVersion };
    if (action === 'write') {
      try { payload.data = JSON.parse(query('[data-profile-json]').value); }
      catch (error) { setStatus('JSON 格式错误：' + error.message, true); return; }
    }
    if (action === 'restore' && !window.confirm('恢复当前配置方案的上一版？仓库文件不会被删除。')) return;
    state.busy = true;
    setStatus('正在应用配置方案并更新站点…');
    api('__config/profiles', { method: 'POST', body: JSON.stringify(payload) })
      .then(function (result) {
        return loadConfig().then(function () {
          setStatus('已应用默认方案：' + result.config.profileName + (result.rebuilt ? '，站点已更新。' : '；请重新构建站点以更新入口页。'));
        });
      }).catch(function (error) { setStatus('配置方案操作失败：' + error.message, true); })
      .then(function () { state.busy = false; });
  }

  function renderAiPanel() {
    var panel = query('[data-ai-panel]');
    if (!panel) return;
    panel.hidden = !state.editable;
    var settings = (state.config.ai || {}).claude || {};
    var form = query('[data-ai-config-form]');
    var schedule = query('[data-code-sync-schedule]');
    if (schedule) schedule.textContent = '';
    if (form) {
      form.textContent = '';
      [
        ['enabled', '启用 AI 问答', 'checkbox', false], ['executable', 'Claude 命令', 'text', 'claude'],
        ['timeoutSeconds', '回答超时（秒）', 'number', 120],
        ['models', '可选模型（逗号分隔，须为服务支持的模型）', 'text', ['sonnet', 'opus', 'haiku']],
        ['codeFolder', '代码根目录', 'text', 'code'],
        ['dailySyncEnabled', '启用每日 SVN 更新', 'checkbox', true],
        ['dailySyncTime', '每日更新时间（北京时间）', 'time', '03:00']
      ].forEach(function (field) {
        var label = document.createElement('label');
        var input = document.createElement('input');
        var key = field[0];
        var value = settings[key] === undefined ? field[3] : settings[key];
        label.textContent = field[1];
        input.type = field[2];
        input.dataset.aiForm = key;
        if (input.type === 'checkbox') input.checked = value;
        else input.value = Array.isArray(value) ? value.join(', ') : value;
        if (key === 'timeoutSeconds') { input.min = 5; input.max = 600; }
        label.appendChild(input);
        (schedule && key.indexOf('dailySync') === 0 ? schedule : form).appendChild(label);
      });
    }
    renderCodeSyncRows(settings);
    renderGtFeedbackPanel();
    var json = query('[data-public-ai-json]');
    if (json) json.value = JSON.stringify({claude: settings}, null, 2);
  }

  function gtfbEffectiveBase(gtfb) {
    var pub = (gtfb && gtfb.publicBaseUrl) ? String(gtfb.publicBaseUrl).trim().replace(/\/+$/, '') : '';
    if (pub) return pub;
    return (window.location && /^https?:/.test(window.location.protocol)) ? window.location.origin : 'http://127.0.0.1:8882';
  }

  function buildGtFeedbackBundle(tokenStr, authorName) {
    var cur = serializeForm().gtFeedback || (state.config && state.config.gtFeedback) || {};
    var base = gtfbEffectiveBase(cur);
    return JSON.stringify({
      type: 'md2web_ai_config',
      baseUrl: base,
      feedbackUrl: base + '/gt_feedback/ai',
      articleUrl: base + '/gt_feedback/ai/md',
      feedbackPageUrl: base + '/html/md2web_feedback.html',
      healthUrl: base + '/gt_feedback/ai/health',
      token: tokenStr || '',
      author: authorName || ''
    }, null, 2);
  }

  function renderGtFeedbackPanel() {
    var form = query('[data-gtfb-form]');
    if (!form || !state.editable) return;
    var gtfb = (state.config && state.config.gtFeedback) || {};
    var aiDocs = gtfb.aiDocs || {};
    form.textContent = '';
    [
      ['enabled', '启用 AI 反馈总开关', 'checkbox', gtfb.enabled !== false],
      ['publicBaseUrl', '对外访问基础网址（留空按访问地址）', 'text', gtfb.publicBaseUrl || ''],
      ['aiDocs.enabled', '启用 AI 总结文章发表', 'checkbox', aiDocs.enabled !== false],
      ['aiDocs.repositoryId', 'AI 文章目标知识库 ID', 'text', aiDocs.repositoryId || 'GT_知识库'],
      ['aiDocs.mount', 'AI 文章归档目录（md/ 下）', 'text', aiDocs.mount || 'md/GT_知识库/AI文档'],
      ['aiDocs.partitionByMonth', '按年月自动分子目录 (YYYY-MM)', 'checkbox', aiDocs.partitionByMonth !== false],
      ['aiDocs.feedbackPer10Min', '反馈限速（次/10分钟，0=不限）', 'number', aiDocs.feedbackPer10Min != null ? aiDocs.feedbackPer10Min : 10],
      ['aiDocs.mdPerHour', '文章发表限速（篇/小时，0=不限）', 'number', aiDocs.mdPerHour != null ? aiDocs.mdPerHour : 3]
    ].forEach(function (spec) {
      var label = document.createElement('label');
      var input = document.createElement('input');
      label.textContent = spec[1];
      input.type = spec[2];
      input.dataset.gtfbField = spec[0];
      if (input.type === 'checkbox') input.checked = Boolean(spec[3]);
      else input.value = spec[3] == null ? '' : String(spec[3]);
      if (input.type === 'number') { input.min = 0; input.max = 100000; }
      if (spec[0] === 'publicBaseUrl') input.placeholder = 'http://10.150.71.102:8882';
      label.appendChild(input);
      form.appendChild(label);
    });
    loadGtFeedbackTokens();
  }

  function loadGtFeedbackTokens() {
    var host = query('[data-gtfb-tok-list]');
    if (!host || !state.editable) return;
    api('__admin/feedback-tokens').then(function (data) {
      var list = (data && Array.isArray(data.tokens)) ? data.tokens : [];
      if (!list.length) {
        host.innerHTML = '<p class="hint">暂无 AI 令牌，点击上方「＋ 生成新令牌」签发后可一键复制到 QLake AI 助手。</p>';
        return;
      }
      host.innerHTML = '<table><thead><tr><th>名称</th><th>前缀</th><th>作者名</th><th>权限</th><th>状态</th><th>操作</th></tr></thead><tbody>' +
        list.map(function (t) {
          var active = t.enabled && !t.revokedAt;
          return '<tr><td>' + escapeHtml(t.name || '') + '</td><td><code>' + escapeHtml(t.prefix || '') + '…</code></td>' +
            '<td>' + escapeHtml(t.authorName || '') + '</td><td><code>' + escapeHtml((t.scopes || []).join(', ')) + '</code></td>' +
            '<td>' + (active ? '有效' : '已撤销') + '</td>' +
            '<td>' + (active ? ('<button type="button" data-gtfb-tok-revoke="' + escapeHtml(String(t.id)) + '">撤销</button>') : '—') + '</td></tr>';
        }).join('') + '</tbody></table>';
    }).catch(function (err) {
      if (!err || !err.stale) host.innerHTML = '<p class="hint">读取令牌列表失败：' + escapeHtml(err && err.message || '') + '</p>';
    });
  }

  function codeSyncRepo(row) {
    var repo = {id: row.dataset.codeSyncRow};
    all('[data-code-field]', row).forEach(function (input) {
      repo[input.dataset.codeField] = input.type === 'checkbox' ? input.checked :
        input.type === 'password' ? input.value : input.value.trim();
    });
    repo.revision = repo.revision || 'HEAD';
    return repo;
  }

  function renderCodeSyncRows(settings) {
    var host = query('[data-code-sync-rows]');
    if (!host) return;
    host.textContent = '';
    if (!state.editable) return;
    var rows = (settings.repositories || []).map(function (repo) {
      var row = document.createElement('fieldset');
      row.className = 'ai-config-form';
      row.dataset.codeSyncRow = repo.id;
      var legend = document.createElement('legend');
      legend.textContent = repo.name || repo.folder || repo.id;
      row.appendChild(legend);
      [
        ['name', '名称', 'text'], ['folder', '代码目录（相对代码根）', 'text'],
        ['url', 'SVN 地址', 'url'], ['revision', '版本（HEAD 或数字）', 'text'],
        ['username', '同步账号（可沿用默认凭据）', 'text'], ['password', '同步密码', 'password'],
        ['dailySync', '此库参与每日自动更新', 'checkbox']
      ].forEach(function (field) {
        var label = document.createElement('label');
        var input = document.createElement('input');
        label.textContent = field[1];
        input.type = field[2];
        input.dataset.codeField = field[0];
        if (input.type === 'checkbox') input.checked = repo.dailySync !== false;
        else input.value = repo[field[0]] || (field[0] === 'revision' ? 'HEAD' : '');
        if (input.type === 'password') input.autocomplete = 'new-password';
        label.appendChild(input);
        row.appendChild(label);
      });
      var actions = document.createElement('div');
      actions.className = 'row';
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = '立即更新 SVN';
      var status = document.createElement('p');
      status.setAttribute('role', 'status');
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '移除配置（保留目录）';
      remove.onclick = function () {
        row.remove();
        if (!host.children.length) host.textContent = '尚未配置代码库。';
        captureDraft();
      };
      actions.append(button, remove, status);
      row.appendChild(actions);
      var url = query('[data-code-field="url"]', row);
      function updateControls() {
        var hasUrl = !!url.value.trim();
        query('[data-code-field="dailySync"]', row).disabled = !hasUrl;
        button.disabled = !hasUrl || !!row.dataset.syncing;
      }
      url.addEventListener('input', updateControls);
      updateControls();
      button.addEventListener('click', function () {
        var current = codeSyncRepo(row);
        var baseline = state.savedCodeSettings || {};
        var saved = (baseline.repositories || []).find(function (item) { return item.id === current.id; });
        if (!saved || !saved.url || (baseline.codeFolder || 'code') !== query('[data-ai-form="codeFolder"]').value.trim() ||
            ['folder', 'url', 'revision', 'username', 'password'].some(function (key) {
              return current[key] !== (saved[key] || (key === 'revision' ? 'HEAD' : ''));
            })) {
          status.textContent = '请先保存代码库配置，再手动更新。';
          return;
        }
        row.dataset.syncing = '1';
        updateControls();
        status.textContent = '正在从 SVN 更新…';
        api('__admin/code-repositories/' + encodeURIComponent(current.id) + '/sync', {
          method: 'POST', body: JSON.stringify({expectedConfigVersion: state.savedCodeVersion})
        }, true).then(function (result) {
          status.textContent = '更新成功 · r' + result.revision;
        }).catch(function (error) {
          if (!error.stale) status.textContent = '更新失败：' + error.message;
        }).then(function () {
          delete row.dataset.syncing;
          updateControls();
        });
      });
      host.appendChild(row);
      return {repo:repo, row:row, status:status};
    });
    if (!rows.length) host.textContent = '尚未配置代码库。';
    if (rows.some(function (item) { return item.repo.url; })) {
      api('__admin/code-repositories?summary=1').then(function (data) {
        rows.forEach(function (item) {
          if (!item.row.isConnected || item.status.textContent) return;
          var record = (data.state || {})[item.repo.id];
          if (!record) return;
          item.status.textContent = [
            record.lastSuccessAt && '上次成功：' + record.lastSuccessAt.slice(0, 16).replace('T', ' ') + '（北京时间）',
            record.error
          ].filter(Boolean).join(' · ');
        });
      }).catch(function () { /* 状态读取失败时仍可保存配置或手动更新。 */ });
    }
  }

  document.addEventListener('click', function (event) {
    if (!event.target.matches || !event.target.matches('[data-add-code-sync]') || !state.editable) return;
    state.config.ai = serializeForm().ai;
    var settings = state.config.ai.claude;
    settings.repositories = settings.repositories || [];
    var number = 1;
    while (settings.repositories.some(function (repo) { return repo.id === 'code-' + number; })) number += 1;
    settings.repositories.push({id:'code-' + number, folder:'code-' + number, revision:'HEAD', dailySync:true});
    renderAiPanel();
    captureDraft();
  });

  document.addEventListener('click',function(event){
    if(!event.target.matches||!event.target.matches('[data-public-ai-read], [data-public-ai-apply]')||!state.editable)return;
    var box=query('[data-public-ai-json]');
    try{
      if(event.target.matches('[data-public-ai-read]')){box.value=JSON.stringify({claude:(serializeForm().ai || {}).claude || {}},null,2);return;}
      var value=JSON.parse(box.value),allowed=['claude'];
      if(!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).some(function(key){return allowed.indexOf(key)<0;}))throw new Error('JSON 必须为 AI 配置对象，不能含未知字段');
      if (value.claude && value.claude.repositories !== undefined &&
          (!Array.isArray(value.claude.repositories) || value.claude.repositories.some(function (repo) {
            return !repo || typeof repo !== 'object' || !repo.id;
          }))) throw new Error('repositories 必须为带 ID 的代码库列表');
      state.config.ai={claude:value.claude||{}};renderAiPanel();
      captureDraft();
      setStatus('公共 AI JSON 已应用，请点击「保存全部修改」写盘。');
    }catch(error){setStatus('公共 AI JSON 无效：'+error.message,true);}
  });

  document.addEventListener('click', function (event) {
    if (!event.target.matches || !state.editable) return;
    if (event.target.matches('[data-gtfb-copy-bundle]')) {
      var text = buildGtFeedbackBundle('', '');
      var hint = query('[data-gtfb-bundle-hint]');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          if (hint) hint.textContent = '已复制连接参数 JSON（不含旧令牌明文；签发新令牌时可连同令牌一起复制）';
        }).catch(function () { if (hint) hint.textContent = text; });
      } else if (hint) { hint.textContent = text; }
      return;
    }
    if (event.target.matches('[data-gtfb-tok-refresh]')) {
      loadGtFeedbackTokens();
      return;
    }
    if (event.target.matches('[data-gtfb-tok-create]')) {
      var nameEl = query('[data-gtfb-tok="name"]');
      var authEl = query('[data-gtfb-tok="authorName"]');
      var daysEl = query('[data-gtfb-tok="expiresDays"]');
      var sfEl = query('[data-gtfb-tok="scopeFeedback"]');
      var smEl = query('[data-gtfb-tok="scopeMd"]');
      var scopes = [];
      if (!sfEl || sfEl.checked) scopes.push('feedback:write');
      if (!smEl || smEl.checked) scopes.push('md:write');
      var ownerId = (window.SiteAuth && window.SiteAuth.snapshot && window.SiteAuth.snapshot().user && window.SiteAuth.snapshot().user.id) || 1;
      var payload = {
        name: (nameEl && nameEl.value.trim()) || 'qlake-ai-workbench',
        ownerUserId: ownerId,
        authorName: (authEl && authEl.value.trim()) || 'AI 助手（QLAKE）',
        scopes: scopes
      };
      var days = Number(daysEl && daysEl.value);
      if (days > 0) payload.expiresDays = days;
      var out = query('[data-gtfb-tok-created]');
      api('__admin/feedback-tokens', { method: 'POST', body: JSON.stringify(payload) }, true).then(function (res) {
        var bundle = buildGtFeedbackBundle(res.token || '', payload.authorName);
        if (out) {
          out.hidden = false;
          out.textContent = '✅ 新令牌已生成（仅展示一次，请立即复制到 QLake AI 助手 → ⚙ 当前配置 → 粘贴 md2web 配置）：\n' + bundle;
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(bundle).catch(function () {});
        }
        loadGtFeedbackTokens();
      }).catch(function (err) {
        setStatus('生成 AI 令牌失败：' + (err && err.message || ''), true);
      });
      return;
    }
    if (event.target.matches('[data-gtfb-tok-revoke]')) {
      var tid = Number(event.target.getAttribute('data-gtfb-tok-revoke'));
      if (!tid || !window.confirm('确认撤销该 AI 令牌？撤销后外部 AI 助手将无法继续提交。')) return;
      api('__admin/feedback-tokens/revoke', { method: 'POST', body: JSON.stringify({ id: tid }) }, true).then(function () {
        setStatus('已撤销 AI 令牌 #' + tid);
        loadGtFeedbackTokens();
      }).catch(function (err) {
        setStatus('撤销 AI 令牌失败：' + (err && err.message || ''), true);
      });
    }
  });

  function rememberCredential(id, username, password) {
    if (!state.config) return;
    state.config.credentials = state.config.credentials || {};
    state.config.credentials[id] = { username: username, password: password };
  }

  function initialBadge(item, svnEnabled) {
    if (!item.id) {
      return '（未配置）';
    }
    if (!svnEnabled) {
      return '（本地模式）';
    }
    return state.editable ? '（待检查）' : '（登录管理员后自动检查）';
  }

  function sizeCell(folder) {
    if (!folder) {
      return '<span class="hint">—</span>';
    }
    var lines = ['<strong>' + formatBytes(folder.sizeBytes) + '</strong>'
      + ' <span class="hint">共 ' + (folder.files || 0) + ' 个文件</span>'];
    lines.push('<span class="hint">文档 ' + (folder.mdFiles || 0) + ' 个 · '
      + formatBytes(folder.mdBytes || 0) + '</span>');
    lines.push('<span class="hint">附件 ' + (folder.otherFiles || 0) + ' 个 · '
      + formatBytes(folder.otherBytes || 0) + '</span>');
    if (folder.subfolders) {
      lines.push('<span class="hint" title="子文件夹内的文件已计入上面的文档/附件">子文件夹 '
        + folder.subfolders + ' 个（含 ' + (folder.nestedFiles || 0) + ' 个文件 · '
        + formatBytes(folder.nestedBytes || 0) + '）</span>');
    }
    return lines.join('<br>');
  }

  function linkStatusText(item, folder) {
    var sourceMode = item.sourceMode || (item.id ? 'svn' : 'local');
    if (sourceMode !== 'symlink') {
      return '';
    }
    if (!item.linkTarget) {
      return '尚未填写目标目录：填写后保存，再点「创建链接」。';
    }
    var exists = item.linkExists !== undefined ? item.linkExists
      : (folder && folder.linkExists !== undefined ? folder.linkExists : null);
    if (exists === false) {
      return '链接失效：目标目录不存在或不可访问（' + item.linkTarget + '）。';
    }
    if (exists === true) {
      return '已连接：' + item.linkTarget + '（只读）';
    }
    return '目标：' + item.linkTarget;
  }

  function repoRow(repo, folder, index) {
    var item = repo || {};
    var disabled = state.editable ? '' : ' disabled';
    var pair = 'repo-' + index;
    var interval = item.syncIntervalSeconds === null || item.syncIntervalSeconds === undefined
      ? '' : String(item.syncIntervalSeconds);
    var mount = (folder && folder.path) || item.mount || '';
    var manual = !folder;
    var sourceMode = item.sourceMode || (item.id ? 'svn' : 'local');
    var svnEnabled = sourceMode === 'svn';
    var credential = credentialInfo(item.id);
    // 入口页命名：已配置仓库用仓库 ID；未配置文件夹用文件夹名（与构建生成规则一致）
    var linkKey = item.id || (folder && folder.name) || '';
    if (folder) {
      if (!item.linkTarget) { item.linkTarget = folder.linkTarget || ''; }
      if (item.linkExists === undefined) { item.linkExists = folder.linkExists; }
      if (item.sourceMode === undefined && folder.sourceMode) { item.sourceMode = folder.sourceMode; }
      sourceMode = item.sourceMode || (item.id ? 'svn' : 'local');
      svnEnabled = sourceMode === 'svn';
    }
    var allow = !(item.allowCommit === false || item.readOnly);
    return [
      '<tr data-repo-row data-pair="' + pair + '" data-mount="' + escapeHtml(mount) + '"'
        + ' data-name="' + escapeHtml((folder && folder.name) || '') + '" data-source-mode="' + sourceMode + '" data-saved-id="' + escapeHtml(item.id || '') + '">',
      '<td><a data-repo-label href="' + escapeHtml(entryPage(linkKey || item.id || 'all')) + '">' + escapeHtml(item.displayName || (folder && folder.name) || item.id || '新仓库') + '</a><code class="repo-path">' + escapeHtml(mount) + '</code></td>',
      '<td data-source-label>' + (sourceMode === 'svn' ? 'SVN 库' : sourceMode === 'symlink' ? '软链接' : '本地文件夹') + '</td>',
      '<td data-group-label>' + escapeHtml(folderGroup(mount)) + '</td>',
      '<td><span class="repo-health" data-health-badge>' + initialBadge(item, svnEnabled) + '</span></td>',
      '<td class="repo-stat">' + latestUpdateCell(folder) + '</td>',
      '<td class="repo-stat">' + sizeCell(folder) + '</td>',
      '<td><button type="button" data-edit-repo>编辑</button></td>',
      '</tr>',
      '<tr data-pair-detail="' + pair + '" hidden><td colspan="7"><div class="repo-detail">',
      '<h3>基本设置</h3>',
      '<label class="repo-field">实际目录<input type="text" data-repo="mount" value="' + escapeHtml(mount) + '" placeholder="md/文件夹名"' + (item.id || folder ? ' readonly' : '') + disabled + '></label>',
      '<label class="repo-field">显示名称<input data-repo="displayName" value="' + escapeHtml(item.displayName || '') + '"' + disabled + '></label>',
      '<label class="repo-field">分组<input data-folder-group="' + escapeHtml(mount) + '" value="' + escapeHtml(folderGroup(mount)) + '"' + disabled + '></label>',
      '<label class="repo-field">来源类型<select data-repo="sourceMode" data-previous-mode="' + sourceMode + '"' + disabled + '><option value="svn"' + (sourceMode === 'svn' ? ' selected' : '') + '>SVN 库</option><option value="local"' + (sourceMode === 'local' ? ' selected' : '') + '>本地文件夹</option><option value="symlink"' + (sourceMode === 'symlink' ? ' selected' : '') + '>软链接</option></select></label>',
      '<p class="hint"><a href="#tab=accounts&section=default-credential">管理全站默认同步账号</a> · 普通字段待全局保存</p>',
      '<input type="hidden" data-repo="id" value="' + escapeHtml(item.id || '') + '">',
      '<label class="repo-field repo-field-url" data-source-field="svn"' + (svnEnabled ? '' : ' hidden')
        + '><span>SVN 地址</span><input type="text" data-repo="url" value="' + escapeHtml(item.url)
        + '" placeholder="https://svn.example.com/svn/xxx/trunk/docs/"' + disabled + '></label>',
      '<label class="repo-field repo-field-link-target" data-source-field="symlink"'
        + (sourceMode === 'symlink' ? '' : ' hidden')
        + '><span>软链接目标目录</span><input type="text" data-repo="linkTarget" value="' + escapeHtml(item.linkTarget || '')
        + '" placeholder="D:/共享文档/项目资料"' + disabled + '></label>',
      '<label class="repo-field repo-field-interval" data-source-field="svn"' + (svnEnabled ? '' : ' hidden')
        + '><span>更新频率（秒）</span><input type="number" min="0" step="30" data-repo="syncIntervalSeconds" value="'
        + escapeHtml(interval) + '" placeholder="默认"' + disabled + '></label>',
      '<div class="repo-credential" data-source-field="svn"' + (svnEnabled ? '' : ' hidden') + '>',
      '<label class="repo-field"><span>同步账号</span><input type="text" data-repo="credUsername" placeholder="SVN 用户名" autocomplete="off" value="'
        + escapeHtml(credential.username) + '"' + disabled + '></label>',
      '<label class="repo-field"><span>密码</span><input type="password" data-repo="credPassword" placeholder="SVN 密码" autocomplete="new-password" value="'
        + escapeHtml(storedCredentialField(item.id, 'password')) + '"' + disabled + '></label>',
      '<div class="repo-credential-actions">',
      '<button type="button" data-action="repo-credential"' + disabled + '>保存凭据</button>',
      '<span class="hint repo-credential-status' + (credential.cls ? ' ' + credential.cls : '') + '">'
        + escapeHtml(credential.status) + '</span>',
      '</div>',
      '</div>',
      '<div class="repo-link-box" data-source-field="symlink"' + (sourceMode === 'symlink' ? '' : ' hidden') + '>',
      '<button type="button" data-action="link-check"' + disabled + '>检查连接</button>',
      '<button type="button" data-action="link-create"' + disabled + '>创建链接</button>',
      '<button type="button" data-action="link-remove"' + disabled + '>移除链接</button>',
      '<span class="hint" data-link-status>' + linkStatusText(item, folder) + '</span>',
      '<span class="hint">软链接默认只读；勾选「允许在线修改」后网页会直接写入目标目录。</span>',
      '</div>',
      '<div class="repo-flags">',
      '<label class="flag" title="' + (sourceMode === 'svn'
        ? '勾选后允许登录用户把草稿合入 SVN 库；取消勾选则网页只读，内容由服务器定时同步更新'
        : sourceMode === 'symlink' ? '默认只读；勾选后网页的保存/新建/移动/删除会直接写入软链接目标目录，请谨慎开启'
        : '勾选后允许登录用户在线编辑并发布到本地库；取消勾选则网页只读，内容由服务器自动更新') + '">'
        + '<input type="checkbox" data-repo="allowCommit"'
        + (allow ? ' checked' : '') + disabled + '>'
        + (sourceMode === 'svn' ? '允许合入 SVN 库' : '允许在线修改') + '</label>',
      '<span class="hint perm-hint" data-perm-hint>'
        + (allow ? ''
          : (sourceMode === 'symlink' ? '未勾选：软链接只读，网页不会修改目标目录'
          : '未勾选：网页为只读，内容由服务器自动更新')) + '</span>',
      '</div>',
      '</div>',
      '<h3>运行状态</h3><p data-sync-id="' + escapeHtml(item.id || '') + '">' + (svnEnabled ? syncCell(item.id) : '本地文件夹不连接 SVN') + '</p>',
      '<details class="repo-maintenance"><summary>高级与维护</summary><p>稳定 ID：<code>' + escapeHtml(item.id || '保存后生成') + '</code></p>',
      '<div class="actions">'
        + '<button type="button" data-source-field="svn"' + (svnEnabled ? '' : ' hidden') + ' data-action="health"' + disabled + '>检查</button>'
        + '<button type="button" data-source-field="svn"' + (svnEnabled ? '' : ' hidden') + ' data-action="repair"' + disabled + '>修复</button>'
        + '<button type="button" data-source-field="svn"' + (svnEnabled ? '' : ' hidden') + ' data-action="recreate"' + disabled + '>删除重建</button>'
        + '<button type="button" data-source-field="svn"' + (svnEnabled ? '' : ' hidden') + ' data-action="provision"' + disabled + '>创建并拉取</button>'
        + '<button type="button" class="danger" data-action="remove-repo"' + disabled + '>移除映射</button>'
        + '</div>'
        + (item.id ? '<label>新的文件夹名称<input data-rename-name value="' + escapeHtml(mount.split('/').pop()) + '"' + disabled + '><button type="button" data-rename-repository="' + escapeHtml(item.id) + '"' + disabled + '>执行文件夹重命名</button></label>' : '')
        + (item.id || folder ? '<button type="button" class="danger" data-action="delete-repo" data-repo-id="' + escapeHtml(item.id || '') + '" data-repo-mount="' + escapeHtml(mount) + '"' + disabled + '>删除仓库（移入回收站）</button>' : '')
        + '</details></td></tr>'
    ].join('');
  }

  function renderRepos() {
    if((state.dirty||state.pendingCredentials) && state.draft)return;
    layout('beforeRender');
    var body = query('[data-repo-rows]');
    if (!body) {
      return;
    }
    var repos = (state.config && state.config.repositories) || [];
    var folders = state.folders || [];
    var used = {};
    var rows = [];
    var index = 0;
    folders.forEach(function (folder) {
      var repo = null;
      for (var i = 0; i < repos.length; i += 1) {
        if (repos[i].mount === folder.path) {
          repo = repos[i];
          used[repos[i].mount] = true;
          break;
        }
      }
      rows.push(repoRow(repo, folder, index));
      index += 1;
    });
    repos.forEach(function (repo) {
      if (!used[repo.mount]) {
        rows.push(repoRow(repo, null, index));
        index += 1;
      }
    });
    body.innerHTML = rows.join('')
      || '<tr><td colspan="8" class="hint">docs/md 下还没有文件夹，可先用编辑器右键新建文件夹。</td></tr>';
    layout('repositoriesRendered');
  }

  function pairOf(node) {
    var row = node.closest ? (node.closest('[data-pair-detail]') || node.closest('[data-repo-row]')) : null;
    if (!row) {
      return null;
    }
    var pair = row.getAttribute('data-pair') || row.getAttribute('data-pair-detail');
    return {
      summary: query('[data-repo-row][data-pair="' + pair + '"]'),
      detail: query('[data-pair-detail="' + pair + '"]')
    };
  }

  function pairField(entry, name) {
    var input = entry && entry.detail ? entry.detail.querySelector('[data-repo="' + name + '"]') : null;
    if (!input && entry && entry.summary) input = entry.summary.querySelector('[data-repo="' + name + '"]');
    return input ? input.value.trim() : '';
  }

  function rowForRepoId(repoId) {
    var rows = all('[data-repo-row]');
    for (var index = 0; index < rows.length; index += 1) {
      var entry = pairOf(rows[index]);
      if (entry && pairField(entry, 'id') === repoId) {
        return entry;
      }
    }
    return null;
  }

  function updateSummary(entry) {
    if (!entry || !entry.summary) {
      return;
    }
    var id = pairField(entry, 'id') || entry.summary.getAttribute('data-name') || '';
    var toggle = (entry.detail && entry.detail.querySelector('[data-repo="sourceMode"]')) || entry.summary.querySelector('[data-repo="sourceMode"]');
    var label=entry.summary.querySelector('[data-repo-label]'),source=entry.summary.querySelector('[data-source-label]'),group=entry.summary.querySelector('[data-group-label]');
    if(label)label.textContent=pairField(entry,'displayName')||entry.summary.getAttribute('data-name')||pairField(entry,'mount')||'新仓库';
    if(toggle){entry.summary.setAttribute('data-source-mode',toggle.value);if(source)source.textContent=toggle.value==='svn'?'SVN 库':toggle.value==='symlink'?'软链接':'本地文件夹';}
    var groupField=entry.detail&&entry.detail.querySelector('[data-folder-group]');if(group&&groupField)group.textContent=groupField.value||'默认';
    var linkCell = entry.summary.querySelector('[data-entry-cell]');
    if (linkCell) {
      linkCell.innerHTML = id
        ? '<a class="entry-link" href="' + escapeHtml(entryPage(id)) + '" target="_blank"'
          + ' rel="noopener" title="打开该文件夹的入口页">' + escapeHtml(entryPage(id)) + '</a>'
        : '<span class="hint">—</span>';
    }
    var repoId = pairField(entry, 'id');
    var modeCell = entry.summary.querySelector('[data-mode-cell]');
    if (modeCell) {
        modeCell.textContent = repoId && toggle && toggle.value !== 'svn' ? (toggle.value === 'symlink' ? '软链接：' : '本地模式：') + repoId : '';
    }
  }

  function normalizeMount(value) {
    var mount = String(value || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return mount && mount !== 'md' && mount.indexOf('md/') !== 0 ? 'md/' + mount : mount;
  }

  // 分组键必须规范为 md/...：包含未生成仓库映射的行，跳过已移除的行
  function collectFolderGroups() {
    var groups = {};
    all('[data-repo-row]').forEach(function (row) {
      if (row.getAttribute('data-repo-removed') === '1') {
        return;
      }
      var entry = pairOf(row);
      var mountField = row.querySelector('[data-repo="mount"]');
      var mount = normalizeMount((mountField ? mountField.value.trim() : '')
        || pairField(entry, 'mount') || row.getAttribute('data-mount') || '');
      if (!mount || mount === 'md' || mount.indexOf('md/') !== 0) {
        return;
      }
      var groupInput = row.querySelector('[data-folder-group]') || (entry.detail && entry.detail.querySelector('[data-folder-group]'));
      groups[mount] = (groupInput ? groupInput.value.trim() : '') || '默认';
    });
    return groups;
  }


  function readRepos() {
    var usedIds = Object.create(null);
    usedIds['site-backup'] = true;
    usedIds['__default__'] = true;  // 默认同步凭据的保留 id，自动生成仓库 ID 时避开
    var existing = (state.config && state.config.repositories) || [];
    existing.forEach(function (item) { if (item.id) { usedIds[item.id] = true; } });
    return all('[data-repo-row]').map(function (row) {
      var entry = pairOf(row);
      var sourceField = row.querySelector('[data-repo="sourceMode"]') || (entry.detail && entry.detail.querySelector('[data-repo="sourceMode"]'));
      var sourceMode = sourceField ? sourceField.value : 'local';
      var svnEnabled = sourceMode === 'svn';
      var interval = pairField(entry, 'syncIntervalSeconds');
      var allow = !!(entry && entry.detail.querySelector('[data-repo="allowCommit"]').checked);
      // 新建仓库的 mount 输入在摘要行，已有文件夹的 mount 隐藏输入在明细行。
      var mountField = row.querySelector('[data-repo="mount"]');
      var mount = (mountField ? mountField.value.trim() : '') || pairField(entry, 'mount')
        || row.getAttribute('data-mount') || '';
      if (!mount) {
        mount = row.getAttribute('data-mount') || '';
      }
      mount = normalizeMount(mount);
      var groupInput = row.querySelector('[data-folder-group]') || (entry.detail && entry.detail.querySelector('[data-folder-group]'));
      // 仓库 ID 一律由系统生成：既有仓库沿用保存的 ID，新文件夹按名称生成（本地/SVN 一致）
      var repoId = pairField(entry, 'id');
      if (row.getAttribute('data-repo-removed') === '1') {
        return null;
      }
      if (!repoId) {
        var folderName = row.getAttribute('data-name') || mount.replace(/^md\//, '');
        repoId = folderName ? slugId(folderName) : '';
        var baseId = repoId;
        var suffix = 2;
        while (repoId && usedIds[repoId]) {
          repoId = baseId + '-' + suffix;
          suffix += 1;
        }
      }
      if (!repoId && !svnEnabled && !allow) {
        return null;  // 未配置 SVN 且只读：不创建映射（仅保留分组）
      }
      var repo = {
        id: repoId,
        displayName: pairField(entry, 'displayName'),
        entrySlug: ((state.config.repositories || []).filter(function (item) { return item.id === repoId; })[0] || {}).entrySlug || repoId,
        mount: mount,
        group: groupInput ? (groupInput.value.trim() || '默认') : (folderGroup(mount) || '默认'),
        sourceMode: sourceMode,
        url: svnEnabled ? pairField(entry, 'url') : '',
        linkTarget: sourceMode === 'symlink' ? pairField(entry, 'linkTarget') : '',
        // 单一权限开关：勾选=允许（合入 SVN / 在线修改），未勾选=只读（服务器自动更新）
        readOnly: !allow,
        allowCommit: allow
      };
      repo.credential_group = repo.group;
      if (repoId) { usedIds[repoId] = true; }
      if (svnEnabled && interval !== '') {
        repo.syncIntervalSeconds = Number(interval);
      }
      return repo;
    }).filter(function (repo) {
      return !!repo && !!(repo.id || repo.url);
    });
  }

  function validateRepos(repos) {
    for (var index = 0; index < repos.length; index += 1) {
      var repo = repos[index];
      if (repo.syncIntervalSeconds !== undefined && repo.syncIntervalSeconds !== null
          && repo.syncIntervalSeconds !== ''
          && (!isFinite(Number(repo.syncIntervalSeconds)) || Number(repo.syncIntervalSeconds) < 0)) {
        return '仓库 ' + repo.id + ' 的更新频率必须是大于等于 0 的有限数值。';
      }
      if (!repo.id) {
        return '第 ' + (index + 1) + ' 行无法生成仓库 ID：请检查文件夹名，或点「移除映射」。';
      }
      if (repo.sourceMode === 'svn' && !repo.url) {
        return '仓库 ' + repo.id + ' 勾选了 SVN 但缺少地址：请填写 SVN 地址，或取消勾选使用本地模式。';
      }
      if (repo.sourceMode === 'symlink' && !repo.linkTarget) {
        return '仓库 ' + repo.id + ' 选择了软链接但缺少目标目录：请填写目标目录。';
      }
    }
    return '';
  }

  function switchedToLocal(repos) {
    var previous = {};
    ((state.config && state.config.repositories) || []).forEach(function (item) {
      previous[item.id] = item;
    });
    return repos.filter(function (repo) {
      var old = previous[repo.id];
      return old && old.sourceMode !== repo.sourceMode && repo.sourceMode !== 'svn';
    });
  }

  function folderGroup(mount) {
    var groups = (state.config && state.config.folderGroups) || {};
    if (groups[mount]) {
      return groups[mount];
    }
    var repos = (state.config && state.config.repositories) || [];
    for (var index = 0; index < repos.length; index += 1) {
      if (repos[index].mount === mount) {
        return repos[index].group || '默认';
      }
    }
    return '默认';
  }

  // 仓库 ID 由系统生成：已配置的仓库保留原 ID（避免绑定/凭据失效），新文件夹按名称生成
  function autoRepoId(folder, item) {
    if (item && item.id) {
      return item.id;
    }
    var name = (folder && folder.name) || String((item && item.mount) || '').replace(/^md\//, '');
    return name ? slugId(name) : '';
  }

  function slugId(value) {
    // 与 entryPage()/repo_page_name() 一致：保留中文等 CJK 字符（否则中文文件夹名会全部塌缩成 local）
    return String(value || '').trim().replace(/[^0-9A-Za-z._㐀-䶿一-鿿-]+/g, '-').replace(/^-+|-+$/g, '') || 'local';
  }

  function entryPage(repoId) {
    // 与构建脚本 repo_page_name() 保持一致的命名规则（保留中文等 CJK 字符）
    var safe = String(repoId || '').replace(/[^0-9A-Za-z._㐀-䶿一-鿿-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'repo';
    // 站点页面在 docs/html/ 下，用站点根相对路径（页面带 <base href="../">）
    return 'html/index_' + safe + '.html';
  }

  function savedRepo(repoId) {
    var repos = (state.config && state.config.repositories) || [];
    return repos.some(function (repo) { return repo.id === repoId; });
  }

  function healthLabel(report) {
    return report.id === 'site-backup' ? '网站备份' : report.id;
  }

  function renderHealth(report) {
    var badge = null;
    if (report.id === 'site-backup') {
      badge = query('[data-site-health]');
    } else {
      var entry = rowForRepoId(report.id);
      badge = entry && entry.summary ? entry.summary.querySelector('[data-health-badge]') : null;
    }
    if (!badge) {
      return;
    }
    var marker = report.level === 'ok' ? '✔' : (report.level === 'warn' ? '⚠' : '✖');
    badge.textContent = marker + ' ' + report.status + (report.detail ? '（' + report.detail + '）' : '');
    badge.className = 'repo-health is-' + (report.level || 'ok');
    badge.title = [report.detail].concat(report.hints || []).join('\n');
  }

  function checkHealth(repoId, quiet) {
    if (!state.editable) {
      if (!quiet) {
        setStatus('请先用管理员账号登录后再检查仓库状态。', true);
      }
      return Promise.resolve();
    }
    if (repoId && repoId !== 'site-backup' && !savedRepo(repoId)) {
      setStatus('仓库 ' + repoId + ' 还没有保存到配置：请先点「保存配置并重建站点」，再检查/修复。', true);
      return Promise.resolve();
    }
    if (!quiet) {
      setStatus('正在检查' + (repoId ? ' ' + (repoId === 'site-backup' ? '网站备份工作副本' : repoId) : '全部仓库') + ' …');
    }
    return api('__admin/repo-health', {
      method: 'POST',
      body: JSON.stringify(repoId ? { id: repoId } : {})
    }).then(function (payload) {
      (payload.reports || []).forEach(renderHealth);
      if (!quiet) {
        var reports = payload.reports || [];
        if (!reports.length) {
          setStatus(repoId === 'site-backup'
            ? '网站数据备份未配置：填写仓库地址并启用后，才能检查备份状态。'
            : '没有可检查的仓库：请先填写 SVN 地址并保存配置。', true);
        } else {
          var bad = reports.filter(function (item) { return item.level !== 'ok'; });
          setStatus(bad.length
            ? '检查完成：' + bad.length + ' 项需要注意（' + bad.map(function (item) {
              return healthLabel(item) + '：' + item.status;
            }).join('；') + '）'
            : '检查完成：全部正常');
        }
      }
      return payload.reports;
    }).catch(function (error) {
      if (!quiet) {
        setStatus('检查失败：' + error.message, true);
      }
    });
  }

  function repairRepo(repoId, recreate) {
    if (!state.editable) {
      setStatus('请先用管理员账号登录后再修复。', true);
      return;
    }
    var isSite = repoId === 'site-backup';
    if (!isSite && !savedRepo(repoId)) {
      setStatus('仓库 ' + repoId + ' 还没有保存到配置：请先点「保存配置并重建站点」，再检查/修复。', true);
      return;
    }
    var label = recreate ? '删除重建' : '修复';
    var message = recreate
      ? (isSite
        ? '将把网站备份工作副本移动到 data/trash，并立即重新检出、备份一次，确定继续？'
        : '将把本地目录（含未提交的本地修改）移动到 data/trash，再重新从 SVN 拉取 ' + repoId + '。确定继续？')
      : (isSite
        ? '将对网站备份工作副本执行 svn cleanup（修不好会自动移入 data/trash），确定继续？'
        : '将对 ' + repoId + ' 执行 svn cleanup 并强制重新拉取远端内容（覆盖同名文档），确定继续？');
    if (!window.confirm(message)) {
      return;
    }
    setStatus('正在' + label + (isSite ? '网站备份工作副本' : ' ' + repoId) + ' …');
    api(recreate ? '__admin/repo-recreate' : '__admin/repo-repair', {
      method: 'POST',
      body: JSON.stringify({ id: repoId })
    }).then(function (payload) {
      var notes = payload.notes || [];
      setStatus('已' + label + '：' + notes.join('；'));
      return checkHealth(repoId, true);
    }).catch(function (error) {
      setStatus(label + '失败：' + error.message, true);
    });
  }

  function loadCredentials() {
    if (!state.authenticated) {
      state.credentials = {};
      return Promise.resolve(state.credentials);
    }
    return api('__admin/credentials').then(function (payload) {
      state.credentials = payload.credentials || {};
      return state.credentials;
    }).catch(function () {
      state.credentials = {};
      return state.credentials;
    });
  }

  function loadDefaultCredential() {
    if (!state.authenticated) {
      state.defaultCredential = { configured: false, username: '' };
      return Promise.resolve(state.defaultCredential);
    }
    return api('__admin/default-credential').then(function (payload) {
      state.defaultCredential = payload.credential || { configured: false, username: '' };
      return state.defaultCredential;
    }).catch(function () {
      state.defaultCredential = { configured: false, username: '' };
      return state.defaultCredential;
    });
  }

  function credentialInfo(repoId) {
    var own = (state.credentials && state.credentials[repoId]) || storedCredentialField(repoId, 'username');
    if (own) {
      return { username: own, status: '已单独配置：' + own, cls: 'is-own' };
    }
    var fallback = (state.defaultCredential && state.defaultCredential.username) || '';
    if (fallback) {
      return { username: '', status: '跟随默认凭据（' + fallback + '）', cls: 'is-default' };
    }
    return { username: '', status: '未配置（同步时回退环境变量）', cls: '' };
  }

  // 管理员接口（GET /__config）下发的配置带明文 credentials（含口令，仅管理员可见），
  // 用于回填页面上的同步账号与密码，切换/读取 JSON 方案后同样立即生效。
  function storedCredential(repoId) {
    var entry = state.config && state.config.credentials && state.config.credentials[repoId];
    return entry && typeof entry === 'object' ? entry : null;
  }

  function storedCredentialField(repoId, field) {
    var entry = storedCredential(repoId);
    return entry && typeof entry[field] === 'string' ? entry[field] : '';
  }

  function updateCredentialStatus(entry) {
    if (!entry || !entry.detail) {
      return;
    }
    var repoId = pairField(entry, 'id');
    var info = credentialInfo(repoId);
    var status = entry.detail.querySelector('.repo-credential-status');
    if (status) {
      status.textContent = info.status;
      status.className = 'hint repo-credential-status' + (info.cls ? ' ' + info.cls : '');
    }
    var username = entry.detail.querySelector('[data-repo="credUsername"]');
    if (username && !username.value && info.username) {
      username.value = info.username;
    }
    var password = entry.detail.querySelector('[data-repo="credPassword"]');
    if (password && !password.value) {
      password.value = storedCredentialField(repoId, 'password');
    }
  }

  function renderSiteCredentialStatus() {
    var usernameNode = query('[data-site-credential="username"]');
    var passwordNode = query('[data-site-credential="password"]');
    var label = query('[data-site-credential-label]');
    var own = (state.credentials && state.credentials['site-backup']) || storedCredentialField('site-backup', 'username');
    var fallback = (state.defaultCredential && state.defaultCredential.username) || '';
    if (usernameNode && !usernameNode.value && own) {
      usernameNode.value = own;
    }
    if (passwordNode && !passwordNode.value) {
      passwordNode.value = storedCredentialField('site-backup', 'password');
    }
    if (label) {
      label.textContent = own
        ? '已单独配置：' + own
        : (fallback ? '未单独配置：跟随默认凭据（' + fallback + '）' : '未配置凭据（回退环境变量）');
    }
  }

  function refreshCredentialStatuses() {
    all('[data-repo-row]').forEach(function (row) {
      updateCredentialStatus(pairOf(row));
    });
    renderSiteCredentialStatus();
  }

  function saveRepoCredential(button) {
    if (!state.editable) {
      setStatus('请先用管理员账号登录后再保存同步凭据。', true);
      return;
    }
    var entry = pairOf(button);
    var repoId = pairField(entry, 'id');
    var label = pairField(entry, 'mount') || repoId;
    if (!repoId) {
      setStatus('仓库 ID 由系统按文件夹名生成，请先保存配置后再保存同步凭据。', true);
      return;
    }
    var usernameInput = entry.detail.querySelector('[data-repo="credUsername"]');
    var passwordInput = entry.detail.querySelector('[data-repo="credPassword"]');
    var username = usernameInput ? usernameInput.value.trim() : '';
    var password = passwordInput ? passwordInput.value : '';
    if (!username || !password) {
      setStatus('请填写 ' + label + ' 的同步账号与密码（保存后优先于默认凭据）。', true);
      return;
    }
    setStatus('正在保存 ' + label + ' 的同步凭据并重新检查连接…');
    return api('__admin/repo-credential', {
      method: 'POST',
      body: JSON.stringify({ id: repoId, username: username, password: password })
    }).then(function () {
      state.credentials[repoId] = username;
      rememberCredential(repoId, username, password);
      if (passwordInput) {
        passwordInput.value = '';
      }
      updateCredentialStatus(entry);
      layout('credentialSaved',entry.detail);
      setStatus('已保存 ' + label + ' 的同步凭据：' + username + '，正在检查连接…');
      return checkHealth(repoId, false);
    }).catch(function (error) {
      setStatus('保存同步凭据失败：' + error.message, true);
    });
  }

  function saveSiteCredential() {
    if (!state.editable) {
      setStatus('请先用管理员账号登录后再保存备份凭据。', true);
      return;
    }
    var usernameNode = query('[data-site-credential="username"]');
    var passwordNode = query('[data-site-credential="password"]');
    var username = usernameNode ? usernameNode.value.trim() : '';
    var password = passwordNode ? passwordNode.value : '';
    if (!username || !password) {
      setStatus('请填写网站备份的同步账号与密码。', true);
      return;
    }
    api('__admin/repo-credential', {
      method: 'POST',
      body: JSON.stringify({ id: 'site-backup', username: username, password: password })
    }).then(function () {
      state.credentials['site-backup'] = username;
      rememberCredential('site-backup', username, password);
      if (passwordNode) {
        passwordNode.value = '';
      }
      renderSiteCredentialStatus();
      layout('credentialSaved',query('[data-site-credential="password"]').closest('section'));
      setStatus('已保存网站备份凭据：' + username);
    }).catch(function (error) {
      setStatus('保存备份凭据失败：' + error.message, true);
    });
  }

  function renderDefaultCredentialPanel() {
    var urlInput = query('[data-default="url"]');
    var usernameInput = query('[data-default="username"]');
    var passwordInput = query('[data-default="password"]');
    var label = query('[data-default-credential-label]');
    var auth = (state.config && state.config.auth) || {};
    if (urlInput) {
      urlInput.value = state.editable ? (auth.url || '') : '';
      urlInput.disabled = !state.editable;
      urlInput.placeholder = state.editable
        ? 'https://svn.example.com/svn/accounts/auth-check/'
        : '登录管理员后可查看/修改';
    }
    if (usernameInput) {
      usernameInput.value = (state.defaultCredential && state.defaultCredential.username)
        || storedCredentialField('__default__', 'username');
      usernameInput.disabled = !state.editable;
    }
    if (passwordInput) {
      passwordInput.value = storedCredentialField('__default__', 'password');
      passwordInput.disabled = !state.editable;
    }
    if (label) {
      label.textContent = (state.defaultCredential && state.defaultCredential.username)
        ? '已配置默认凭据：' + state.defaultCredential.username
        : (storedCredentialField('__default__', 'username') ? '已配置默认凭据：' + storedCredentialField('__default__', 'username')
          : (state.authenticated ? '未配置默认凭据（同步时回退环境变量）' : '登录管理员后可配置默认同步凭据'));
    }
  }

  function saveDefaultCredential() {
    if (!state.editable) {
      setStatus('请先用管理员账号登录后再保存默认同步凭据。', true);
      return;
    }
    var urlNode = query('[data-default="url"]');
    var usernameNode = query('[data-default="username"]');
    var passwordNode = query('[data-default="password"]');
    var url = urlNode ? urlNode.value.trim() : '';
    var username = usernameNode ? usernameNode.value.trim() : '';
    var password = passwordNode ? passwordNode.value : '';
    if (!username || !password) {
      setStatus('请填写默认同步账号与密码（保存前会用 SVN 认证路径校验）。', true);
      return;
    }
    var currentUrl = ((state.config && state.config.auth) || {}).url || '';
    var chain = Promise.resolve();
    if (url && url !== currentUrl) {
      var payload = JSON.parse(JSON.stringify(state.config));
      payload.auth = Object.assign({}, payload.auth || {}, { url: url });
      setStatus('正在保存 SVN 认证路径…');
      chain = api('__config', { method: 'PUT', body: JSON.stringify(payload) }).then(function (result) {
        state.config = result.config || state.config;
      state.dirty = false;
      loadProfiles().catch(function (error) { setStatus(error.message, true); });
      });
    }
    chain.then(function () {
      setStatus('正在通过 SVN 认证路径校验账号 ' + username + ' …');
      return api('__admin/default-credential', {
        method: 'POST',
        body: JSON.stringify({ username: username, password: password })
      });
    }).then(function (payload) {
      state.defaultCredential = { configured: true, username: payload.username || username };
      rememberCredential('__default__', username, password);
      if (passwordNode) {
        passwordNode.value = '';
      }
      renderDefaultCredentialPanel();
      renderAuthPanel();
      refreshCredentialStatuses();
      layout('credentialSaved',query('[data-default="password"]').closest('section'));
      setStatus(payload.message || ('默认同步凭据已保存：' + state.defaultCredential.username));
    }).catch(function (error) {
      setStatus('保存默认同步凭据失败：' + error.message, true);
    });
  }

  function renderSiteBackup() {
    var settings = (state.config && state.config.siteBackup) || {};
    var enabled = query('[data-site-backup="enabled"]');
    var url = query('[data-site-backup="url"]');
    var interval = query('[data-site-backup="intervalSeconds"]');
    var message = query('[data-site-backup="message"]');
    if (!enabled) {
      return;
    }
    enabled.checked = !!settings.enabled;
    url.value = settings.url || '';
    interval.value = settings.intervalSeconds === null || settings.intervalSeconds === undefined
      ? 3600 : String(settings.intervalSeconds);
    message.value = settings.message || 'site backup';
    var disabled = state.editable ? '' : ' disabled';
    [enabled, url, interval, message].forEach(function (node) {
      if (node) {
        node.disabled = !state.editable;
      }
    });
    var siteUser = query('[data-site-credential="username"]');
    if (siteUser) {
      siteUser.value = (state.credentials && state.credentials['site-backup']) || storedCredentialField('site-backup', 'username');
    }
    var sitePassword = query('[data-site-credential="password"]');
    if (sitePassword) {
      sitePassword.value = storedCredentialField('site-backup', 'password');
    }
    all('[data-site-credential]').forEach(function (node) {
      node.disabled = !state.editable;
    });
    renderSiteCredentialStatus();
    all('[data-action="site-credential"], [data-action="site-backup-now"]').forEach(function (button) {
      button.disabled = !state.editable;
    });
  }

  function readSiteBackup() {
    var enabled = query('[data-site-backup="enabled"]');
    var url = query('[data-site-backup="url"]');
    var interval = query('[data-site-backup="intervalSeconds"]');
    var message = query('[data-site-backup="message"]');
    return {
      enabled: !!(enabled && enabled.checked),
      url: url ? url.value.trim() : '',
      intervalSeconds: interval && interval.value.trim() !== '' ? Number(interval.value.trim()) : 3600,
      include: (state.config && state.config.siteBackup && state.config.siteBackup.include) || ['docs'],
      message: message ? message.value.trim() || 'site backup' : 'site backup'
    };
  }

  function siteBackupNow() {
    setStatus('正在备份网站数据到 SVN…');
    api('__admin/site-backup', { method: 'POST', body: JSON.stringify({}) }).then(function (payload) {
      var result = payload.result || {};
      setStatus(result.updated
        ? '已备份到 SVN：r' + (result.revision || '?') + '（' + (result.files || []).join('、') + '）'
        : '没有需要提交的变更（' + (result.message || '') + '）');
    }).catch(function (error) {
      setStatus('备份失败：' + error.message, true);
    });
  }

  function loadFolders() {
    return api('__folders').then(function (payload) {
      state.folders = payload.folders || [];
      return state.folders;
    }).catch(function () {
      state.folders = [];
      return state.folders;
    });
  }

  function authFingerprint(user, authenticated) {
    return (authenticated ? '1' : '0') + '|' + ((user && user.username) || '') + '|' + ((user && user.role) || '') + '|' + ((user && user.authSourceId) || '');
  }

  function loadConfig() {
    var generation=(state.loadGeneration||0)+1;state.loadGeneration=generation;
    function current(){if(generation!==state.loadGeneration){var error=new Error('过期的配置读取');error.stale=true;throw error;}}

    layout('beforeRender');layout('jsonMode', false);layout('clearStatus');
    if(window.location.protocol==='file:'){state.editable=false;state.config={};state.draft=null;layout('clearPrivate');showPanels();return Promise.resolve();}
    state.dirty = false;
    state.jsonDirty = false;
    var jsonEditor = query('[data-profile-json]');
    if (jsonEditor) jsonEditor.value = '';
    return api('__auth/session').then(function (payload) { current();
      state.user = payload.user || null;
      state.authenticated = !!payload.authenticated && !!(payload.user && payload.user.role === 'admin');
      state.csrf = payload.csrfToken || '';
      state.authFingerprint = authFingerprint(payload.user, payload.authenticated);
      if (!state.authenticated) {
        // 未登录：用公开配置先展示所有仓库（只读），登录后即可编辑
        state.editable = false;
        loadProfiles();
        state.credentials = {};
        state.defaultCredential = { configured: false, username: '' };
        state.config = { repositories: (payload.site && payload.site.repositories) || [] };
        renderAiPanel();
        return loadFolders().then(function () { current();
          renderRepos();
          renderSiteBackup();
          renderAuthPanel();
          renderDefaultCredentialPanel();
          showPanels();
          state.draft=null;layout('clearPrivate');layout('refresh');
          var siteBadge = query('[data-site-health]');
          if (siteBadge) {
            siteBadge.textContent = '（登录管理员后自动检查）';
          }
          setStatus('当前为只读展示：登录管理员账号后可直接修改并保存。');
          if (window.location.hash === '#repository-trash') loadRepoTrash();
          return state.config;
        });
      }
      return api('__config').then(function (configPayload) { current();
        state.config = configPayload.config || {};
        state.savedCodeSettings = (state.config.ai || {}).claude;
        state.savedCodeVersion = state.config.expectedConfigVersion;
        installManagement();
        renderPolicyFields();
        state.editable = true;
        renderAiPanel();
        loadProfiles().catch(function (error) { setStatus(error.message, true); });
        refreshSyncStatus();
        return loadFolders().then(function () { current();
          return loadCredentials();
        }).then(function () { current();
          return loadDefaultCredential();
        }).then(function () { current();
          renderRepos();
          renderSiteBackup();
          renderAuthPanel();
          renderDefaultCredentialPanel();
          layout('jsonMode',false);
          layout('credentialSaved');
          showPanels();
          initializeDraft();layout('refresh');
          if (window.location.hash === '#repository-trash') loadRepoTrash();
          return state.config;
        });
      });
    }).catch(function (error) {
      if(error.stale)return;
      setStatus(error.status === 404
        ? '当前服务未启用配置接口（只读预览）：请用 python serve.py 启动认证服务后再打开本页。'
        : '读取配置失败：' + error.message, true);
      showPanels();
      return null;
    });
  }

  function login() {
    var username = query('[data-login-username]').value.trim();
    var password = query('[data-login-password]').value;
    var mode = query('[data-login-mode]').value === 'svn' ? '' : 'admin';
    var siteAuth = window.SiteAuth;
    setStatus('正在登录…');
    var attempt = siteAuth && siteAuth.login
      ? siteAuth.login(username, password, mode)
      : fetch('__auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username, password: password, mode: mode })
      }).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (payload) {
          if (!response.ok || payload.ok === false) {
            throw new Error(payload.error || ('HTTP ' + response.status));
          }
          return payload;
        });
      });
    attempt.then(function () {
      setStatus('登录成功，正在读取配置…');
      if (siteAuth && siteAuth.login) {
        return null;  // siteauth:change 监听器会重新读取配置并刷新页面状态
      }
      return loadConfig();
    }).catch(function (error) {
      setStatus('登录失败：' + error.message, true);
    });
  }

  function serializeForm() {
    var repos = readRepos();
    var payload = JSON.parse(JSON.stringify(state.config));
    all('[data-policy]').forEach(function(input){var keys=input.getAttribute('data-policy').split('.');payload[keys[0]]=payload[keys[0]]||{};payload[keys[0]][keys[1]]=Number(input.value)*(keys[1]==='maxBytes'?1048576:1);});
    payload.siteBackup = readSiteBackup();
    var authUrl = query('[data-auth="url"]');
    if (authUrl) payload.auth = Object.assign({}, payload.auth || {}, { url: authUrl.value.trim() });
    payload.ai = { claude: (payload.ai || {}).claude || {} };
    all('[data-ai-form]').forEach(function(input){var key=input.getAttribute('data-ai-form');payload.ai.claude[key]=key==='models'?input.value.split(/[,，\n]/).map(function(v){return v.trim();}).filter(Boolean):input.type==='checkbox'?input.checked:input.type==='number'?Number(input.value):input.value.trim();});
    var gtfbFields = all('[data-gtfb-field]');
    if (gtfbFields.length && state.editable) {
      var prevGt = payload.gtFeedback || {};
      var nextGt = Object.assign({}, prevGt, { aiDocs: Object.assign({}, prevGt.aiDocs || {}) });
      gtfbFields.forEach(function (input) {
        var fk = input.getAttribute('data-gtfb-field');
        var val = input.type === 'checkbox' ? input.checked : (input.type === 'number' ? Number(input.value) : input.value.trim());
        if (fk.indexOf('aiDocs.') === 0) nextGt.aiDocs[fk.slice(7)] = val;
        else nextGt[fk] = val;
      });
      if (nextGt.aiDocs.repositoryId) {
        var safeRepo = String(nextGt.aiDocs.repositoryId).replace(/[^0-9A-Za-z._\-\u3400-\u4dbf\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
        nextGt.aiDocs.entryPage = 'index_' + safeRepo + '.html';
      }
      payload.gtFeedback = nextGt;
    }
    if (query('[data-code-sync-rows]') && state.editable) {
      payload.ai.claude.repositories = all('[data-code-sync-row]').map(codeSyncRepo);
      if (payload.ai.claude.defaultRepository && !payload.ai.claude.repositories.some(function (repo) {
        return repo.id === payload.ai.claude.defaultRepository;
      })) payload.ai.claude.defaultRepository = '';
    }
    payload.folderGroups = collectFolderGroups();
    payload.repositories = repos.map(function (repo) {
      var item = {
        id: repo.id, mount: repo.mount, group: repo.group,
        displayName: repo.displayName, entrySlug: repo.entrySlug,
        sourceMode: repo.sourceMode, url: repo.url,
        linkTarget: repo.sourceMode === 'symlink' ? (repo.linkTarget || '') : ''
      };
      if (repo.sourceMode === 'svn' && repo.syncIntervalSeconds !== undefined
          && repo.syncIntervalSeconds !== null) {
        item.syncIntervalSeconds = repo.syncIntervalSeconds;
      }
      if (repo.readOnly) {
        item.readOnly = true;
      }
      if (!repo.allowCommit) {
        item.allowCommit = false;
      }
      return item;
    });
    return payload;
  }
  function captureDraft() {
    if(!state.editable || !state.draft || state.jsonDirty)return;
    try { state.draft.update(serializeForm());state.dirty=state.draft.dirty(); } catch(error) { state.dirty=true; }
    layout('update');
  }
  function initializeDraft() {
    if(window.ConfigDraft && state.editable)state.draft=new window.ConfigDraft(serializeForm());
    state.dirty=false;layout('update');
  }

  function save() {
    if (state.jsonDirty) { setStatus('JSON 编辑框有未保存修改，请先保存 JSON 或重新读取。', true); return; }
    if (!state.config) {
      return;
    }
    var invalid=all('[data-policy]').filter(function(input){return !input.checkValidity()||!isFinite(Number(input.value));})[0];
    if(invalid){layout('navigate',invalid.closest('[data-config-tab-panel]').getAttribute('data-config-tab-panel'));invalid.reportValidity();invalid.focus();setStatus('请检查参数范围与单位。',true);return Promise.resolve(false);}
    var repos = readRepos();
    var problem = validateRepos(repos);
    if (problem) {
      setStatus(problem, true);
      return;
    }
    var switched = switchedToLocal(repos);
    if (switched.length && !window.confirm('以下仓库将不再从 SVN 同步（地址会被清空）：'
        + switched.map(function (repo) { return repo.id; }).join('、') + '。确定继续？')) {
      return;
    }
    var payload = state.draft ? state.draft.value() : serializeForm();
    var pendingCredentials=layout('snapshotCredentials');
    var seenIds = {};
    var seenMounts = {};
    for (var index = 0; index < payload.repositories.length; index += 1) {
      var item = payload.repositories[index];
      if (item.id && seenIds[item.id]) {
        setStatus('仓库 id 重复：' + item.id + '（请修改后再保存）', true);
        return;
      }
      if (item.mount && seenMounts[item.mount]) {
        setStatus('文件夹重复映射：' + item.mount + '（请修改后再保存）', true);
        return;
      }
      seenIds[item.id] = true;
      seenMounts[item.mount] = true;
    }
    setStatus('正在保存配置…');
    layout('saving',true);
    return api('__config', { method: 'PUT', body: JSON.stringify(payload) }).then(function (result) {
      state.config = result.config || state.config;
      state.savedCodeSettings = (state.config.ai || {}).claude;
      state.savedCodeVersion = state.config.expectedConfigVersion;
      state.dirty = false;
      state.rebuilt = result.rebuilt;
      loadProfiles().catch(function (error) { setStatus(error.message, true); });
      return loadFolders();
    }).then(function () {
      state.pendingCredentials=false;
      renderRepos();
      renderSiteBackup();
      renderAuthPanel();renderDefaultCredentialPanel();renderAiPanel();renderPolicyFields();
      initializeDraft();
      layout('restoreCredentials',pendingCredentials);
      setStatus(state.rebuilt===false?'配置已保存，页面更新失败；请检查服务端日志后重试重建。':'全部配置已保存到当前 JSON 方案，站点页面已更新。',state.rebuilt===false);
      return true;
    }).catch(function (error) {
      if(error.status===409)layout('navigate','profiles');
      setStatus('保存失败（修改仍保留）：' + error.message, true);
      return false;
    }).then(function(ok){layout('saving',false);return ok;});
  }

  function provision(button) {
    var repoId = pairField(pairOf(button), 'id');
    if (!repoId) {
      setStatus('仓库 ID 由系统按文件夹名生成，请先保存配置后再点「创建并拉取」。', true);
      return;
    }
    if (!savedRepo(repoId)) {
      setStatus('仓库 ' + repoId + ' 还没有保存到配置：请先点「保存配置并重建站点」，再「创建并拉取」。', true);
      return;
    }
    setStatus('正在创建目录并从 SVN 拉取 ' + repoId + ' …');
    api('__admin/provision', { method: 'POST', body: JSON.stringify({ id: repoId }) }).then(function (payload) {
      var result = payload.result || {};
      setStatus('已拉取 ' + repoId + '：版本 r' + (result.revision || '?')
        + '，目录 ' + (result.mount || '') + '，文件 ' + ((result.files || []).length) + ' 个。');
      return checkHealth(repoId, true);
    }).catch(function (error) {
      setStatus('拉取失败：' + error.message, true);
    });
  }

  function renderAuthPanel() {
    var urlInput = query('[data-auth="url"]');
    var auth = (state.config && state.config.auth) || {};
    if (urlInput) {
      urlInput.value = state.editable ? (auth.url || '') : '';
      urlInput.disabled = !state.editable;
      urlInput.placeholder = state.editable
        ? 'https://svn.example.com/svn/accounts/auth-check/'
        : '登录管理员后可查看/修改';
    }
    var current = query('[data-auth="current"]');
    if (current) {
      var user = state.user;
      current.value = user
        ? (user.username + '（' + (user.role === 'admin' ? '管理员' : 'SVN 用户') + '）')
        : '未登录（下方可用已配置的认证路径验证账号）';
    }
  }

  function saveAuthPath() {
    if (!state.editable) {
      setStatus('请先用管理员账号登录后再修改认证路径。', true);
      return;
    }
    var input = query('[data-auth="url"]');
    var url = input ? input.value.trim() : '';
    if (!url) {
      setStatus('请填写 SVN 认证路径（必须是强制账号密码认证的路径）。', true);
      return;
    }
    var payload = JSON.parse(JSON.stringify(state.config));
    payload.auth = Object.assign({}, payload.auth || {}, { url: url });
    setStatus('正在保存 SVN 认证路径…');
    api('__config', { method: 'PUT', body: JSON.stringify(payload) }).then(function (result) {
      state.config = result.config || state.config;
      state.dirty = false;
      loadProfiles().catch(function (error) { setStatus(error.message, true); });
      renderAuthPanel();
      renderDefaultCredentialPanel();
      setStatus('SVN 认证路径已保存并生效（SVN 用户会话失效，管理员会话保留）。');
    }).catch(function (error) {
      setStatus('保存认证路径失败：' + error.message, true);
    });
  }

  function testAuthPath() {
    var input = query('[data-auth="url"]');
    var url = input ? input.value.trim() : '';
    setStatus('正在测试认证路径…');
    api('__config/test-auth', { method: 'POST', body: JSON.stringify({ url: url }) }).then(function (payload) {
      var result = payload.result || {};
      setStatus('认证路径可用：' + (result.message || '可以用于登录验证'));
    }).catch(function (error) {
      setStatus('认证路径不可用：' + error.message, true);
    });
  }

  function logout() {
    setStatus('正在退出登录…');
    api('__auth/logout', { method: 'POST', body: JSON.stringify({}) }).then(function () {
      window.location.reload();
    }).catch(function () {
      window.location.reload();
    });
  }

  function verifyAccount(alsoLogin) {
    var usernameNode = query('[data-auth="username"]');
    var passwordNode = query('[data-auth="password"]');
    var username = usernameNode ? usernameNode.value.trim() : '';
    var password = passwordNode ? passwordNode.value : '';
    if (!username || !password) {
      setStatus('请填写要验证的账号与密码。', true);
      return;
    }
    setStatus('正在通过 SVN 认证路径验证账号 ' + username + ' …');
    api('__admin/verify-account', {
      method: 'POST',
      body: JSON.stringify({ username: username, password: password })
    }).then(function (payload) {
      var result = payload.result || {};
      if (!alsoLogin) {
        setStatus('✔ ' + (result.message || '账号验证通过'));
        return null;
      }
      return api('__auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: username, password: password })
      }).then(function (loginPayload) {
        var name = (loginPayload.user && loginPayload.user.username) || username;
        setStatus('账号验证通过，已切换为 ' + name + '；页面将刷新为只读视图。');
        window.setTimeout(function () { window.location.reload(); }, 900);
      });
    }).catch(function (error) {
      setStatus('账号验证失败：' + error.message, true);
    });
  }

  function refreshFolders() {
    setStatus('正在重新统计文件夹信息…');
    return api('__folders').then(function (payload) {
      state.folders = payload.folders || [];
      renderRepos();
      setStatus(state.dirty?'目录统计已更新；未保存的仓库编辑已保留，保存后刷新列表。':'文件夹信息已更新（大小/文件数/最新更新）。');
    }).catch(function (error) {
      setStatus('刷新失败：' + error.message, true);
    });
  }

  function syncNow(button) {
    if (button) button.disabled = true;
    setStatus('正在同步所有仓库…');
    api('__admin/sync', { method: 'POST', body: JSON.stringify({}) }).then(function (payload) {
      var results = payload.results || [];
      setStatus(results.length
        ? '同步完成：' + results.map(function (item) {
          return item.binding + ' → ' + (item.error ? ('失败（' + item.error + '）') : ('r' + item.revision
            + (item.conflicts && item.conflicts.length ? '，草稿冲突 ' + item.conflicts.length + ' 个' : '')));
        }).join('；')
        : '本地目录已刷新。');
      if (!payload.rebuilt) setStatus('同步已执行，但页面重建失败，请检查服务端日志后重试。', true);
      return loadFolders().then(renderRepos);
    }).catch(function (error) {
      setStatus('同步失败：' + error.message, true);
    }).then(function () { if (button) button.disabled = false; refreshSyncStatus(); });
  }

  function loadRepoTrash() {
    var panel = query('[data-repo-trash]');
    if (!panel) return;
    panel.hidden = false;
    var list = query('[data-repo-trash-list]');
    if (!list) return;
    if (!state.editable) {
      list.innerHTML = '<p>仓库回收站需要管理员登录后才能查看和恢复。</p>'
        + '<p><a href="#admin-login">前往管理员登录</a></p>';
      setStatus('请先登录管理员账号后查看仓库回收站。', true);
      if(window.location.hash.indexOf('repository-trash')>=0)panel.scrollIntoView({ block: 'nearest' });
      return;
    }
    list.innerHTML = '<p>正在读取仓库回收站…</p>';
    api('__admin/repo-trash').then(function (payload) {
      list.innerHTML = (payload.entries || []).map(function (item) {
        return '<p><strong>' + escapeHtml(item.id) + '</strong> · <code>' + escapeHtml(item.mount)
          + '</code> · ' + escapeHtml(item.deletedAt) + ' <button type="button" data-action="restore-repo" data-entry-id="'
          + escapeHtml(item.entryId) + '">恢复仓库</button></p>';
      }).join('') || '<p>暂无已删除的仓库。</p>';
      panel.scrollIntoView({ block: 'nearest' });
    }).catch(function (error) { setStatus('读取仓库回收站失败：' + error.message, true); });
  }

  function changeRepository(action, button) {
    var id = button.getAttribute(action === 'delete' ? 'data-repo-id' : 'data-entry-id');
    var prompt = action === 'delete'
      ? '删除仓库 ' + (id || button.getAttribute('data-repo-mount')) + '？\n将移除配置并把本地资料移入仓库回收站，可恢复。SVN 远端和软链接目标不会删除。\n当前未保存的配置修改将丢弃。'
      : '恢复该仓库的配置和本地资料？当前未保存的配置修改将丢弃。';
    if (!window.confirm(prompt)) return;
    button.disabled = true;
    setStatus(action === 'delete' ? '正在删除仓库并重建页面…' : '正在恢复仓库并重建页面…');
    api('__admin/repo-' + action, { method: 'POST', body: JSON.stringify(action === 'delete'
      ? { id: id, mount: button.getAttribute('data-repo-mount') } : { entryId: id }) })
      .then(function (payload) {
        return loadConfig().then(function () {
          setStatus((action === 'delete' ? '仓库已移入回收站。' : '仓库已恢复。')
            + (payload.rebuilt ? '总览和合并视图已更新。' : '页面重建未完成，请点击手动同步重试。'), !payload.rebuilt);
          if (action === 'restore') loadRepoTrash();
        });
      }).catch(function (error) { setStatus('操作失败：' + error.message, true); })
      .then(function () { button.disabled = false; });
  }

  function syncPermLabel(detail, sourceMode) {
    if (!detail) {
      return;
    }
    var label = detail.querySelector('.repo-flags .flag');
    var text = sourceMode === 'svn' ? '允许合入 SVN 库' : '允许在线修改';
    if (label && label.lastChild && label.lastChild.nodeType === 3) {
      label.lastChild.nodeValue = text;
    }
    if (label) {
      label.setAttribute('title', sourceMode === 'svn'
        ? '勾选后允许登录用户把草稿合入 SVN 库；取消勾选则网页只读，内容由服务器定时同步更新'
        : sourceMode === 'symlink' ? '默认只读；勾选后网页的保存/新建/移动/删除会直接写入软链接目标目录，请谨慎开启'
        : '勾选后允许登录用户在线编辑并发布到本地库；取消勾选则网页只读，内容由服务器自动更新');
    }
  }

  document.addEventListener('change', function (event) {
    var target = event.target;
    var allow = target.closest ? target.closest('[data-repo="allowCommit"]') : null;
    if (allow) {
      var host = allow.closest('.repo-flags');
      var hint = host ? host.querySelector('[data-perm-hint]') : null;
      if (hint) {
        hint.textContent = allow.checked ? '' : '未勾选：网页为只读（软链接不会修改目标目录）';
      }
      return;
    }
    var svnToggle = target.closest ? target.closest('[data-repo="sourceMode"]') : null;
    if (svnToggle) {
      var sourceEntry = pairOf(svnToggle);
      var detail = sourceEntry && sourceEntry.detail;
      syncPermLabel(detail, svnToggle.value);
    }
  });

  document.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-action]') : null;
    if (!target) {
      return;
    }
    var action = target.getAttribute('data-action');
    if(action==='discover-code'){
      var output=query('[data-code-discovery]');output.textContent='正在识别代码目录…';
      fetch('__admin/code-repositories',{credentials:'same-origin'}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message||d.error);return d;});}).then(function(data){
        output.textContent='识别结果按本地目录导入 AI 范围；SVN 地址供核对。导入不会拉取或覆盖代码，请保存配置后使用。';
        (data.discovered||[]).forEach(function(repo){var row=document.createElement('p');row.textContent=repo.folder+' · '+(repo.url||'本地目录')+(repo.error?' · '+repo.error:'');var button=document.createElement('button');button.textContent=repo.configured?'已配置':'加入 AI 代码范围';button.disabled=repo.configured;button.onclick=function(){
          state.config.ai=serializeForm().ai;var claude=state.config.ai.claude;claude.repositories=claude.repositories||[];
          if(claude.repositories.some(function(r){return r.folder===repo.folder||r.folder.indexOf(repo.folder+'/')===0||repo.folder.indexOf(r.folder+'/')===0;})){button.textContent='已存在包含关系的代码库';button.disabled=true;return;}
          var id='code-'+Date.now();claude.repositories.push({id:id,name:repo.name,folder:repo.folder,url:'',revision:'HEAD',dailySync:false});
          renderAiPanel();captureDraft();button.disabled=true;button.textContent='已加入，请保存配置';
        };row.appendChild(button);output.appendChild(row);});
        if(!(data.discovered||[]).length)output.textContent='未发现代码库，请将代码目录放在 docs/code 下。';
      }).catch(function(e){output.textContent=e.message;});return;
    }

    if (action.indexOf('profile-') === 0) {
      changeProfile(action.slice(8));
    } else if (action === 'login') {
      login();
    } else if (action === 'add-repo') {
      state.dirty = true;
      var body = query('[data-repo-rows]');
      var nextIndex = all('[data-repo-row]').length;
      body.insertAdjacentHTML('beforeend', repoRow({ group: '默认', allowCommit: true }, null, nextIndex));
      captureDraft();layout('repositoriesRendered');layout('openNew');
    } else if (action === 'delete-repo' || action === 'restore-repo') {
      changeRepository(action === 'delete-repo' ? 'delete' : 'restore', target);
    } else if (action === 'repo-trash') {
      layout('navigate','backup','repository-trash');
      loadRepoTrash();
    } else if (action === 'remove-repo') {
      var entry = pairOf(target);
      if (entry && entry.detail && window.confirm('移除该文件夹的仓库配置（保存后生效）？')) {
        var idInput = entry.detail.querySelector('[data-repo="id"]');
        var urlInput = entry.detail.querySelector('[data-repo="url"]');
        if (idInput) {
          idInput.value = '';
        }
        if (urlInput) {
          urlInput.value = '';
        }
        var toggle = entry.detail.querySelector('[data-repo="sourceMode"]') || (entry.summary ? entry.summary.querySelector('[data-repo="sourceMode"]') : null);
        if (toggle) {
          toggle.value = 'local';
        }
        entry.detail.hidden = true;
        state.dirty = true;
        if (entry.summary) {
          entry.summary.setAttribute('data-repo-removed', '1');
        }
        updateSummary(entry);
        captureDraft();layout('beforeRender');
        setStatus('已移除该文件夹的仓库配置（点「保存配置并重建站点」后生效）。');
      }
    } else if (action === 'auth-save') {
      saveAuthPath();
    } else if (action === 'auth-test') {
      testAuthPath();
    } else if (action === 'logout') {
      logout();
    } else if (action === 'verify-account') {
      verifyAccount(false);
    } else if (action === 'verify-switch') {
      verifyAccount(true);
    } else if (action === 'refresh-folders') {
      refreshFolders();
    } else if (action === 'health-all') {
      checkHealth(null, false);
    } else if (action === 'health-site') {
      checkHealth('site-backup', false);
    } else if (action === 'repair-site' || action === 'recreate-site') {
      repairRepo('site-backup', action === 'recreate-site');
    } else if (action === 'link-check' || action === 'link-create' || action === 'link-remove') {
      var linkEntry = pairOf(target);
      var linkMount = pairField(linkEntry, 'mount')
        || (linkEntry && linkEntry.summary ? linkEntry.summary.getAttribute('data-mount') : '');
      var linkTarget = pairField(linkEntry, 'linkTarget');
      var linkAction = action === 'link-check' ? 'check' : (action === 'link-create' ? 'create' : 'remove');
      if (linkAction !== 'check' && !linkMount) {
        setStatus('请先填写文件夹并通过保存生成仓库 ID。', true);
        return;
      }
      if (linkAction === 'create' && !linkTarget) {
        setStatus('请先填写软链接目标目录。', true);
        return;
      }
      setStatus('正在' + (linkAction === 'check' ? '检查连接' : (linkAction === 'create' ? '创建链接' : '移除链接')) + '…');
      api('__admin/folder-link', { method: 'POST', body: JSON.stringify({
        mount: linkMount, action: linkAction, target: linkTarget
      }) }).then(function (payload) {
        var link = payload.link || {};
        var statusBox = linkEntry && linkEntry.detail ? linkEntry.detail.querySelector('[data-link-status]') : null;
        if (statusBox) {
          statusBox.textContent = link.sourceMode === 'symlink'
            ? (link.linkExists ? '已连接：' + link.linkTarget + '（只读）' : '链接失效：' + (link.linkTarget || linkTarget))
            : '未建立链接';
        }
        if (link.sourceMode === 'symlink') {
          var select = linkEntry.detail.querySelector('[data-repo="sourceMode"]') || linkEntry.summary.querySelector('[data-repo="sourceMode"]');
          if (select && select.value !== 'symlink') {
            select.value = 'symlink';
            select.dispatchEvent(new Event('change', { bubbles: true }));
          }
          var targetInput = linkEntry.detail ? linkEntry.detail.querySelector('[data-repo="linkTarget"]') : null;
          if (targetInput && link.linkTarget) { targetInput.value = link.linkTarget; }
        }
        setStatus(linkAction === 'create' ? '链接已创建（只读来源）。保存配置后总览页会显示「↗ 软链接」标记。'
          : linkAction === 'remove' ? '链接已移除；目标目录未被删除。' : '连接检查完成。');
        if (linkAction !== 'check') { refreshFolders(); }
      }).catch(function (error) {
        setStatus('链接操作失败：' + error.message, true);
      });
    } else if (action === 'health' || action === 'repair' || action === 'recreate') {
      var targetId = pairField(pairOf(target), 'id');
      if (!targetId) {
        setStatus('仓库 ID 由系统按文件夹名生成，请先保存配置。', true);
        return;
      }
      if (action === 'health') {
        var healthEntry = pairOf(target);
        checkHealth(targetId, false);
      } else {
        repairRepo(targetId, action === 'recreate');
      }
    } else if (action === 'repo-credential') {
      saveRepoCredential(target);
    } else if (action === 'site-credential') {
      saveSiteCredential();
    } else if (action === 'default-credential') {
      saveDefaultCredential();
    } else if (action === 'site-backup-now') {
      siteBackupNow();
    } else if (action === 'provision') {
      provision(target);
    } else if (action === 'save') {
      save();
    } else if (action === 'sync') {
      syncNow(target);
    }
  });

  document.addEventListener('change', function (event) {
    var target = event.target;
    if (!target || !target.getAttribute) {
      return;
    }
    var name = target.getAttribute('data-repo');
    if (name !== 'sourceMode' && name !== 'id') {
      return;
    }
    var entry = pairOf(target);
    if (!entry || !entry.detail) {
      return;
    }
    if (name === 'sourceMode') {
      var previous=target.getAttribute('data-previous-mode');
      if(previous&&previous!==target.value&&!window.confirm('将来源类型从 '+previous+' 改为 '+target.value+'？相关地址与权限将在保存配置后更新。'))target.value=previous;
      if(previous&&previous!==target.value&&target.value==='symlink'){var permission=entry.detail.querySelector('[data-repo="allowCommit"]');if(permission)permission.checked=false;}
      target.setAttribute('data-previous-mode',target.value);
      if(!window.ConfigLayout)entry.detail.hidden = target.value === 'local';
      var detail = entry.detail;
      all('[data-source-field]', detail).forEach(function (field) {
        field.hidden = field.getAttribute('data-source-field') !== target.value;
      });
      var allowInput = detail.querySelector('[data-repo="allowCommit"]');
      if (allowInput) {
        allowInput.disabled = !state.editable;
      }
      syncPermLabel(detail, target.value);
      if (target.value === 'svn') {
        var urlInput = detail.querySelector('[data-repo="url"]');
        if (urlInput && !urlInput.value.trim()) { urlInput.focus(); }
      } else if (target.value === 'symlink') {
        var targetInput = detail.querySelector('[data-repo="linkTarget"]');
        if (targetInput && !targetInput.value.trim()) { targetInput.focus(); }
        setStatus('软链接默认只读；填写目标目录并保存后，可创建链接。开启在线修改会直接写入目标目录。');
      } else if (pairField(entry, 'id')) {
        setStatus('本地模式不连接 SVN，SVN 地址会被清空。');
      }
      updateSummary(entry);
      return;
    }
    var badge = entry.summary ? entry.summary.querySelector('[data-health-badge]') : null;
    if (badge) {
      badge.className = 'repo-health';
      badge.textContent = '（保存后重新检查）';
      badge.title = '';
    }
    updateSummary(entry);
  });

  // SiteAuth（auth.js）登录/退出后刷新页面：管理员登录面板与只读状态跟随变化
  document.addEventListener('siteauth:change', function (event) {
    var info = event.detail || {};
    var next = authFingerprint(info.user, info.authenticated);
    if (state.authFingerprint === next) {
      return;
    }
    state.authFingerprint = next;
    if(!info.authenticated||!info.user||info.user.role!=='admin'){state.editable=false;state.draft=null;state.config=null;state.savedCodeSettings=null;state.savedCodeVersion='';state.credentials={};state.defaultCredential={};state.dirty=false;state.jsonDirty=false;renderCodeSyncRows({});layout('clearPrivate');layout('refresh');}
    loadConfig();
  });

  document.addEventListener('input', function (event) {
    if (event.target.matches && event.target.matches('[data-profile-json]')) state.jsonDirty = true;
    if (event.target.matches && event.target.matches('[data-repo], [data-folder-group], [data-site-backup], [data-ai]')) state.dirty = true;
    if (event.target.matches && event.target.matches('[data-auth="url"], [data-default="url"]')) {
      all('[data-auth="url"], [data-default="url"]').forEach(function (node) { node.value = event.target.value; });
    }
    if(event.target.closest&&event.target.closest('[data-pair-detail]'))updateSummary(pairOf(event.target));
  });
  window.setInterval(function () { if (!document.hidden) refreshSyncStatus(); }, 15000);
  // 从其它页面带 #repository-trash 进来，或在页内点击该锚点时都能打开仓库回收站
  window.addEventListener('hashchange', function () {
    if (!window.ConfigLayout && window.location.hash === '#repository-trash') loadRepoTrash();
  });
  window.addEventListener('beforeunload', function (event) {
    if (!state.dirty && !state.jsonDirty && !state.pendingCredentials) return;
    event.preventDefault(); event.returnValue = '';
  });
  showPanels();
  if(window.ConfigLayout)window.ConfigLayout.connect({state:state,capture:captureDraft,save:save,
    discard:function(){state.dirty=false;state.jsonDirty=false;layout('jsonMode',false);return loadConfig();},
    loadRecords:loadRecords,clearRecords:clearRecords,loadUsers:function(){if(state.loadUsers)state.loadUsers();},loadTrash:loadRepoTrash,
    latest:function(){return api('__config').then(function(data){layout('preview',data.config,'服务器最新配置',true);});},
    changePassword:function(current,password){return api('__admin/password',{method:'POST',body:JSON.stringify({current:current,password:password})});}});
  loadConfig();
}());
