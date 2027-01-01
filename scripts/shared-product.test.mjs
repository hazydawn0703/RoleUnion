import test from 'node:test';
import assert from 'node:assert/strict';
import { format } from 'node:util';
import { z } from 'zod';
import { readDocuments } from '../apps/server/src/attachments.js';
import { rolePermissions } from '../apps/server/src/workspaceRoles.js';
import { HttpError, readBytes } from '../apps/server/src/http.js';
import { interview } from '../apps/server/src/interview.js';
import { createModel } from '../apps/server/src/llmAccess.js';
import { measureAnalysis, measureRepository } from '../apps/server/src/analysisMetrics.js';
import { engineeringTasks, registerProjectTools } from '../apps/server/src/projectTools.js';
import { numberMonth, requirementCode } from '../apps/server/src/requirementNumbers.js';
import { feedbackFlow } from '../apps/server/src/feedbackFlow.js';
import { collect, portfolio, recommend, invest, reviewDraft, suggestRevision, updateOpportunity, decideOpportunity, reopenDeferred } from '../apps/server/src/portfolio.js';
import { decisionTrace } from '../apps/server/src/trace.js';
import { projectFields, activeProject, deletionRecord, deletionMatches, reviewDays, nextReview,
  addQuestion, unresolved, registerRelease, releaseUrl } from '../apps/server/src/productRules.js';

test('recommendations and reviews leave the opportunity uncommitted until an exact scope is adopted', async () => {
  const state = {};
  const report = { id: 'feedback', title: '下架误传内容', open: true, at: '2026-01-01' };
  const opportunity = collect(state, report, report.title);
  const board = () => portfolio(state, [report], 'plan', new Map([[report.id, 'private-reporter']]));
  const view = () => board()[0];
  const advice = {
    priority: '中', recommendation: '允许恢复，避免误删', counterEvidence: '暂未核实导出报表', next: '核对历史报表',
    solutions: [
      { title: '下架', benefit: '可恢复', costRisk: '核对统计', changes: ['客户侧隐藏', '从当月统计排除'] },
      { title: '删除', benefit: '立即清理', costRisk: '不可恢复', changes: ['永久删除'] },
    ],
  };
  const sourceRevision = view().revision;
  const scope = await recommend(state, view(), data => {
    assert(!JSON.stringify(data).includes('private-reporter'));
    return advice;
  });
  assert.deepEqual(scope.solutions.map(s => s.title), ['下架']);
  assert.deepEqual(await recommend(state, view(), assert.fail), scope);
  const alternate = await recommend(state, view(), assert.fail, [scope.selected[1]]);
  assert.deepEqual(alternate.solutions[0].changes, ['从当月统计排除']);
  await assert.rejects(recommend(state, view(), assert.fail, [scope.selected[1], scope.selected[1]]), { status: 409 });
  const review = await reviewDraft((task, prompt, data) => {
    assert.equal(task, 'prd-review');
    assert.equal(data.sections.title, report.title);
    return { summary: '缺少恢复验收', risks: '统计依据待确认',
      resolved:[],suggestions:[],followUps:[],
      blockers: [{id:'',basis:'scope',quote:'',reason:'缺少统计验收',problem:'补充验收',recommendation:'验证历史月份快照保持原值',
        options:['保留快照以便对账。','重算历史以统一口径']}], approved: true };
  }, { sections: { title: report.title }, solutions: scope.solutions, needs: [report.title], evidence: [] });
  assert.equal(review.approved, undefined);
  assert.deepEqual(review.blockers, ['补充验收']);
  assert.deepEqual(review.recommendations, [{recommendation:'验证历史月份快照保持原值',decision:'请负责人选择：保留快照以便对账，或重算历史以统一口径。'}]);
  await assert.rejects(updateOpportunity(state, [report], board(), {
    operation: 'decide', id: opportunity.id, revision: view().revision, stage: '投入', title: report.title,
    reason: '跳过采纳', revisit: '下月', selected: scope.selected,
  }, 'owner', 'plan'), { status: 422 });
  const adopt = revision => invest(state, view(), revision, alternate.selected, 'owner', 'plan', '按选定范围采纳');
  assert.throws(() => adopt(sourceRevision), { status: 409 });
  assert.equal(opportunity.stage, '评估');
  const revision = view().revision;
  const decision = adopt(revision);
  assert.equal(opportunity.stage, '投入');
  assert.deepEqual(decision.solutions, alternate.solutions);
  assert.throws(() => adopt(revision), { status: 409 });
  assert.equal(opportunity.history.filter(e => e.type === '决策').length, 1);
  const trace = decisionTrace({ goals: [], needs: [], opportunities: board(), prds: [{
    id: 'draft', releases: [], deliveries: [], accepted: decision.at, versions: [{
      id: 'v1', title: report.title, at: report.at, needs: [report.id], opportunities: [{ id: opportunity.id, ...alternate }],
    }],
  }] }, Date.parse(decision.at) + 8 * 86400000);
  assert.deepEqual(trace.alerts.map(a => a.title), ['采纳后待跟进交付']);
  const prd = trace.items.find(item => item.type === 'PRD');
  assert(prd.links.includes('solution:' + alternate.solutions[0].id));
  assert(!prd.detail.includes('客户侧隐藏'));
});

test('recommendations account for new evidence and cannot bypass a paused opportunity or a missing primary goal', async () => {
  const state = { goals: [{ id: 'goal' }] };
  const report = { id: 'f1', open: true };
  const opportunity = collect(state, report, '导出数据');
  const board = () => portfolio(state, [report], 'strategy', new Map());
  const recommendForReport = () => recommend(state, board()[0], () => ({
    priority: '高', recommendation: '核实导出范围', counterEvidence: '待核实', next: '跟进',
    solutions: ['下载', '发送'].map(title => ({ title, benefit: '方便', costRisk: '大文件', changes: [report.title] })),
  }));
  report.title = '导出列表';
  const first = await recommendForReport();
  const [view] = board();
  assert.throws(() => invest(state, view, view.revision, first.selected, 'user', 'strategy', '采纳'), { status: 409 });
  report.title = '导出筛选结果';
  assert.notDeepEqual((await recommendForReport()).selected, first.selected);
  await updateOpportunity(state, [report], board(), { operation: 'decide', id: opportunity.id,
    revision: board()[0].revision, stage: '暂缓', title: report.title, reason: '稍后再做', revisit: '下月' }, 'owner', 'strategy');
  await assert.rejects(recommendForReport(), { status: 409 });
});

