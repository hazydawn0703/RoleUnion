import { decisionTrace, searchTrace, assessReminders, resolveReminder } from '../apps/server/src/trace.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { priorityScore, assessmentSchema, implementationStatus, removeUnreviewedDrafts } from '../apps/server/src/requirements.js';
import { createGitHub, usableSource } from '../apps/server/src/github.js';
import { createProjects } from '../apps/server/src/projects.js';
import { activeLink, current, goalSnapshot, manualLink, recordEvidence, recordReview, registerFollowup,
  answerFollowup, pendingFollowups, reviewData, saveGoal } from '../apps/server/src/goals.js';
import { matchNeed, gather, opportunityBoard } from '../apps/server/src/opportunities.js';
import { validateChange } from '../apps/server/src/spec-validation.mjs';
import { FileStorage } from '../packages/storage/src/fileStorage.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function decisionProject() {
  const planId = randomUUID();
  const conversationId = randomUUID();
  const need = { id: randomUUID(), conversationId, quotes: ['Cannot configure the store'],
    links: [], decisions: [{ id: randomUUID(), planId, verdict: 'accepted' }] };
  const project = { revision: 0, goals: [], planId, peers: {}, drafts: [], needs: [need], followups: [],
    conversations: [{ id: conversationId, userId: 'author' }] };
  const input = { title: 'Self-service', days: 30, deadline: '2099-01-01', standards: [
    { type: 'observation', name: 'Setup', expected: 'Without assistance' },
    { type: 'metric', name: 'Completion', unit: '%', target: 75, operator: '>=' },
  ] };
  const goal = saveGoal(project, input, 'owner');
  return { project, need, input, goal };
}

test('goal matches require a local standard and verbatim evidence, manual removal stays in effect', async () => {
  const { project, need, goal } = decisionProject();
  const valid = { goalId: goal.id, standardId: current(goal).standards[0].id, quote: need.quotes[0], reason: 'Setup' };
  for (const item of [{ quote: 'Made up text' }, { goalId: randomUUID() }, { standardId: randomUUID() }, {}]) {
    await matchNeed(project, need, async () => ({ matches: [{ ...valid, ...item }], peers: [], reason: 'Setup' }));
    assert.equal(activeLink(project, need).primary, Object.keys(item).length ? null : goal.id);
  }
  manualLink(project, { mode: 'pool', needId: need.id, reason: 'Pause' }, 'owner');
  await matchNeed(project, need, () => assert.fail('manual hold'));
  assert.equal(activeLink(project, need).mode, 'pool');
});

test('a shared decision has exactly one primary, and closing the secondary does not remove the primary', () => {
  const { project, need, goal, input } = decisionProject();
  const other = saveGoal(project, { ...input, title: 'Support costs' }, 'owner');
  manualLink(project, { mode: 'assign', needId: need.id, primary: goal.id, related: [other.id], reason: 'Setup' }, 'owner');
  const links = [{ link: activeLink(project, need) }, { link: { primary: other.id, related: [] } }];
  assert.throws(() => goalSnapshot(project, links), { status: 409 });
  const snapshot = goalSnapshot(project, links, other.id);
  assert.deepEqual(snapshot.map(g => g.primary), [true, false]);
  assert.equal(snapshot[0].goalId, other.id);
  recordReview(project, other, { decision: '终止目标', reason: 'New strategy', next: 'Review' }, 'owner');
  assert.deepEqual(activeLink(project, need).related, []);
  assert.equal(activeLink(project, need).primary, goal.id);
  assert.equal(snapshot[0].title, 'Support costs');
});

