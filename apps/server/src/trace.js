import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requireThat } from './http.js';

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const week = 7 * 86400000;
const clean = parts => [...new Set(parts.flat(2).filter(x => typeof x === 'string' && x.trim()))];
const text = (...parts) => clean(parts).join('\n');
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const goalRefs = ids => ids?.filter(Boolean).map(id => 'goal:' + id) ?? [];
const label = decision => text(decision.reason, decision.revisit, decision.next, decision.recommendation);
const event = (at, title, detail, url) => ({ at, title, detail, url });
const changes = solutions => solutions?.map(s => s.title + ' · ' + s.changes.join('、'));

// Derive both directions from the same explicit references. Never infer membership
// in an old PRD from a feedback item's current opportunity.
export function decisionTrace({ goals, needs, opportunities, prds, actions = [] }, now = Date.now()) {
  const nodes = new Map();
  const edges = new Map();
  const alerts = [];
  const closed = new Set(actions.map(a => a.id));
  const stale = at => now - Date.parse(at) >= week;
  function add(key, type, title, status, detail, refs, events = [], at) {
    const item = { key, type, title, status, detail, events:[...events], at };
    nodes.set(key, item);
    edges.set(key, new Set(clean(refs)));
    return item;
  }
  function alert(key, title, evidence, change, related = []) {
    const id = fingerprint([key, title, evidence, change]);
    if (!closed.has(id)) alerts.push({ id, key, title, evidence, related });
  }
  for (const g of goals) {
    const key = 'goal:' + g.id;
    add(key, '产品目标', g.title, g.status, g.detail, [], g.events, g.at);
    if (!g.closed && g.gap) alert(key, '目标验证未达预期', g.gap, g.observation);
    if (!g.closed && g.due) alert(key, '目标待复盘', '已到复盘日期 ' + g.due.slice(0,10), g.due);
  }
  function release(r, refs) {
    const key = 'release:' + r.id;
    add(key, '发布', r.title, '已登记上线', r.url, refs, [event(r.at,'上线依据',r.reason,r.url)],r.at);
    for (const q of r.requests) {
      const visit = 'visit:' + q.id;
      const links = [key, 'need:' + q.need, ...refs.filter(ref=>!ref.startsWith('need:'))];
      add(visit, '小鲸回访', r.title, q.answer || '等待回复', q.text, links, [], q.at || r.at);
      if (['部分解决','仍未解决'].includes(q.answer))
        alert(visit, '上线后仍有问题', '回访结果 · ' + q.answer, q.at);
    }
    return key;
  }
  const clusters = new Map();
  for (const n of needs) {
    const key = 'need:' + n.id;
    const refs = [n.opportunity && 'op:' + n.opportunity, ...goalRefs(n.goals)];
    add(key, n.bug ? '缺陷' : '反馈', n.title, n.status, text(n.flow?.severity,n.detail), refs, n.events, n.at);
    for (const r of n.releases ?? []) release(r,[key, ...goalRefs(r.goals)]);
    if (n.bug && n.flow?.open) {
      if (n.flow.urgent && n.flow.stage!=='需重修')
        alert(key,'紧急缺陷待跟进',n.flow.severity+'缺陷 · '+n.flow.stage,[n.at,n.flow.repairId]);
      if (n.flow.stage==='待确认' && stale(n.at))
        alert(key,'缺陷长期未处理','已报告至少 7 天，尚未确认修复或调整分类',n.at);
      const signature = normalize(n.title);
      if (!clusters.has(signature)) clusters.set(signature,[]);
      clusters.get(signature).push(key);
    }
    if (!n.bug && n.open && !n.opportunity && n.score >= 60 && stale(n.at))
      alert(key,'高优先级反馈待归集','优先级 ' + n.score + '/100，已提交至少 7 天', n.at);
  }
  for (const rows of clusters.values()) {
    if (rows.length>=3) alert(rows[0],'重复缺陷，建议评估产品机会',rows.length+' 条未解决报告描述相同，请核实根因和系统性改进空间',rows,rows.slice(1));
  }
  function attachSolution(s, parent) {
    const key = 'solution:' + s.id;
    if (!nodes.has(key)) add(key,'解决方案',s.title,s.origin,text(s.benefit,s.costRisk,s.changes),[]);
    edges.get(key).add(parent);
    return key;
  }
  // The solution itself retains its full scope. PRD records show only the changes chosen at decision time.
  for (const o of opportunities) for (const s of o.solutions ?? []) attachSolution(s,'op:' + o.id);
  const scoped = new Map();
  const overlap = new Map();
  for (const p of prds) {
    const versions = p.versions.map(v => 'prd:' + p.id + ':' + v.id);
    for (const [index,v] of p.versions.entries()) {
      const key = versions[index];
      const refs = [...v.needs.map(id=>'need:' + id), ...goalRefs(v.goals), versions[index-1], versions[index+1]];
      const scope = [];
      for (const o of v.opportunities) {
        refs.push('op:' + o.id);
        const chosen = o.decision?.solutions ?? [];
        scope.push(text(o.title, o.decision?.reason, changes(chosen)));
        for (const s of chosen) refs.push(attachSolution(s,key));
        if (index === versions.length-1 && !p.rejected) {
          if (!scoped.has(o.id)) scoped.set(o.id,[]);
          scoped.get(o.id).push(v.at);
        }
      }
      const title = v.title + ' · v' + (v.number ?? index+1);
      add(key,p.repair?'修复单':'PRD',title,v.status,text(v.detail,scope),refs,v.events,v.at);
      if (index !== versions.length-1 || p.rejected) continue;
      const tokens = [...new Set([...v.needs.map(id=>'need:'+id), ...v.opportunities.flatMap(o =>
        (o.decision?.selected ?? []).map(id=>'change:'+id))])];
      const matches = new Set();
      for (const token of tokens) {
        if (overlap.has(token)) matches.add(overlap.get(token));
        else overlap.set(token,key);
      }
      if (matches.size) alert(key,'PRD 范围可能重叠','与其他有效 PRD 引用了相同反馈或同一项方案改动', [...matches], [...matches]);
    }
    const last = versions.at(-1);
    if (!last) continue;
    for (const r of p.releases) release(r,[last,...r.requests.map(q=>'need:'+q.need)]);
    if (p.accepted && stale(p.accepted) && !p.deliveries.some(d=>!d.closed && (!d.version || d.version===p.versions.at(-1).id)) && !p.releases.length && !p.released)
      alert(last,'采纳后待跟进交付','采纳已满 7 天，尚无有效交付或上线记录',p.accepted);
    for (const d of p.deliveries) {
      const key = 'delivery:' + p.id + ':' + d.id;
      const version = d.version ? 'prd:' + p.id + ':' + d.version : last;
      add(key,'工程交付',d.title,d.status,d.url,[version], [event(d.at,d.status,d.archive,d.url)],d.at);
      if (d.merged && !p.released && !p.releases.some(r=>!d.at || r.at>=d.at))
        alert(key,'代码已合并，待核实上线','未找到合并后的发布依据', d.at);
    }
  }
  for (const o of opportunities) {
    const key = 'op:' + o.id;
    const last = o.history.findLast(e=>e.type==='决策');
    const refs = goalRefs([o.primary,...o.related]);
    const events = o.history.map(e=>event(e.at, text(e.type,e.stage),text(label(e),changes(e.solutions))));
    add(key,'产品机会',o.title,o.stage, text(o.alerts, last?.reason),refs,events,o.at);
    if (o.stage === '投入' && stale(last?.at) && !scoped.get(o.id)?.some(at=>at>=last.at))
      alert(key,'已投入，尚未形成 PRD','确认投入已满 7 天，未找到对应的新草案',last.at);
    if (o.recent >= 3 && o.recent >= 2 * o.previous && (!last || o.members.some(m=>m.at>last.at)))
      alert(key,'反馈增长，待评估','近 30 天 ' + o.recent + ' 条，前 30 天 ' + o.previous + ' 条',o.members.map(m=>m.id));
  }
  for (const [key,refs] of edges) for (const ref of refs) {
    if (!nodes.has(ref) || key === ref) refs.delete(ref);
    else edges.get(ref).add(key);
  }
  for (const item of nodes.values()) item.links = [...edges.get(item.key)];
  for (const a of actions) nodes.get(a.key)?.events.push(event(a.at, '提醒已处理 · ' + a.title, text(a.evidence, a.reason)));
  alerts.sort((a,b)=>Number(b.title.startsWith('紧急'))-Number(a.title.startsWith('紧急')));
  return { items:[...nodes.values()], alerts };
}