test('only a new reporter after a PRD deferral triggers reassessment and the goal gate still applies', async () => {
  const state = {};
  const old = { id: 'old', at: '2025-01-01', open: true };
  const o = collect(state, old, '导出报告');
  const rows = [old];
  const reporters = new Map([[old.id, 'private-owner']]);
  const board = () => portfolio(state, rows, 'plan', reporters);
  const view = () => board()[0];
  const defer = () => decideOpportunity(state, board(), view(), 'deferred', '先看覆盖范围', 'pm', 'plan');
  defer();
  const decision = o.history.at(-1);
  const later = new Date(Date.parse(decision.at) + 1000).toISOString();
  const add = (id, reporter, at) => {
    const row = { id, at, open: true };
    reporters.set(id, reporter);
    rows.push(row);
    assert.equal(collect(state, row, o.title, [old]), o);
  };
  add('past', 'private-other', decision.at);
  add('again', 'private-owner', later);
  add('unknown', undefined, later);
  rows.shift(); // The original report is no longer visible under the current plan.
  assert.equal(reopenDeferred(state, view()), false);
  assert.deepEqual(view().alerts, []);
  assert.deepEqual(decisionTrace({goals:[], needs:[], opportunities:board(), prds:[]}).alerts, []);
  state.goals = [{ id: 'g' }];
  add('new', 'private-new', later);
  assert.equal(view().revisitDue, true);
  assert.equal(reopenDeferred(state, view()), false);
  for (const row of rows) row.link = { primary:'g' };
  const ready = view();
  assert(!JSON.stringify(ready).includes('private-'));
  assert.equal(reopenDeferred(state, ready), true);
  assert.equal(reopenDeferred(state, ready), false);
  assert.equal(view().stage, '评估');
  assert.equal(o.history.at(-1).type, '自动复评');
  assert.equal(o.history.findLast(e => e.type === '决策'), decision);
  assert.throws(() => decideOpportunity(state, board(), ready, 'rejected', '过期', 'pm', 'plan'), {status:409});
  defer();
  assert.equal(reopenDeferred(state, view()), false);
  await updateOpportunity(state, rows, board(), { operation:'decide', id:o.id, revision:view().revision,
    stage:'暂缓', title:o.title, reason:'手动暂缓', revisit:'下季度' }, 'pm', 'plan');
  add('manual', 'another', later);
  rows.at(-1).link = { primary:'g' };
  assert.equal(reopenDeferred(state, view()), false);
});

test('archived opportunities keep evidence without reminders, matching or feedback transfers', async () => {
  const state = {};
  const rows = Array.from({length:3}, () => ({id:crypto.randomUUID(), open:true, at:new Date().toISOString()}));
  const [first, ...others] = rows;
  const o = collect(state, first, '导出报告');
  for (const row of others) collect(state, row, o.title, [first]);
  const board = () => portfolio(state, rows, 'plan', new Map());
  decideOpportunity(state, board(), board()[0], 'rejected', '不符合定位', 'pm', 'plan');
  const [closed] = board();
  assert.equal(closed.stage, '归档');
  assert.equal(closed.members.length, 3);
  assert.deepEqual(closed.pending, []);
  assert.deepEqual(closed.alerts, []);
  assert.equal(closed.history.at(-1).reason, '不符合定位');
  assert.equal(reopenDeferred(state, closed), false);
  const next = { id:crypto.randomUUID(), open:true, at:new Date().toISOString() };
  const independent = collect(state, next, o.title, rows);
  rows.push(next);
  assert.notEqual(independent.id, o.id);
  assert.equal(independent.ambiguous, false);
  const move = (source, destination) => updateOpportunity(state, rows, board(), {operation:'move',
    id:source.opportunityId, revision:board().find(v=>v.id === source.opportunityId).revision,
    source:source.id, destination, reason:'调整归属'}, 'pm', 'plan');
  await assert.rejects(move(next, o.id), { status:409 });
  await assert.rejects(move(first, independent.id), { status:409 });
  assert.equal(collect(state, {}, o.title, rows), independent);
});

test('both tiers are required and a failed or unknown task never switches endpoint', async () => {
  const env = {
    ROLEUNION_LLM_FAST_API_KEY: 'key1',
    ROLEUNION_QWEN_WORKSPACE_ID: 'test', ROLEUNION_LLM_DEEP_API_KEY: 'key2',
  };
  for (const key of Object.keys(env)) {
    assert.throws(() => createModel({ env: { ...env, [key]: ' ' } }), new RegExp(key));
  }
  for (const invalid of ['a.b', 'user@host', 'host/path']) {
    assert.throws(() => createModel({ env: { ...env, ROLEUNION_QWEN_WORKSPACE_ID: invalid } }),
      { message: 'Invalid ROLEUNION_QWEN_WORKSPACE_ID' });
  }
  const requests = [];
  const model = createModel({ env, fetchImpl: async (url, request) => {
    assert.equal(request.redirect, 'error');
    const { model, reasoning_effort, thinking, enable_thinking } = JSON.parse(request.body);
    requests.push([url.hostname, request.headers.authorization, model, reasoning_effort, thinking?.type, enable_thinking]);
    return new Response(null, { status: 503 });
  } });
  const run = task => model(task, '', {}, z.object({}));
  await assert.rejects(run('unassigned'), /Unrouted/);
  await assert.rejects(run('analyze'), /503/);
  await assert.rejects(run('clarify'), /503/);
  assert.deepEqual(requests, [
    ['test.cn-beijing.maas.aliyuncs.com', 'Bearer key2', 'qwen4-max', 'xhigh', undefined, true],
    ['api.deepseek.com', 'Bearer key1', 'deepseek-flash', 'low', 'enabled', undefined],
  ]);
});

test('both review and revision require either no decision or two distinct, unambiguous choices', async t => {
  t.mock.method(console, 'warn', () => {});
  const fields = z.object({title:z.string()});
  const input = {sections:{title:'历史统计'},blockers:['确认统计方式']};
  const generate = options => () => ({
    summary:'验收不明确', risks:'历史口径会变化',
    resolved:[],suggestions:[],followUps:[],
    blockers:[{id:'',basis:'scope',quote:'',reason:'历史统计有冲突',problem:input.blockers[0], recommendation:'重算', options}],
    sections:input.sections, recommendations:[{recommendation:'重算', options}],
  });
  for (const options of [undefined,['仅一项'],['a','b','c'],['a',' '],['a','a。'],['a，或b','c'],['a','b\nc']]) {
    await assert.rejects(reviewDraft(generate(options), input), {status:502,message:/边界评审/});
    await assert.rejects(suggestRevision(generate(options), input, fields), {status:502});
  }
  const preview = await suggestRevision(generate(['重算历史。','保留快照']), input, fields);
  assert.deepEqual(preview.recommendations, [{recommendation:'重算', decision:'请负责人选择：重算历史，或保留快照。'}]);
  await assert.rejects(suggestRevision(generate([]), {...input,recommendations:preview.recommendations}, fields), {status:422});
  const selection = [{index:0,...preview.recommendations[0],answer:'按同一口径重算全部月份'}];
  const revised = await suggestRevision(generate([]), {...input,selection}, fields);
  assert.deepEqual(revised.recommendations,[{recommendation:'重算',decision:''}]);
  await assert.rejects(suggestRevision(generate(['重算','不重算']), {...input,selection}, fields), {status:502});
});

