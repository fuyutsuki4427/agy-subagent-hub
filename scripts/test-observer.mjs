import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setImmediate as tick } from 'node:timers/promises';
import { createStateStore } from './state-store.mjs';
import { createCodexVizCollector } from '../sidecars/subagent_viz/data-collector.mjs';
import { createObserver } from '../sidecars/subagent_viz/observer.mjs';
import { createLunaClient } from '../sidecars/subagent_viz/translator.mjs';
import { createDashboard } from '../sidecars/subagent_viz/dashboard-ui.mjs';
import { buildWorkflowView } from './workflow-view.mjs';
import { observationKey, summarizeDiagnostics } from '../sidecars/subagent_viz/task-view.mjs';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-observer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const store = createStateStore({ dataDir: dir });
  const env = {
    SUBAGENT_HUB_DATA_DIR: dir, CODEX_HOME: dir,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(dir, 'sidecar_data'),
  };
  return { dir, store, env };
}

const at = seconds => new Date(1700000000000 + seconds * 1000).toISOString();

test('User turns separate dispatches, batches and follow-up recovery without changing worker status', t => {
  const { dir, store, env } = workspace(t);
  const logs = path.join(dir, 'brain', 'conversation', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const steps = [
    [0, 'USER_INPUT', '<USER_REQUEST>采集</USER_REQUEST>'],
    [4, 'PLANNER_RESPONSE', '任务超时，我直接接手验证。'],
    [5, 'PLANNER_RESPONSE', '「采集」已经全部落地，代码已提交并推送。'],
    [6, 'USER_INPUT', '章节树'],
    [7, 'USER_INPUT', '/compact'],
    [11, 'PLANNER_RESPONSE', '尚未推送，验收未通过。'],
  ].map(([s, type, content]) => JSON.stringify({ type, content, step_index: s, created_at: at(s) }));
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), steps.join('\n') + '\n');
  for (const [start, status, batchId] of [[1, 'completed', 'batch'], [2, 'timed_out'], [8, 'completed']]) {
    store.upsertJob({
      jobId: 'job-' + start, conversationId: 'conversation', cwd: dir, model: 'sol', status,
      ok: status === 'completed', startedAt: at(start), finishedAt: at(start + 1), batchId, prompt: 'test',
    });
  }
  const collector = createCodexVizCollector(env);
  for (let i = 0; i < 2; i++) {
    const { threads } = collector.collect({ scope: 'current', conversationId: 'conversation' });
    assert.equal(threads.length, 2);
    const first = threads.find(flow => flow.turnCount === 2);
    assert.equal(first.request.title, '采集');
    assert.equal(first.request.outcome, '已交付');
    assert.equal(first.status, 'partial_failure');
    assert.equal(first.turns[1].status, 'timed_out');
    assert.equal(first.turns[1].brief.handoff, '已接手');
    assert.equal(first.interactions.filter(i => i.action === 'parent_ack').length, 1);
    assert.equal(threads.find(flow => flow.turnCount === 1).request.outcome, '');
  }
});

test('Observation has independent consent and yields to active relay jobs in other projects', t => {
  const { dir, store, env } = workspace(t);
  store.upsertJob({ jobId: 'example', cwd: dir, model: 'sol', status: 'completed', ok: true, startedAt: at(1) });
  const collector = createCodexVizCollector(env);
  const { projectKey, id } = collector.overview().threads[0];
  const data = { action: 'observe', flowId: id, projectKey };
  collector.saveSettings({ projectKey, autoTranslate: true });
  assert.throws(() => collector.observe(data), /未开启/);
  collector.saveSettings({ projectKey, observer: true });
  store.upsertJob({
    jobId: 'worker', cwd: path.join(dir, 'another'), model: 'my-codex/gpt-6.2-sol', route: 'relay',
    ownerPid: process.pid, status: 'running', startedAt: new Date().toISOString(),
  });
  assert.equal(collector.observe(data).status, 'deferred');
  assert.equal(collector.observe({ ...data, action: 'ask', question: '进度如何' }).status, 'deferred');
  collector.saveSettings({ projectKey, observer: false, style: '可爱' });
  collector.saveSettings({ alwaysObserver: true });
  assert.equal(collector.observe(data).status, 'deferred');
  assert.equal(collector.observe({ ...data, action: 'ask', question: '进度如何' }).status, 'deferred');
  collector.saveSettings({ alwaysObserver: false });
  assert.throws(() => collector.observe(data), /未开启/);
  collector.saveSettings({ alwaysObserver: true });
  const blocked = createCodexVizCollector({ ...env, SUBAGENT_POLICY_JSON: '{"denyRelay":true}' });
  assert.throws(() => blocked.observe(data), /未开启/);
  collector.saveSettings({ metadataOnly: true });
  assert.throws(() => collector.observe(data), /未开启/);
  assert.equal(collector.overview().threads[0].digest, null);
});