test('interim review preserves the deadline, evidence remains with its version and later answers reopen review', () => {
  const { project, goal, input } = decisionProject();
  const version = current(goal);
  recordEvidence(goal, { standardId: version.standards[0].id, observation: 'Needed help', met: false, source: 'Interview' }, 'editor');
  recordEvidence(goal, { standardId: version.standards[1].id, start: '2026-01-01', end: '2026-02-01', value: 75, source: 'Report' }, 'editor');
  assert.deepEqual(reviewData(project, goal).evidence.map(e => e.met), [false, true]);
  recordReview(project, goal, { decision: '继续投入', reason: 'Mixed', next: 'Verify' }, 'owner');
  assert.deepEqual(reviewData(project, goal).events, []);
  assert.deepEqual(reviewData(project, goal, '2099-01-01').events, ['观察期结束']);
  project.followups.push({ id: randomUUID(), versions: [version.id], answer: { result: '仍未解决' } });
  assert(reviewData(project, goal).events.includes('用户仍有困难'));
  saveGoal(project, { ...input, goalId: goal.id }, 'owner');
  assert.equal(reviewData(project, goal).evidence.length, 0);
  assert.equal(reviewData(project, goal).responses.length, 0);
  assert.equal(goal.evidence.length, 2);
  assert.equal(goal.reviews[0].versionId, version.id);
});

test('rollback and a new release close the prior survey without exposing other users or rewriting history', () => {
  const { project, need } = decisionProject();
  const publish = release => {
    const followupId = registerFollowup(project, need, release);
    need.implementation = { status: '已上线', release, followupId };
    return followupId;
  };
  const initial = publish('https://example.org/v1');
  assert.equal(initial, publish('https://example.org/v1'));
  assert.deepEqual(pendingFollowups(project, 'other'), []);
  need.implementation = { status: '待开发', followupId: null };
  assert.deepEqual(pendingFollowups(project, 'author'), []);
  const second = publish('https://example.org/v2');
  assert.deepEqual(pendingFollowups(project, 'author').map(f => f.id), [second]);
  assert.equal(project.followups.length, 2);
});

test('engineering change validation rejects repeated specification paths', () => {
  const scenario = { scenario: '维护者检查变更', expectedResult: '路径各出现一次' };
  const change = {
    specs: ['RoleUnion/specs/execution.md', 'RoleUnion/specs/verification.md'],
    tasks: [{ description: '运行回归测试', done: true }],
    design: '逐份核对规格',
    approvedAcceptance: '每份规格只核对一次',
    approvedAcceptanceEvidence: '规格校验测试',
    scenarios: [scenario],
    acceptance: [{ ...scenario, evidence: '规格校验测试' }],
  };
  assert.doesNotThrow(() => validateChange(change));
  assert.throws(() => validateChange({ ...change, specs: [change.specs[0], change.specs[0]] }),
    { message: '规格路径重复：' + change.specs[0] });
});

test('priority is deterministic, bounded and rejects ungrounded or invalid dimensions', () => {
  assert.equal(priorityScore(undefined), null);
  const value = (impact, frequency) => ({ impact: { level: impact, description: '范围', quote: '整个组织' }, frequency: { level: frequency, description: '频率', quote: '每天多次' } });
  assert.equal(priorityScore(value('individual', 'rare')), 4);
  assert.equal(priorityScore(value('ecosystem', 'continuous')), 100);
  assert.equal(priorityScore(value('teams', 'weekly')), 36);
  assert.throws(() => assessmentSchema.parse(value('unknown', 'daily')));
  assert.throws(() => assessmentSchema.parse({ ...value('team', 'daily'), frequency: {} }));
});

test('cleanup removes affected unreviewed versions and preserves reviewed and unrelated history', () => {
  const version = (id, candidate) => ({ id, context: { candidateIds: [candidate] } });
  const project = { drafts: [
    { id: 'mixed', versions: [version('reviewed', 'a'), version('unreviewed', 'a')], decisions: [{ versionId: 'reviewed' }] },
    { id: 'remove', versions: [version('pending', 'b')], decisions: [] },
    { id: 'keep', versions: [version('other', 'c')], decisions: [] },
  ] };
  removeUnreviewedDrafts(project, ['a', 'b']);
  assert.deepEqual(project.drafts.map(d => d.id), ['mixed', 'keep']);
  assert.deepEqual(project.drafts[0].versions.map(v => v.id), ['reviewed']);
});

