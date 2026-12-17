// Client behaviour tests for v1.1 (official rewind semantics: fork + open +
// archive source). The harness has no in-place truncation API, so any attempt
// to mutate the source surface would fail immediately.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const loaded = [];
globalThis.window = { __ModuleLoader__: { load(definition) { loaded.push(definition); } } };
await import('../client.js');
const definition = loaded.find((entry) => entry.id === 'dsh-rerun-rewind');
assert.ok(definition);

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  useId: () => 'opener-id',
  useRef: (current) => ({ current }),
};
const plugin = definition.factory((name) => {
  if (name === 'react') return fakeReact;
  throw new Error(`unexpected require: ${name}`);
});
const core = plugin.__internals;
const translate = (key, params = {}) => core.zh[key].replace(/\{(\w+)\}/g, (_match, name) => String(params[name]));

const CATALOG = {
  default: { provider: 'bailian', model: 'kimi' },
  groups: [
    { id: 'bailian', name: '百炼', models: [
      { id: 'kimi', name: 'kimi-k2.7-code', reasoning: { efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }], defaultEffort: 'high' } },
      { id: 'qwen', name: 'qwen3.8-max' },
    ] },
    { id: 'deepseek', name: 'DeepSeek 账号', models: [
      { id: 'flash', name: 'deepseek-flash', reasoning: {
        efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }, { id: 'max', name: '最大' }], defaultEffort: 'off',
      } },
    ] },
  ],
};

const ok = (value) => ({ ok: true, value });

// Realistic log prefix: previous turn 10..25, target message queued at 28.
const EVENTS = [
  { type: 'turn/start', seq: 10, data: { turn: 1 } },
  { type: 'step/start', seq: 12, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 25, data: { turn: 1 } },
  { type: 'agent/inbox/spliced', seq: 28, data: { target: 'next-turn', start: 0, inserted: [{ id: 'm2' }] } },
];