test('Global dashboard options persist, respect relay restrictions and restore project choices', t => {
  const { dir, store, env } = workspace(t);
  for (const jobId of ['one', 'two']) {
    store.upsertJob({ jobId, cwd: path.join(dir, jobId), conversationId: jobId, model: 'sol',
      status: 'completed', ok: true, startedAt: at(1) });
  }
  const collector = createCodexVizCollector(env);
  assert.equal(collector.loadSettings().avatarExpressions, true);
  const [one, two] = collector.overview().threads;
  collector.saveSettings({ projectKey: one.projectKey, observer: true, autoTranslate: false });
  collector.saveSettings({ projectKey: two.projectKey, observer: false, autoTranslate: true });
  collector.saveSettings({ avatarExpressions: false, alwaysAutoTranslate: true, alwaysObserver: true });
  const reopened = createCodexVizCollector(env);
  assert.equal(reopened.loadSettings().avatarExpressions, false);
  assert.ok(reopened.overview().threads.every(f => f.autoTranslate && f.observerEnabled));
  for (const restriction of [{ SUBAGENT_POLICY_JSON: '{"denyRelay":true}' },
    { SUBAGENT_HISTORY_MODE: 'metadata' }, { SUBAGENT_DISABLE_TRANSLATION: '1' }]) {
    const blocked = createCodexVizCollector({ ...env, ...restriction });
    assert.ok(blocked.overview().threads.every(f => !f.autoTranslate && !f.observerEnabled));
  }
  reopened.saveSettings({ alwaysAutoTranslate: false, alwaysObserver: false });
  for (const flow of reopened.overview().threads) {
    assert.equal(flow.autoTranslate, flow.projectKey === two.projectKey);
    assert.equal(flow.observerEnabled, flow.projectKey === one.projectKey);
  }
});

function sampleFlow() {
  return {
    id: 'flow', projectKey: 'project', style: '轻松', request: { title: '示例' }, status: 'running',
    turns: [{ jobId: 'one', turnIndex: 1, status: 'running', brief: { title: '任务' }, processSteps: [] }],
    runningJobIds: ['one'], interactions: [],
  };
}

test('Observation coalesces, throttles live changes and caches only complete scoped digests', async t => {
  const { dir } = workspace(t);
  let calls = 0;
  let clock = 0;
  const options = {
    cacheFile: path.join(dir, 'observation.json'), busy: () => false, allowed: () => true, now: () => clock,
    client: async options => {
      calls++;
      assert.equal(options.stream, false);
      return { content: JSON.stringify({ observation: '正在检查', tasks: [{ n: 1, name: '检查' }] }) };
    },
  };
  const observer = createObserver(options);
  const flow = sampleFlow();
  const data = { action: 'observe' };
  const first = observer.handle(data, flow);
  assert.equal(observer.handle(data, flow).id, first.id);
  await tick();
  flow.interactions.push({ action: 'wait' });
  assert.equal(createObserver(options).handle(data, flow).cached, true);
  flow.turns[0].phase = 'executing';
  assert.equal(observer.handle(data, flow).status, 'deferred');
  clock += 45000;
  assert.equal(observer.handle(data, flow).status, 'running');
  await tick();
  assert.equal(calls, 2);
  assert.equal(observer.cached(observationKey({ ...flow, style: '专业' })), undefined);
  assert.equal(observer.cached(observationKey({ ...flow, projectKey: 'other' })), undefined);
  flow.status = 'completed';
  flow.turns[0].status = 'completed';
  assert.equal(observer.handle(data, flow).status, 'running');
  await tick();
  assert.equal(calls, 3);
});

test('Questions stream transient text and clear partial replies on failure or revocation', async t => {
  const { dir } = workspace(t);
  let enabled = true;
  let reject;
  const cacheFile = path.join(dir, 'observer.json');
  const observer = createObserver({
    cacheFile, allowed: () => enabled, busy: () => false,
    client: options => new Promise((_, fail) => {
      assert.equal(options.stream, true);
      options.onDelta('部分答案');
      options.signal.addEventListener('abort', () => fail(Error('cancelled')));
      reject = fail;
    }),
  });
  const flow = sampleFlow();
  const ask = () => observer.handle({ action: 'ask', question: '进展如何' }, flow);
  const poll = id => observer.handle({ action: 'poll', flowId: flow.id, projectKey: flow.projectKey, id });
  const first = ask();
  assert.equal(poll(first.id).text, '部分答案');
  reject(Error('stream interrupted'));
  await tick();
  assert.equal(poll(first.id).status, 'error');
  assert.equal(poll(first.id).text, '');
  const second = ask();
  enabled = false;
  observer.prune();
  assert.throws(() => poll(second.id), /失效/);
  assert.equal(fs.existsSync(cacheFile), false);
});