test('implementation requires current reviewed scope and a release stays distinct from acceptance', () => {
  const need = { assessment: { impact: { level: 'team', description: 'Team', quote: 'Team' }, frequency: { level: 'daily', description: 'Daily', quote: 'Daily' } }, decisions: [{ id: 'fit', planId: 'plan', verdict: 'accepted' }],
    analysis: { sha: 'code', decisionId: 'fit', parts: [{ id: 'part', kind: 'change' }] } };
  const project = { sha: 'code', planId: 'plan', grouping: { part: 'candidate' }, drafts: [{
    versions: [{ id: 'v', context: { sha: 'code', planId: 'plan', parts: [{ id: 'part', candidateId: 'candidate' }] } }],
    decisions: [{ versionId: 'v', verdict: 'accepted', at: '2026-11-29' }],
  }] };
  assert.equal(implementationStatus(project, need), '待开发');
  project.grouping.part = 'merged';
  assert.equal(implementationStatus(project, need), '待评审');
  need.implementation = { status: '已上线' };
  assert.equal(implementationStatus(project, need), '已上线');
});

test('generated product documents cannot become code-analysis evidence', () => {
  const file = path => ({ path, type: 'blob', mode: '100644', size: 100 });
  assert.equal(usableSource(file('RoleUnion/projects/project/prds/draft/versions/v1.md')), false);
  assert.equal(usableSource(file('RoleUnion/projects/project/plans/plan/plan.md')), false);
  assert.equal(usableSource(file('src/app.js')), true);
  assert.equal(usableSource(file('docs/architecture.md')), true);
});

test('without goals, only an invested scope reaches draft, approval, release and per-source verification', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-investment-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const storage = new FileStorage(directory);
  const owner = { id:'owner' }, projectId = randomUUID();
  const projects = createProjects({ storage, analysis:{draft:async data=>{
    assert.deepEqual(data.goals,[]);
    assert.deepEqual(data.opportunities[0].decision.solutions[0].changes,['Confirm removal']);
    return {title:'Manage uploads',problem:'Mistakes',userScenarios:'Remove',currentBehavior:'No removal',
      desiredBehavior:'Confirm',scope:'One item',openQuestions:''};
  }}});
  const act = (action,input) => projects.action(owner,projectId,action,input,randomUUID());
  const get = () => projects.get(owner,projectId);
  const read = () => storage.getProject('discovery',projectId);
  await projects.create(owner,{workspaceId:'owner',name:'Content',goal:'Manage uploaded files'},projectId);
  const project = read();
  const conversationId=randomUUID();
  project.conversations.push({id:conversationId,userId:'reporter',messages:[]});
  const impact={level:'team',description:'Team',quote:'Team'};
  const need={id:randomUUID(),conversationId,problem:'Remove uploads',context:'Content',outcome:'Remove',links:[],quotes:[],
    assessment:{impact,frequency:{level:'daily',description:'Daily',quote:'Daily'}},
    acceptanceCriteria:[{scenario:'Remove upload',expectedResult:'Confirm removal'}],
    decisions:[{id:randomUUID(),planId:project.planId,verdict:'accepted'}]};
  project.needs.push(need);
  gather(project,need);
  storage.saveProject('discovery',project);
  const opportunity=()=>get().opportunities[0];
  const id=need.opportunityId;
  const draft=()=>act('draft',{opportunityIds:[id],revision:get().revision,rationale:'Frequent mistakes'});
  await assert.rejects(draft(),{status:409});
  await act('opportunity',{id,revision:opportunity().revision,operation:'propose',title:'Removal',
    changes:['Confirm removal','Archive'],benefit:'Fewer errors',costRisk:'Permissions'});
  const decision={operation:'decide',stage:'投入',id,revision:opportunity().revision,title:'Remove uploads',reason:'Risk',revisit:'Next release'};
  assert(opportunity().canInvest && !opportunity().readyToDraft);
  await assert.rejects(act('opportunity',decision),{status:409});
  await act('opportunity',{...decision,selected:[opportunity().solutions[0].id+':0']});
  assert(opportunity().readyToDraft);
  const created=await draft();
  assert.equal((await draft()).id,created.id);
  const ref={draftId:created.id,versionId:created.versionId};
  const release={...ref,url:'https://example.org/online'};
  await assert.rejects(act('record-release',release),{status:409});
  await act('decide-draft',{...ref,verdict:'accepted',reason:'In scope'});
  await act('record-release',release);
  await assert.rejects(act('record-release',release),{status:409});
  const live=read();
  assert.equal(pendingFollowups(live,'other').length,0);
  const [request]=pendingFollowups(live,'reporter');
  answerFollowup(live,'reporter',conversationId,{followupId:request.id,result:'仍未解决',note:'Removal failed'});
  assert(opportunityBoard(live)[0].alerts.includes('上线后仍有未解决反馈'));
  saveGoal(live,{title:'Quality',days:7,deadline:'2099-01-01',standards:[{type:'observation',name:'Test',expected:'No mistakes'}]},'owner');
  assert(!opportunityBoard(live)[0].readyToDraft);
});

