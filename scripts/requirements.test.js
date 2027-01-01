import { decisionTrace, searchTrace, assessReminders, resolveReminder } from '../apps/server/src/trace.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { priorityScore, assessmentSchema, implementationStatus } from '../apps/server/src/requirements.js';
import { createGitHub, usableSource } from '../apps/server/src/github.js';
import { createProjects } from '../apps/server/src/projects.js';
import { reviewDraft } from '../apps/server/src/portfolio.js';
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

test('implementation requires a decision on the current PRD and a release stays distinct from acceptance', () => {
  const need = { id:'need', assessment: { impact: { level: 'team', description: 'Team', quote: 'Team' }, frequency: { level: 'daily', description: 'Daily', quote: 'Daily' } }, decisions: [{ id: 'fit', planId: 'plan', verdict: 'accepted' }] };
  const project = { planId: 'plan', drafts: [{
    versions: [{ id: 'v', context: { planId: 'plan', parts: [{ needId: 'need' }] } }],
    decisions: [{ versionId: 'v', verdict: 'accepted', at: '2026-11-29' }],
  }] };
  assert.equal(implementationStatus(project, need), '待开发');
  project.planId = 'next';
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

function assessDraft(data, blocked = false) {
  return reviewDraft((_task, _prompt, {boundary}) => ({
    summary:'Match',risks:'Permissions',suggestions:[],followUps:[],
    blockers:blocked ? [{id:'',problem:'Clarify role',basis:'scope',quote:'',reason:'Unknown role',
      recommendation:'Only editors',options:[]}] : [],
    resolved:boundary.open.map(({id}) => ({id,reason:'Scope clarified'})),
  }),data);
}

async function draftFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-investment-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const storage = new FileStorage(directory);
  const owner = { id:'owner' }, projectId = randomUUID();
  const model = { review: data => assessDraft(data,true) };
  const calls = [];
  const projects = createProjects({ storage, analysis:{
    opportunityAdvice: async () => {
      calls.push('advise');
      return { priority:'高', recommendation:'Reduce mistakes', counterEvidence:'One report', next:'Verify',
        solutions:['Removal','Hide'].map(title=>({title,benefit:'Fewer errors',costRisk:'Permissions',changes:['Confirm removal','Archive']})) };
    },
    draft:async data=>{
      calls.push('draft');
      model.lastDraft = data;
      assert.deepEqual(data.goals,[]);
      assert.equal(data.opportunities[0].solutions.length,1);
      return {title:'Manage uploads',problem:'Mistakes',userScenarios:'Remove',currentBehavior:'No removal',
        desiredBehavior:'Confirm',scope:'One item',openQuestions:''};
    },
    reviewDraft:async data=>{
      calls.push('review');
      assert.match(data.sections.acceptance,/Confirm removal/);
      return model.review(data);
    },
  }});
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
  const wait = async () => {
    for (let i=0; i<200 && get().needs[0].work.status==='queued'; i++) await delay(5);
    assert.equal(get().needs[0].work.status,'done');
    return get().drafts.at(-1);
  };
  await act('process',{needId:need.id});
  const initial=await wait();
  return {model,calls,act,get,read,opportunity,initial,owner,projectId,projects,conversationId,id,storage};
}

test('PRD receipts survive retries and restarts, track a repository or workspace and never reuse a number after a project moves', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'roleunion-numbers-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const storage = new FileStorage(dir);
  const owner = {id:'owner'};
  const start = storage => createProjects({storage});
  const service = start(storage);
  async function historical(repo) {
    const id = randomUUID();
    await service.create(owner,{workspaceId:owner.id,name:'Archive',goal:'Manage orders'},id);
    const project = storage.getProject('discovery',id);
    project.repo = repo;
    const drafts = [0,1].map(()=> {
      const versionId = randomUUID();
      return {id:randomUUID(), versions:[{id:versionId}], decisions:[{versionId,verdict:'accepted'}]};
    });
    project.drafts = drafts;
    storage.saveProject('discovery',project);
    const claim = (index,api=service,key=randomUUID()) => api.action(owner,id,'number-prd',{
      draftId:drafts[index].id, versionId:drafts[index].versions[0].id,
    },key);
    return {claim, id, drafts};
  }
  const a = await historical(), b = await historical();
  const key = randomUUID();
  const [first,again,second] = await Promise.all([a.claim(0,service,key),a.claim(0,service,key),b.claim(0)]);
  assert.deepEqual(first,again);
  assert.match(first.requirement_number,/^R-\d{4}-001$/);
  assert.match(second.requirement_number,/-002$/);
  const restarted = start(new FileStorage(dir));
  assert.deepEqual(await a.claim(0,restarted,key),first);
  await assert.rejects(a.claim(0,restarted), {status:409});
  const project = storage.getProject('discovery',b.id);
  assert.deepEqual(project.drafts[0].decisions,b.drafts[0].decisions);
  assert.equal(project.drafts[1].allocation,undefined);
  project.repo = {id:70};
  const entry = {prdId:b.drafts[0].id,month:second.requirement_number.split('-')[1],serial:2};
  assert.equal(storage.bindRequirementNumbers('github:70',[entry]),true);
  assert.equal(storage.bindRequirementNumbers('github:70',[entry]),true);
  assert.equal(storage.bindRequirementNumbers('github:70',[
    {...entry,prdId:randomUUID(),serial:12},{...entry,prdId:randomUUID()}]),false);
  storage.saveProject('discovery',project);
  assert.match((await b.claim(1,restarted)).requirement_number,/-003$/);
  const same = await historical({id:70}), independent = await historical({id:71});
  assert.match((await same.claim(0)).requirement_number,/-004$/);
  assert.match((await independent.claim(0)).requirement_number,/-001$/);
  const interrupted = await historical();
  const faulty = new FileStorage(dir);
  faulty.saveProject = () => { throw Error('disk write interrupted'); };
  await assert.rejects(interrupted.claim(0,start(faulty)),/disk write interrupted/);
  assert.equal(storage.getProject('discovery',interrupted.id).drafts[0].allocation,undefined);
  assert.match((await a.claim(1)).requirement_number,/-004$/);
  assert.match((await interrupted.claim(0,restarted)).requirement_number,/-003$/);
});