function createHarness(overrides = {}) {
  const calls = [];
  const registered = { slots: [], menus: [], injected: {}, locale: [] };
  const session = {};
  for (const name of ['selectModel', 'attachment', 'prompt', 'events']) {
    session[name] = async (request) => {
      calls.push({ type: name, request });
      if (overrides[name] !== undefined) return overrides[name](request);
      if (name === 'selectModel') return ok({ selected: request });
      if (name === 'attachment') return ok({
        attachment: { ...request.attachment, mediaType: 'image/png', name: 'shot.png' }, data: 'QUJD',
      });
      if (name === 'events') return ok({
        records: EVENTS.filter((e) => e.seq <= request.throughSeq).map((event) => ({ type: 'event', event })),
        hasMore: false,
        cursor: request.throughSeq,
      });
      return ok({ accepted: true });
    };
  }
  const ctx = {
    effect(callback) { return callback(); },
    locale: {
      register: (namespace, dicts) => { registered.locale.push({ namespace, dicts }); return () => {}; },
      bind: () => translate,
    },
    slots: {
      inject: (name, callback) => { registered.injected[name] = callback; },
      register: (description, component) => { registered.slots.push({ description, component }); return () => {}; },
    },
    contextMenus: {
      register: (contribution) => { registered.menus.push(contribution); return () => {}; },
      notify: (message, success, action) => { calls.push({ type: 'notify', message, success, action }); },
      open: (target, point, options) => { calls.push({ type: 'open-menu', target, point, options }); },
    },
    remote: { models: { catalog: async () => ok(CATALOG) }, session },
    uiWorkspace: {
      forkSession: async (sessionId, onCreated, options) => {
        calls.push({ type: 'fork', sessionId, options });
        if (overrides.fork !== undefined) return overrides.fork(sessionId, options);
        return 'session-child';
      },
      openSession: (id) => { calls.push({ type: 'open', id }); },
      archiveSession: async (id, options) => {
        calls.push({ type: 'archive', id, options });
        if (overrides.archive !== undefined) return overrides.archive(id, options);
      },
    },
  };
  plugin.apply(ctx);
  return { calls, registered, ctx };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const ofType = (calls, type) => calls.filter((call) => call.type === type);
const types = (calls) => calls.map((call) => call.type);
const target = (overrides = {}) => ({
  sessionId: 'session-source',
  messageId: 'm2',
  mode: 'rerun',
  content: [{ type: 'text', text: '重写这段话' }],
  turn: { turn: 2, start: 30, end: 60, stepStart: 33 },
  previous: { turn: 1, start: 10, end: 25 },
  current: { provider: 'bailian', model: 'kimi', reasoningEffort: 'high' },
  canAct: true,
  ...overrides,
});

test('replayPlan keeps text, collects images, and counts omitted files', () => {
  const image = { attachmentId: 'a1', mediaType: 'image/png', bytes: 9, width: 2, height: 2 };
  const plan = core.replayPlan([
    { type: 'text', text: '看看这张图' },
    { type: 'image', attachment: image },
    { type: 'file', attachment: { attachmentId: 'f1' } },
    { type: 'text', text: '再说明一下' },
  ]);
  assert.deepEqual(plan.parts, [{ type: 'text', text: '看看这张图' }, { type: 'text', text: '再说明一下' }]);
  assert.deepEqual(plan.images, [image]);
  assert.equal(plan.droppedFiles, 1);
  assert.deepEqual(core.replayPlan(undefined), { parts: [], images: [], droppedFiles: 0 });
});

test('chooseCut prefers the previous turn end and falls back past opening claims', () => {
  const turn = { turn: 2, start: 30, stepStart: 33 };
  const previous = { turn: 1, start: 10, end: 25 };
  const clean = [{ type: 'turn/start', seq: 10, data: {} }, { type: 'turn/end', seq: 25, data: {} }];
  assert.deepEqual(core.chooseCut(turn, previous, clean), { cut: 25, clean: true });
  const queued = [...clean, { type: 'agent/inbox/spliced', seq: 20, data: { inserted: [{}] } }];
  assert.deepEqual(core.chooseCut(turn, previous, queued), { cut: 32, clean: false });
  assert.deepEqual(core.chooseCut(turn, undefined, clean), { cut: 32, clean: false });
  assert.deepEqual(core.chooseCut({ turn: 2, start: 30 }, previous, undefined), { cut: null, clean: false });
});

test('visibleEfforts hides off unless it is the model default', () => {
  const [kimi, qwen] = CATALOG.groups[0].models;
  const [flash] = CATALOG.groups[1].models;
  assert.deepEqual(core.visibleEfforts(kimi).map((e) => e.id), ['high']);
  assert.deepEqual(core.visibleEfforts(flash).map((e) => e.id), ['off', 'high', 'max']);
  assert.deepEqual(core.visibleEfforts(qwen), []);
});

test('rerun menu: current model, file warning, archive hint, then grouped alternatives', () => {
  const seen = [];
  const actions = core.buildRerunMenu({
    t: translate, current: target().current,
    catalog: { value: CATALOG, status: 'ready', error: null },
    canAct: true, content: [...target().content, { type: 'file', attachment: {} }],
    rerun: (selection) => { seen.push(selection); },
  });
  assert.equal(actions[0].label, '用当前模型重跑（kimi-k2.7-code）');
  assert.equal(actions[1].id, 'filesDropped');
  assert.equal(actions[2].label, '回到该指令之前重新发送；原会话归档隐藏，不删除');
  assert.equal(actions[3].label, '选择模型重新跑');
  assert.deepEqual(actions.slice(4).map((a) => a.label), ['百炼', 'DeepSeek 账号']);
  actions[0].run();
  actions[4].children[0].run();
  actions[5].children[0].children[2].run();
  assert.deepEqual(seen, [
    undefined,
    { provider: 'bailian', model: 'kimi', reasoningEffort: 'high' },
    { provider: 'deepseek', model: 'flash', reasoningEffort: 'max' },
  ]);
});

test('one provider lists models flat; unavailable and denied states never run', () => {
  const single = { ...CATALOG, groups: [CATALOG.groups[0]] };
  const flat = core.buildRerunMenu({
    t: translate, current: target().current, catalog: { value: single, status: 'ready', error: null },
    canAct: true, content: target().content, rerun: () => {},
  });
  assert.deepEqual(flat.slice(3).map((a) => a.id), ['model:kimi', 'model:qwen']);
  const loading = core.buildRerunMenu({ t: translate, canAct: true, content: target().content, catalog: { value: null, status: 'loading', error: null }, rerun: () => {} });
  assert.equal(loading[2].label, '正在加载模型列表…');
  const noContent = core.buildRerunMenu({ t: translate, canAct: true, content: [{ type: 'file', attachment: {} }], catalog: { value: CATALOG, status: 'ready', error: null }, rerun: () => {} });
  assert.deepEqual(noContent.map((a) => [a.id, a.disabled, typeof a.run]), [['noContent', true, 'undefined']]);
  const denied = core.buildRerunMenu({ t: translate, canAct: false, content: target().content, catalog: {}, rerun: () => {} });
  assert.deepEqual(denied.map((a) => [a.label, a.disabled]), [['当前会话不支持此操作', true]]);
});

test('rewind menu uses the requested wording and says the source is archived, not deleted', () => {
  let runs = 0;
  const actions = core.buildRewindMenu({ t: translate, canAct: true, rewind: () => { runs += 1; } });
  assert.equal(actions[0].label, '回退到本轮对话发起前');
  assert.equal(actions[1].label, '回到该指令之前继续输入；原会话归档隐藏，不删除');
  actions[0].run();
  actions[1].run?.();
  assert.equal(runs, 1);
  assert.equal(core.buildRewindMenu({ t: translate, canAct: false, rewind: () => {} })[0].disabled, true);
});

test('apply registers locale, message actions, stylesheet, and one menu contribution', () => {
  const harness = createHarness();
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'uiWorkspace', 'remote', 'remote.session', 'remote.models', 'contextMenus']);
  harness.registered.injected[core.SLOT]();
  harness.registered.injected['shell.overlay']();
  assert.deepEqual(harness.registered.slots.map((e) => [e.description.name, e.description.id]), [
    [core.SLOT, 'dsh-rerun-rewind'], ['shell.overlay', 'dsh-rerun-rewind.styles'],
  ]);
  assert.equal(harness.registered.menus.length, 1);
  assert.equal(harness.registered.menus[0].target, core.TARGET_KIND);
});

