// Behaviour tests for dsh-rerun-rewind. Runs in Node with no dependencies:
// the client module is loaded through a fake module loader and driven with
// fake Host services, so the branch, model, and prompt orchestration is
// verified without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const loaded = [];
globalThis.window = { __ModuleLoader__: { load(definition) { loaded.push(definition); } } };
await import('../client.js');

const definition = loaded.find((entry) => entry.id === 'dsh-rerun-rewind');
assert.ok(definition, 'client module registers itself with the module loader');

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
const { zh } = core;

const translate = (key, params = {}) => zh[key].replace(/\{(\w+)\}/g, (_match, name) => String(params[name]));
const CATALOG = {
  default: { provider: 'bailian', model: 'kimi' },
  routableProviders: ['bailian', 'deepseek'],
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
  failures: [],
};

// Event order copied from a real Session log: the prompt is queued before
// `turn/start` and claimed after it, before `step/start`.
const splice = (seq, inserted, removedCount) => ({
  type: 'agent/inbox/spliced', seq, time: 0,
  data: { target: 'next-turn', start: 0, removedCount, inserted: inserted.map((id) => ({ id, content: [] })) },
});
const EVENTS = [
  { type: 'turn/start', seq: 10, time: 0, data: { turn: 1 } },
  splice(11, [], 1),
  { type: 'step/start', seq: 12, time: 0, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 25, time: 0, data: { turn: 1 } },
  splice(28, ['m2'], 0),
  { type: 'turn/start', seq: 30, time: 0, data: { turn: 2 } },
  splice(31, [], 1),
  { type: 'step/start', seq: 33, time: 0, data: { turn: 2, step: 1 } },
];

const TURN = { turn: 2, start: 30, end: 60, stepStart: 33 };
const PREVIOUS = { turn: 1, start: 10, end: 25 };