test('without goals or a repository, automatic analysis and review precede one product decision, release and verification', async t => {
  const {model,calls,act,get,read,opportunity,initial,owner,projectId,projects,conversationId,id}=await draftFixture(t);
  assert.deepEqual(calls,['advise','draft','review']);
  assert.equal(initial.versions.length,1);
  assert.equal(initial.decisions.length,0);
  assert.equal(opportunity().stage,'评估');
  const first={draftId:initial.id,versionId:initial.versions[0].id};
  await assert.rejects(act('decide-draft',{...first,verdict:'accepted'}),{status:409});
  assert.equal(opportunity().stage,'评估');
  model.review=assessDraft;
  const selected=[opportunity().solutions[0].id+':0'];
  const prepare=()=>act('prepare-draft',{opportunities:[{opportunityId:id,revision:opportunity().revision,selected}]});
  const created=await prepare();
  const ref={draftId:created.id,versionId:created.versionId};
  assert.equal(created.id,initial.id);
  assert.deepEqual(get().drafts[0].versions.at(-1).context.opportunities[0].solutions[0].changes,['Confirm removal']);
  assert.equal((await prepare()).versionId,created.versionId);
  assert.deepEqual(calls,['advise','draft','review','draft','review']);
  await assert.rejects(act('decide-draft',{...first,verdict:'accepted'}),{status:409});
  const release={...ref,url:'https://example.org/online'};
  await assert.rejects(act('record-release',release),{status:409});
  const key = randomUUID();
  const decide = (verdict='accepted') => projects.action(owner,projectId,'decide-draft',{...ref,verdict},key);
  const [firstDecision,replay] = await Promise.all([decide(),decide()]);
  assert.deepEqual(firstDecision,replay);
  assert.match(firstDecision.requirement_number,/^R-\d{4}-001$/);
  assert.equal(get().drafts[0].allocation.code,firstDecision.requirement_number);
  await assert.rejects(decide('rejected'),{status:409});
  await assert.rejects(act('decide-draft',{...ref,verdict:'accepted'}),{status:409});
  assert.equal(get().drafts[0].decisions.length,1);
  assert.equal(opportunity().stage,'投入');
  assert.equal(opportunity().pending.length,0);
  assert.deepEqual(opportunity().history.at(-1).solutions[0].changes,['Confirm removal']);
  assert.equal(projects.approvedDrafts(owner,projectId).length,1);
  assert.equal(projects.engineeringTasks(owner,projectId).tasks.length,1);
  assert.throws(()=>projects.engineeringTasks({id:'other'},projectId),{status:404});
  await assert.rejects(prepare(),{status:409});
  await act('record-release',release);
  assert.deepEqual(projects.engineeringTasks(owner,projectId).tasks,[]);
  await assert.rejects(act('record-release',release),{status:409});
  const live=read();
  assert.equal(pendingFollowups(live,'other').length,0);
  const [request]=pendingFollowups(live,'reporter');
  answerFollowup(live,'reporter',conversationId,{followupId:request.id,result:'仍未解决',note:'Removal failed'});
  assert(opportunityBoard(live)[0].alerts.includes('上线后仍有未解决反馈'));
  saveGoal(live,{title:'Quality',days:7,deadline:'2099-01-01',standards:[{type:'observation',name:'Test',expected:'No mistakes'}]},'owner');
  assert(!opportunityBoard(live)[0].canInvest);
});