test('current-model rerun prepares images, forks, prompts the child, opens it, then archives the source', async () => {
  const image = { attachmentId: 'a1', mediaType: 'image/png', bytes: 9, width: 2, height: 2 };
  const harness = createHarness();
  await settle();
  const actions = harness.registered.menus[0].resolve(target({
    content: [{ type: 'text', text: '重跑' }, { type: 'image', attachment: image }, { type: 'file', attachment: {} }],
  }));
  await actions[0].run();
  assert.deepEqual(types(harness.calls), ['notify', 'attachment', 'events', 'fork', 'prompt', 'open', 'archive', 'notify']);
  assert.equal(ofType(harness.calls, 'attachment')[0].request.sessionId, 'session-source');
  assert.deepEqual(ofType(harness.calls, 'fork')[0].options, { atSeq: 25 });
  const { request } = ofType(harness.calls, 'prompt')[0];
  assert.equal(request.sessionId, 'session-child');
  assert.deepEqual(request.content, [
    { type: 'text', text: '重跑' },
    { type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'shot.png' },
  ]);
  assert.equal(ofType(harness.calls, 'open')[0].id, 'session-child');
  const archive = ofType(harness.calls, 'archive')[0];
  assert.equal(archive.id, 'session-source');
  assert.deepEqual(archive.options, { stopActivity: true });
  assert.equal(ofType(harness.calls, 'notify')[1].message, '已回退并重新发送这条指令，1 个文件附件未重新发送，原会话已归档');
  assert.equal(ofType(harness.calls, 'selectModel').length, 0);
});

test('another model is selected on the child before prompting, then the source is archived', async () => {
  const harness = createHarness();
  await settle();
  const actions = harness.registered.menus[0].resolve(target());
  await actions.find((a) => a.id === 'group:deepseek').children[0].children[2].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'selectModel', 'prompt', 'open', 'archive', 'notify']);
  assert.deepEqual(ofType(harness.calls, 'selectModel')[0].request, {
    sessionId: 'session-child', provider: 'deepseek', model: 'flash', reasoningEffort: 'max',
  });
  assert.equal(ofType(harness.calls, 'archive')[0].id, 'session-source');
});

test('rewind forks, opens the child, and archives the source without sending anything', async () => {
  const harness = createHarness();
  await settle();
  const actions = harness.registered.menus[0].resolve(target({ mode: 'rewind' }));
  await actions[0].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'open', 'archive', 'notify']);
  assert.equal(ofType(harness.calls, 'open')[0].id, 'session-child');
  assert.equal(ofType(harness.calls, 'archive')[0].id, 'session-source');
  assert.equal(ofType(harness.calls, 'prompt').length, 0);
  assert.equal(ofType(harness.calls, 'notify')[1].message, '已回退到本轮对话发起前，原会话已归档，可以输入新的指令');
});