const reviewIssue = (id, problem, extra = {}) => ({
  id, problem, basis:'scope', reason:'验收仍冲突', quote:'', recommendation:'明确验收', options:[], ...extra,
});
function simulateReview(input, blockers, resolved = [], findings = {}) {
  return reviewDraft(() => ({ summary:'复核完成', risks:'需要验证', blockers, resolved,
    suggestions:[], followUps:[], ...findings }), input);
}

test('single suggestions accept custom decisions and protect previously confirmed answers', async () => {
  const {needsDecisionManager, revisionSelection} = await import('../apps/server/src/portfolio.js');
  const sections = {title:'删除视频'};
  const review = await simulateReview({sections},[reviewIssue('','处理范围')]);
  const ordinary = {index:0,...review.recommendations[0],answer:''};
  const selection = [{...ordinary,custom:true,answer:'仅处理未发布的视频'}];
  for (const item of [{...ordinary,custom:true}, {...ordinary,custom:true,answer:'   '},
    {...selection[0],custom:false}, {...selection[0],decision:'任意内容'}, {...ordinary,answer:'未标明自填'}]) {
    assert.throws(()=>revisionSelection.parse([item]), z.ZodError);
  }
  const preview = await suggestRevision((task, prompt, data) => {
    assert.equal(data.recommendations[0].answer,selection[0].answer);
    assert.equal(data.boundary.decisions[0].answer,selection[0].answer);
    return {sections, recommendations:[{recommendation:selection[0].answer,options:[]}]};
  },{sections,...review,selection},z.object({title:z.string()}));
  assert.equal(preview.recommendations[0].recommendation,selection[0].answer);
  const previous = {sections,review};
  const next = await simulateReview({sections,previous,selection},[reviewIssue('R1','处理范围')]);
  assert.deepEqual(next.scope.decisions,[{id:'R1',problem:'处理范围',answer:selection[0].answer}]);
  assert.equal(needsDecisionManager(next.scope,selection),false);
  assert.equal(needsDecisionManager(next.scope,[{...selection[0],answer:'包含已发布视频'}]),true);
  for (const invalid of [undefined,{},[null],[{index:'0',answer:{}}]]) assert.equal(needsDecisionManager(next.scope,invalid),false);
  for (const invalid of [undefined,{}, {open:[null],decisions:[null]}, {open:[{id:'R1'}],decisions:null}]) {
    assert.equal(needsDecisionManager(invalid,selection),false);
  }
  const normal = await simulateReview({sections,previous,selection:[ordinary]},[reviewIssue('R1','处理范围')]);
  assert.deepEqual(normal.scope.decisions,[]);
});

test('review carries human choices, accounts for every prior issue and keeps optional findings out of adoption', async () => {
  const {reviewState, reviewChecklist} = await import('../apps/studio/src/solutionFields.js');
  const sections = {title:'视频',scope:'删除规则待确认'};
  const solutions = [{changes:['删除误传视频','更新统计']}];
  const review = await simulateReview({sections,solutions},[
    reviewIssue('','允许删除已发布视频吗？',{options:['允许','禁止']}),
    reviewIssue('','核实统计',{options:['保留快照','重算历史']}),
  ]);
  const previous = {sections,review};
  const selection = review.recommendations.map((r,index) => ({...r,index,answer:['禁止删除已发布视频','按上传月重算历史'][index]}));
  const input = {sections:{...sections,scope:'禁止删除已发布视频，按上传月重算历史'},solutions,previous,selection};
  const contrary = await simulateReview(input,[
    reviewIssue('R1','重新讨论删除范围',{recommendation:'允许删除已发布视频'}),
    reviewIssue('R2','重新讨论统计方式',{recommendation:'不重算',options:['重算','不重算']}),
  ]);
  assert.deepEqual(contrary.recommendations,selection.map(s=>({decision:'',recommendation:s.answer})));
  const resolved = [{id:'R1',reason:'已禁止删除'},{id:'R2',reason:'明确重算历史'}];
  await assert.rejects(simulateReview(input,[],resolved.slice(0,1)),{status:502});
  await assert.rejects(simulateReview(input,[reviewIssue('R1','重问')],resolved),{status:502});
  await assert.rejects(simulateReview({...input,selection:selection.slice(1)},[],resolved),{status:422});
  const next = await reviewDraft((task,prompt,data) => {
    assert.deepEqual(data.before,{scope:sections.scope});
    assert.equal(data.boundary.round,2);
    assert.deepEqual(data.boundary.changes,solutions[0].changes);
    assert.deepEqual(data.boundary.decisions.map(d=>d.answer),selection.map(a=>a.answer));
    return {summary:'已覆盖',risks:'留意外部依赖',blockers:[reviewIssue('','加导出入口')],
      resolved,suggestions:[{problem:'更清晰的提示',reason:'减少误解'}],followUps:[{problem:'另立下架',reason:'本期范围外'}]};
  },input);
  assert.equal(next.scope.suggestions.length,2);
  assert.equal(next.scope.followUps.length,1);
  assert.equal(next.scope.closed.length,2);
  assert.equal(next.scope.resolved,2);
  assert.equal(reviewState(next).ready,true);
  const html = reviewChecklist(reviewState(next), {editable:true,manager:true});
  assert.match(html,/第 2 轮评审/);
  assert.match(html,/累计解决 2 项/);
  assert.match(html,/data-change-decision/);
  assert.doesNotMatch(html,/class="review-check"|data-write/);
  assert.doesNotMatch(reviewChecklist(reviewState(next),{editable:true}),/data-change-decision/);
  const changed = {sections:{...sections,scope:'长视频改用按日统计'},previous:{sections:input.sections,review:next},solutions};
  const newer = await reviewDraft((task,prompt,data) => {
    assert.deepEqual(data.boundary.suggestions,next.scope.suggestions);
    assert.deepEqual(data.boundary.followUps,next.scope.followUps);
    return {summary:'已覆盖',risks:'待核实',blockers:[],resolved:[],suggestions:[],followUps:data.boundary.followUps};
  },{...changed,overrides:[{id:'R2',answer:'长视频改用按日统计'}]});
  assert.deepEqual(newer.scope.followUps,next.scope.followUps);
  assert.equal(newer.scope.decisions[1].answer,'长视频改用按日统计');
  assert.equal(next.scope.decisions[1].answer,'按上传月重算历史');
  await assert.rejects(simulateReview({...changed,overrides:[{id:'R9',answer:'覆盖'}]},[]),{status:422});
});