test('incomplete requirements are blocked throughout the pipeline; disconnect preserves evidence and stops writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-gates-'));
  const storage = new FileStorage(directory);
  const owner = { id: 'owner' };
  const repo = { id: 11, name: 'team/original', installation: 1 };
  const next = { id: 12, name: 'team/next', installation: 1 };
  let writes = 0;
  const github = { repositories: async () => [repo, next], syncGovernance: async () => { writes++; return 'commit'; },
    open: async () => ({ sha: 'code', read: async () => 'Plan', files: async () => ({ paths: [] }) }) };
  const projects = createProjects({ storage, github, analysis: {} });
  const projectId = randomUUID(), needId = randomUUID(), partId = randomUUID(), candidateId = randomUUID();
  const get = () => projects.get(owner, projectId);
  const act = (command, body) => projects.action(owner, projectId, command, body, randomUUID());
  const valid = { impact: { level: 'team', description: 'Finance team', quote: 'Finance team' }, frequency: { level: 'daily', description: 'Daily', quote: 'Daily' } };
  try {
    await projects.create(owner, { workspaceId: owner.id, name: 'Project', repository: { repoId: 11, installation: 1, branch: 'main' }, sources: [{ type: 'repository', path: 'plan.md' }] }, projectId);
    const project = storage.getProject('discovery', projectId);
    const decision = { id: randomUUID(), planId: project.planId, verdict: 'accepted' };
    const part = { id: partId, kind: 'change', title: 'Change', references: [{ path: 'src/code.js', start: 1, end: 2, excerpt: 'code' }] };
    project.needs.push({ id: needId, problem: 'Need', context: 'Context', outcome: 'Outcome', links: [], quotes: [], decisions: [decision],
      analysis: { sha: 'code', decisionId: decision.id, parts: [part] }, work: { status: 'done' } });
    project.grouping[partId] = candidateId;
    project.groupingHistory.push({ partId, from: candidateId, to: candidateId });
    const draftId = randomUUID(), versionId = randomUUID();
    project.drafts.push({ id: draftId, decisions: [{ versionId, verdict: 'accepted' }], versions: [{ id: versionId, sections: { title: 'Old PRD' },
      context: { sha: 'code', planId: project.planId, candidateIds: [candidateId], unresolved: [], parts: [{ id: partId, candidateId, needId, part }] } }] });
    const conversationId = randomUUID();
    project.conversations.push({ id: conversationId, userId: 'submitter', proposalId: randomUUID(), proposed: [{ kind: 'request', problem: 'Need', context: 'Context', outcome: 'Outcome', quotes: ['Need'] }] });
    storage.saveProject('discovery', project);
    assert.equal(get().needs[0].blocked, true);
    assert.equal(get().candidates.length, 0);
    assert.equal(get().drafts[0].versions[0].blocked, true);
    for (const [command, body] of [
      ['process', { needId }], ['decide-fit', { needId, decisionId: decision.id, verdict: 'accepted', reason: 'Yes' }],
      ['set-implementation', { needId, revision: get().revision, status: '待开发', reason: 'Yes', release: '' }],
      ['decide-draft', { draftId, versionId, verdict: 'accepted', reason: 'Yes' }],
      ['edit-draft', { draftId, versionId, sections: {} }],
    ]) await assert.rejects(act(command, body), error => error.status === 422);
    await assert.rejects(act('draft', { candidates: [candidateId], revision: get().revision, rationale: 'Test' }), error => error.status === 404);
    await assert.rejects(projects.submit('submitter', projectId, project.invite, conversationId,
      { proposalId: project.conversations[0].proposalId }, randomUUID()));
    await assert.rejects(act('complete-assessment', { needId, assessment: valid, source: 'Interview', confirmed: false, revision: get().revision }));
    await act('complete-assessment', { needId, assessment: valid, source: 'Interview with finance', confirmed: true, revision: get().revision });
    for (let i = 0; i < 100 && (get().needs[0].work.status === 'queued'); i++) await delay(10);
    assert.equal(get().needs[0].blocked, false);
    assert.equal(get().needs[0].priorityScore, 32);
    assert.equal(get().drafts[0].versions[0].blocked, true, 'historical snapshot must not be rewritten with later evidence');
    await act('disconnect-repository', { repository: repo.name, revision: get().revision });
    const detached = get();
    assert.equal(detached.repo, null);
    assert.equal(detached.candidates.length, 0);
    assert.equal(detached.needs.length, 1);
    assert.equal(detached.drafts.length, 1);
    assert.equal(detached.repositoryHistory[0].groupingHistory.length, 1);
    assert.match(detached.drafts[0].versions[0].context.parts[0].part.references[0].url, /team\/original\/blob\/code/);
    const stopped = writes;
    await delay(20);
    assert.equal(writes, stopped);
    await act('connect-repository', { repoId: 12, installation: 1, branch: 'main' });
    assert.equal(get().repo.name, next.name);
    assert.match(get().drafts[0].versions[0].context.parts[0].part.references[0].url, /team\/original\//);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('repository selection requires both user write access and App contents read permission', async () => {
  const github = createGitHub({ appId: 1, privateKey: 'not-used', oauth: { clientId: 'test', clientSecret: 'test' } });
  const installations = [
    { id: 1, permissions: { contents: 'read' } },
    { id: 2, permissions: { contents: 'write' } },
    { id: 3, permissions: {} },
  ];
  const repositories = [
    { id: 1, full_name: 'team/read', permissions: { pull: true } },
    { id: 2, full_name: 'team/write', default_branch: 'main', permissions: { push: true } },
    { id: 3, full_name: 'team/admin', default_branch: 'main', permissions: { admin: true } },
    { id: 4, full_name: 'team/unknown' },
  ];
  const user = { client: { paginate: async route => route === 'GET /user/installations' ? installations : repositories } };
  assert.deepEqual(await github.repositories(user), [
    { id: 2, name: 'team/write', branch: 'main', installation: 1 },
    { id: 3, name: 'team/admin', branch: 'main', installation: 1 },
    { id: 2, name: 'team/write', branch: 'main', installation: 2 },
    { id: 3, name: 'team/admin', branch: 'main', installation: 2 },
  ]);
});