test('preparation and fork failures never archive the source', async () => {
  const imageFailure = createHarness({ attachment: () => ({ ok: false, error: { message: 'missing' } }) });
  await settle();
  await imageFailure.registered.menus[0].resolve(target({ content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }))[0].run();
  assert.deepEqual(types(imageFailure.calls), ['notify', 'attachment', 'notify']);
  assert.equal(ofType(imageFailure.calls, 'archive').length, 0);
  assert.equal(ofType(imageFailure.calls, 'notify')[1].message, '读取图片失败，原会话未改动：missing');

  const forkFailure = createHarness({ fork: () => { throw new Error('writer held'); } });
  await settle();
  await forkFailure.registered.menus[0].resolve(target({ mode: 'rewind' }))[0].run();
  assert.deepEqual(types(forkFailure.calls), ['notify', 'events', 'fork', 'notify']);
  assert.equal(ofType(forkFailure.calls, 'archive').length, 0);
  assert.equal(ofType(forkFailure.calls, 'notify')[1].message, '回退失败，原会话未改动：writer held');
});

test('model/prompt failure after fork keeps the source unarchived and offers a way back', async () => {
  const harness = createHarness({ prompt: () => ({ ok: false, error: { message: 'busy' } }) });
  await settle();
  await harness.registered.menus[0].resolve(target())[0].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'prompt', 'notify', 'open']);
  assert.equal(ofType(harness.calls, 'archive').length, 0);
  const failure = ofType(harness.calls, 'notify')[1];
  assert.equal(failure.message, '发送指令失败，原会话未改动：busy');
  assert.equal(failure.action.label, '返回原会话');
  failure.action.run();
  assert.equal(ofType(harness.calls, 'open').at(-1).id, 'session-source');
});

test('archive failure after a successful rewind is reported without losing the child', async () => {
  const harness = createHarness({ archive: () => { throw new Error('denied'); } });
  await settle();
  await harness.registered.menus[0].resolve(target({ mode: 'rewind' }))[0].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'open', 'archive', 'notify']);
  assert.equal(ofType(harness.calls, 'open')[0].id, 'session-child');
  const last = ofType(harness.calls, 'notify')[1];
  assert.equal(last.success, false);
  assert.equal(last.message, '已回退，但归档原会话失败：denied');
});

test('message actions require fork and archive access and capture the clicked message', () => {
  const harness = createHarness();
  harness.registered.injected[core.SLOT]();
  const component = harness.registered.slots[0].component;
  const node = { kind: 'user', data: { messageId: 'm2', content: [{ type: 'text', text: '你好' }] }, location: { kind: 'step', turn: { turn: 2 } } };
  const snapshot = { nodes: { values: () => [node] }, timeline: { turns: new Map([[1, { turn: 1, start: { seq: 10 }, end: { seq: 25 }, steps: [] }]]) } };
  const props = {
    messageId: 'm2', sessionId: 'session-source',
    useChat: (selector) => selector(snapshot),
    useProjection: () => ({ next: target().current }),
    useAccess: () => true,
    useSessionAccess: () => true,
    useContextMenu: () => ({ getTriggerProps: (resolver) => ({ onContextMenu: () => resolver(), tabIndex: 0 }) }),
  };
  const tree = component(props);
  const [rerun, rewind] = tree.children;
  assert.equal(rerun.props['aria-label'], '重跑这条指令');
  assert.equal(rewind.props['aria-label'], '回退到本轮对话发起前');
  const anchor = { getBoundingClientRect: () => ({ left: 40, width: 28, bottom: 90 }) };
  rerun.props.onClick({ currentTarget: anchor });
  rewind.props.onClick({ currentTarget: anchor });
  const opens = ofType(harness.calls, 'open-menu');
  assert.deepEqual(opens.map((c) => c.target.value.mode), ['rerun', 'rewind']);
  assert.equal(opens[0].target.value.canAct, true);
  assert.deepEqual(opens[0].target.value.previous, { turn: 1, start: 10, end: 25, stepStart: undefined });

  const noArchive = component({ ...props, useSessionAccess: () => false });
  assert.equal(noArchive.children[0].props['aria-disabled'], 'true');
  noArchive.children[0].props.onClick({ currentTarget: anchor });
  assert.equal(ofType(harness.calls, 'notify').at(-1).message, '当前会话不支持此操作');
  assert.equal(component({ ...props, messageId: 'missing' }), null);
});

test('stylesheet uses host tokens; only React is imported; no in-place truncation remains', () => {
  const colours = [...core.CSS.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]);
  for (const token of colours) assert.ok(token.startsWith('--dsw-') || token.startsWith('--dsh-'), token);
  assert.doesNotMatch(core.CSS, /#[0-9a-f]{3,8}\b|rgba?\(/);
  assert.match(core.CSS, /\.drr-actions \{[^}]*gap: 8px/);
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/require\(([^)]*)\)/g)].map((m) => m[1]), ["'react'"]);
  assert.doesNotMatch(source, /surfaceOp|runMaintenance|commands\.execute/);
  assert.match(source, /archiveSession/);
});