test('editing a single selected change updates the reviewed scope and investment without changing the source or history', async t => {
  const { model, act, read, opportunity, initial, id } = await draftFixture(t);
  const { selected } = initial.versions[0].context.opportunities[0];
  const [first, second] = selected;
  const prepare = (keys, edits) => act('prepare-draft', { opportunities: [{
    opportunityId:id, revision:opportunity().revision, selected:keys, edits,
  }] });
  let review;
  model.review = data => {
    review = data;
    return assessDraft(data);
  };
  const original = await prepare(selected);
  const before = read().drafts[0].versions;
  const edit = 'Archive without showing the archived badge';
  const edits = { [second]:edit };
  await assert.rejects(prepare(undefined, edits), { status:422 });
  await assert.rejects(prepare([first], edits), { status:422 });
  await assert.rejects(prepare(selected, { [second]:' Confirm removal ' }), { status:422 });
  await assert.rejects(prepare(selected, { [second]:'  ' }), { name:'ZodError' });
  await assert.rejects(prepare(selected, { [second]:'A'.repeat(1001) }), { name:'ZodError' });
  await assert.rejects(prepare(selected, { 'bad-key':edit }), { name:'ZodError' });
  const updated = await prepare(selected, { [second]:' ' + edit + ' ' });
  assert.notEqual(updated.versionId, original.versionId);
  assert.equal((await prepare(selected, edits)).versionId, updated.versionId);
  const expected = ['Confirm removal', edit];
  assert.deepEqual(model.lastDraft.prior, before.at(-1).sections);
  assert.deepEqual(model.lastDraft.opportunities[0].solutions[0].changes, expected);
  assert.equal(review.scopeChanged, true);
  assert.deepEqual(review.solutions[0].changes, expected);
  const { versions } = read().drafts[0];
  assert.deepEqual(versions.slice(0, -1), before);
  assert.deepEqual(versions.at(-1).context.opportunities[0].edits, edits);
  assert.deepEqual(versions.at(-1).review.scope.changes, expected);
  await act('decide-draft', {draftId:updated.id, versionId:updated.versionId, verdict:'accepted'});
  assert.deepEqual(opportunity().history.at(-1).solutions[0].changes, expected);
  assert.deepEqual(opportunity().solutions[0].changes, ['Confirm removal', 'Archive']);
});