function createHarness({ events = EVENTS, overrides = {} } = {}) {
  const calls = [];
  const disposers = [];
  const registered = { slots: [], menus: [], injected: {}, locale: [] };
  const ok = (value) => ({ ok: true, value });
  const defaults = {
    events: (request) => ok({
      records: events.filter((event) => event.seq <= request.throughSeq).map((event) => ({ type: 'event', event })),
      hasMore: false,
      cursor: request.throughSeq,
    }),
    selectModel: (request) => ok({ selected: request }),
    attachment: (request) => ok({
      attachment: { ...request.attachment, mediaType: 'image/png', name: 'shot.png' },
      data: 'QUJD',
    }),
    prompt: () => ok({ accepted: true }),
    forkSession: () => 'session-child',
  };
  const session = {};
  for (const name of ['events', 'selectModel', 'attachment', 'prompt']) {
    session[name] = async (request) => {
      calls.push({ type: name, request });
      return overrides[name] === undefined ? defaults[name](request) : overrides[name](request);
    };
  }
  const ctx = {
    effect(callback) {
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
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
    remote: {
      models: { catalog: async () => ok(CATALOG) },
      session,
    },
    uiWorkspace: {
      forkSession: async (sessionId, onCreated, options) => {
        calls.push({ type: 'fork', options });
        if (overrides.forkSession !== undefined) return overrides.forkSession(sessionId, onCreated, options);
        return defaults.forkSession(sessionId, onCreated, options);
      },
      openSession: (id) => { calls.push({ type: 'open', id }); },
    },
  };
  plugin.apply(ctx);
  return { calls, disposers, registered, ctx };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const ofType = (calls, type) => calls.filter((call) => call.type === type);
const types = (calls) => calls.map((call) => call.type);

function target(overrides = {}) {
  return {
    sessionId: 'session-source',
    messageId: 'm2',
    mode: 'rerun',
    content: [{ type: 'text', text: '重写这段话' }, { type: 'file', attachment: { attachmentId: 'f1' } }],
    turn: TURN,
    previous: PREVIOUS,
    current: { provider: 'bailian', model: 'kimi', reasoningEffort: 'high' },
    canFork: true,
    ...overrides,
  };
}

test('chooseCut uses the previous turn end when nothing was queued during that turn', () => {
  const events = EVENTS.filter((event) => event.seq < TURN.start);
  assert.deepEqual(core.chooseCut(TURN, PREVIOUS, events), { cut: 25, clean: true });
});

test('chooseCut moves past the opening claims when a prompt was queued during the previous turn', () => {
  const events = [...EVENTS.filter((event) => event.seq < TURN.start), splice(20, ['m2'], 0)];
  assert.deepEqual(core.chooseCut(TURN, PREVIOUS, events), { cut: 32, clean: false });
});

test('chooseCut falls back safely for a first turn, an unloaded turn, or an unread history', () => {
  assert.deepEqual(core.chooseCut(TURN, undefined, EVENTS), { cut: 32, clean: false });
  assert.deepEqual(core.chooseCut(TURN, PREVIOUS, undefined), { cut: 32, clean: false });
  const short = EVENTS.filter((event) => event.seq >= 26);
  assert.deepEqual(core.chooseCut(TURN, PREVIOUS, short), { cut: 32, clean: false });
  assert.deepEqual(core.chooseCut({ turn: 2, start: 30 }, PREVIOUS, undefined), { cut: null, clean: false });
});

test('visibleEfforts hides "off" unless it is the model default', () => {
  const [kimi, qwen] = CATALOG.groups[0].models;
  const [flash] = CATALOG.groups[1].models;
  assert.deepEqual(core.visibleEfforts(kimi).map((effort) => effort.id), ['high']);
  assert.deepEqual(core.visibleEfforts(flash).map((effort) => effort.id), ['off', 'high', 'max']);
  assert.deepEqual(core.visibleEfforts(qwen), []);
  assert.deepEqual(core.visibleEfforts(undefined), []);
});

test('replayPlan keeps text, collects images, and counts files it cannot resend', () => {
  const image = { attachmentId: 'a1', mediaType: 'image/png', bytes: 9, width: 2, height: 2 };
  const plan = core.replayPlan([
    { type: 'text', text: '看看这张图' },
    { type: 'image', attachment: image },
    { type: 'file', attachment: { attachmentId: 'f1', name: 'a.txt', bytes: 3 } },
    { type: 'text', text: '再说明一下' },
  ]);
  assert.deepEqual(plan.parts, [{ type: 'text', text: '看看这张图' }, { type: 'text', text: '再说明一下' }]);
  assert.deepEqual(plan.images, [image]);
  assert.equal(plan.droppedFiles, 1);
  assert.deepEqual(core.replayPlan(undefined), { parts: [], images: [], droppedFiles: 0 });
});

test('the rerun menu offers the current model, warns about dropped files, then every other model', () => {
  const seen = [];
  const actions = core.buildRerunMenu({
    t: translate,
    current: { provider: 'bailian', model: 'kimi' },
    catalog: { value: CATALOG, status: 'ready', error: null },
    canFork: true,
    content: target().content,
    rerun: (selection) => { seen.push(selection); },
  });
  assert.equal(actions[0].label, '用当前模型重跑（kimi-k2.7-code）');
  assert.deepEqual([actions[1].id, actions[1].disabled], ['filesDropped', true]);
  assert.equal(actions[1].label, '此消息含 1 个文件附件，重跑时不会重新发送');
  assert.deepEqual([actions[2].id, actions[2].disabled, actions[2].separatorBefore], ['switch', true, true]);
  assert.deepEqual(actions.slice(3).map((action) => action.label), ['百炼', 'DeepSeek 账号']);
  const [kimi, qwen] = actions[3].children;
  assert.equal(kimi.children, undefined, 'one visible effort selects directly');
  assert.equal(qwen.children, undefined);
  assert.deepEqual(actions[4].children[0].children.map((effort) => effort.id), ['effort:off', 'effort:high', 'effort:max']);
  assert.equal(actions[4].children[0].children[2].label, '最大');

  actions[0].run();
  kimi.run();
  qwen.run();
  actions[4].children[0].children[2].run();
  assert.deepEqual(seen, [
    undefined,
    { provider: 'bailian', model: 'kimi', reasoningEffort: 'high' },
    { provider: 'bailian', model: 'qwen' },
    { provider: 'deepseek', model: 'flash', reasoningEffort: 'max' },
  ]);
});

test('a single provider lists its models without an extra submenu level', () => {
  const single = { ...CATALOG, groups: [{ id: 'bailian', name: '百炼', models: CATALOG.groups[0].models }] };
  const actions = core.buildRerunMenu({
    t: translate,
    current: { provider: 'bailian', model: 'kimi' },
    catalog: { value: single, status: 'ready', error: null },
    canFork: true,
    content: [{ type: 'text', text: 'x' }],
    rerun: () => {},
  });
  assert.deepEqual(actions.slice(2).map((action) => action.id), ['model:kimi', 'model:qwen']);
});

test('the rerun menu explains a loading, failed, or empty catalog, missing content, and a missing permission', () => {
  const base = { t: translate, canFork: true, content: [{ type: 'text', text: 'x' }], rerun: () => {} };
  const loading = core.buildRerunMenu({ ...base, catalog: { value: null, status: 'loading', error: null } });
  assert.equal(loading[0].label, '用当前模型重跑');
  assert.equal(loading[1].label, '正在加载模型列表…');
  assert.equal(loading[1].disabled, true);
  const failed = core.buildRerunMenu({ ...base, catalog: { value: null, status: 'error', error: 'x' } });
  assert.equal(failed[1].label, '模型列表加载失败，请重新打开菜单重试');
  const empty = core.buildRerunMenu({ ...base, catalog: { value: { groups: [{ id: 'p', models: [] }] }, status: 'ready', error: null } });
  assert.equal(empty[1].label, '没有可用的模型');
  const noContent = core.buildRerunMenu({ ...base, content: [{ type: 'file', attachment: {} }], catalog: { value: CATALOG, status: 'ready', error: null } });
  assert.deepEqual(noContent.map((action) => [action.id, action.disabled]), [['noContent', true]]);
  assert.equal(noContent[0].label, '这条指令没有可重新发送的文字或图片');
  const denied = core.buildRerunMenu({ ...base, canFork: false, catalog: { value: null, status: 'idle', error: null } });
  assert.deepEqual(denied.map((action) => [action.id, action.label, action.disabled]), [['denied', '没有创建分支的权限', true]]);
});

test('the rewind menu explains that this message stays out of the new branch', () => {
  let runs = 0;
  const actions = core.buildRewindMenu({ t: translate, canFork: true, rewind: () => { runs += 1; } });
  assert.equal(actions[0].label, '回退到这条指令之前，输入新的指令');
  assert.equal(actions[1].disabled, true);
  assert.equal(actions[1].label, '原对话保留不动；这条指令及之后的内容不会带入新分支');
  actions[0].run();
  actions[1].run?.();
  assert.equal(runs, 1);
  assert.equal(core.buildRewindMenu({ t: translate, canFork: false, rewind: () => {} })[0].disabled, true);
});

test('the node index finds one user message and the turn before it', () => {
  const node = { kind: 'user', data: { messageId: 'm2' }, location: { kind: 'step', turn: { turn: 2 } } };
  const previous = { turn: 1 };
  const snapshot = {
    nodes: { values: () => [{ kind: 'assistant' }, { kind: 'user', data: { messageId: 'm1' } }, node] },
    timeline: { turns: new Map([[1, previous], [2, { turn: 2 }]]) },
  };
  assert.equal(core.findUserNode(snapshot, 'm2'), node);
  assert.equal(core.findUserNode(snapshot, 'm9'), undefined);
  assert.equal(core.previousTurnOf(snapshot, node), previous);
  assert.equal(core.previousTurnOf(snapshot, undefined), undefined);
});

test('apply registers the locale, the message actions, the stylesheet, and one menu contribution', () => {
  const harness = createHarness();
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'uiWorkspace', 'remote', 'remote.session', 'remote.models', 'contextMenus']);
  assert.deepEqual(harness.registered.locale.map((entry) => entry.namespace), ['dsh-rerun-rewind']);
  assert.ok(harness.registered.injected[core.SLOT], 'waits for the user-actions slot');
  assert.ok(harness.registered.injected['shell.overlay'], 'waits for the overlay slot');
  harness.registered.injected[core.SLOT]();
  harness.registered.injected['shell.overlay']();
  assert.deepEqual(harness.registered.slots.map((entry) => [entry.description.name, entry.description.id]), [
    [core.SLOT, 'dsh-rerun-rewind'],
    ['shell.overlay', 'dsh-rerun-rewind.styles'],
  ]);
  assert.equal(harness.registered.menus.length, 1);
  assert.equal(harness.registered.menus[0].target, core.TARGET_KIND);
  assert.deepEqual(harness.registered.menus[0].observe().map((store) => store.getSnapshot().status), ['idle']);
});