test('legacy draft uses its existing issues and chosen answers, and an empty review starts a full check',async()=>{
  const sections = {title:'删除范围'};
  const issue = {recommendation:'确认范围',decision:''};
  const previous = {sections,review:{blockers:['删除范围不明确'],recommendations:[issue]}};
  const checked = await simulateReview({sections, previous, selection:[{index:0,...issue,custom:true,answer:'禁止删除已发布视频'}]},
    [],[{id:'R1',reason:'仅未发布可删除'}]);
  assert.equal(checked.scope.round,2);
  assert.equal(checked.scope.decisions[0].answer,'禁止删除已发布视频');
  const full = await simulateReview({sections,previous:{sections,review:{blockers:[]}}},[reviewIssue('','存在冲突')]);
  assert.equal(full.scope.round,1);
  assert.equal(full.blockers.length,1);
});

test('boundary review rejects unavailable models, incomplete results and inconsistent stored records',async()=>{
  const { boundaryStatus,BoundaryReviewError } = await import('../apps/server/src/reviewBoundary.js');
  const { reviewState,reviewChecklist } = await import('../apps/studio/src/solutionFields.js');
  const sections = {title:'删除范围'};
  for (const [failure,status] of [[Error('private upstream detail'),503],[new DOMException('timeout','TimeoutError'),504],
    [new SyntaxError('invalid response'),502],[new HttpError(429,'rate limit'),429],[new HttpError(402,'额度不足'),402]]) {
    await assert.rejects(reviewDraft(()=>{throw failure;},{sections}), error=>{
      assert.equal(error.status,status);
      if (status === 402 || status === 429) return error === failure;
      assert(error instanceof BoundaryReviewError);
      assert.match(error.message,/需求边界评审/);
      assert.doesNotMatch(error.message,/private upstream detail/);
      return true;
    });
  }
  await assert.rejects(reviewDraft(()=>({summary:'ok',risks:'ok',blockers:[]}),{sections}),{status:502});
  const verified = await simulateReview({sections},[reviewIssue('','权限缺口')]);
  assert.equal(boundaryStatus(verified),'verified');
  assert.equal(boundaryStatus({blockers:[]}), 'missing');
  for (const review of [{}, {...verified,blockers:[]},{...verified,scope:{...verified.scope,open:null}},
    {...verified,scope:{...verified.scope,decisions:[{id:'R2',answer:'unknown'}]}}]) {
    assert.equal(boundaryStatus(review),'invalid');
    assert.equal(reviewState(review).ready,false);
    const html = reviewChecklist(reviewState(review),{editable:true});
    assert.match(html,/管理员/);
    assert.doesNotMatch(html,/data-check-boundary|data-pick/);
    await assert.rejects(reviewDraft(assert.fail,{sections,previous:{review,sections}}),{status:409});
  }
});

test('incremental review admits grounded changes and new evidence, never an unsupported reopening', async () => {
  const sections = {title:'记录',scope:'记录审批人'};
  const needs = [{problem:'不改变审批历史'}];
  const first = await simulateReview({sections,needs}, [reviewIssue('','审批记录')]);
  const prior = await simulateReview({sections,previous:{sections,review:first}},[],[{id:'R1',reason:'已记录'}]);
  const input = {sections:{...sections,scope:'记录审批人，允许匿名提交'},previous:{sections,review:prior}};
  const repeated = await simulateReview(input,[reviewIssue('R1','补充审批记录',{basis:'change',quote:'记录审批人'})]);
  assert.equal(repeated.scope.open.length,0);
  assert.equal(repeated.scope.closed.length,1);
  const reopened = await simulateReview(input,[
    reviewIssue('R1','审批人身份不明',{basis:'change',quote:'允许匿名提交'}),
    reviewIssue('','扩大到其他团队'),
    reviewIssue('','上传后允许匿名变更',{basis:'critical',quote:'允许匿名提交'}),
  ]);
  assert.equal(reopened.scope.added,1);
  assert.equal(reopened.scope.reopened,1);
  assert.deepEqual(reopened.scope.open.map(item=>item.id),['R1','R2']);
  assert.deepEqual(reopened.scope.closed,[]);
  const missedRisk = await simulateReview(input,[
    reviewIssue('R1','此前未识别的重大风险',{basis:'critical',quote:'记录审批人'}),
  ]);
  assert.equal(missedRisk.scope.reopened,1);
  assert.equal(missedRisk.scope.open[0].critical,true);
  const evidenceIssue = reviewIssue('','变更',{basis:'evidence',quote:'需补录授权'});
  const withEvidence = {...input,evidence:[{current:'需补录授权'}]};
  assert.equal((await simulateReview(withEvidence,[evidenceIssue])).blockers.length,0);
  assert.equal((await simulateReview({...withEvidence,scopeChanged:true},[evidenceIssue])).blockers.length,1);
  const unrelated = {...input,needs,scopeChanged:true,solutions:[{changes:['改按钮颜色']}]};
  const oldQuote = {...evidenceIssue,id:'R1',quote:'不改变审批历史'};
  assert.equal((await simulateReview(unrelated,[oldQuote])).scope.reopened,0);
  assert.equal((await simulateReview(unrelated,[{...oldQuote,quote:'改按钮颜色'}])).scope.reopened,1);
  const fieldName = {...evidenceIssue,quote:'current'};
  assert.equal((await simulateReview({...withEvidence,scopeChanged:true},[fieldName])).blockers.length,0);
  await assert.rejects(simulateReview(input,[reviewIssue('R1','凭空重开',{basis:'critical',quote:'未出现的证据'})]),{status:502});
  await assert.rejects(simulateReview(input,[reviewIssue('R42','无效编号')]),{status:502});
});