test('a pending draft without a boundary review can be checked once without rewriting or losing its original version', async t => {
  const {model,act,read,initial,storage,opportunity}=await draftFixture(t);
  const project=read();
  const original=project.drafts[0].versions[0];
  delete original.review.scope;
  const first={draftId:initial.id,versionId:original.id};
  const selection=[{index:0,...original.review.recommendations[0],answer:'Managers only',custom:true}];
  storage.saveProject('discovery',project);
  await assert.rejects(act('edit-draft',{...first,sections:original.sections,selection}),{status:409});
  model.review=assessDraft;
  const written=await act('edit-draft',{...first,selection,sections:{...original.sections,scope:'Managers only'}});
  const saved=read();
  assert.deepEqual(saved.drafts[0].versions[0],original);
  const latest=saved.drafts[0].versions[1];
  assert.equal(latest.review.scope.decisions[0].answer,'Managers only');
  assert.equal(latest.review.scope.closed[0].id,'R1');
  const ref={draftId:written.id,versionId:written.versionId};
  const edit={...ref,sections:latest.sections};
  const accept={...ref,verdict:'accepted'};
  const prepare={opportunities:[{opportunityId:opportunity().id,revision:opportunity().revision}]};
  latest.review.scope.open=[{id:'R2',problem:'Different from blockers'}];
  storage.saveProject('discovery',saved);
  for (const [command,input] of [['edit-draft',edit],['suggest-revision',ref],['decide-draft',accept],['prepare-draft',prepare]]) {
    await assert.rejects(act(command,input),{status:409,message:/管理员/});
  }
  delete latest.review.scope;
  storage.saveProject('discovery',saved);
  await assert.rejects(act('decide-draft',accept),{status:409,message:/边界评审/});
  model.review=()=>({summary:'Incomplete',risks:'Unknown',blockers:[]});
  await assert.rejects(act('prepare-draft',prepare),{status:502,message:/边界评审/});
  await assert.rejects(act('edit-draft',edit),{status:502,message:/边界评审/});
  assert.deepEqual(read().drafts,saved.drafts);
  assert.equal(opportunity().stage,'评估');
  model.review=assessDraft;
  const updated=await act('edit-draft',edit);
  const versions=read().drafts[0].versions;
  assert.equal(versions.length,3);
  assert.deepEqual(versions[1],latest);
  assert.deepEqual(versions[2].sections,latest.sections);
  assert.equal(versions[2].review.scope.round,1);
  await assert.rejects(act('edit-draft',{...edit,versionId:updated.versionId}),{status:409});
  await assert.rejects(act('decide-draft',accept),{status:409});
  await act('decide-draft',{...accept,versionId:updated.versionId});
  assert.equal(opportunity().stage,'投入');
});

