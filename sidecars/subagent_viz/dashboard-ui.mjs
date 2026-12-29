// Inlined by buildUiHtml for both standalone and Antigravity Sidecar renderers.
export function createDashboard({
  state, mainEl, esc, fmtDur, fmtNum, fmtUsd, fmtTime, statusBadge, selectedFlow, renderMiniJobAvatar, renderAvatarBtn,
  getActiveContext, saveSettingsPatch, fetchOverview, render, showToast,
}) {
  let collapsed = null;
  let showAll = false;
  let observing = null;
  let asking = null;
  let answer = null;
  let failure = null;
  let draft = '';
  let focusKey = '';
  const deferred = new Map();

  function title(flow) {
    return flow.digest?.title || flow.request?.title || flow.project || '任务';
  }

  function taskName(flow, task) {
    return flow.digest?.tasks?.[task.turnIndex]?.name || task.brief.title;
  }

  function focus(flow, task) {
    if (!task) return flow;
    const matches = item => item.turnJobId === task.jobId;
    const current = flow.activeCancelJobId === task.jobId;
    return {
      ...flow, ...task, turnCount: 1, isMultiAgent: false,
      trace: flow.trace.filter(matches), interactions: flow.interactions.filter(matches),
      liveProcessSteps: task.processSteps.slice(-5),
      liveThinkingSummary: current ? flow.liveThinkingSummary : null,
      liveActivity: current ? flow.liveActivity : null,
      error: task.brief.issue, changedFiles: task.changedFiles, diffStat: task.diffStat,
    };
  }

  function jump(flowId, jobId) {
    collapsed = null;
    showAll = false;
    state.selectedFlowId = flowId;
    state.selectedJobId = jobId || null;
    if (jobId) state.subTab = 'summary';
    state.confirmingKey = null;
    render();
    if (selectedFlow()?.summaryOnly) void fetchOverview();
    else void observe();
  }

  function requestStatus(flow) {
    if (flow.status === 'running') return '执行中' + (flow.runningJobIds?.length ? ' ' + flow.runningJobIds.length : '');
    if (flow.request?.outcome) return 'Gemini 报告' + flow.request.outcome;
    if (flow.failedCount) return '需关注';
    return flow.completedCount === flow.turnCount ? '已返回' : '待确认';
  }

  function usageLabel({ taskUsage: { plus, relay } = {}, accountWindow }) {
    const labels = [];
    if (plus) {
      const value = plus.pct == null ? '—' : (plus.measured ? '' : '≈') + plus.pct + '%';
      const tip = plus.pct == null ? '暂无单任务额度数据' : plus.measured
        ? '本任务使用的 5 小时订阅额度' : '按派单预估的 5 小时订阅额度';
      const windowNote = !plus.measured && Number.isFinite(accountWindow?.used5hPct)
        ? '。同期账户使用了 ' + accountWindow.used5hPct + '%，可能包含其他任务' : '';
      labels.push(`<span class="task-quota" title="${esc(tip + windowNote)}">5h ${esc(value)}</span>`);
    }
    if (relay) {
      const value = relay.usd == null ? '中转 —' : relay.usd > 0 && relay.usd < 0.0001
        ? '<$0.0001' : '≈' + fmtUsd(relay.usd);
      const tip = relay.usd == null ? '中转用量或单价不完整' : '按本任务各次中转用量估算，面板倍率 ×' + relay.multiplier;
      labels.push(`<span class="task-cost" title="${esc(tip)}">${esc(value)}</span>`);
    }
    return labels.length ? '<span class="task-usage">' + labels.join('') + '</span>' : '';
  }

  function tree(flows, selected, target) {
    const compact = flows.filter((flow, index) => index < 4 || flow === selected || flow.status === 'running');
    const visible = showAll ? flows : compact;
    const body = visible.map(flow => {
      const open = flow === selected && collapsed !== flow.id;
      const active = flow.status === 'running';
      const label = requestStatus(flow);
      const tone = active ? 'working' : flow.request?.outcome ? 'done' : flow.failedCount ? 'attention' : '';
      const header = `<button type="button" class="need-head" data-need="${esc(flow.id)}" aria-expanded="${open}">
        <span class="need-arrow">${open ? '⌄' : '›'}</span>
        <span class="need-title" title="${esc(title(flow))}">${state.scope === 'all' && flow.project ? '<small>' + esc(flow.project) + ' / </small>' : ''}${esc(title(flow))}</span>
        <span class="need-status ${tone}">${label}</span>
        <span class="need-count">${flow.turnCount} 项${flow.failedCount ? ' · ' + flow.failedCount + ' 异常' : ''}</span>
      </button>`;
      if (!open || flow.summaryOnly) return header;
      const sections = new Map();
      for (const turn of flow.turns) {
        const group = flow.digest?.tasks?.[turn.turnIndex]?.group ||
          (turn.kind === 'review' ? '审查' : turn.sandbox === 'workspace-write' ? '实现' : '只读任务');
        if (!sections.has(group)) sections.set(group, []);
        sections.get(group).push(turn);
      }
      let rows = '';
      for (const [group, children] of sections) {
        if (sections.size > 1) rows += '<div class="stage-name">' + esc(group) + '</div>';
        for (const turn of children) {
          const name = taskName(flow, turn);
          const follow = turn.brief.handoff;
          const detail = !turn.ok && follow ? ' → ' + follow : '';
          const duration = turn.status === 'running' ? Date.now() - Date.parse(turn.startedAt) : turn.durationMs;
          rows += `<button type="button" class="task-line" data-task="${esc(turn.jobId)}" aria-pressed="${target === turn}">
            ${renderMiniJobAvatar(turn)}<span class="task-name" title="${esc(name)}">${esc(name)}</span>
            ${usageLabel(turn)}
            <span class="task-state">${statusBadge(turn)}${esc(detail)}</span><time>${fmtDur(duration)}</time>
          </button>`;
        }
      }
      return header + '<div class="need-tasks">' + rows + '</div>';
    }).join('');
    if (flows.length === compact.length) return body;
    const label = showAll ? '收起历史需求' : '展开本页另 ' + (flows.length - compact.length) + ' 项需求';
    return body + '<button type="button" class="mini-btn" id="more-needs">' + label + '</button>';
  }

  function systemLog(items) {
    const events = items.filter(item => item.action === 'wait' || item.action === 'worktree');
    if (!events.length) return '';
    const waits = events.filter(item => item.action === 'wait').length;
    const count = [waits && '轮询 ' + waits + ' 次', events.length > waits && '工作树操作 ' + (events.length - waits) + ' 次'].filter(Boolean);
    const rows = events.map(item => '<div><time>' + fmtTime(item.ts) + '</time> ' +
      esc(item.label) + ' · ' + esc(item.text) + '</div>').join('');
    return '<details class="fold" data-fold="system"><summary>系统记录 · ' + count.join(' · ') + '</summary>' + rows + '</details>';
  }

  function summary(flow, task) {
    if (!task) return '';
    const brief = task.brief;
    const ai = flow.digest?.tasks?.[task.turnIndex];
    const items = flow.interactions.filter(item => item.turnJobId === task.jobId);
    const result = items.find(item => item.role === 'codex' && item.terminalStatus && !item.meta?.placeholder);
    const running = task.status === 'running';
    const issue = !task.ok && !running;
    const phase = ({ thinking: '思考中', executing: '执行中', starting: '启动中', streaming: '生成中' })[task.phase] || '执行中';
    const step = (ts, label, body, tone = '') => `<div class="moment ${tone}"><div><time>${fmtTime(ts)}</time><strong>${esc(label)}</strong></div>
      ${body ? '<p>' + esc(body) + '</p>' : ''}</div>`;
    const activity = [brief.commands && brief.commands + ' 条命令', brief.edits && brief.edits + ' 次编辑记录',
      brief.fileCount && brief.fileCount + ' 个改动文件'].filter(Boolean).join(' · ');
    const shortReply = String(result?.textZh || result?.text || '').slice(0, 210);
    const end = running ? phase : task.ok ? '子代理已返回' : task.status === 'timed_out' ? '子代理超时' : '子代理异常结束';
    let line = step(task.startedAt, 'Gemini 派单', ai?.name || brief.subject || brief.title);
    if (activity || ai?.summary || brief.lastAction) {
      line += step(task.processSteps.at(-1)?.ts, activity || '执行过程',
        ai?.summary ? 'Luna · ' + ai.summary : brief.lastAction, running ? 'working' : '');
    }
    const diag = brief.diagnostics;
    const outcomeText = issue ? brief.issue || shortReply : shortReply;
    line += step(task.finishedAt, diag?.label || end, ai?.issue || running ? '' : outcomeText,
      issue ? 'attention' : running ? 'working' : 'done');
    if ((issue && (ai?.issue || !diag?.advice)) || task.scopeViolationsCount) {
      const detail = task.scopeViolationsCount ? '写入范围提示 ' + task.scopeViolationsCount + ' 处。' : '';
      line += '<div class="incident">' + esc(detail + (ai?.issue ? 'Luna 解读 · ' + ai.issue :
        task.status === 'timed_out' ? '达到执行时限，请结合后续复核记录判断交付情况。' : '展开气泡对话查看原始返回。')) + '</div>';
    }
    if (diag?.advice || diag?.distinct) {
      const rows = diag.groups.map(g => '<div><strong>' + esc(g.label) +
        (g.count > 1 ? ' × ' + esc(g.count) : '') + '</strong>　' + esc(g.text) + '</div>').join('');
      const more = diag.distinct > diag.groups.length ? '<div>其余记录请查看原始轨迹。</div>' : '';
      line += '<div class="diagnostics">' + esc(diag.advice) + (rows ?
        '<details data-fold="diagnostics"><summary>过程记录 ' + esc(diag.events) + ' 条 · 去重后 ' +
        esc(diag.distinct) + ' 组</summary>' + rows + more + '</details>' : '') + '</div>';
    }
    for (const item of items.filter(item => ['parent_ack', 'parent_accept', 'steer', 'cancel'].includes(item.action))) {
      const label = item.action === 'parent_ack' ? 'Gemini 跟进' : item.action === 'parent_accept' ? 'Gemini 结论' : item.label;
      line += step(item.ts, label, String(item.text || '').slice(0, 240));
    }
    const closing = flow.request.closing;
    if (closing && !items.some(item => item.ts === closing.ts)) {
      line += step(closing.ts, 'Gemini · 需求进展', closing.text.slice(0, 180), flow.request.outcome ? 'done' : '');
    }
    return '<div class="timeline">' + line + '</div>' + systemLog(items);
  }

  function report(flow) {
    const usage = flow.tokenUsage;
    const agents = [...new Set(flow.turns.map(t => t.modelShort).filter(Boolean))].join('、');
    const facts = [
      '调用 ' + flow.turnCount + ' 次', '成功 ' + flow.completedCount, '异常 ' + flow.failedCount,
      flow.runningJobIds.length && '运行中 ' + flow.runningJobIds.length, '用时 ' + fmtDur(flow.durationMs),
      usage && '净 Token ' + fmtNum(usage.uncachedInputTokens + usage.outputTokens),
    ].filter(Boolean);
    return `<details class="fold" data-fold="report"><summary>协作战报 · ${esc(flow.request.outcome ? 'Gemini 报告' + flow.request.outcome : flow.status === 'running' ? '进行中' : '本次调用统计')}</summary>
      <p>${esc(facts.join('　'))}</p>
      <p>Gemini × ${esc(agents)}</p>
      ${flow.turns.map(turn => '<button type="button" class="report-link" data-task="' + esc(turn.jobId) + '">' +
        statusBadge(turn) + ' ' + esc(taskName(flow, turn)) + ' · ' + esc(turn.modelShort) + ' · ' + fmtDur(turn.durationMs) + '</button>').join('')}
      ${flow.digest?.report && !flow.runningJobIds.length ? '<p>Luna 复盘 · ' + esc(flow.digest.report) + '</p>' : ''}
      ${flow.request.closing ? '<p>Gemini · ' + esc(flow.request.closing.text) + '</p>' : ''}
    </details>`;
  }

  function panel(flow) {
    const settings = state.data.meta.settings;
    const enabled = flow.observerEnabled;
    const blocked = settings.metadataOnly || settings.translationDisabled || flow.relayBlocked || !flow.projectKey;
    const label = blocked ? '当前项目或视图限制中转' : settings.alwaysObserver ? '全局观察已开' : enabled ? '关闭观察' : '开启观察';
    const error = failure?.key === flow.digestKey && failure?.message;
    const active = flow.status === 'running';
    const message = error || flow.digest?.observation || (observing ? '正在整理任务记录…' :
      active ? '正在执行 · ' + flow.runningJobIds.length + ' 项' : '已返回 ' + flow.completedCount + ' 项' + (flow.failedCount ? ' · 异常 ' + flow.failedCount + ' 项' : ''));
    const style = ['专业','轻松','趣味','可爱'].map(s => '<option' + (s === flow.style ? ' selected' : '') + '>' + s + '</option>').join('');
    const prompt = enabled ? '' : blocked ? '' : '<div class="luna-note">按项目开启，所选需求和任务记录摘要（含本地任务）将发往 Luna 中转站。</div>';
    return `<section class="luna-panel">
      <div class="luna-line">
        ${renderAvatarBtn('luna_base', { size: 'sm' })}
        <strong>Luna</strong>
        ${enabled ? '<select id="luna-style" class="filter-select" aria-label="解说风格">' + style + '</select>' : ''}
        ${error ? '<button class="mini-btn" id="luna-retry">重试</button>' : ''}
        <button type="button" id="luna-enable" class="mini-btn" ${blocked || settings.alwaysObserver ? 'disabled' : ''}>${label}</button>
      </div>
      ${enabled ? '<p class="observation" aria-live="polite">' + esc(message) + '</p>' + chat(flow) : prompt}
    </section>`;
  }

  function chat(flow) {
    const current = answer?.flow === flow.id ? answer : null;
    const words = current?.text || (asking ? '正在查阅任务记录…' : '');
    const references = new Set([...words.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])));
    const links = flow.turns.filter(t => references.has(t.turnIndex)).map(t =>
      '<button type="button" class="mini-btn" data-task="' + esc(t.jobId) + '">[' + t.turnIndex + '] ' + esc(taskName(flow, t)) + '</button>').join('');
    return `<form class="luna-form" id="luna-form">
      <input type="text" maxlength="600" autocomplete="off" id="luna-question" value="${esc(draft)}" placeholder="问 Luna 这项需求的进展、分工或异常…" aria-label="向 Luna 提问">
      <button class="mini-btn active" type="submit">${asking ? '停止' : '发送'}</button>
      </form>
      <div id="luna-answer" aria-live="polite">${current ? '<div class="luna-note">' + esc(current.question) + '</div>' + esc(words) + '<div class="luna-links">' + links + '</div>' : ''}</div>`;
  }

  async function call(body) {
    const { token, conversationId } = getActiveContext();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-Sidecar-Token'] = token;
    const response = await (window.sidecar?.fetch || fetch)('/api/luna', {
      method: 'POST', headers, body: JSON.stringify({ conversationId, scope: state.scope, ...body }),
    });
    if (!response.ok) throw Error('Luna HTTP ' + response.status);
    const payload = await response.json();
    if (payload.status === 'error') throw Error(payload.error || 'Luna 暂时不可用');
    return payload;
  }

  function stop(session) {
    if (!session) return;
    session.stopped = true;
    if (session.id) void call({ ...session, action: 'cancel' }).catch(() => {});
  }

  async function track(session, data, partial) {
    let response = await call({ ...session, ...data });
    session.id = response.id;
    while (response.status === 'running') {
      if (session.stopped) {
        stop(session);
        return;
      }
      if (response.text && partial) partial(response.text);
      await new Promise(resolve => setTimeout(resolve, partial ? 240 : 850));
      if (session.stopped) return;
      response = await call({ ...session, action: 'poll' });
    }
    return response;
  }

  function sync() {
    const flow = selectedFlow();
    const next = flow?.observerEnabled ? flow.id + ':' + flow.style : '';
    if (focusKey !== next) {
      focusKey = next;
      stop(observing);
      stop(asking);
      asking = observing = answer = failure = null;
      draft = '';
    }
    if (state.tab !== 'flow' || document.visibilityState === 'hidden') {
      stop(observing);
      observing = null;
    }
  }

  async function observe() {
    sync();
    const flow = selectedFlow();
    if (!flow?.observerEnabled || flow.summaryOnly || flow.digest || state.tab !== 'flow' ||
        document.visibilityState === 'hidden' || observing || (failure?.key === flow.digestKey && !failure.temporary) ||
        deferred.get(flow.digestKey) > Date.now()) return;
    const key = flow.digestKey;
    const session = { flowId: flow.id, projectKey: flow.projectKey };
    observing = session;
    render(false);
    try {
      const response = await track(session, { action: 'observe' });
      if (session.stopped || selectedFlow()?.digestKey !== key) return;
      if (response.status === 'deferred') {
        deferred.clear();
        deferred.set(key, Date.now() + response.retryMs);
        failure = response.reason === 'interval' ? null :
          { key, message: '中转站繁忙，稍后自动更新。', temporary: true };
      } else if (response.result) {
        selectedFlow().digest = response.result;
        failure = null;
      }
    } catch (error) {
      if (!session.stopped) failure = { key, message: error.message };
    } finally {
      if (observing === session) {
        observing = null;
        render(false);
      }
    }
  }

  async function ask(event) {
    event.preventDefault();
    if (asking) {
      stop(asking);
      asking = null;
      answer = null;
      render();
      return;
    }
    const flow = selectedFlow();
    const question = draft.trim();
    if (!question || !flow?.observerEnabled) return;
    const session = { flowId: flow.id, projectKey: flow.projectKey };
    answer = { flow: flow.id, question, text: '' };
    draft = '';
    asking = session;
    render();
    try {
      const jobId = mainEl.querySelector('[data-detail]')?.dataset.detail;
      const result = await track(session, { action: 'ask', question, jobId }, text => {
        if (asking !== session) return;
        answer.text = text;
        const node = document.getElementById('luna-answer');
        if (node) node.textContent = question + '\n' + text;
      });
      if (asking !== session) return;
      if (result.status === 'deferred') throw Error('中转站忙，请稍后重试。');
      answer.text = result.text;
    } catch (error) {
      if (asking === session) {
        answer.text = error.message;
        draft = question;
      }
    } finally {
      if (asking === session) {
        asking = null;
        render();
      }
    }
  }

  function bind() {
    document.getElementById('more-needs')?.addEventListener('click', () => {
      showAll = !showAll;
      render();
    });
    mainEl.querySelectorAll('[data-need]').forEach(button => button.addEventListener('click', () => {
      const id = button.dataset.need;
      if (id !== state.selectedFlowId) return jump(id);
      collapsed = collapsed === id ? null : id;
      render();
    }));
    mainEl.querySelectorAll('[data-task]').forEach(button => button.addEventListener('click', () => {
      jump(state.selectedFlowId, button.dataset.task);
    }));
    const flow = selectedFlow();
    if (!flow || state.tab !== 'flow') return;
    document.getElementById('luna-enable')?.addEventListener('click', () => {
      void saveSettingsPatch({ projectKey: flow.projectKey, observer: !flow.observerEnabled });
    });
    document.getElementById('luna-style')?.addEventListener('change', event => {
      void saveSettingsPatch({ projectKey: flow.projectKey, style: event.target.value });
    });
    document.getElementById('luna-retry')?.addEventListener('click', () => {
      failure = null;
      deferred.delete(flow.digestKey);
      void observe();
      render();
    });
    document.getElementById('luna-question')?.addEventListener('input', event => { draft = event.target.value; });
    document.getElementById('luna-form')?.addEventListener('submit', ask);
  }

  function locator() {
    const live = state.data?.threads.find(f => f.status === 'running');
    const node = document.getElementById('live-locator');
    if (!node) return;
    node.hidden = !live || state.tab !== 'flow';
    if (!live) return;
    const turn = live.turns.find(t => t.jobId === live.activeCancelJobId);
    node.textContent = '● 执行中　' + title(live) + (turn ? ' · ' + taskName(live, turn) : '') + '　定位 ↗';
    node.onclick = () => {
      jump(live.id, live.activeCancelJobId);
      window.scrollTo(0, 0);
    };
  }

  return {
    bind, tree, locator, panel, summary, report, systemLog, focus, sync, observe,
    get signature() { return [!!observing, failure?.message, selectedFlow()?.digest?.observation]; },
  };
}
