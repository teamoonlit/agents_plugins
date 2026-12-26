(() => {
  'use strict';

  const REASON_LABELS = Object.freeze({
    owner_closed: '群主会话注销',
    user_closed: '用户注销',
    expired: '空闲超时',
  });
  const MAX_VISIBLE_MESSAGES = 500;

  const state = {
    groupId: null,
    token: null,
    group: null,
    messages: [],
    lastSeq: 0,
    selected: new Set(),
    sending: false,
    connected: false,
    closed: false,
    closedReason: null,
    closedAt: null,
    terminal: false,
    destroyed: false,
    sseAbort: null,
    noticeTimer: null,
  };
  const el = {};

  function memberIdOf(member) {
    return member && (member.id || member.handle) || null;
  }

  function memberDisplayName(member) {
    return member && (member.displayName || member.id || member.handle) || '未知成员';
  }

  function memberLabel(member) {
    const id = memberIdOf(member);
    return id ? memberDisplayName(member) + ' (@' + id + ')' : memberDisplayName(member);
  }

  function findMemberById(id) {
    if (!id || !state.group || !Array.isArray(state.group.members)) return null;
    return state.group.members.find(member => memberIdOf(member) === id) || null;
  }

  function messageMentionDetails(message) {
    if (Array.isArray(message.mentionDetails) && message.mentionDetails.length > 0) return message.mentionDetails;
    return (Array.isArray(message.mentions) ? message.mentions : []).map(id => {
      const member = findMemberById(id);
      return { id, displayName: member ? memberDisplayName(member) : undefined };
    });
  }

  function init() {
    cacheElements();
    bindEvents();
    const groupId = parseGroupId();
    if (!groupId) {
      showFatal('无法打开页面', '页面地址无效。');
      return;
    }
    state.groupId = groupId;
    const token = resolveToken(groupId);
    if (!token) {
      showFatal('需要访问令牌', '请使用群主提供的完整审核页面链接打开此页面。');
      return;
    }
    state.token = token;
    setConnection('pill-warn', '连接中…');
    window.setInterval(renderExpiry, 1000);
    void loadGroup();
  }

  function cacheElements() {
    el.title = document.getElementById('group-title');
    el.meta = document.getElementById('group-meta');
    el.connectionPill = document.getElementById('connection-pill');
    el.statePill = document.getElementById('state-pill');
    el.closedBanner = document.getElementById('closed-banner');
    el.notice = document.getElementById('notice');
    el.fatal = document.getElementById('fatal');
    el.fatalTitle = document.getElementById('fatal-title');
    el.fatalMessage = document.getElementById('fatal-message');
    el.fatalRetry = document.getElementById('fatal-retry');
    el.main = document.getElementById('main');
    el.expiry = document.getElementById('expiry');
    el.messages = document.getElementById('messages');
    el.emptyMessages = document.getElementById('empty-messages');
    el.composer = document.getElementById('composer');
    el.mentionPicker = document.getElementById('mention-picker');
    el.mentionHint = document.getElementById('mention-hint');
    el.messageInput = document.getElementById('message-input');
    el.sendButton = document.getElementById('send-button');
    el.sendError = document.getElementById('send-error');
    el.memberCount = document.getElementById('member-count');
    el.members = document.getElementById('members');
    el.closeGroup = document.getElementById('close-group');
  }

  function bindEvents() {
    el.composer.addEventListener('submit', event => {
      event.preventDefault();
      void sendMessage();
    });
    el.messageInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        el.composer.requestSubmit();
      }
    });
    el.messageInput.addEventListener('input', () => {
      if (!el.sendError.hidden) clearSendError();
    });
    el.closeGroup.addEventListener('click', () => { void closeGroup(); });
    el.fatalRetry.addEventListener('click', () => window.location.reload());
    const abortOnExit = () => {
      state.destroyed = true;
      abortStream();
    };
    window.addEventListener('beforeunload', abortOnExit);
    window.addEventListener('pagehide', abortOnExit);
  }

  function parseGroupId() {
    const match = /^\/g\/([^/]+)\/?$/.exec(window.location.pathname);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }

  function resolveToken(groupId) {
    const fragmentToken = readFragmentToken();
    if (fragmentToken) {
      storeToken(groupId, fragmentToken);
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch {}
      return fragmentToken;
    }
    return readStoredToken(groupId);
  }

  function readFragmentToken() {
    const raw = window.location.hash ? window.location.hash.slice(1) : '';
    if (!raw) return null;
    const prefix = 'token=';
    if (raw.startsWith(prefix)) {
      const encoded = raw.slice(prefix.length);
      if (!encoded) return null;
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    }
    return raw;
  }

  function storageKey(groupId) {
    return 'agents-chat-group:' + groupId + ':token';
  }

  function readStoredToken(groupId) {
    try {
      return window.sessionStorage.getItem(storageKey(groupId));
    } catch {
      return null;
    }
  }

  function storeToken(groupId, token) {
    try {
      window.sessionStorage.setItem(storageKey(groupId), token);
    } catch {}
  }

  function clearStoredToken() {
    if (!state.groupId) return;
    try {
      window.sessionStorage.removeItem(storageKey(state.groupId));
    } catch {}
  }

  function groupPath(suffix) {
    return '/v1/groups/' + encodeURIComponent(state.groupId) + suffix;
  }

  function errorFromResponse(status, payload) {
    const error = new Error((payload && payload.message) || ('请求失败（' + status + '）'));
    error.status = status;
    error.code = payload && payload.code;
    error.reason = payload && payload.reason;
    error.closedAt = payload && payload.closedAt;
    error.payload = payload;
    return error;
  }

  async function api(suffix, options = {}) {
    const headers = { Authorization: 'Bearer ' + state.token, Accept: 'application/json' };
    const init = {
      method: options.method || 'GET',
      headers,
      cache: 'no-store',
      redirect: 'error',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await window.fetch(groupPath(suffix), init);
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    if (!response.ok) throw errorFromResponse(response.status, payload);
    if (!payload || typeof payload !== 'object') {
      const error = new Error('群服务返回了无效响应。');
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function friendlyError(error) {
    if (!error) return '操作失败。';
    if (!error.status) return '无法连接群服务，请稍后重试。';
    switch (error.code) {
      case 'rate_limited': return '发送过于频繁，请稍后再试。';
      case 'message_too_large': return '消息过长，请压缩到 32 KiB 以内。';
      case 'invalid_message': return '消息不能为空。';
      case 'member_offline': return '该成员当前离线，停止只对在线会话生效。';
      case 'owner_cannot_be_removed': return '群主不能被移出；如需结束群，请注销临时群。';
      case 'member_not_found': return '该成员已不在群中。';
      case 'too_many_connections': return '页面连接数过多，请关闭多余页面后重试。';
      default:
        if (error.status >= 500) return '群服务发生内部错误，请稍后重试。';
        return error.message || '操作失败。';
    }
  }

  function handleTerminalError(error) {
    if (!error) return false;
    if (error.code === 'group_closed' || error.status === 410) {
      const payload = error.payload || {};
      applyClosed(error.reason || payload.reason, error.closedAt || payload.closedAt);
      return true;
    }
    if (error.status === 401) {
      showFatal('无法访问临时群', '页面令牌无效或已失效。', { clearToken: true });
      return true;
    }
    if (error.status === 403) {
      showFatal('无法访问临时群', friendlyError(error));
      return true;
    }
    if (error.status === 404 && error.code === 'group_unknown') {
      showFatal('临时群不存在', '该临时群可能从未存在，或关闭记录已过期。');
      return true;
    }
    return false;
  }

  function handleApiError(error, mode) {
    if (handleTerminalError(error)) return;
    if (mode === 'send') showSendError(friendlyError(error));
    else showNotice(friendlyError(error));
  }

  async function loadGroup() {
    try {
      const [info, history] = await Promise.all([api('', { method: 'GET' }), api('/messages?limit=200', { method: 'GET' })]);
      if (!info || !info.group) throw new Error('群服务返回了无效群信息。');
      state.group = info.group;
      state.messages = Array.isArray(history.messages) ? history.messages : [];
      state.lastSeq = typeof history.latestSeq === 'number' ? history.latestSeq : 0;
      state.closed = false;
      el.main.hidden = false;
      renderAll();
      scrollMessagesToBottom();
      void runStream();
    } catch (error) {
      if (handleTerminalError(error)) return;
      setConnection('pill-off', '连接失败');
      showFatal('无法连接临时群', '无法连接临时群服务。请确认群主会话仍在运行，然后重试。', { retry: true });
    }
  }

  async function runStream() {
    let delay = 500;
    while (!state.closed && !state.terminal && !state.destroyed) {
      if (!state.connected) setConnection('pill-warn', '连接中…');
      const controller = new AbortController();
      state.sseAbort = controller;
      try {
        const response = await window.fetch(
          groupPath('/events?after=' + encodeURIComponent(String(state.lastSeq))),
          {
            method: 'GET',
            headers: { Authorization: 'Bearer ' + state.token, Accept: 'text/event-stream' },
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal,
          }
        );
        if (state.closed || state.terminal || state.destroyed) return;
        if (!response.ok) {
          let payload = null;
          try { payload = await response.json(); } catch {}
          if (response.status === 410) {
            applyClosed(payload && payload.reason, payload && payload.closedAt);
            return;
          }
          if (response.status === 401) {
            showFatal('无法访问临时群', '页面令牌无效或已失效。', { clearToken: true });
            return;
          }
          if (response.status === 403) {
            showFatal('无法访问临时群', (payload && payload.message) || '该页面令牌无权访问此群。');
            return;
          }
          if (response.status === 404) {
            showFatal('临时群不存在', '该临时群可能从未存在，或关闭记录已过期。');
            return;
          }
          throw new Error('event stream failed');
        }
        state.connected = true;
        setConnection('pill-ok', '已连接');
        delay = 500;
        await readSse(response, controller);
        if (state.closed || state.terminal || state.destroyed) return;
      } catch (error) {
        if (state.closed || state.terminal || state.destroyed) return;
      } finally {
        if (state.sseAbort === controller) state.sseAbort = null;
      }
      if (state.closed || state.terminal || state.destroyed) return;
      state.connected = false;
      setConnection('pill-warn', '重连中…');
      await wait(delay);
      delay = Math.min(delay * 2, 10000);
    }
  }

  async function readSse(response, controller) {
    if (!response.body || !response.body.getReader) throw new Error('event stream body is unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        handleSseFrame(frame);
        if (state.closed || state.terminal || state.destroyed) {
          abortStream();
          return;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  }

  function handleSseFrame(frame) {
    let eventName = 'message';
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const field = line.slice(0, colon);
      let value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') eventName = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (dataLines.length === 0) return;
    let data;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    if (eventName === 'message') receiveMessage(data);
    else if (eventName === 'control') receiveControl(data);
  }

  function receiveMessage(message) {
    if (!message || typeof message.seq !== 'number') return;
    if (message.seq <= state.lastSeq) return;
    state.lastSeq = message.seq;
    state.messages.push(message);
    if (state.messages.length > MAX_VISIBLE_MESSAGES) {
      state.messages.splice(0, state.messages.length - MAX_VISIBLE_MESSAGES);
    }
    if (state.group) {
      state.group.lastActivityAt = Math.max(state.group.lastActivityAt || 0, message.createdAt || 0);
      if (typeof state.group.idleTimeoutMs === 'number') {
        state.group.expiresAt = state.group.lastActivityAt + state.group.idleTimeoutMs;
      }
    }
    renderMessages();
    renderExpiry();
    renderHeader();
  }

  function receiveControl(control) {
    if (!control || typeof control !== 'object') return;
    if (control.type === 'group_closed') {
      applyClosed(control.reason, control.closedAt);
      return;
    }
    if (state.closed || state.terminal || state.destroyed) return;
    if (control.type === 'presence' || control.type === 'member_joined' || control.type === 'member_left' || control.type === 'member_removed') {
      if (state.group && Array.isArray(control.members)) {
        state.group.members = control.members;
        pruneSelected();
        renderHeader();
        renderMembers();
      }
      return;
    }
    if (control.type === 'member_stop') {
      if (control.handle) {
        const member = findMemberById(control.handle);
        const label = member ? memberLabel(member) : '@' + control.handle;
        showNotice('已请求停止 ' + label + ' 的当前会话。');
      }
    }
  }

  function applyClosed(reason, closedAt) {
    if (state.closed) return;
    state.closed = true;
    state.closedReason = reason || 'unknown';
    state.closedAt = typeof closedAt === 'number' ? closedAt : Date.now();
    state.connected = false;
    state.sending = false;
    state.selected.clear();
    abortStream();
    hideNotice();
    clearSendError();
    if (state.group) state.group.state = 'closed';
    el.fatal.hidden = true;
    el.closedBanner.hidden = false;
    el.closedBanner.textContent = closedBannerText(state.closedReason, state.closedAt);
    setConnection('pill-off', '已结束');
    if (!state.group) el.main.hidden = true;
    renderAll();
  }

  function closedBannerText(reason, closedAt) {
    const label = REASON_LABELS[reason] || reason || '未知原因';
    const time = typeof closedAt === 'number' ? formatDateTime(closedAt) : '未知';
    return '此临时群已注销（原因：' + label + '）。注销时间：' + time + '。当前页面只读，不能继续发送或操作。';
  }

  function showFatal(title, message, options = {}) {
    if (state.closed) return;
    state.terminal = true;
    state.connected = false;
    abortStream();
    if (options.clearToken) clearStoredToken();
    hideNotice();
    clearSendError();
    el.fatalTitle.textContent = title;
    el.fatalMessage.textContent = message;
    el.fatalRetry.hidden = !options.retry;
    el.fatal.hidden = false;
    el.main.hidden = true;
    el.closedBanner.hidden = true;
    setConnection('pill-off', '无法访问');
    document.title = title + ' · 临时群';
  }

  function showNotice(text) {
    if (state.closed || state.terminal || state.destroyed) return;
    el.notice.textContent = text;
    el.notice.hidden = false;
    if (state.noticeTimer) window.clearTimeout(state.noticeTimer);
    state.noticeTimer = window.setTimeout(() => {
      state.noticeTimer = null;
      el.notice.hidden = true;
    }, 4500);
  }

  function hideNotice() {
    if (state.noticeTimer) window.clearTimeout(state.noticeTimer);
    state.noticeTimer = null;
    el.notice.hidden = true;
  }

  function showSendError(message) {
    el.sendError.textContent = message;
    el.sendError.hidden = false;
  }

  function clearSendError() {
    el.sendError.textContent = '';
    el.sendError.hidden = true;
  }

  function setConnection(className, label) {
    el.connectionPill.className = 'pill ' + className;
    el.connectionPill.textContent = label;
  }

  function setPill(element, className, label) {
    element.className = 'pill ' + className;
    element.textContent = label;
  }

  function abortStream() {
    if (!state.sseAbort) return;
    const controller = state.sseAbort;
    state.sseAbort = null;
    try { controller.abort(); } catch {}
  }

  function wait(ms) {
    return new Promise(resolve => window.setTimeout(resolve, ms));
  }

  function renderAll() {
    renderHeader();
    renderMembers();
    renderExpiry();
    renderMessages();
  }

  function renderHeader() {
    let title = '临时群';
    let meta = '正在加载…';
    let stateLabel = '加载中';
    let stateClass = 'pill-off';
    if (state.group) {
      title = state.group.title || title;
      meta = '临时群 · ' + (Array.isArray(state.group.members) ? state.group.members.length : 0) + ' 位成员';
      stateLabel = '进行中';
      stateClass = 'pill-ok';
    }
    if (state.closed) {
      title = state.group && state.group.title ? state.group.title : '临时群（已注销）';
      meta = '此群已注销，页面只读。';
      stateLabel = '已注销';
      stateClass = 'pill-danger';
    }
    el.title.textContent = title;
    el.meta.textContent = meta;
    setPill(el.statePill, stateClass, stateLabel);
    if (!state.terminal) {
      document.title = (state.closed ? title + '（已注销）' : title) + ' · 临时群';
    }
  }

  function renderMembers() {
    el.members.replaceChildren();
    el.memberCount.textContent = '';
    if (!state.group) {
      renderMentionPicker();
      return;
    }
    const members = Array.isArray(state.group.members) ? state.group.members : [];
    el.memberCount.textContent = members.length + ' 人';
    for (const member of members) {
      const item = document.createElement('li');
      item.className = 'member-item';
      const main = document.createElement('div');
      main.className = 'member-main';
      const dot = document.createElement('span');
      dot.className = 'online-dot' + (member.online ? ' is-online' : '');
      dot.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'member-name';
      name.textContent = memberDisplayName(member);
      const idLabel = document.createElement('span');
      idLabel.className = 'member-id';
      idLabel.textContent = '@' + memberIdOf(member);
      main.append(dot, name, idLabel);
      if (member.role === 'owner') {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = '群主';
        main.append(badge);
      }
      const status = document.createElement('span');
      status.className = 'badge badge-muted';
      status.textContent = member.online ? '在线' : '离线';
      main.append(status);
      item.append(main);
      if (!state.closed && !state.terminal) {
        const actions = document.createElement('div');
        actions.className = 'member-actions';
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'link-button';
        stop.textContent = '停止';
        stop.disabled = !member.online;
        stop.title = member.online ? '停止该成员当前会话的当前轮' : '成员离线，停止只对在线会话生效';
        stop.addEventListener('click', () => { void stopMember(member); });
        actions.append(stop);
        if (member.role !== 'owner') {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'link-button danger-text';
          remove.textContent = '移出';
          remove.addEventListener('click', () => { void removeMember(member); });
          actions.append(remove);
        }
        item.append(actions);
      }
      el.members.append(item);
    }
    renderMentionPicker();
  }

  function pruneSelected() {
    if (!state.group || !Array.isArray(state.group.members)) {
      state.selected.clear();
      return;
    }
    const ids = new Set(state.group.members.map(memberIdOf));
    for (const id of [...state.selected]) {
      if (!ids.has(id)) state.selected.delete(id);
    }
  }

  function renderMentionPicker() {
    el.mentionPicker.replaceChildren();
    pruneSelected();
    const disabled = state.closed || state.terminal || !state.group;
    if (state.group && Array.isArray(state.group.members)) {
      for (const member of state.group.members) {
        const id = memberIdOf(member);
        const selected = state.selected.has(id);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mention-chip' + (selected ? ' is-selected' : '');
        const display = document.createElement('span');
        display.className = 'mention-chip-name';
        display.textContent = memberDisplayName(member);
        const idLabel = document.createElement('span');
        idLabel.className = 'mention-chip-id';
        idLabel.textContent = '@' + id;
        chip.append(display, idLabel);
        chip.disabled = disabled;
        chip.setAttribute('aria-label', '选择 ' + memberDisplayName(member) + ' (@' + id + ')');
        chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
        chip.addEventListener('click', () => {
          if (state.closed || state.terminal) return;
          if (state.selected.has(id)) state.selected.delete(id);
          else state.selected.add(id);
          const nowSelected = state.selected.has(id);
          chip.classList.toggle('is-selected', nowSelected);
          chip.setAttribute('aria-pressed', nowSelected ? 'true' : 'false');
          updateMentionHint();
        });
        el.mentionPicker.append(chip);
      }
    }
    updateMentionHint();
    renderComposerControls();
  }

  function updateMentionHint() {
    if (state.closed) {
      el.mentionHint.textContent = '群已注销，页面只读。';
      return;
    }
    if (!state.group) {
      el.mentionHint.textContent = '正在加载…';
      return;
    }
    const members = Array.isArray(state.group.members) ? state.group.members : [];
    const selected = members.filter(member => state.selected.has(memberIdOf(member)));
    if (selected.length === 0) {
      el.mentionHint.textContent = '不 @ 任何成员时，消息只写入记录，不会唤醒 agent。';
      return;
    }
    const labels = selected.map(member => memberLabel(member) + (member.online ? '' : '（离线）'));
    el.mentionHint.textContent = '发送后将 @ ' + labels.join('、') + '；未被 @ 的成员不会唤醒。';
  }

  function renderComposerControls() {
    const enabled = !state.closed && !state.terminal && Boolean(state.group);
    el.messageInput.disabled = !enabled;
    el.sendButton.disabled = !enabled || state.sending;
    el.closeGroup.disabled = !enabled;
    el.sendButton.textContent = state.sending ? '发送中…' : '发送';
  }

  function renderMessages() {
    const hadScroll = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight < 80;
    const hasMessages = state.messages.length > 0;
    el.messages.hidden = !hasMessages;
    el.emptyMessages.hidden = hasMessages;
    const fragment = document.createDocumentFragment();
    for (const message of state.messages) fragment.append(buildMessageElement(message));
    el.messages.replaceChildren(fragment);
    if (hasMessages && hadScroll) el.messages.scrollTop = el.messages.scrollHeight;
  }

  function buildMessageElement(message) {
    const article = document.createElement('article');
    const from = message.from || {};
    article.className = 'message' + (from.kind === 'human' ? ' is-human' : '');
    const meta = document.createElement('div');
    meta.className = 'message-meta';
    const author = document.createElement('span');
    author.className = 'message-author';
    if (from.kind === 'human') {
      author.textContent = '人类' + (from.name && from.name !== 'human' ? '（' + from.name + '）' : '');
      meta.append(author);
    } else {
      const fromId = from.id || from.handle || 'unknown';
      author.textContent = from.displayName || fromId;
      const idLabel = document.createElement('span');
      idLabel.className = 'message-author-id';
      idLabel.textContent = '@' + fromId;
      meta.append(author, idLabel);
    }
    if (from.kind === 'agent' && from.role === 'owner') {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '群主';
      meta.append(badge);
    }
    const time = document.createElement('time');
    time.className = 'message-time';
    time.textContent = formatDateTime(message.createdAt);
    if (typeof message.createdAt === 'number') {
      try { time.dateTime = new Date(message.createdAt).toISOString(); } catch {}
    }
    meta.append(time);
    const targets = document.createElement('div');
    targets.className = 'message-targets';
    const details = messageMentionDetails(message);
    if (details.length === 0) {
      const none = document.createElement('span');
      none.className = 'message-targets-empty';
      none.textContent = '未 @ 任何人（不唤醒）';
      targets.append(none);
    } else {
      const label = document.createElement('span');
      label.className = 'message-targets-label';
      label.textContent = '已 @：';
      targets.append(label);
      for (const detail of details) {
        const target = document.createElement('span');
        target.className = 'mention-target';
        const member = findMemberById(detail.id);
        const displayName = detail.displayName || (member ? memberDisplayName(member) : '');
        target.textContent = displayName ? displayName + ' (@' + detail.id + ')' : '@' + detail.id;
        targets.append(target);
      }
    }
    const text = document.createElement('div');
    text.className = 'message-text';
    text.textContent = typeof message.text === 'string' ? message.text : '';
    article.append(meta, targets, text);
    return article;
  }

  function scrollMessagesToBottom() {
    if (state.messages.length === 0) return;
    el.messages.scrollTop = el.messages.scrollHeight;
  }

  function renderExpiry() {
    if (state.closed || state.terminal || !state.group || typeof state.group.expiresAt !== 'number') {
      el.expiry.textContent = '';
      return;
    }
    const remaining = state.group.expiresAt - Date.now();
    if (remaining <= 0) el.expiry.textContent = '空闲到期：即将自动注销';
    else el.expiry.textContent = '空闲到期 ' + formatDateTime(state.group.expiresAt) + ' · 剩余 ' + formatRemaining(remaining);
  }

  function formatRemaining(ms) {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0) return days + ' 天 ' + hours + ' 小时';
    if (hours > 0) return hours + ' 小时 ' + minutes + ' 分';
    if (minutes > 0) return minutes + ' 分 ' + seconds + ' 秒';
    return seconds + ' 秒';
  }

  function formatDateTime(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '未知时间';
    return date.toLocaleString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
  }

  async function sendMessage() {
    if (state.closed || state.terminal || state.sending || !state.group) return;
    const text = el.messageInput.value;
    if (text.trim() === '') {
      showSendError('消息不能为空。');
      return;
    }
    clearSendError();
    state.sending = true;
    renderComposerControls();
    try {
      const payload = await api('/messages', {
        method: 'POST',
        body: { text, mentions: [...state.selected] },
      });
      el.messageInput.value = '';
      state.selected.clear();
      renderMentionPicker();
      const notices = [];
      if (!state.connected) notices.push('消息已保存；连接恢复后会显示。');
      const notifications = Array.isArray(payload.notifications) ? payload.notifications : [];
      const offline = notifications.filter(item => item && item.status === 'offline').map(item => {
        const id = item.id || item.handle;
        const displayName = item.displayName || (findMemberById(id) ? memberDisplayName(findMemberById(id)) : '');
        return displayName ? displayName + ' (@' + id + ')' : '@' + id;
      });
      if (offline.length > 0) notices.push('消息已保存；' + offline.join('、') + ' 当前离线，可能稍后才看到。');
      if (notices.length > 0) showNotice(notices.join(' '));
    } catch (error) {
      handleApiError(error, 'send');
    } finally {
      state.sending = false;
      renderComposerControls();
    }
  }

  async function stopMember(member) {
    if (state.closed || state.terminal) return;
    if (!member) return;
    const id = memberIdOf(member);
    if (!id) return;
    const label = memberLabel(member);
    const confirmed = window.confirm('确定要停止 ' + label + ' 当前会话的当前轮吗？该操作是会话级的，可能影响此会话上的其他工作，但成员仍会留在群中。');
    if (!confirmed) return;
    try {
      await api('/members/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
      showNotice('已请求停止 ' + label + ' 的当前会话。');
    } catch (error) {
      handleApiError(error, 'notice');
    }
  }

  async function removeMember(member) {
    if (state.closed || state.terminal) return;
    if (!member) return;
    const id = memberIdOf(member);
    if (!id) return;
    const label = memberLabel(member);
    const confirmed = window.confirm('确定要把 ' + label + ' 移出临时群吗？其未处理的群消息会被清除，当前由本群触发的轮次会被取消，令牌也会失效。');
    if (!confirmed) return;
    try {
      const payload = await api('/members/' + encodeURIComponent(id), { method: 'DELETE' });
      if (state.group && Array.isArray(payload.members)) {
        state.group.members = payload.members;
        pruneSelected();
        renderHeader();
        renderMembers();
      }
      showNotice('已移出 ' + label + '。');
    } catch (error) {
      handleApiError(error, 'notice');
    }
  }

  async function closeGroup() {
    if (state.closed || state.terminal) return;
    const confirmed = window.confirm('确定要注销这个临时群吗？群内成员将无法再次发送或加入，记录和令牌会被清除，此操作不可撤销。');
    if (!confirmed) return;
    try {
      const payload = await api('/close', { method: 'POST' });
      applyClosed(payload.reason || 'user_closed', payload.closedAt);
    } catch (error) {
      handleApiError(error, 'notice');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