test('rerun with the current model announces, forks at the clean boundary, resends text and images, then opens the branch', async () => {
  const image = { attachmentId: 'a1', mediaType: 'image/png', bytes: 9, width: 2, height: 2 };
  const harness = createHarness();
  await settle();
  const contribution = harness.registered.menus[0];
  assert.equal(contribution.observe()[0].getSnapshot().status, 'ready', 'the catalog is warmed at activation');
  const actions = contribution.resolve(target({ content: [{ type: 'text', text: '重跑' }, { type: 'image', attachment: image }, { type: 'file', attachment: {} }] }));
  assert.equal(actions[0].label, '用当前模型重跑（kimi-k2.7-code）');
  await actions[0].run();

  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'attachment', 'prompt', 'notify', 'open']);
  assert.equal(ofType(harness.calls, 'notify')[0].message, '正在新分支中重跑这条指令…');
  assert.equal(ofType(harness.calls, 'events')[0].request.throughSeq, TURN.start - 1);
  assert.deepEqual(ofType(harness.calls, 'fork')[0].options, { atSeq: PREVIOUS.end });
  const { request } = ofType(harness.calls, 'prompt')[0];
  assert.equal(request.sessionId, 'session-child');
  assert.equal(request.mode, 'queue');
  assert.match(request.requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(request.content, [
    { type: 'text', text: '重跑' },
    { type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'shot.png' },
  ]);
  const done = ofType(harness.calls, 'notify')[1];
  assert.equal(done.success, true);
  assert.equal(done.message, '已在新分支中重新发送这条指令，1 个文件附件未重新发送');
  assert.equal(ofType(harness.calls, 'open')[0].id, 'session-child');
  assert.equal(ofType(harness.calls, 'selectModel').length, 0, 'the current model needs no selection');
});

