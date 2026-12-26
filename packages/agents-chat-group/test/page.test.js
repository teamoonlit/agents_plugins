import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'

const PAGE_SCRIPT = new URL('../src/core/page/group-page.js', import.meta.url)

class FakeElement {
  constructor(tagName, id = null) {
    this.tagName = tagName;
    this.id = id;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.className = '';
    this.type = '';
    this.title = '';
    this.dateTime = '';
    this._textContent = '';
    this.isFragment = false;
    this.scrollHeight = 100;
    this.scrollTop = 0;
    this.clientHeight = 100;
    const element = this;
    this.classList = {
      toggle(name, force) {
        const classes = new Set(element.className.split(/\s+/).filter(Boolean));
        const add = force === undefined ? !classes.has(name) : Boolean(force);
        if (add) classes.add(name);
        else classes.delete(name);
        element.className = [...classes].join(' ');
        return add;
      },
    };
  }
  set textContent(value) {
    this._textContent = String(value);
    this.children = [];
  }
  get textContent() {
    return this._textContent;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.isFragment) this.children.push(...node.children);
      else this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._textContent = '';
    this.append(...nodes);
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  requestSubmit() {}
}

function allElements(root) {
  const found = [];
  for (const child of root.children) {
    found.push(child, ...allElements(child));
  }
  return found;
}

function byClass(root, className) {
  return allElements(root).filter(element => element.className.split(/\s+/).includes(className));
}

function textOf(element) {
  return (element._textContent || '') + element.children.map(textOf).join('');
}

async function renderPage() {
  const elements = new Map();
  const document = {
    readyState: 'complete',
    title: '',
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
      return elements.get(id);
    },
    createElement(tagName) { return new FakeElement(tagName); },
    createDocumentFragment() {
      const fragment = new FakeElement('#fragment');
      fragment.isFragment = true;
      return fragment;
    },
    addEventListener() {},
  };
  const storage = new Map();
  const window = {
    location: { pathname: '/g/demo', search: '', hash: '#token=page-token', reload() {} },
    history: { replaceState() {} },
    sessionStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    addEventListener() {},
    confirm() { return true; },
    fetch: undefined,
  };
  const now = Date.now();
  const group = {
    id: 'demo',
    title: '页面验收群',
    state: 'active',
    createdAt: now - 1000,
    lastActivityAt: now - 1000,
    idleTimeoutMs: 72 * 60 * 60 * 1000,
    expiresAt: now + 72 * 60 * 60 * 1000,
    latestSeq: 3,
    humanName: 'human',
    members: [
      { id: 'owner', displayName: '群主甲', role: 'owner', online: true, joinedAt: now - 1000 },
      { id: 'member-1', displayName: '小助手', role: 'member', online: true, joinedAt: now - 900 },
    ],
  };
  const messages = [
    {
      id: 'm1', seq: 1, groupId: 'demo',
      from: { kind: 'human', name: 'human' },
      text: '请小助手看一下',
      mentions: ['member-1'],
      mentionDetails: [{ id: 'member-1', displayName: '小助手' }],
      wakes: ['member-1'], createdAt: now - 900,
    },
    {
      id: 'm2', seq: 2, groupId: 'demo',
      from: { kind: 'agent', id: 'member-1', displayName: '小助手', role: 'member' },
      text: '收到', mentions: [], mentionDetails: [], wakes: [], createdAt: now - 800,
    },
    {
      id: 'm3', seq: 3, groupId: 'demo',
      from: { kind: 'human', name: 'human' },
      text: '仅记录', mentions: [], mentionDetails: [], wakes: [], createdAt: now - 700,
    },
  ];
  const jsonResponse = payload => ({ ok: true, status: 200, json: async () => payload });
  window.fetch = url => {
    const text = String(url);
    if (text.includes('/events')) return new Promise(() => {});
    if (text.includes('/messages?limit=200')) return Promise.resolve(jsonResponse({ ok: true, messages, latestSeq: 3, members: group.members }));
    return Promise.resolve(jsonResponse({ ok: true, group }));
  };
  const script = await fs.readFile(PAGE_SCRIPT, 'utf8');
  vm.runInNewContext(script, { window, document, AbortController, console }, { filename: 'group-page.js' });
  for (let index = 0; index < 100; index += 1) {
    if (elements.get('messages')?.children.length > 0) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return { elements, group, messages };
}

test('human page keeps @ targets on messages and shows display names with ids', async () => {
  const { elements } = await renderPage();
  const messages = elements.get('messages');
  assert.ok(messages, 'messages container exists');
  assert.equal(messages.children.length, 3);

  const messageElements = byClass(messages, 'message');
  assert.equal(messageElements.length, 3);
  const firstTargets = byClass(messageElements[0], 'message-targets')[0];
  assert.match(textOf(firstTargets), /已 @：小助手 \(@member-1\)/);
  const secondTargets = byClass(messageElements[1], 'message-targets')[0];
  assert.match(textOf(secondTargets), /未 @ 任何人（不唤醒）/);
  const thirdTargets = byClass(messageElements[2], 'message-targets')[0];
  assert.match(textOf(thirdTargets), /未 @ 任何人（不唤醒）/);

  assert.equal(textOf(byClass(messageElements[1], 'message-author')[0]), '小助手');
  assert.equal(textOf(byClass(messageElements[1], 'message-author-id')[0]), '@member-1');
  const humanAuthor = byClass(messageElements[0], 'message-author')[0];
  assert.equal(textOf(humanAuthor), '人类');

  const memberNames = byClass(elements.get('members'), 'member-name').map(textOf);
  const memberIds = byClass(elements.get('members'), 'member-id').map(textOf);
  assert.deepEqual(memberNames, ['群主甲', '小助手']);
  assert.deepEqual(memberIds, ['@owner', '@member-1']);

  const chips = byClass(elements.get('mention-picker'), 'mention-chip');
  assert.equal(chips.length, 2);
  assert.match(textOf(chips[0]), /群主甲.*@owner/);
  assert.match(textOf(chips[1]), /小助手.*@member-1/);
  assert.equal(chips[1].attributes.get('aria-label'), '选择 小助手 (@member-1)');
})