test('proposal refresh preserves human scope, review failures never invest, and adopted reports stay out of new scope', async t => {
  const directory = await mkdtemp(join(tmpdir(),'roleunion-proposals-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const storage = new FileStorage(directory);
  const owner = {id:'owner'}, project = randomUUID();
  let failReview = true;
  let matchPeers = true;
  let reviewInput;
  const analysis = {
    classify: async () => ({verdict:'accepted',reason:'Matches strategy',evidence:[]}),
    matchGoals: async ({need,peers}) => ({
      matches:[],reason:'No goals',peers:matchPeers ? peers.map(p=>({needId:p.id,quote:need.quotes[0],peerQuote:p.quotes[0]})) : [],
    }),
    clarify: async messages => {
      const text = messages.at(-1).text;
      const evidence = {description:text,quote:text};
      return {reply:'Confirm',memory:'',needs:[{
        problem:text,context:'Uploads',kind:'request',outcome:'Fix',quotes:[text],
        assessment:{impact:{level:'team',...evidence},frequency:{level:'daily',...evidence}},
        acceptanceCriteria:[{scenario:text,expectedResult:'Fixed'}],
      }]};
    },
    opportunityAdvice:async()=>({priority:'高',recommendation:'Start small',counterEvidence:'Few reports',next:'Measure',
      solutions:['Hide','Remove'].map(title=>({title,changes:['Confirm','Log'],benefit:'Less clutter',costRisk:'Storage'}))}),
    draft:async()=>({title:'Uploads',problem:'Mistakes',userScenarios:'Remove',currentBehavior:'Cannot',
      desiredBehavior:'Remove',scope:'One item',openQuestions:''}),
    reviewDraft:async data=>{
      if (failReview) throw Error('unavailable');
      reviewInput = data;
      return assessDraft(data);
    },
  };
  const projects = createProjects({storage,analysis});
  await projects.create(owner,{workspaceId:owner.id,name:'Content',goal:'Uploads'},project);
  const get=()=>projects.get(owner,project);
  const action=(name,input)=>projects.action(owner,project,name,input,randomUUID());
  const wait=async () => {
    for(let i=0;i<200 && get().needs.some(n=>n.work?.status==='queued');i++) await delay(5);
    return get();
  };
  const submit=async (text,reporter='reporter')=>{
    const args=[reporter,project,get().invite];
    const {id}=await projects.start(...args,randomUUID());
    await projects.message(...args,id,{message:text},randomUUID());
    const {proposalId}=projects.conversation(...args,id);
    await projects.submit(...args,id,{proposalId},randomUUID());
    return wait();
  };
  const ref=d=>({draftId:d.id,versionId:d.versions.at(-1).id});
  const failed=await submit('First');
  assert.equal(failed.needs[0].work.status,'failed');
  assert.equal(failed.opportunities[0].stage,'评估');
  assert.deepEqual(failed.drafts,[]);
  failReview=false;
  await action('process',{needId:failed.needs[0].id});
  const [o]=(await wait()).opportunities;
  const selected=[o.solutions[1].id+':0'];
  const edits = { [selected[0]]:'Confirm once' };
  await action('prepare-draft',{opportunities:[{opportunityId:o.id,revision:o.revision,selected,edits}]});
  assert.equal(reviewInput.scopeChanged,true);
  assert.equal(reviewInput.previous.sections.scope,'One item');
  const adjusted = ref(get().drafts[0]);
  const grouped=await submit('Second');
  assert.equal(grouped.drafts.length,1);
  const proposal=grouped.drafts[0];
  assert.equal(reviewInput.scopeChanged,true);
  assert.equal(reviewInput.needs.length,2);
  assert.deepEqual(reviewInput.previous.sections,proposal.versions.at(-2).sections);
  assert.equal(proposal.versions.at(-1).context.parts.length,2);
  assert.deepEqual(proposal.versions.at(-1).context.opportunities[0].selected,selected);
  assert.deepEqual(reviewInput.solutions[0].changes, ['Confirm once']);
  await assert.rejects(action('decide-draft',{...adjusted,verdict:'accepted'}),{status:409});
  await action('decide-draft',{...ref(proposal),verdict:'accepted'});
  const extra=await submit('Third');
  const latest=extra.drafts.at(-1);
  assert.equal(reviewInput.previous,undefined);
  assert.equal(extra.drafts.length,2);
  assert.deepEqual(latest.versions.at(-1).context.parts.map(p=>p.problem),['Third']);
  assert.equal(extra.drafts[0].versions.length,proposal.versions.length);
  assert.equal(extra.drafts[0].decisions.length,1);
  assert.equal(projects.approvedDrafts(owner,project).length,1);
  for (const need of extra.needs.slice(0,2)) {
    await action('set-implementation',{needId:need.id,status:'已上线',reason:'Delivered',
      release:'https://example.org/release',revision:get().revision});
  }
  assert.deepEqual(projects.engineeringTasks(owner,project).tasks,[]);
  await assert.rejects(action('feedback-classify',{item:extra.needs[0].id,kind:'bug',reason:'Regression'}),{status:409});
  await action('feedback-classify',{item:extra.needs[2].id,kind:'bug',reason:'Regression'});
  assert.equal(get().drafts.at(-1).decisions.at(-1).verdict,'withdrawn');
  assert.equal(projects.engineeringTasks(owner,project).tasks.at(-1).kind,'reproduce');
  const more=await submit('Fourth');
  const fourth = more.drafts.at(-1);
  await assert.rejects(action('edit-draft',{...ref(fourth),sections:fourth.versions.at(-1).sections}),{status:409});
  const edit = await action('edit-draft',{...ref(fourth),sections:{...fourth.versions.at(-1).sections,scope:'Human scope'}});
  assert.deepEqual(reviewInput.previous.review,fourth.versions.at(-1).review);
  assert.deepEqual(reviewInput.previous.sections,fourth.versions.at(-1).sections);
  const changed=await submit('Fifth');
  const retained=changed.drafts.at(-1).versions.at(-1);
  assert.equal(retained.id,edit.versionId);
  assert.equal(retained.sections.scope,'Human scope');
  assert(retained.stale);
  await assert.rejects(action('decide-draft',{...ref(changed.drafts.at(-1)),verdict:'accepted'}),{status:409});
  await action('prepare-draft',{opportunities:[{opportunityId:o.id,revision:changed.opportunities[0].revision}]});
  const defer={...ref(get().drafts.at(-1)),verdict:'deferred'};
  await assert.rejects(action('decide-draft',defer),{status:422});
  await action('decide-draft',{...defer,reason:'Next cycle'});
  const deferred=get();
  failReview=true;
  const retry=await submit('Another team needs removal','another-reporter');
  assert.equal(retry.needs.at(-1).work.status,'failed');
  assert.equal(retry.opportunities[0].stage,'暂缓');
  assert.equal(retry.drafts.length,deferred.drafts.length);
  assert.deepEqual(retry.drafts.at(-1).decisions,deferred.drafts.at(-1).decisions);
  failReview=false;
  await action('process',{needId:retry.needs.at(-1).id});
  const reassessed=await wait();
  assert.equal(reassessed.opportunities[0].stage,'评估');
  assert.equal(reassessed.drafts.length,deferred.drafts.length+1);
  const newDraft=reassessed.drafts.at(-1);
  assert.deepEqual(newDraft.decisions,[]);
  assert.deepEqual(newDraft.versions[0].context.parts.map(p=>p.problem),['Fourth','Fifth','Another team needs removal']);
  await action('decide-draft',{...ref(newDraft),verdict:'deferred',reason:'Still waiting'});
  await action('process',{needId:retry.needs.at(-1).id});
  const paused=(await wait()).opportunities[0];
  assert.equal(paused.stage,'暂缓');
  assert.equal(paused.history.filter(e=>e.type==='自动复评').length,1);
  matchPeers=false;
  const separate=await submit('A matching need from a third team','third-reporter');
  const source=separate.opportunities.find(item=>item.id!==paused.id);
  await action('opportunity',{operation:'move',id:source.id,revision:source.revision,source:separate.needs.at(-1).id,
    destination:paused.id,reason:'Same use case'});
  const combined=await wait();
  assert.equal(combined.opportunities.length,1);
  assert.equal(combined.opportunities[0].stage,'评估');
  assert.equal(combined.opportunities[0].history.filter(e=>e.type==='自动复评').length,2);
  assert.equal(combined.drafts.at(-2).decisions.at(-1).verdict,'withdrawn');
  assert.equal(combined.drafts.at(-1).versions[0].context.parts.length,4);
  await action('decide-draft',{...ref(combined.drafts.at(-1)),verdict:'deferred',reason:'Wait for research'});
  const manual=get().opportunities[0];
  await action('opportunity',{operation:'decide',id:manual.id,revision:manual.revision,title:manual.title,
    stage:'评估',reason:'Revisit now',revisit:'One week'});
  const reopened=await wait();
  const decline={...ref(reopened.drafts.at(-1)),verdict:'rejected'};
  await assert.rejects(action('decide-draft',{...decline,reason:' '}),{status:422});
  await action('decide-draft',{...decline,reason:'Alternative exists'});
  assert.equal(get().opportunities[0].stage,'归档');
  assert.equal(get().needs.at(-1).implementationStatus,'已拒绝');
  assert.equal(projects.approvedDrafts(owner,project).length,1);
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
    project.drafts.push({ id: draftId, allocation:{code:'R-2612-008'}, decisions: [{ versionId, verdict: 'accepted' }], versions: [{ id: versionId, sections: { title: 'Old PRD' },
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
    assert.equal(storage.reserveRequirementNumber('github:12',randomUUID(),'2612',0).serial,9);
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
  assert.deepEqual(new Set(trace.alerts.map(a=>a.title)),new Set([
    '目标验证未达预期','高优先级反馈待归集','PRD 范围可能重叠','采纳后待跟进交付','代码已合并，待核实上线',
  ]));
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
