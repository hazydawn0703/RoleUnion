function node(tag, value, className) {
  const el = document.createElement(tag);
  if (value != null) el.textContent = value;
  if (className) el.className = className;
  return el;
}

function button(label, click, style) {
  const b = node('button',label,style);
  b.type = 'button';
  b.onclick = click;
  return b;
}

function dated(at) {
  return at ? new Date(at).toLocaleDateString('zh-CN') : '';
}

function row(item, select) {
  const b = button('', select, 'trace-row');
  b.append(node('small',[item.project,item.type,dated(item.at),item.status].filter(Boolean).join(' · ')),node('strong',item.title));
  return b;
}

function preview(item) {
  const line = node('article',null,'trace-event');
  line.append(node('small',dated(item.at)),node('strong',item.title));
  if (item.detail) line.append(node('p',item.detail));
  if (item.url?.startsWith('https://')) {
    const a = node('a','查看依据 ↗');
    a.href = item.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    line.append(a);
  }
  return line;
}

// Link to versions by stable identifiers, even after the source opportunity is split.
export function mountTrace(host, {trace, root, search, switchProject, go, assess, resolve, initial}) {
  const index = new Map(trace?.items.map(item=>[item.key,item]));
  const alerts = trace?.alerts ?? [];
  const toolbar = node('div',null,'trace-tools');
  host.querySelector(':scope > .trace-tools')?.remove();
  host.prepend(toolbar);
  let dialog;
  let advice = new Map();
  let message = '';
  const pending = new Map();
  const stack = [];
  function page(title, draw) {
    if (!dialog?.open) {
      dialog = node('dialog',null,'trace-dialog');
      document.body.append(dialog);
      const current = dialog;
      current.onclose = () => { current.remove(); stack.length=0; pending.clear(); };
      current.showModal();
    }
    dialog.setAttribute('aria-label',title);
    const header = node('header',null,'trace-head');
    if (stack.length>1) header.append(button('返回',()=>{ stack.pop(); stack.at(-1)(); }));
    header.append(node('h2',title),button('关闭',()=>dialog.close()));
    const body = node('div',null,'trace-body');
    dialog.replaceChildren(header,body);
    draw(body);
    dialog.scrollTop = 0;
    (body.querySelector('input[type=search]') || header.querySelector('button')).focus();
  }
  function open(draw) {
    stack.push(draw);
    draw();
  }
  function record(key) {
    open(()=>page('决策与交付记录',body=>{
      const item = index.get(key);
      if (!item) { body.append(node('p','记录已更新或无权访问，请重新搜索。')); return; }
      body.append(node('small',[item.type,item.status,dated(item.at)].filter(Boolean).join(' · ')),node('h3',item.title));
      const detail = root.querySelector('template[data-trace-detail="' + CSS.escape(key) + '"]');
      if (detail) body.append(detail.content.cloneNode(true));
      else if (item.detail) body.append(node('p',item.detail));
      body.append(node('small',item.key.split(':').slice(1).join(' / ')));
      if (go && !detail && /^(need|op|goal|prd|delivery):/.test(key))
        body.append(button('打开'+item.type,()=>{dialog.close();go(item);}));
      const related = new Set(item.links);
      for (const k of item.links) {
        const linked = index.get(k);
        if (!linked) continue;
        for (const ref of linked.links) {
          if ((k.startsWith('prd:') && /^(delivery|release):/.test(ref)) ||
              (k.startsWith('release:') && /^(visit|prd):/.test(ref)) ||
              (k.startsWith('need:') && /^(visit|release):/.test(ref) && !key.startsWith('prd:'))) related.add(ref);
        }
      }
      related.delete(key);
      const rows = [...related].map(k=>index.get(k)).filter(Boolean);
      if (rows.length) {
        body.append(node('h4','关联记录 · '+rows.length));
        for (const r of rows) body.append(row(r,()=>record(r.key)));
      }
      if (item.events.length) {
        body.append(node('h4','过程与依据'));
        for (const e of [...item.events].sort((a,b)=>(b.at||'').localeCompare(a.at||''))) body.append(preview(e));
      }
    }));
  }
  function reminders() {
    page('待跟进提醒',body=>{
      if (!alerts.length) body.append(node('p','当前没有待跟进事项。'));
      if (assess && alerts.length>12) body.append(node('small','每次分析前 12 项，处理后自动补充。'));
      if (message) body.append(node('small',message));
      for (const a of alerts) {
        const item = index.get(a.key);
        const section = node('article',null,'trace-event');
        section.append(node('strong',a.title),node('p',a.evidence),row(item,()=>record(a.key)));
        for (const other of a.related) section.append(row(index.get(other),()=>record(other)));
        const hint = node('p',null,'trace-advice');
        section.append(hint);
        const update = ()=> {
          const s = advice.get(a.id);
          hint.textContent = s ? 'AI 建议 · '+s.priority+'优先级 · '+s.next : '';
        };
        pending.set(a.id,update);
        update();
        if (resolve) {
          const form = node('details');
          const input = node('textarea');
          input.maxLength = 500;
          input.placeholder = '记录已采取的行动或暂缓理由';
          input.setAttribute('aria-label','处理决定');
          const error = node('p');
          error.setAttribute('role','alert');
          const save = button('确认处理',async()=>{
            if (!input.value.trim()) { error.textContent='请填写处理决定。'; return; }
            save.disabled = true;
            try { await resolve(a.id,input.value);dialog.close(); }
            catch (e) { error.textContent = e.message;save.disabled=false; }
          });
          form.append(node('summary','记录处理决定'),input,save,error);
          section.append(form);
        }
        body.append(section);
      }
    });
  }
  function find() {
    let query = '';
    let version = 0;
    open(()=>page('全局搜索',body=>{
      const input = node('input');
      input.type='search';
      input.maxLength=120;
      input.value=query;
      input.placeholder='反馈、目标、方案、PRD 编号或 PR';
      input.setAttribute('aria-label','搜索当前工作区');
      const status=node('small','仅搜索当前工作区有权查看的记录');
      status.setAttribute('role','status');
      const results=node('div',null,'trace-results');
      body.append(input,status,results);
      let timer;
      input.oninput = ()=>{
        const request = ++version;
        clearTimeout(timer);
        query=input.value.trim();
        results.replaceChildren();
        status.textContent=query ? '搜索中…' : '仅搜索当前工作区有权查看的记录';
        if (!query) return;
        timer=setTimeout(async()=>{
          if (!input.isConnected) return;
          try {
            const {hits,total} = await search(query);
            if (request!==version || !input.isConnected) return;
            status.textContent='匹配 '+total+' 条'+(total>hits.length?'，显示前 '+hits.length+' 条，请缩小范围':'');
            for (const hit of hits) results.append(row(hit,()=>{
              if (hit.key && trace?.projectId===hit.projectId && index.has(hit.key)) return record(hit.key);
              dialog.close();
              switchProject(hit.projectId,hit.key);
            }));
          } catch (error) { if (request===version) status.textContent=error.message; }
        },250);
      };
      if (query) input.oninput();
    }));
  }
  const searchButton = button('全局搜索', find, 'trace-search');
  searchButton.setAttribute('aria-haspopup', 'dialog');
  toolbar.append(searchButton);
  if (!trace) return;
  const trigger = button('待跟进', () => open(reminders), 'trace-reminders');
  trigger.setAttribute('aria-haspopup', 'dialog');
  if (alerts.length) trigger.append(node('span', alerts.length, 'trace-count'));
  toolbar.append(trigger);
  for (const control of root.querySelectorAll('[data-trace]')) {
    const key=control.dataset.trace;
    if (index.has(key)) control.onclick=()=>record(key);
    else control.hidden=true;
  }
  if (initial) record(initial);
  if (alerts.length && assess) {
    trigger.title='正在分析提醒依据';
    assess().then(({suggestions})=>{
      advice=new Map(suggestions.map(s=>[s.id,s]));
      trigger.title='AI 已分析 '+suggestions.length+' 项';
      pending.forEach(update=>update());
    }).catch(()=>{
      message='AI 分析暂不可用，仍可核对下方事实。';
      trigger.title=message;
      if (dialog?.open && stack.at(-1)===reminders) dialog.querySelector('.trace-body').prepend(node('small',message));
    });
  }
}