test('rerun with another model selects it on the branch before sending the instruction', async () => {
  const harness = createHarness({ events: [...EVENTS, splice(20, ['m2'], 0)] });
  await settle();
  const actions = harness.registered.menus[0].resolve(target({ content: [{ type: 'text', text: '重写这段话' }] }));
  const deepseek = actions.find((action) => action.id === 'group:deepseek');
  await deepseek.children[0].children[2].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'selectModel', 'prompt', 'notify', 'open']);
  assert.deepEqual(ofType(harness.calls, 'fork')[0].options, { atSeq: TURN.stepStart - 1 });
  assert.deepEqual(ofType(harness.calls, 'selectModel')[0].request, {
    sessionId: 'session-child', provider: 'deepseek', model: 'flash', reasoningEffort: 'max',
  });
  assert.deepEqual(ofType(harness.calls, 'prompt')[0].request.content, [{ type: 'text', text: '重写这段话' }]);
});

test('rewind announces, forks at the same boundary, and opens the branch without sending anything', async () => {
  const harness = createHarness();
  await settle();
  const actions = harness.registered.menus[0].resolve(target({ mode: 'rewind' }));
  await actions[0].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'open', 'notify']);
  assert.equal(ofType(harness.calls, 'notify')[0].message, '正在创建分支…');
  assert.deepEqual(ofType(harness.calls, 'fork')[0].options, { atSeq: PREVIOUS.end });
  assert.equal(ofType(harness.calls, 'notify')[1].message, '已新建分支并回退到这里，可以输入新的指令');
});