test('record history follows immutable versions, with reversible links and version-bound decisions', async () => {
  const at = '2025-01-01T00:00:00Z';
  const solution = { id:'s', title:'CSV', changes:['Refunds','Taxes'] };
  const old = { id:'a', title:'Before', decision:{ solutions:[{ ...solution,changes:['Refunds'] }] } };
  const v = { id:'1', title:'Download', needs:['n'], opportunities:[old], goals:['g'], at };
  const state = {
    goals:[{id:'g', title:'Time', gap:'1 项未达标', observation:1}],
    needs:[{id:'n', title:'Reconcile', detail:'private note', opportunity:'b'},
      {id:'idle',title:'Waiting',at,open:true,score:80}],
    opportunities:[{id:'b',title:'After',solutions:[solution],history:[{type:'决策',at}],stage:'投入',related:[],members:[] }],
    prds:[{id:'p',versions:[v,{...v,id:'2',needs:[]}],deliveries:[{id:'pr',version:'1',title:'PR #12',merged:true,at}],releases:[]},
      {id:'other',versions:[v],accepted:at,deliveries:[],releases:[]},
      {id:'extra',versions:[v],deliveries:[],releases:[]}],
  };
  const graph = () => decisionTrace({...state,actions:state.traceActions}, Date.parse('2025-01-12'));
  const trace = graph();
  const item = key => trace.items.find(i=>i.key===key);
  assert.deepEqual(item('need:n').links.sort(),['op:b','prd:extra:1','prd:other:1','prd:p:1']);
  assert.deepEqual(item('delivery:p:pr').links,['prd:p:1']);
  assert.match(item('solution:s').detail,/Taxes/);
  assert.doesNotMatch(item('prd:p:1').detail,/Taxes/);
  for (const row of trace.items) for (const link of row.links) assert(item(link).links.includes(row.key));
  assert.equal(searchTrace([{id:1,name:'Finance',trace}],'finance ＃12').hits[0].key,'delivery:p:pr');
  assert.equal(new Set(trace.alerts.map(a=>a.title)).size,6);
  let calls=0;
  const suggest = () => assessReminders('finance',trace,async(task,_,input)=>{
    calls++;
    assert.equal(task,'trace-reminders');
    assert(!JSON.stringify(input).includes('private note'));
    return { suggestions:[{index:0,priority:'高',next:'Check report'}] };
  });
  const [a,b] = await Promise.all([suggest(),suggest()]);
  assert.equal(calls,1);
  assert.deepEqual(a,b);
  const input = {id:a[0].id,reason:'Requested evidence'};
  assert.throws(()=>resolveReminder(state,trace,{...input,reason:''},'pm'));
  resolveReminder(state,trace,input,'pm');
  assert.throws(()=>resolveReminder(state,graph(),input,'pm'));
  assert(!graph().alerts.some(r=>r.key==='goal:g'));
  assert.match(graph().items[0].events.at(-1).detail,/Requested evidence/);
  state.goals[0].observation++;
  assert(graph().alerts.some(r=>r.key==='goal:g'));
});