test('persistent disputes require an explicit owner ruling and major risks cannot age out', async () => {
  const { reviewChecklist, reviewState } = await import('../apps/studio/src/solutionFields.js');
  const sections = {title:'不可逆删除'};
  const issues = id => [
    reviewIssue(id?'R1':'','是否批量删除'),
    reviewIssue(id?'R2':'','误删不可恢复',{basis:'critical',quote:'不可逆删除',options:['双人确认','限制删除权限']}),
  ];
  let review = await simulateReview({sections},issues(false));
  for (const round of [2,3]) {
    review = await simulateReview({sections,previous:{review,sections}},issues(true));
    assert.equal(review.scope.open[0].rounds,round);
    assert.equal(review.scope.open[0].escalated,round===3);
  }
  assert.match(review.recommendations[0].decision,/裁决/);
  assert.match(review.recommendations[1].decision,/双人确认，或限制删除权限/);
  const html = reviewChecklist(reviewState(review),{editable:true});
  assert.match(html,/等待负责人裁决/);
  assert.doesNotMatch(html,/data-write|data-pick/);
  const selection = review.recommendations.map((r,index)=>({...r,index,answer:index?'双人确认':'批量删除另立需求'}));
  const repeated = issues(true);
  Object.assign(repeated[0],{basis:'change',quote:'不可逆删除'});
  const result = await simulateReview({sections,previous:{review,sections},selection},repeated);
  assert.deepEqual(result.blockers,['误删不可恢复']);
  assert.equal(result.scope.closed[0].id,'R1');
  assert.equal(reviewState(result).ready,false);
});

test('revision previews retry a brief upstream rejection once and keep model failures private', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(format(...args)));
  const env = { ROLEUNION_LLM_FAST_API_KEY:'private-fast', ROLEUNION_QWEN_WORKSPACE_ID:'test', ROLEUNION_LLM_DEEP_API_KEY:'private-deep' };
  const fields = z.object({ title:z.string(), scope:z.string().max(3000) });
  const blockers = ['权限范围','重复提交','导出条件','导出失败'];
  const input = { blockers, sections:{title:'订单',scope:'private-draft' + '导出历史订单。'.repeat(400)}, solutions:[], needs:[], evidence:[] };
  const preview = { sections:{title:'订单导出',scope:'仅导出获授权的订单。'.repeat(280)},
    recommendations:blockers.map(issue => ({ recommendation:'明确' + issue, options:[] })) };
  const busy = (status, wait = '0') => Response.json({ error:{message:'private-upstream'} },
    { status, headers:{'Retry-After':wait} });
  const reply = (content, finish_reason = 'stop') => Response.json({ choices:[{ finish_reason, message:{content} }] });
  async function check(responses, status) {
    const requests = [];
    const model = createModel({ env, fetchImpl:async (url, request) => {
      const response = responses[requests.length];
      requests.push([url.hostname, JSON.parse(request.body).model]);
      if (response instanceof Error) throw response;
      return response;
    } });
    const result = suggestRevision(model, input, fields);
    if (status) await assert.rejects(result, error => {
      assert(error instanceof HttpError);
      assert.equal(error.status, status);
      assert.doesNotMatch(error.message + JSON.stringify(error), /private-|订单导出/);
      return true;
    });
    else assert.deepEqual(await result, { sections:preview.sections,
      recommendations:blockers.map(issue => ({ recommendation:'明确' + issue, decision:'' })) });
    assert.deepEqual(requests, responses.map(() => ['test.cn-beijing.maas.aliyuncs.com', 'qwen4-max']));
  }
  for (const status of [429, 503]) {
    await check([busy(status), reply(JSON.stringify(preview))]);
    await check([busy(status), busy(status)], status);
  }
  await check([busy(429, '120')], 429);
  await check([busy(504)], 504);
  await check([new DOMException('private-timeout', 'TimeoutError')], 504);
  await check([reply('{"sections":"private-output', 'length')], 502);
  await check([reply(JSON.stringify({ ...preview, recommendations:preview.recommendations.slice(1) }))], 502);
  await check([reply(JSON.stringify({ ...preview, sections:{title:'订单导出',scope:'长'.repeat(3001)} }))], 502);
  assert.doesNotMatch(warnings.join('\n'), /private-|订单导出/);
});

test('Studio extracts visible HTML labels and cells without changing Markdown', () => {
  const file = (name, text) => ({ name, base64: Buffer.from(text).toString('base64') });
  const html = '<head><title>标题</title></head><body><h2>订单 &amp; 退款</h2>'
    + '<p hidden>隐藏</p><template>模板</template><button>保存</button>'
    + '<a href="https://example.org/">入口</a><table><tr><td>金额</td><td>15</td></tr></table></body>';
  assert.deepEqual(readDocuments([file('page.HTM', html), file('notes.md', '# A &amp; B')]), [
    { name: 'page.HTM', text: '订单 & 退款\n保存\n入口\n金额\n15' },
    { name: 'notes.md', text: '# A &amp; B' },
  ]);
  assert.throws(() => readDocuments([file('empty.html', '<style>p{}</style><p hidden>隐藏</p>')]),
    error => error instanceof HttpError && error.status === 422);
});

test('requirement numbers follow Shanghai calendar months and never wrap after 999', () => {
  assert.equal(numberMonth(new Date('2026-12-31T15:59:59Z')), '2612');
  assert.equal(numberMonth(new Date('2026-12-31T16:00:00Z')), '2701');
  assert.equal(requirementCode('2701', 1), 'R-2701-001');
  assert.equal(requirementCode('2612', 1000), 'R-2612-1000');
  for (const serial of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => requirementCode('2612', serial), RangeError);
  }
  assert.throws(() => requirementCode('2613', 1), RangeError);
});

test('engineering tasks carry stable source keys and never convert an unconfirmed defect to implementation', () => {
  const approved = [{ id: 'approved', version: 'v1', acceptance: '列表不可见', title: '下架', owner: 'private' }];
  const issue = { kind: 'bug', problem: '导出失败', context: '点击导出', outcome: '完成下载',
    acceptanceCriteria: [{ scenario: '导出', expectedResult: '文件可打开', quotes: ['private'] }] };
  const report = { id: 'report', ...issue, flow: feedbackFlow(issue), submitter: 'private' };
  const reports = [report, { ...report, id: 'closed', flow: feedbackFlow({ ...issue, status: 'dismissed' }) },
    { ...report, id: 'investigating', flow: feedbackFlow(issue, { id: 'repair' }) },
    { ...report, id: 'unrelated', flow: feedbackFlow({ kind: 'request' }) }];
  const queue = engineeringTasks('a', approved, reports);
  const numbered = engineeringTasks('a', [{ ...approved[0], requirement_number: 'R-2612-001' }], reports);
  assert.deepEqual(numbered.tasks[0], { ...queue.tasks[0], requirement_number: 'R-2612-001' });
  assert.equal(numbered.tasks[1].requirement_number, undefined);
  assert.deepEqual(queue.tasks.map(t => [t.kind, t.dedup_key]), [
    ['implement', 'a/prd/approved/v1'], ['reproduce', 'a/feedback/report'],
  ]);
  assert.equal(queue.tasks[1].acceptance, '导出 → 文件可打开');
  assert(!JSON.stringify(queue).includes('private'));
  assert.deepEqual(engineeringTasks('a', approved, [{ id: 'report', triage: issue, flow: report.flow }]), queue);
  assert.notEqual(engineeringTasks('b', approved, reports).tasks[0].dedup_key, queue.tasks[0].dedup_key);
});

