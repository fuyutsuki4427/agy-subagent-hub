import { createHash } from 'node:crypto';

const compact = (value, limit) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);

// Keep user turns as stable local boundaries, including while a dispatch is awaiting its result.
export function requestTimeline(steps) {
  const timeline = [];
  for (const { step, lineIdx } of steps) {
    if (step.type === 'USER_INPUT') {
      const body = String(step.content || '').split('<ADDITIONAL_METADATA>')[0];
      const input = body.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? body;
      if (/^\/compact\b/i.test(input.trim())) continue;
      timeline.push({
        index: step.step_index ?? lineIdx,
        at: Date.parse(step.created_at),
        recoveries: [],
        title: compact(input.replace(/\/subagent-hub\b/g, ''), 64),
      });
    } else if (timeline.length && step.type === 'PLANNER_RESPONSE' && step.content) {
      const message = { ts: step.created_at, text: compact(step.content, 420) };
      if (!step.tool_calls?.length) timeline.at(-1).closing = message;
      if (/超时|失败|断连|中断|异常/.test(message.text) && takesOver(message.text)) {
        timeline.at(-1).recoveries.push(message);
      }
    }
  }
  return timeline;
}

// A follow-up label records its position, not a verified acceptance decision.
function outcome(text) {
  const opening = compact(text, 260);
  if (/尚未|没有|未(?:能|通过|完成|交付|验证|解决|推送|合入|测试|提交)|无法|失败|待(?:验收|确认|处理)|仍需|如果|计划|准备|将要|[?？]|\b(?:not|failed|pending)\b/i.test(opening)) return '';
  if (/已(?:经)?(?:全部|成功)?(?:[，、与和 ]|完成|提交|并|且|代码|远端){0,6}(?:推送|交付)|已(?:经)?(?:全部)?落地.{0,80}(?:已推送|已提交)|\b(?:pushed to|delivered to)\b/i.test(opening)) return '已交付';
  if (/验收(?:已)?通过|(?:独立|复核|全量|全部).{0,16}(?:测试|验证|审查).{0,8}(?:均|已|全部)?通过|全部测试通过/i.test(opening)) return '已验收';
  return '';
}

function takesOver(text) {
  return !/未接手|无法|没有接手|计划|如果|[?？]/.test(text) &&
    /已(?:经)?接(?:手|管)|我(?:先|直接|来|继续).{0,18}(?:检查|合入|集成|接手|修复|审阅|验证|复核|测试|接管)/.test(text);
}

// Associate an explicit recovery statement only with an unambiguous preceding failure.
export function linkRecovery(turns) {
  for (const message of turns[0].request?.recoveries || []) {
    const time = Date.parse(message.ts);
    const preceding = turns.filter(turn => Date.parse(turn.startedAt) <= time);
    const last = preceding.at(-1);
    if (!last || last.ok || !(Date.parse(last.finishedAt) <= time) ||
        preceding.some(turn => turn !== last && Date.parse(turn.finishedAt) > Date.parse(last.startedAt)) ||
        last.interactions.some(item => item.action === 'parent_ack')) continue;
    last.interactions.push({ ...message, role: 'parent', action: 'parent_ack', label: 'Gemini 接手',
      meta: { terminalAction: last.status, source: 'transcript_followup' } });
  }
}

function handoff(turn) {
  if (turn.status === 'running') return '';
  const followups = turn.interactions.filter(item => item.action === 'parent_ack' || item.action === 'parent_accept');
  const accepted = outcome(followups.findLast(item => item.action === 'parent_accept')?.text);
  if (accepted) return turn.ok ? accepted : '已恢复';
  const ack = followups.find(item => item.action === 'parent_ack');
  if (ack && !turn.ok && takesOver(ack.text)) return '已接手';
  if (turn.ok) return ack ? '已跟进' : '待验收';
  return followups.length ? '待确认' : '待处理';
}

function taskTitle(job) {
  const text = compact(job.snippetZh || job.promptZh || job.prompt, 72);
  if (/[\u4e00-\u9fff]/.test(text.slice(0, 16))) return text.split(/[，。；]/)[0];
  if (job.kind === 'review') return '变更审查';
  // Infer a compact label for common dispatches even before Luna responds.
  const hint = (job.stepId || '').replace(/[-_]/g, ' ') + ' ' + text;
  const verb = /\b(implement|build|add)\b/i.test(text) ? '实现'
    : /\b(inspect|map|locate|survey|explore)\b/i.test(text) ? '摸排' : '';
  if (verb) {
    const areas = [
      [/\brust\b/i, 'Rust 后端'], [/\b(db|database|schema)\b/i, '数据库'],
      [/\brtf\b/i, 'RTF 与命令层'], [/\b(frontend|ui)\b/i, '前端界面'],
      [/\bbackend\b/i, '后端接口'],
    ];
    const area = areas.find(([pattern]) => pattern.test(hint));
    if (area) return area[1] + verb;
  }
  return job.stepId || text;
}