test('Translations and observer requests share one relay slot and skip cancelled queued work', async () => {
  let active = 0;
  let peak = 0;
  const received = [];
  const request = createLunaClient({
    fetchImpl: async (_url, { body }) => {
      const data = JSON.parse(body);
      assert.equal(data.model, 'my-codex/gpt-6-luna');
      received.push(JSON.parse(data.input));
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return Response.json({ model: data.model, output_text: 'ok' }, { headers: { 'x-magpie-provider': 'my-codex' } });
    },
  });
  const controller = new AbortController();
  const tasks = [
    request({ input: 'translation', stream: true }),
    request({ input: 'digest', stream: false, signal: controller.signal }),
    request({ input: 'question', stream: true, onDelta() {} }),
  ];
  controller.abort();
  const results = await Promise.allSettled(tasks);
  assert.equal(peak, 1);
  assert.equal(results[1].status, 'rejected');
  assert.deepEqual(received, ['translation', 'question']);
});

test('Dashboard groups legacy placeholders and config warnings without changing review status or raw records', t => {
  const { dir, store, env } = workspace(t);
  const trace = ['error:completed', 'error:completed', 'unrecognized configuration setting <img>', 'unrecognized configuration setting <img>']
    .map((text,i) => ({ text, type: i < 2 ? 'error' : 'warning', ts: at(i+1) }));
  store.upsertJob({ jobId: 'review', cwd: dir, model: 'astra', status: 'completed', ok: true,
    startedAt: at(1), finishedAt: at(6), trace });
  const collector = createCodexVizCollector(env);
  const snapshot = collector.collect();
  const flow = snapshot.threads[0];
  const turn = flow.turns[0];
  assert.equal(snapshot.traceStats.rawErrors, 2);
  assert.equal(snapshot.traceStats.error, 0);
  assert.equal(snapshot.traceStats.warning, 2);
  assert.equal(flow.trace.length, 4);
  assert.equal(turn.brief.issue, '');
  assert.equal(turn.ok, true);
  const dashboard = createDashboard({ fmtTime: () => '', esc: x => String(x).replaceAll('<','&lt;') });
  const html = dashboard.summary(flow,turn);
  assert.match(html, /旧版空记录 × 2/);
  assert.match(html, /配置告警 × 2/);
  assert.doesNotMatch(html, /<img>/);
  collector.saveSettings({ metadataOnly: true });
  const privateTurn = collector.collect().threads[0].turns[0];
  assert.equal(privateTurn.brief.diagnostics.events,0);
  assert.doesNotMatch(JSON.stringify(privateTurn.brief), /unrecognized/);
});

test('Diagnostics keep distinct commands, failures and reruns separate and bound the display', () => {
  const cmd = (text, state) => ({ kind:'cmd', text, diagnostic:{state, summary:'same'}, exitCode:1 });
  const job = { status:'failed', failureKind:'environment', canContinue:true, processSteps:[
    cmd('lookup','no_match'), cmd('a','recovered'), cmd('a','failed'), cmd('b','failed'), cmd('a','failed'),
    {kind:'network',text:'reconnecting'},
  ] };
  const d = summarizeDiagnostics(job);
  assert.deepEqual([d.events,d.distinct,d.errors,d.groups[0].count],[5,4,2,2]);
  assert.match(d.advice,/preflightOnly.*续接/);
  assert.equal(d.groups.filter(g => g.kind === 'recovered').length,1);
  job.processSteps.push(...Array.from({length:20},(_,i)=>cmd('x'+i,'failed')));
  assert.equal(summarizeDiagnostics(job).groups.length,8);
});

test('Objection keeps the failed writer status and advances guidance only with verification evidence', () => {
  const job = { jobId:'writer', status:'failed', failureKind:'decision_required', candidate:{controllerDecision:{},ok:true} };
  const operations = [];
  const get = () => buildWorkflowView({recentOperations:()=>operations},[job],{runs:[]}).display.get(job.jobId);
  assert.match(get().next,/组合验证通过/);
  operations.push({writer:job.jobId, after:{}, phase:'complete', targetCheck:{ok:false}});
  assert.equal(get().next,'目标复核失败');
  operations[0].targetCheck.ok = true;
  const d = summarizeDiagnostics({...job,workflow:get()});
  assert.equal(d.label,'方案异议');
  assert.match(d.advice,/目标测试通过/);
  assert.equal(get().state,'failed');
});