test('project tools and role settings agree on read, create, delivery and owner access', () => {
  const tools = {};
  registerProjectTools((name, _, shape, permission) => {
    tools[name] = { permission, schema: z.object(shape) };
  }, { projectId: z.string() });
  assert.equal(tools.create_project.permission, 'project.create');
  for (const [role, create, deliver, manage] of [
    ['owner', true, true, true], ['admin', true, true, false], ['editor', true, true, false],
    ['operator', false, true, false], ['viewer', false, false, false],
  ]) {
    const permissions = rolePermissions(role);
    for (const name of ['list_projects', 'read_project', 'read_approved_prd', 'list_engineering_tasks']) {
      assert(permissions.includes(tools[name].permission));
    }
    assert.equal(permissions.includes(tools.create_project.permission), create);
    assert.equal(permissions.includes('workspace.manage'), manage);
    assert.equal(permissions.includes('project.deliver'), deliver);
  }
  assert.deepEqual(rolePermissions('viewer', { viewer: rolePermissions('owner') }), ['project.read', 'member.read']);
  const p = projectFields.parse({ name: ' Feedback ', goal: 'Understand users' });
  assert(!tools.create_project.schema.safeParse(p).success);
  assert(!projectFields.safeParse({ ...p, name: 'A'.repeat(49) }).success);
  assert(deletionMatches(p, 'Feedback'));
  assert(!deletionMatches(p, 'feedback'));
  assert(!activeProject({ ...p, ...deletionRecord() }));
});

test('cycles, unresolved review questions and per-release requests follow product policy', () => {
  const at = '2024-02-28T00:00:00.000Z';
  assert.equal(nextReview(at, reviewDays.parse(1)), '2024-02-29T00:00:00.000Z');
  assert(!reviewDays.safeParse(0).success);
  const prd = {};
  const issue = addQuestion(prd, { revision: 1, question: 'Where?', section: 'general', kind: 'blocking' }, 'operator', at);
  assert(prd.questions.some(unresolved));
  issue.answer = { text: 'Here' };
  assert(!unresolved(issue));
  issue.suggestion = { changes: true };
  assert(unresolved(issue));
  issue.decision = 'apply';
  assert(!unresolved(issue));
  assert(!releaseUrl.safeParse('http://example.com').success);
  const url = 'https://example.com/release';
  const release = registerRelease(prd, ['a', 'a', 'b'], url, 'editor', at);
  assert.equal(release.requests.length, 2);
  assert.equal(registerRelease(prd, ['a'], url, 'editor', at), null);
  assert.notEqual(registerRelease(prd, ['a'], url + '/2', 'editor', at).requests[0].id, release.requests[0].id);
});

test('request size and interview quota errors preserve the shared HTTP error type', async () => {
  await assert.rejects(readBytes([Buffer.from('a'), Buffer.from('b')], 1), e => e instanceof HttpError && e.status === 413);
  const quota = new HttpError(402, 'quota');
  await assert.rejects(interview(async () => ({ lookup: 'export' }), '', z.object({}), [], {}, async () => { throw quota; }), e => e === quota);
});

test('overlapping analyses keep repository measurements isolated', async () => {
  const metrics = [{}, {}];
  await Promise.all(metrics.map((item, i) => measureAnalysis(item, () =>
    measureRepository('repo-' + i, async () => ({ sha: String(i) })))));
  assert.deepEqual(metrics.map(m => m.repositories.map(r => r.sha)), [['0'], ['1']]);
});

test('decision forms preserve each opportunity revision and the exact changes selected across shared solutions', async () => {
  const { canPrepare, draftInput, scopeFields, decisionBrief } = await import('../apps/studio/src/solutionFields.js');
  const solution = { id:'shared', title:'<Guide>', changes:['Help','Tour'], benefit:'Faster', costRisk:'A & B' };
  const items = ['first','second'].map(id => ({
    id, title:id, revision:'rev-' + id, canInvest:true, pending:[id], stage:'评估', solutions:[solution],
  }));
  assert(items.every(canPrepare));
  for (const change of [{stage:'暂缓'}, {stage:'归档'}, {canInvest:false}, {pending:[]}]) {
    assert(!canPrepare({...items[0], ...change}));
  }
  const adjust = items.map((item,i) => ({ ...item, selected:['shared:' + i], reason:'<strange>' }));
  const fields = scopeFields(items,{adjust});
  assert.match(fields, /name="change-first" value="shared:0" checked/);
  assert.doesNotMatch(fields, /name="change-first" value="shared:1" checked/);
  assert.match(fields, /name="change-second" value="shared:1" checked/);
  assert.doesNotMatch(fields, /<Guide>/);
  const form = new FormData();
  assert.throws(() => draftInput(form));
  for (const {id,revision} of items) form.append('scope', id + '/' + revision);
  assert.deepEqual(draftInput(form).opportunities, items.map(({id,revision})=>({opportunityId:id,revision})));
  for (const {id} of items) form.append('adjust', id);
  form.append('change-first','shared:1');
  assert.throws(() => draftInput(form),/至少选择/);
  form.append('change-second','shared:0');
  assert.deepEqual(draftInput(form).opportunities, [
    {opportunityId:'first',revision:'rev-first',selected:['shared:1']},
    {opportunityId:'second',revision:'rev-second',selected:['shared:0']},
  ]);
  const edit = '置顶只影响排序，客户侧不显示 <置顶> 标识。';
  form.set('edit-first/shared:1','   ');
  assert.throws(() => draftInput(form),/写明改动内容/);
  form.set('edit-first/shared:1',' ' + edit + ' ');
  form.set('edit-second/shared:1','这一项已取消勾选');
  const [first, second] = draftInput(form).opportunities;
  assert.deepEqual(first.edits,{'shared:1':edit});
  assert.equal(second.edits,undefined);
  const updated = scopeFields(items,{adjust:[{id:'first', ...first}]});
  assert.match(updated,/class="scope-plan" open/);
  assert.match(updated,/已选 1\/2/);
  assert.match(updated,/data-finish-change>完成改写/);
  assert.match(updated,/data-restore-change [^>]+ hidden>恢复原文/);
  assert.match(updated,/name="edit-first\/shared:1">置顶只影响排序，客户侧不显示 &lt;置顶&gt; 标识。<\/textarea>/);
  assert.doesNotMatch(updated,/<置顶>/);
  assert.deepEqual(solution.changes,['Help','Tour']);
  const brief = decisionBrief(adjust,{summary:'<Review>', risks:'<Risk>', blockers:['<Unknown>']}, {history:true});
  assert.match(brief,/A &amp; B/);
  assert.match(brief,/&lt;Unknown&gt;/);
  assert.doesNotMatch(brief,/<(?:strange|Guide|Review|Risk|Unknown)>/);
});