const guidance = new Map([
  ['environment', ['环境或输入缺失', '用 preflightOnly 检查依赖和文件授权，补齐后重新预检。']],
  ['decision_required', ['方案异议', '核对反例和交付清单，按合入检查的恢复建议处理，禁止手工套用补丁。']],
  ['scope', ['超出写入范围', '核查越界文件和回滚记录，确认允许修改的范围。']],
  ['snapshot_changed', ['工作树已变化', '重新检查差异并验证最新快照。']],
  ['input_integrity', ['输入完整性异常', '保留现场，核对输入和主仓版本后重新预检。']],
  ['delivery', ['交付不完整', '对照交付清单补齐缺项，再执行验证。']],
  ['test_failed', ['测试失败', '查看失败的测试输出，修复后重跑同一条测试。']],
  ['verification', ['验证证据不足', '核对验证命令与最后一次编辑时间，单独重跑要求的测试。']],
  ['timed_out', ['执行超时', '检查最后进度和网络重试，先核对已写入的改动。']],
  ['interrupted', ['执行中断', '核对进程和工作树状态，避免重复派单。']],
  ['cancelled', ['已取消', '核对已产生的修改。']],
]);

// Deduplicate only within one worker. Never infer acceptance from a successful retry.
export function summarizeDiagnostics(job) {
  const grouped = new Map();
  let events = 0;
  function record(kind, label, text, identity = text) {
    events++;
    const key = JSON.stringify([kind, identity]);
    const existing = grouped.get(key);
    if (existing) existing.count++;
    else grouped.set(key, { kind, label, text: compact(text, 240), count: 1 });
  }
  for (const step of job.processSteps || []) {
    const text = String(step.text || '').trim();
    if (step.kind === 'cmd' && Number.isInteger(step.exitCode) && step.exitCode !== 0) {
      const d = step.diagnostic;
      if (d?.state === 'no_match') continue;
      const recovered = d?.state === 'recovered';
      const cmd = d?.command || text;
      record(recovered ? 'recovered' : 'error', recovered ? '重跑成功' : '命令失败',
        [d?.summary, cmd].filter(Boolean).join(' · '), [cmd, step.exitCode, d?.summary]);
    } else if (step.kind === 'error' && text === 'error:completed') {
      record('warning', '旧版空记录', '未记录错误详情，请核对最终状态。');
    } else if (step.kind === 'warning') {
      record('warning', /unrecognized configuration setting/i.test(text) ? '配置告警' : '告警', text);
    } else if (step.kind === 'error') record('error', '执行错误', text);
    else if (step.kind === 'network') record('network', '网络事件', text);
    else if (step.kind === 'scope_violation') record('error', '范围检查', text);
  }
  const all = [...grouped.values()];
  const errors = all.filter(g => g.kind === 'error');
  const warnings = all.filter(g => g.kind === 'warning').length;
  const groups = errors.concat(all.filter(g => g.kind !== 'error')).slice(0, 8);
  const failed = !job.ok && job.status !== 'running';
  let [label, advice] = failed ? guidance.get(job.status) || guidance.get(job.failureKind) ||
    ['执行异常', '核对原始返回和最后一条失败记录。'] : ['', ''];
  if (failed && (job.workflow?.applied || job.workflow?.operationId || job.reviewedCandidate)) {
    advice = job.workflow?.next || '复核组合验证和目标状态。';
  } else if (failed && job.canContinue) advice += ' 已保留工作树，可检查后续接。';
  if (!failed && warnings && all.some(g => g.label === '配置告警')) advice = '检查宿主提示的未识别配置项。';
  return { label, advice, events, distinct: all.length, errors: errors.length, warnings, groups };
}

export function summarizeTask(job) {
  const actions = job.processSteps.filter(step => step.kind !== 'think' && !(step.kind === 'error' && step.text === 'error:completed'));
  const diagnostics = job.diagnostics || summarizeDiagnostics(job);
  const replies = job.interactions.filter(item => item.action === 'parent_accept' || item.action === 'parent_ack');
  return {
    title: taskTitle(job) || '任务 ' + job.jobId.slice(0, 8),
    handoff: handoff(job),
    next: job.workflow?.next,
    commands: actions.filter(step => step.kind === 'cmd').length,
    edits: actions.filter(step => step.kind === 'patch').length,
    lastAction: compact(actions.at(-1)?.textZh || actions.at(-1)?.text, 144),
    subject: compact(job.promptZh || job.prompt, 160),
    diagnostics,
    issue: compact(job.error || actions.findLast(step => step.kind === 'error' && step.text !== 'error:completed')?.text || diagnostics.label, 250),
    followup: compact(replies.at(-1)?.text, 200),
    fileCount: job.changedFiles?.length ?? 0,
  };
}

export function summarizeRequest(turns, running) {
  const request = turns[0].request;
  const lastEnd = Math.max(...turns.map(turn => Date.parse(turn.finishedAt || turn.startedAt) || 0));
  const closing = !running && Date.parse(request?.closing?.ts) >= lastEnd ? request.closing : null;
  const quotedTitle = closing?.text.match(/^「([^」]{2,32})」/)?.[1];
  const title = quotedTitle || request?.title || turns[0].snippetZh || turns[0].prompt || turns[0].stepId;
  return {
    title: compact(title, 70) || '任务 ' + turns[0].jobId.slice(0, 8),
    outcome: outcome(closing?.text),
    closing,
  };
}

export function observationKey(flow) {
  // Ignore polling, token updates and wall-clock ticks. Only meaningful events change this key.
  const parts = flow.turns.map(t => {
    const { commands, edits, issue, followup, fileCount, handoff } = t.brief;
    return [t.jobId, t.status, t.phase, commands, edits, issue, followup, fileCount, handoff,
      t.brief.diagnostics, t.scopeViolationsCount, t.processSteps.findLast(step => step.kind !== 'think')?.ts];
  });
  return createHash('sha256').update(JSON.stringify([flow.id, flow.projectKey, flow.style, flow.request, parts])).digest('hex');
}
