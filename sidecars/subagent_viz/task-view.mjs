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

export function summarizeTask(job) {
  const actions = job.processSteps.filter(step => step.kind !== 'think');
  const replies = job.interactions.filter(item => item.action === 'parent_accept' || item.action === 'parent_ack');
  return {
    title: taskTitle(job) || '任务 ' + job.jobId.slice(0, 8),
    handoff: handoff(job),
    next: job.workflow?.next,
    commands: actions.filter(step => step.kind === 'cmd').length,
    edits: actions.filter(step => step.kind === 'patch').length,
    lastAction: compact(actions.at(-1)?.textZh || actions.at(-1)?.text, 144),
    subject: compact(job.promptZh || job.prompt, 160),
    issue: compact(job.error || actions.findLast(step => step.kind === 'error')?.text, 250),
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
      t.scopeViolationsCount, t.processSteps.findLast(step => step.kind !== 'think')?.ts];
  });
  return createHash('sha256').update(JSON.stringify([flow.id, flow.projectKey, flow.style, flow.request, parts])).digest('hex');
}