test('the PRD reading view uses formatted plain text and exposes only the manual edit entry', async () => {
  const {prdReading} = await import('../apps/studio/src/solutionFields.js');
  const html = prdReading({title:'<Title>', acceptance:'1. 核实范围'}, {title:'标题', acceptance:'验收标准'});
  assert.match(html,/data-edit-prd>手动修订/);
  assert.match(html,/&lt;Title&gt;[\s\S]*<ol>[\s\S]*核实范围/);
  assert.doesNotMatch(html,/<Title>|<input|<textarea|contenteditable/);
  assert.doesNotMatch(prdReading({ title:'只读' }, { title:'标题' }, false),/手动修订|<button/);
});

test('one review checklist counts the same unresolved issues as adoption, excluding optional suggestions', async () => {
  const {reviewState,reviewChecklist} = await import('../apps/studio/src/solutionFields.js');
  const {unresolved} = await import('../apps/server/src/productRules.js');
  const review = { blockers: ['状态互斥：<规则>', '失效时间', '统计口径', '清理限制'] };
  const initial = reviewState(review);
  assert.equal(initial.label, '待处理 · 4 项');
  assert.equal(initial.ready, false);
  assert.match(initial.reason, /4 项未解决/);
  const html = reviewChecklist(initial, {editable:true});
  assert.match(html, /采纳前需解决 · 4 项/);
  assert.match(html, /&lt;规则&gt;/);
  assert.doesNotMatch(html, /手动修订|data-review-jump="revise"/);
  assert.match(html, /data-suggest>生成修订建议/);
  assert.doesNotMatch(html, /data-write|data-choice/);
  assert.doesNotMatch(reviewChecklist(initial), /button|<规则>/);
  const optional = {id:'optional',kind:'suggestion',text:'补充备注'};
  const answer = {text:'已说明'};
  const amend = {...optional,id:'proposed',text:'修订规则',answer,suggestion:{changes:true}};
  const team = {id:'team',kind:'blocking',text:'<谁能修改>'};
  const questions = [optional,team,amend,{...amend,decision:{action:'clarify'}},{...team,answer}];
  const state = reviewState(review,questions);
  assert.deepEqual(state.blocking, questions.filter(unresolved));
  assert.deepEqual(state.suggestions,[optional]);
  assert.equal(state.total,6);
  const mixed = reviewChecklist(state, {editable:true});
  assert.match(mixed,/答复问题/);
  assert.match(mixed,/确认修订/);
  assert.match(mixed,/修订规则/);
  assert.match(mixed,/&lt;谁能修改&gt;/);
  assert.doesNotMatch(mixed,/data-review-jump="revise"|补充备注|data-write|data-suggest/);
  const unchecked = reviewState({blockers:[]},[optional]);
  assert.equal(unchecked.ready,false);
  assert.match(reviewChecklist(unchecked,{editable:true}),/data-check-boundary/);
  assert.doesNotMatch(reviewChecklist(unchecked),/data-check-boundary/);
  const verified = await simulateReview({sections:{title:'已核实'}},[]);
  assert.equal(reviewState(verified,[optional]).ready,true);
  assert.equal(reviewState({blockers:[]},[],true).ready,false);
  assert.equal(reviewState(undefined).label,'待更新');
});

test('Agent recommendations pair with their own blocker and the decision explanation is contextual', async () => {
  const {reviewState, reviewChecklist, readingText} = await import('../apps/studio/src/solutionFields.js');
  const {decisionPanel, opportunityStage} = await import('../apps/studio/src/prdActions.js');
  const review = reviewState({blockers:['可见性','留存'], recommendations:[
    {recommendation:'先撤回再检查 <链接>',decision:''},
    {recommendation:'保留快照',decision:'确认期限 & 成本'},
  ]});
  const page = reviewChecklist(review, {editable:true});
  assert.match(page,/可见性[\s\S]*先撤回再检查 &lt;链接&gt;[\s\S]*留存[\s\S]*保留快照/);
  assert.equal(page.match(/需你决定/g).length,1);
  assert.equal(page.match(/data-single/g).length,2);
  assert.equal(page.match(/value="agent"/g).length,2);
  assert.doesNotMatch(page,/ checked/);
  assert.equal(page.match(/其他处理方式/g).length,2);
  assert.match(page,/确认期限 &amp; 成本/);
  assert.doesNotMatch(page,/data-suggest|预览修订稿/);
  assert.equal(page.match(/data-write/g).length,1);
  assert.match(page,/<\/ol><div class="agent-offer">.*已完成 0\/2 项.*data-write disabled>开始复评/);
  assert.match(page,/填写处理方式/);
  assert.doesNotMatch(page,/采纳全部建议|采纳建议|撤销采纳|写入修订稿并复评|data-pick|data-unpick|data-apply-advice/);
  assert.doesNotMatch(reviewChecklist(review),/data-suggest|data-pick|data-apply-advice|data-write/);
  assert.doesNotMatch(reviewChecklist({...review,blocking:[{text:'先确认需求'}]}, {editable:true}),
    /data-suggest|data-pick|data-apply-advice|data-write/);
  const panel = decisionPanel(review,'hint');
  assert.doesNotMatch(panel,/仓库默认分支/);
  assert.match(decisionPanel(review,'hint',true),/正式 PRD 提交到仓库默认分支。合并代码与发布仍需单独授权/);
  assert.doesNotMatch(panel,/textarea|查看待处理项/);
  assert.match(panel,/暂缓观察.*不采纳并归档/);
  const paused = { stage:'暂缓', history:[{type:'决策',verdict:'deferred'}] };
  assert.match(opportunityStage(paused).note,/独立反馈人.*自动复评.*不会自动采纳/);
  assert.match(opportunityStage({...paused,revisitDue:true,canInvest:false}).note,/统一主目标/);
  assert.match(opportunityStage({stage:'归档'}).note,/停止自动跟进.*独立评估/);
  const text = readingText('客户侧验收：\n1. 场景：已撤回。\n  预期结果：链接失效。\n2. 统计保留 <script>。');
  assert.match(text,/<h5>客户侧验收：<\/h5>/);
  assert.equal(text.match(/<li>/g).length,2);
  assert.match(text,/链接失效。[^]*&lt;script&gt;/);
});

