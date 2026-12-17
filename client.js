// dsh-rerun-rewind: client half.
//
// Two actions under every durable user message in the Chat transcript:
//
//   rerun  — rewind to before that message's turn, then send the same
//            instruction again with the current model or another one.
//   rewind — rewind to before that message's turn and leave the composer empty.
//
// "Rewind" uses DSH's supported Session fork: a child Session is created at the
// cut and opened, then the source Session is archived (hidden). Visually the
// conversation returns to the chosen point and the later content is gone; the
// source is archived, not deleted (DSH exposes no delete API). Nothing is
// modified in place and no raw event is erased. The Host half registers nothing.
(function (root) {
  'use strict';

  const ID = 'dsh-rerun-rewind';
  const NS = 'dsh-rerun-rewind';
  const SLOT = 'conversation.chat.user-actions';
  const ENTRY_ID = 'dsh-rerun-rewind';
  const OVERLAY_ID = 'dsh-rerun-rewind.styles';
  const TARGET_KIND = 'dsh-rerun-rewind/message';
  const CONTRIBUTION_ID = 'dsh-rerun-rewind';
  /** A loaded model list is reused for this long before the next menu refreshes it. */
  const CATALOG_MAX_AGE_MS = 60000;
  /** Upper bound on history pages read to locate one branch boundary. */
  const MAX_EVENT_PAGES = 8;

  const zh = {
    'action.rerun': '重跑这条指令',
    'action.rewind': '回退到本轮对话发起前',
    'menu.rerunCurrent': '用当前模型重跑（{model}）',
    'menu.rerunCurrentGeneric': '用当前模型重跑',
    'menu.switchModel': '选择模型重新跑',
    'menu.loading': '正在加载模型列表…',
    'menu.empty': '没有可用的模型',
    'menu.catalogFailed': '模型列表加载失败，请重新打开菜单重试',
    'menu.effortDefault': '{effort}（默认）',
    'menu.filesDropped': '此消息含 {count} 个文件附件，重跑时不会重新发送',
    'menu.rerunHint': '回到该指令之前重新发送；原会话归档隐藏，不删除',
    'menu.rewind': '回退到本轮对话发起前',
    'menu.rewindHint': '回到该指令之前继续输入；原会话归档隐藏，不删除',
    'notify.rerunStarting': '正在回退并重跑这条指令…',
    'notify.rewindStarting': '正在回退…',
    'notify.rerunStarted': '已回退并重新发送这条指令，原会话已归档',
    'notify.rerunStartedFilesDropped': '已回退并重新发送这条指令，{count} 个文件附件未重新发送，原会话已归档',
    'notify.rewindStarted': '已回退到本轮对话发起前，原会话已归档，可以输入新的指令',
    'notify.noContent': '这条指令没有可重新发送的文字或图片',
    'notify.noCut': '无法确定这条指令之前的位置，请先向上加载更早的对话',
    'notify.denied': '当前会话不支持此操作',
    'notify.prepareFailed': '读取图片失败，原会话未改动：{reason}',
    'notify.forkFailed': '回退失败，原会话未改动：{reason}',
    'notify.modelFailed': '切换模型失败，原会话未改动：{reason}',
    'notify.promptFailed': '发送指令失败，原会话未改动：{reason}',
    'notify.archiveFailed': '已回退，但归档原会话失败：{reason}',
    'notify.backToSource': '返回原会话',
    'notify.backFailed': '返回原会话失败',
  };

  const en = {
    'action.rerun': 'Rerun this instruction',
    'action.rewind': 'Rewind to before this turn',
    'menu.rerunCurrent': 'Rerun with the current model ({model})',
    'menu.rerunCurrentGeneric': 'Rerun with the current model',
    'menu.switchModel': 'Choose a model and rerun',
    'menu.loading': 'Loading the model list…',
    'menu.empty': 'No models available',
    'menu.catalogFailed': 'The model list could not be loaded. Reopen the menu to retry.',
    'menu.effortDefault': '{effort} (default)',
    'menu.filesDropped': 'This message has {count} file attachment(s) that will not be resent',
    'menu.rerunHint': 'Rewinds before this instruction and resends it; the original session is archived, not deleted',
    'menu.rewind': 'Rewind to before this turn',
    'menu.rewindHint': 'Continues before this instruction; the original session is archived, not deleted',
    'notify.rerunStarting': 'Rewinding and rerunning the instruction…',
    'notify.rewindStarting': 'Rewinding…',
    'notify.rerunStarted': 'Rewound and resent the instruction; the original session is archived',
    'notify.rerunStartedFilesDropped': 'Rewound and resent the instruction; {count} file attachment(s) were not resent; the original session is archived',
    'notify.rewindStarted': 'Rewound to before this turn; the original session is archived. Enter a new instruction.',
    'notify.noContent': 'This instruction has no text or image to send again',
    'notify.noCut': 'The point before this instruction could not be located. Load earlier history first.',
    'notify.denied': 'This action is not available in the current session',
    'notify.prepareFailed': 'Reading an image failed; the original session is unchanged: {reason}',
    'notify.forkFailed': 'Rewind failed; the original session is unchanged: {reason}',
    'notify.modelFailed': 'Switching the model failed; the original session is unchanged: {reason}',
    'notify.promptFailed': 'Sending the instruction failed; the original session is unchanged: {reason}',
    'notify.archiveFailed': 'Rewound, but archiving the original session failed: {reason}',
    'notify.backToSource': 'Back to the original session',
    'notify.backFailed': 'Could not return to the original session',
  };

  // Colours come from the host theme tokens; the geometry copies the host's
  // message action buttons (28px target around a 15px glyph, 8px row gap).
  const CSS = `
.drr-actions { display: inline-flex; align-items: center; gap: 8px; }
.drr-action {
  display: inline-flex; align-items: center; justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px; border: none; border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  cursor: pointer;
}
.drr-action svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
}
@media (hover: hover) {
  .drr-action:hover {
    background: var(--dsw-alias-interactive-bg-hover, transparent);
    color: var(--dsw-alias-label-secondary);
  }
}
.drr-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.drr-action[data-drr-busy] svg { animation: drr-spin 0.9s linear infinite; }
@keyframes drr-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .drr-action[data-drr-busy] svg { animation: none; }
}
.drr-action[data-unavailable] { cursor: default; opacity: 0.4; }
@media (hover: hover) {
  .drr-action[data-unavailable]:hover { background: transparent; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
}
`;

  // ---- pure helpers (exposed through __internals for tests) ----

  /** The turn a Chat node belongs to, or undefined outside a turn or step. */
  function turnOf(node) {
    const location = node === undefined ? undefined : node.location;
    return location !== undefined && (location.kind === 'turn' || location.kind === 'step') ? location.turn : undefined;
  }

  /** Plain, JSON-safe facts of one turn, or undefined when its boundary is not loaded. */
  function turnFacts(turn) {
    if (turn === undefined || turn === null || typeof turn.turn !== 'number') return undefined;
    const firstStep = Array.isArray(turn.steps) ? turn.steps[0] : undefined;
    return {
      turn: turn.turn,
      start: seqOf(turn.start),
      end: seqOf(turn.end),
      stepStart: firstStep === undefined ? undefined : seqOf(firstStep.start),
    };
  }

  function seqOf(event) {
    return event !== undefined && event !== null && typeof event.seq === 'number' ? event.seq : undefined;
  }

  /**
   * Pick the inclusive event boundary of a branch that excludes the whole turn
   * of one user message. The clean boundary is the previous turn's `turn/end`
   * when nothing was queued during that turn; otherwise the cut moves to just
   * before the turn's first `step/start`, after the claims emptied the inbox.
   */
  function chooseCut(turn, previous, events) {
    const fallback = turn !== undefined && turn.stepStart !== undefined ? turn.stepStart - 1 : null;
    if (turn === undefined || previous === undefined || previous.start === undefined || previous.end === undefined) {
      return { cut: fallback, clean: false };
    }
    if (events === undefined || !reachesBackTo(events, previous.start)) return { cut: fallback, clean: false };
    const queuedDuringPrevious = events.some((event) => event.type === 'agent/inbox/spliced'
      && Array.isArray(event.data && event.data.inserted) && event.data.inserted.length > 0
      && event.seq > previous.start && event.seq <= previous.end);
    return queuedDuringPrevious ? { cut: fallback, clean: false } : { cut: previous.end, clean: true };
  }

  function reachesBackTo(events, seq) {
    for (const event of events) {
      if (event.seq <= seq) return true;
    }
    return false;
  }

  /** Efforts offered for a model; `off` is hidden unless it is the model's default, as in the composer. */
  function visibleEfforts(model) {
    const reasoning = model && model.reasoning;
    const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : [];
    return efforts.filter((effort) => effort.id !== 'off' || reasoning.defaultEffort === 'off');
  }

  function modelName(catalog, selection) {
    if (catalog === undefined || catalog === null || selection === undefined) return undefined;
    for (const group of Array.isArray(catalog.groups) ? catalog.groups : []) {
      for (const model of Array.isArray(group.models) ? group.models : []) {
        if (group.id === selection.provider && model.id === selection.model) return model.name || model.id;
      }
    }
    return undefined;
  }

  /** Text is replayed, images are re-read before the rewind, files are counted and omitted. */
  function replayPlan(content) {
    const parts = [];
    const images = [];
    let droppedFiles = 0;
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
      else if (block.type === 'image' && block.attachment !== undefined) images.push(block.attachment);
      else if (block.type === 'file') droppedFiles += 1;
    }
    return { parts, images, droppedFiles };
  }

  const userIndex = new WeakMap();

  /** Find the durable user-message node with one message id, indexed once per snapshot. */
  function findUserNode(snapshot, messageId) {
    const nodes = snapshot && snapshot.nodes;
    if (nodes === undefined || nodes === null || typeof nodes.values !== 'function') return undefined;
    let index = userIndex.get(snapshot);
    if (index === undefined) {
      index = new Map();
      for (const node of nodes.values()) {
        if (node.kind === 'user' && node.data !== undefined && node.data.messageId !== undefined && !index.has(node.data.messageId)) {
          index.set(node.data.messageId, node);
        }
      }
      userIndex.set(snapshot, index);
    }
    return index.get(messageId);
  }

  /** Facts of the turn before the one holding `node`, or undefined when it is not loaded. */
  function previousTurnOf(snapshot, node) {
    const location = node === undefined ? undefined : node.location;
    if (location === undefined || (location.kind !== 'turn' && location.kind !== 'step')) return undefined;
    const number = location.turn.turn;
    return snapshot.timeline.turns.get(number - 1);
  }

  /** Build the menu of one rerun: the current model first, then every other model. */
  function buildRerunMenu({ t, current, catalog, canAct, content, rerun }) {
    if (!canAct) return [{ id: 'denied', label: t('notify.denied'), disabled: true }];
    const plan = replayPlan(content);
    if (plan.parts.length === 0 && plan.images.length === 0) {
      return [{ id: 'noContent', label: t('notify.noContent'), disabled: true }];
    }
    const actions = [];
    const name = modelName(catalog.value, current);
    actions.push({
      id: 'current',
      label: name === undefined ? t('menu.rerunCurrentGeneric') : t('menu.rerunCurrent', { model: name }),
      run: () => rerun(undefined),
    });
    if (plan.droppedFiles > 0) {
      actions.push({ id: 'filesDropped', label: t('menu.filesDropped', { count: plan.droppedFiles }), disabled: true });
    }
    actions.push({ id: 'hint', label: t('menu.rerunHint'), disabled: true });
    if (catalog.status !== 'ready') {
      actions.push({
        id: 'unavailable',
        label: catalog.status === 'error' ? t('menu.catalogFailed') : t('menu.loading'),
        disabled: true,
        separatorBefore: true,
      });
      return actions;
    }
    const groups = (Array.isArray(catalog.value && catalog.value.groups) ? catalog.value.groups : [])
      .filter((group) => Array.isArray(group.models) && group.models.length > 0);
    if (groups.length === 0) {
      actions.push({ id: 'empty', label: t('menu.empty'), disabled: true, separatorBefore: true });
      return actions;
    }
    actions.push({ id: 'switch', label: t('menu.switchModel'), disabled: true, separatorBefore: true });
    if (groups.length === 1) {
      for (const model of groups[0].models) actions.push(modelAction(t, groups[0], model, rerun));
    } else {
      for (const group of groups) {
        actions.push({
          id: 'group:' + group.id,
          label: group.name || group.id,
          children: group.models.map((model) => modelAction(t, group, model, rerun)),
        });
      }
    }
    return actions;
  }

  function modelAction(t, group, model, rerun) {
    const action = { id: 'model:' + model.id, label: model.name || model.id };
    const efforts = visibleEfforts(model);
    if (efforts.length > 1) {
      const defaultEffort = model.reasoning.defaultEffort;
      return {
        ...action,
        children: efforts.map((effort) => ({
          id: 'effort:' + effort.id,
          label: effort.id === defaultEffort ? t('menu.effortDefault', { effort: effort.name || effort.id }) : effort.name || effort.id,
          run: () => rerun({ provider: group.id, model: model.id, reasoningEffort: effort.id }),
        })),
      };
    }
    return {
      ...action,
      run: () => rerun({
        provider: group.id,
        model: model.id,
        ...(efforts.length === 1 ? { reasoningEffort: efforts[0].id } : {}),
      }),
    };
  }

  function buildRewindMenu({ t, canAct, rewind }) {
    if (!canAct) return [{ id: 'denied', label: t('notify.denied'), disabled: true }];
    return [
      { id: 'rewind', label: t('menu.rewind'), run: rewind },
      { id: 'hint', label: t('menu.rewindHint'), disabled: true },
    ];
  }

  /** Minimal observable store for React's useSyncExternalStore. */
  function createStore(initial) {
    let state = initial;
    const listeners = new Set();
    return {
      getSnapshot: () => state,
      set(next) {
        if (Object.is(next, state)) return;
        state = next;
        for (const listener of [...listeners]) listener();
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  /** A fresh request identity for the Host's prompt-receipt deduplication. */
  function uuid() {
    const cryptoObject = typeof globalThis === 'undefined' ? undefined : globalThis.crypto;
    if (cryptoObject !== undefined && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
      const random = Math.floor(Math.random() * 16);
      return (char === 'x' ? random : (random & 0x3) | 0x8).toString(16);
    });
  }

  /** Readable reason of a failed Remote result. */
  function failureOf(result) {
    const error = result && result.error;
    if (error === undefined || error === null) return 'unknown error';
    return String(error.message || error.code || 'unknown error');
  }

  function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function factory(require) {
    const React = require('react');
    const h = React.createElement;

    const RERUN_ICON = () => h('svg', { viewBox: '0 0 16 16', 'aria-hidden': true },
      h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' }),
      h('path', { d: 'M13.7 2.6v3.2h-3.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    // U-shaped return arrow, distinct from the circular rerun glyph.
    const REWIND_ICON = () => h('svg', { viewBox: '0 0 16 16', 'aria-hidden': true },
      h('path', { d: 'M12.5 2.5v5a4.5 4.5 0 0 1-9 0v-5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
      h('path', { d: 'm1 5 2.5-2.5L6 5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));

    /** One read-only element that carries the stylesheet, so it unmounts with the plugin. */
    function Styles() {
      return h('style', { 'data-drr-styles': '' }, CSS);
    }

    /** Operations shared by one plugin lifetime. */
    function createOperations(ctx) {
      const t = ctx.locale.bind(NS);
      const ongoing = createStore(new Set());
      const notify = (message, success) => { ctx.contextMenus.notify(message, success); };
      const catalog = createCatalog(ctx);

      /** A failure before the source is archived offers a way back to it. */
      const notifyFailure = (message, sourceSessionId) => {
        ctx.contextMenus.notify(message, false, {
          label: t('notify.backToSource'),
          run: () => { ctx.uiWorkspace.openSession(sourceSessionId); },
          failureLabel: t('notify.backFailed'),
        });
      };

      /** Mark one message+action busy while it runs, so its own button spins. */
      async function run(messageId, mode, operation) {
        const key = messageId + ':' + mode;
        ongoing.set(new Set(ongoing.getSnapshot()).add(key));
        try {
          await operation();
        } finally {
          const next = new Set(ongoing.getSnapshot());
          next.delete(key);
          ongoing.set(next);
        }
      }

      /** Read durable events up to one turn start, paging back until `floor` is covered. */
      async function readEventsBefore(sessionId, turnStart, floor) {
        const events = [];
        let through = turnStart - 1;
        for (let page = 0; page < MAX_EVENT_PAGES && through >= 0; page++) {
          const result = await ctx.remote.session.events({
            address: { kind: 'session', sessionId },
            throughSeq: through,
          });
          if (!result.ok) throw new Error(failureOf(result));
          const records = Array.isArray(result.value && result.value.records) ? result.value.records : [];
          for (const record of records) {
            if (record && record.event) events.push(record.event);
          }
          const earliest = records.length === 0 || records[0].event === undefined ? undefined : records[0].event.seq;
          if (!result.value.hasMore || earliest === undefined || earliest === 0 || (floor !== undefined && earliest <= floor)) break;
          through = earliest - 1;
        }
        return events;
      }

      /** Fork the source right before the captured message's turn and return the child id. */
      async function forkBranch(target) {
        const turn = target.turn;
        const cut = chooseCut(turn, target.previous).cut;
        if (cut === null) throw new Error(t('notify.noCut'));
        let boundary = cut;
        try {
          const events = await readEventsBefore(target.sessionId, turn.start, target.previous && target.previous.start);
          boundary = chooseCut(turn, target.previous, events).cut ?? cut;
        } catch {
          // The history read is an optimisation: the unverified boundary is still safe.
        }
        try {
          return await ctx.uiWorkspace.forkSession(target.sessionId, undefined, { atSeq: boundary });
        } catch (error) {
          throw new Error(t('notify.forkFailed', { reason: messageOf(error) }));
        }
      }

      /** Read the replay content (text + images) from the source before any rewind. */
      async function prepareContent(target, plan) {
        const content = plan.parts.slice();
        for (const attachment of plan.images) {
          const result = await ctx.remote.session.attachment({ sessionId: target.sessionId, attachment });
          if (!result.ok) throw new Error(t('notify.prepareFailed', { reason: failureOf(result) }));
          const name = result.value.attachment.name;
          content.push({
            type: 'image',
            mediaType: result.value.attachment.mediaType,
            data: result.value.data,
            ...(name === undefined ? {} : { name }),
          });
        }
        return content;
      }

      /** Archive (hide) the source; never deletes. Returns {ok, reason}. */
      async function archiveSource(sessionId) {
        try {
          await ctx.uiWorkspace.archiveSession(sessionId, { stopActivity: true });
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: messageOf(error) };
        }
      }

      /** Rewind, then resend the captured instruction under `selection` when chosen. */
      async function rerun(target, selection) {
        const plan = replayPlan(target.content);
        if (plan.parts.length === 0 && plan.images.length === 0) {
          notify(t('notify.noContent'), false);
          return;
        }
        notify(t('notify.rerunStarting'), true);
        let content;
        try {
          content = await prepareContent(target, plan);
        } catch (error) {
          notify(messageOf(error), false);
          return;
        }
        let childId;
        try {
          childId = await forkBranch(target);
        } catch (error) {
          notify(messageOf(error), false);
          return;
        }
        try {
          if (selection !== undefined) {
            const result = await ctx.remote.session.selectModel({
              sessionId: childId,
              provider: selection.provider,
              model: selection.model,
              ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
            });
            if (!result.ok) throw new Error(t('notify.modelFailed', { reason: failureOf(result) }));
          }
          const prompt = await ctx.remote.session.prompt({
            requestId: uuid(),
            sessionId: childId,
            mode: 'queue',
            content,
          });
          if (!prompt.ok) throw new Error(t('notify.promptFailed', { reason: failureOf(prompt) }));
        } catch (error) {
          // The source is still active and unarchived; offer a way back to it.
          notifyFailure(messageOf(error), target.sessionId);
          ctx.uiWorkspace.openSession(childId);
          return;
        }
        ctx.uiWorkspace.openSession(childId);
        const archived = await archiveSource(target.sessionId);
        notify(archived.ok
          ? (plan.droppedFiles > 0
            ? t('notify.rerunStartedFilesDropped', { count: plan.droppedFiles })
            : t('notify.rerunStarted'))
          : t('notify.archiveFailed', { reason: archived.reason }), archived.ok);
      }

      /** Rewind to before the captured message's turn and leave the composer empty. */
      async function rewind(target) {
        notify(t('notify.rewindStarting'), true);
        let childId;
        try {
          childId = await forkBranch(target);
        } catch (error) {
          notify(messageOf(error), false);
          return;
        }
        ctx.uiWorkspace.openSession(childId);
        const archived = await archiveSource(target.sessionId);
        notify(archived.ok ? t('notify.rewindStarted') : t('notify.archiveFailed', { reason: archived.reason }), archived.ok);
      }

      return { t, ongoing, catalog, run, rerun, rewind };
    }

    /** Load the model catalog once per plugin lifetime and republish it for open menus. */
    function createCatalog(ctx) {
      const store = createStore({ value: null, status: 'idle', error: null });
      let inflight;
      let loadedAt = 0;
      function ensure(force) {
        if (inflight !== undefined) return inflight;
        const state = store.getSnapshot();
        if (!force && state.status === 'ready' && Date.now() - loadedAt < CATALOG_MAX_AGE_MS) return Promise.resolve(state.value);
        inflight = Promise.resolve()
          .then(() => ctx.remote.models.catalog())
          .then((result) => {
            if (!result.ok) {
              store.set({ value: store.getSnapshot().value, status: 'error', error: failureOf(result) });
              return null;
            }
            loadedAt = Date.now();
            store.set({ value: result.value, status: 'ready', error: null });
            return result.value;
          })
          .catch((error) => {
            store.set({ value: store.getSnapshot().value, status: 'error', error: messageOf(error) });
            return null;
          })
          .finally(() => {
            inflight = undefined;
          });
        return inflight;
      }
      return { store, ensure };
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'remote', 'remote.session', 'remote.models', 'contextMenus'],

      apply(ctx) {
        const operations = createOperations(ctx);
        const { t, ongoing, catalog, run, rerun, rewind } = operations;
        ctx.effect(() => ctx.locale.register(NS, { zh, en }));

        /** Actions under one durable user message: rerun, then rewind. */
        function MessageActions({ messageId, sessionId, useChat, useProjection, useAccess, useSessionAccess, useContextMenu }) {
          const node = useChat((snapshot) => findUserNode(snapshot, messageId));
          const previous = useChat((snapshot) => previousTurnOf(snapshot, node));
          const canAct = useAccess('session/fork') && useSessionAccess(sessionId, 'workspace/archiveSession');
          const modelSelection = useProjection('modelSelection');
          const busyRerun = React.useSyncExternalStore(ongoing.subscribe, () => ongoing.getSnapshot().has(messageId + ':rerun'));
          const busyRewind = React.useSyncExternalStore(ongoing.subscribe, () => ongoing.getSnapshot().has(messageId + ':rewind'));
          const { getTriggerProps } = useContextMenu();
          const opener = React.useId();
          const latest = React.useRef({ node, previous, modelSelection, canAct });
          latest.current = { node, previous, modelSelection, canAct };
          if (node === undefined || node.data === undefined) return null;

          const capture = (mode) => {
            const now = latest.current;
            const selection = now.modelSelection === undefined || now.modelSelection === null ? undefined
              : now.modelSelection.next ?? now.modelSelection.lastUsed;
            return {
              kind: TARGET_KIND,
              value: {
                sessionId,
                messageId,
                mode,
                content: Array.isArray(now.node.data.content) ? now.node.data.content : [],
                turn: turnFacts(turnOf(now.node)),
                previous: turnFacts(now.previous),
                current: selection === undefined || selection === null ? undefined : {
                  provider: selection.provider,
                  model: selection.model,
                  ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
                },
                canAct: now.canAct === true,
              },
            };
          };
          const open = (mode) => (event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            ctx.contextMenus.open(capture(mode), { x: rect.left + rect.width / 2, y: rect.bottom }, { opener });
          };
          const trigger = (mode) => (canAct
            ? getTriggerProps(() => capture(mode), undefined, opener)
            : {});
          const denied = () => { ctx.contextMenus.notify(t('notify.denied'), false); };
          const click = (mode, busy) => (event) => {
            if (busy) return;
            if (!canAct) { denied(); return; }
            open(mode)(event);
          };

          const button = (mode, label, icon, busy) => h('button', {
            type: 'button',
            className: 'drr-action',
            'aria-label': label,
            title: canAct ? label : t('notify.denied'),
            'aria-disabled': canAct ? undefined : 'true',
            'data-unavailable': canAct ? undefined : '',
            'aria-busy': busy ? 'true' : undefined,
            'data-drr-busy': busy ? '' : undefined,
            'data-action-ongoing': busy ? 'true' : undefined,
            onClick: click(mode, busy),
            ...trigger(mode),
          }, h(icon));

          return h('span', { className: 'drr-actions' },
            button('rerun', t('action.rerun'), RERUN_ICON, busyRerun),
            button('rewind', t('action.rewind'), REWIND_ICON, busyRewind));
        }

        ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: ENTRY_ID, order: 20 }, MessageActions));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: OVERLAY_ID, order: 1000 }, Styles));

        ctx.effect(() => ctx.contextMenus.register({
          id: CONTRIBUTION_ID,
          target: TARGET_KIND,
          order: 100,
          observe: () => [catalog.store],
          resolve: (target) => {
            if (target.mode === 'rewind') {
              return buildRewindMenu({ t, canAct: target.canAct, rewind: () => run(target.messageId, 'rewind', () => rewind(target)) });
            }
            void catalog.ensure(false);
            return buildRerunMenu({
              t,
              current: target.current,
              catalog: catalog.store.getSnapshot(),
              canAct: target.canAct,
              content: target.content,
              rerun: (selection) => run(target.messageId, 'rerun', () => rerun(target, selection)),
            });
          },
        }));

        void catalog.ensure(false);
      },

      __internals: {
        zh,
        en,
        CSS,
        turnFacts,
        chooseCut,
        visibleEfforts,
        modelName,
        replayPlan,
        findUserNode,
        previousTurnOf,
        buildRerunMenu,
        buildRewindMenu,
        createStore,
        uuid,
        failureOf,
        createOperations,
        TARGET_KIND,
        SLOT,
      },
    };
  }

  root.__ModuleLoader__.load({ id: ID, factory });
})(typeof window !== 'undefined' ? window : globalThis);