test('bug and feedback share intake, with a bounded AI suggestion and independent verification', async () => {
  const {feedbackFlow, planningItem, classifyFeedback, repairScope, analyzeFeedback}=await import('../apps/server/src/feedbackFlow.js');
  const item={id:randomUUID(),kind:'bug',problem:'重复扣款',context:'checkout',outcome:'one charge',
    assessment:{impact:{level:'team'},frequency:{level:'daily'}},acceptanceCriteria:[{scenario:'retry',expectedResult:'once'}]};
  const other={...item,id:randomUUID()};
  assert.equal(feedbackFlow(item).severity,'致命');
  const suggestion=await analyzeFeedback(item,[item,other],async(_,prompt,data)=>{
    assert.deepEqual(data.peers.map(p=>p.id),[other.id]);
    return {kind:'bug',reason:'duplicate',severity:'严重',route:'修复',similar:[other.id,'unrelated'],next:'verify'};
  });
  assert.deepEqual(suggestion.similar,[other.id]);
  const input={feedback_ids:[item.id,other.id],restore:true,basis:'existing',scope:'billing',acceptance:'one charge'};
  assert.equal(repairScope([item,other],input).reports.length,2);
  assert.throws(()=>repairScope([item,other],{...input,feedback_ids:[item.id,item.id]}));
  assert.throws(()=>repairScope([item],input));
  const repair={id:'repair',accepted:true,releases:[{requests:[{item:item.id,answer:'已解决'},{item:other.id,answer:'仍未解决'}]}]};
  assert.equal(feedbackFlow(item,repair,q=>q.answer).stage,'已解决');
  assert.equal(feedbackFlow(other,repair,q=>q.answer).stage,'需重修');
  assert.equal(feedbackFlow(item,repair,()=>'尚未试用').stage,'待验证');
  const update={kind:'experience',reason:'wants new behavior'};
  assert.throws(()=>classifyFeedback(item,update,'owner',true));
  classifyFeedback(item,update,'owner',false);
  assert(planningItem(item));
  assert.equal(item.kind,'bug');
  assert.throws(()=>repairScope([item,other],input));
});