export function searchTrace(projects, query) {
  const q = z.string().trim().min(1).max(120).parse(query);
  const terms = normalize(q).split(' ');
  const hits = [];
  for (const project of projects) {
    if (terms.every(term=>normalize(project.name).includes(term)))
      hits.push({projectId:project.id,project:project.name,type:'项目',title:project.name});
    for (const {key,type,title,status,detail,events} of project.trace.items) {
      const haystack = normalize(text(project.name, key, type, title, status, detail,
        events.map(e=>[e.title,e.detail,e.url])));
      if (!terms.every(term=>haystack.includes(term))) continue;
      hits.push({projectId:project.id,project:project.name,key,type,title,status});
    }
  }
  return { total:hits.length, hits:hits.slice(0,80) };
}

export function resolveReminder(state, trace, input, by) {
  const alert = trace.alerts.find(a => a.id === input.id);
  requireThat(alert,409,'提醒已处理或依据已更新，请刷新。');
  const reason = z.string().trim().min(1).max(500).safeParse(input.reason);
  requireThat(reason.success,422,'请填写处理决定（最多 500 字）。');
  (state.traceActions ??= []).push({ ...alert, by, reason:reason.data, at:new Date().toISOString() });
}

// Only server-derived signals enter the model. Never send raw interviews, identities or code.
const batches = new Map();
const adviceSchema = z.object({ suggestions:z.array(z.object({
  index:z.int().min(0).max(11), priority:z.enum(['高','中','低']), next:z.string().trim().min(1).max(240)
})).max(12) });
export async function assessReminders(scope, trace, model) {
  const pending = trace.alerts.slice(0,12);
  if (!pending.length) return [];
  const key = fingerprint([scope,pending.map(a=>a.id)]);
  const cached = batches.get(key);
  if (cached?.until > Date.now()) return cached.result;
  const input = pending.map(({title,evidence},index)=>({index,title,evidence}));
  const result = Promise.resolve().then(()=>model('trace-reminders',
    '按风险和影响评估每项产品提醒，给出 priority 与一条可执行的 next。按 index 引用依据。不编造事实，不替人做决定。',
    { alerts:input }, adviceSchema)).then(response => {
    const seen = new Set();
    return adviceSchema.parse(response).suggestions.flatMap(s=>{
      if (!pending[s.index] || seen.has(s.index)) return [];
      seen.add(s.index);
      return [{ id:pending[s.index].id,priority:s.priority,next:s.next }];
    });
  });
  if (batches.size >= 128) batches.delete(batches.keys().next().value);
  const entry = { result, until:Date.now()+86400000 };
  batches.set(key,entry);
  result.catch(()=>{ entry.until=Date.now()+60000; });
  return result;
}