test('a failed fork reports the reason and sends nothing', async () => {
  const harness = createHarness({ overrides: {
    forkSession: async () => { throw new Error('writer is held'); },
  } });
  await settle();
  await harness.registered.menus[0].resolve(target())[0].run();
  assert.deepEqual(types(harness.calls), ['notify', 'events', 'fork', 'notify']);
  const notice = ofType(harness.calls, 'notify')[1];
  assert.equal(notice.success, false);
  assert.equal(notice.message, '创建分支失败：writer is held');
  assert.equal(notice.action, undefined, 'no branch exists, so no way back is offered');
});

test('a failed model switch or prompt keeps the branch open, reports the step, and offers the way back', async () => {
  const modelFailure = createHarness({ overrides: {
    selectModel: () => ({ ok: false, error: { code: 'session/model-unavailable', message: 'not routable' } }),
  } });
  await settle();
  await modelFailure.registered.menus[0].resolve(target()).find((action) => action.id === 'group:bailian').children[1].run();
  assert.deepEqual(types(modelFailure.calls), ['notify', 'events', 'fork', 'selectModel', 'notify', 'open']);
  const modelNotice = ofType(modelFailure.calls, 'notify')[1];
  assert.equal(modelNotice.message, '分支已创建，但切换模型失败：not routable');
  assert.equal(modelNotice.action.label, '返回原会话');
  modelNotice.action.run();
  assert.equal(ofType(modelFailure.calls, 'open').at(-1).id, 'session-source', 'the way back reopens the source');

  const promptFailure = createHarness({ overrides: {
    prompt: () => ({ ok: false, error: { code: 'session/agent-busy', message: 'busy' } }),
  } });
  await settle();
  await promptFailure.registered.menus[0].resolve(target())[0].run();
  assert.deepEqual(types(promptFailure.calls), ['notify', 'events', 'fork', 'prompt', 'notify', 'open']);
  assert.equal(ofType(promptFailure.calls, 'notify')[1].message, '分支已创建，但发送指令失败：busy');
});

test('an unreadable history still produces a safe boundary, and nothing to resend is refused early', async () => {
  const harness = createHarness({ overrides: {
    events: () => ({ ok: false, error: { code: 'session/not-found', message: 'gone' } }),
  } });
  await settle();
  await harness.registered.menus[0].resolve(target())[0].run();
  assert.deepEqual(ofType(harness.calls, 'fork')[0].options, { atSeq: TURN.stepStart - 1 });

  const empty = createHarness();
  await settle();
  // Nothing to resend is refused in the menu itself, before any branch is created.
  const blocked = empty.registered.menus[0].resolve(target({ content: [{ type: 'file', attachment: {} }] }));
  assert.deepEqual(blocked.map((action) => [action.id, action.disabled, typeof action.run]), [['noContent', true, 'undefined']]);
  assert.equal(blocked[0].label, '这条指令没有可重新发送的文字或图片');
  assert.deepEqual(types(empty.calls), []);
});