test('each trade-off has two independent unselected options and a custom answer, never a default', async () => {
  const {reviewState, reviewChecklist} = await import('../apps/studio/src/solutionFields.js');
  const review = reviewState({blockers:['时间','说明','成本'], recommendations:[
    {recommendation:'分阶段',decision:'请负责人选择：同时发布（较快），或分阶段（先验证）。'},
    {recommendation:'补充说明',decision:''},
    {recommendation:'评估',decision:'请负责人选择：缩小范围 <确认>，或延长周期 & 增加投入。'},
  ]});
  const page = reviewChecklist(review, {editable:true});
  const radios = [...page.matchAll(/type="radio" name="([^"]+)" value="([^"]*)"/g)];
  assert.deepEqual(radios.map(r=>r[2]), ['同时发布（较快）','分阶段（先验证）','','agent','','缩小范围 &lt;确认&gt;','延长周期 &amp; 增加投入','']);
  assert.equal(new Set(radios.map(r => r[1])).size, 3);
  assert.equal(page.match(/其他处理方式/g).length, 3);
  assert.equal(page.match(/maxlength="1500"[^>]* hidden/g).length, 3);
  assert.doesNotMatch(page,/ checked/);
  assert.match(page,/value="agent"><span>采用 Agent 建议/);
  assert.doesNotMatch(page, /手动修订|<确认>/);
  assert.doesNotMatch(reviewChecklist(review), /<input|<textarea|data-pick|<确认>/);
});

test('review unlocks only after explicit choices and nonblank custom instructions, and reacts to edits', async () => {
  const {trackDecisionEdit} = await import('../apps/studio/src/prdActions.js');
  const button = {}, status = {};
  const list = {
    querySelector: key => key === '[data-write]' ? button : status,
    querySelectorAll: () => rows,
  };
  const rows = ['采用建议', '决定'].map((text, index) => {
    const field = {value:'', focus() {}};
    const radio = {type:'radio', value:index ? '分阶段' : 'agent', checked:false};
    const choice = {
      dataset:{choice:index ? '请负责人选择：同时发布，或分阶段。' : ''},
      hasAttribute: () => !index, closest: () => list,
      querySelector: key => key === 'textarea' ? field : key === 'input:checked' ? radio.checked && radio : {},
    };
    for (const control of [radio, field]) {
      control.matches = () => control === radio;
      control.toggleAttribute = () => {};
      control.closest = key => key === '.decision-card' ? {} : key === '[data-choice]' ? choice : null;
    }
    return {radio, field, querySelector: key => key === '[data-choice]' ? choice : {textContent:text}};
  });
  const [{radio, field}, second] = rows;
  radio.checked = true;
  trackDecisionEdit(radio);
  assert.ok(button.disabled);
  assert.match(status.textContent, /已完成 1\/2 项/);
  second.radio.checked = true;
  trackDecisionEdit(second.radio);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '开始复评');
  radio.value = '';
  trackDecisionEdit(radio);
  assert.ok(!field.hidden && button.disabled);
  field.value = '  ';
  trackDecisionEdit(field);
  assert.ok(button.disabled);
  field.value = '仅影响排序';
  trackDecisionEdit(field);
  assert.equal(button.disabled, false);
  field.value = '';
  trackDecisionEdit(field);
  assert.ok(button.disabled);
  radio.value = 'agent';
  trackDecisionEdit(radio);
  assert.ok(field.hidden && !button.disabled);
});

test('acceptance reports its current step and releases the decision card after a timeout', async () => {
  const { withPrdAcceptance } = await import('../apps/studio/src/prdActions.js');
  const card = {
    matches: () => card.busy, querySelector: () => null,
    querySelectorAll: selectors => selectors.includes('button:enabled') ? [button, defer] : [],
    setAttribute: () => { card.busy = true; }, removeAttribute: () => { card.busy = false; },
  };
  const defer = { disabled:false };
  const button = { closest: () => card, textContent:'采纳并投入', hasAttribute: name => name === 'data-check-repository',
    setAttribute: name => { button[name] = true; }, removeAttribute: name => { delete button[name]; } };
  await assert.rejects(withPrdAcceptance(button, async progress => {
    assert.match(button.textContent, /正在核对仓库与需求变化/);
    assert.ok(button.disabled && defer.disabled && button['aria-busy']);
    await assert.rejects(withPrdAcceptance(button, assert.fail), /请等待/);
    progress('正在复核并保存采纳决定…');
    assert.match(button.textContent, /正在复核/);
    throw Error('timeout');
  }), /timeout/);
  assert.equal(button.textContent, '采纳并投入');
  assert.ok(!card.busy && !button.disabled && !defer.disabled && !button['aria-busy']);
  assert.equal(await withPrdAcceptance(button, () => 'accepted'), 'accepted');
});

test('re-review holds edits and actions on the current card only, including when the request fails', async () => {
  const { withPrdReview } = await import('../apps/studio/src/prdActions.js');
  const field = { readOnly:false, value:'unsaved changes' };
  const accept = { disabled:false };
  const card = {
    matches: () => card.busy,
    querySelector: () => null,
    querySelectorAll: selectors => selectors.includes('textarea:read-write') ? [field] : [accept],
    setAttribute: () => { card.busy = true; },
    removeAttribute: () => { card.busy = false; },
  };
  const save = { textContent:'保存新版本并重新评审', closest:() => card };
  const editor = { querySelector: () => field };
  for (const adjusting of [true, false]) {
    const form = { closest: () => editor, querySelector: () => adjusting };
    await assert.rejects(withPrdReview({...save,form}, assert.fail),/未保存的改动/);
    assert.ok(!card.busy && !accept.disabled && !field.readOnly);
  }
  for (const success of [false, true]) {
    const call = withPrdReview(save, async () => {
      assert.equal(field.readOnly,true);
      assert.equal(accept.disabled,true);
      assert.equal(save.textContent,'正在重新评审…');
      await assert.rejects(withPrdReview(save, assert.fail), /请等待/);
      if (!success) throw Error('review failed');
      return 2;
    });
    if (success) assert.equal(await call,2);
    else await assert.rejects(call,/review failed/);
    assert.equal(field.value,'unsaved changes');
    assert.equal(field.readOnly,false);
    assert.equal(accept.disabled,false);
    assert.equal(card.busy,false);
    assert.equal(save.textContent,'保存新版本并重新评审');
  }
});