test('the message actions capture the clicked message and open the menu on click and on the context gesture', () => {
  const harness = createHarness();
  harness.registered.injected[core.SLOT]();
  const component = harness.registered.slots[0].component;
  const node = { kind: 'user', data: { messageId: 'm2', content: [{ type: 'text', text: '你好' }] }, location: { kind: 'step', turn: { turn: 2 } } };
  const snapshot = {
    nodes: { values: () => [node] },
    timeline: { turns: new Map([[1, { turn: 1, start: { seq: 10 }, end: { seq: 25 }, steps: [] }]]) },
  };
  const tree = component({
    messageId: 'm2',
    sessionId: 'session-source',
    useChat: (selector) => selector(snapshot),
    useProjection: () => ({ next: { provider: 'bailian', model: 'kimi', reasoningEffort: 'high' } }),
    useAccess: () => true,
    useContextMenu: () => ({ getTriggerProps: (resolver) => ({ onContextMenu: () => resolver(), tabIndex: 0 }) }),
  });
  const [rerun, rewind] = tree.children;
  assert.equal(rerun.props['aria-label'], '重跑这条指令');
  assert.equal(rewind.props['aria-label'], '回退到这条指令之前');
  assert.equal(rerun.props.title, '重跑这条指令');
  assert.equal(rerun.props.tabIndex, 0, 'the context gesture is bound');
  const anchor = { getBoundingClientRect: () => ({ left: 40, width: 28, bottom: 90 }) };
  rerun.props.onClick({ currentTarget: anchor });
  rewind.props.onClick({ currentTarget: anchor });
  assert.deepEqual(ofType(harness.calls, 'open-menu').map((call) => [call.target.value.mode, call.options]), [
    ['rerun', { opener: 'opener-id' }],
    ['rewind', { opener: 'opener-id' }],
  ]);
  const captured = ofType(harness.calls, 'open-menu')[0].target;
  assert.equal(captured.kind, core.TARGET_KIND);
  assert.equal(captured.value.messageId, 'm2');
  assert.deepEqual(captured.value.content, [{ type: 'text', text: '你好' }]);
  assert.deepEqual(captured.value.previous, { turn: 1, start: 10, end: 25, stepStart: undefined });
  assert.deepEqual(captured.value.current, { provider: 'bailian', model: 'kimi', reasoningEffort: 'high' });
  assert.equal(captured.value.canFork, true);
  assert.deepEqual(rerun.props.onContextMenu().value.mode, 'rerun');
});

test('without fork access the buttons are marked unavailable and explain themselves', () => {
  const harness = createHarness();
  harness.registered.injected[core.SLOT]();
  const component = harness.registered.slots[0].component;
  const node = { kind: 'user', data: { messageId: 'm2', content: [] }, location: { kind: 'step', turn: { turn: 1 } } };
  const snapshot = { nodes: { values: () => [node] }, timeline: { turns: new Map() } };
  const tree = component({
    messageId: 'm2',
    sessionId: 'session-source',
    useChat: (selector) => selector(snapshot),
    useProjection: () => undefined,
    useAccess: () => false,
    useContextMenu: () => ({ getTriggerProps: () => ({ onContextMenu: () => {} }) }),
  });
  const [rerun, rewind] = tree.children;
  assert.equal(rerun.props['aria-disabled'], 'true');
  assert.equal(rerun.props['data-unavailable'], '');
  assert.equal(rerun.props.title, '没有创建分支的权限');
  assert.equal(rerun.props.onContextMenu, undefined);
  assert.equal(rewind.props['aria-disabled'], 'true');
  rerun.props.onClick({ currentTarget: { getBoundingClientRect: () => ({}) } });
  assert.equal(ofType(harness.calls, 'open-menu').length, 0);
  assert.equal(ofType(harness.calls, 'notify')[0].message, '没有创建分支的权限');
  assert.equal(component({
    messageId: 'missing', sessionId: 's', useChat: (selector) => selector(snapshot),
    useProjection: () => undefined, useAccess: () => true,
    useContextMenu: () => ({ getTriggerProps: () => ({}) }),
  }), null);
});

test('the stylesheet uses only host theme tokens and the client module imports no host client package', () => {
  const colours = [...core.CSS.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]);
  for (const token of colours) assert.ok(token.startsWith('--dsw-') || token.startsWith('--dsh-'), token);
  assert.doesNotMatch(core.CSS, /#[0-9a-f]{3,8}\b|rgba?\(/);
  assert.match(core.CSS, /\.drr-actions \{[^}]*gap: 8px/, 'the row gap matches the host action row');
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/require\(([^)]*)\)/g)].map((match) => match[1]), ["'react'"]);
});
