import {featureDialog} from './imageDialogs';
import {diffParts,acceptDiff} from './selectableDiff';

export interface SelectionReviewState {accepted:number[];feedback:string;}
export function reviewSelection(page:string,before:string,after:string,previous?:SelectionReviewState,failure='',allowRetry=true,signal?:AbortSignal,saveConflict=false):Promise<{action:'restore'|'retry'|'adopt';feedback:string;content:string;accepted:number[]}>{
  const {dialog,body}=featureDialog(saveConflict?'保存する変更を選択':'AI文章の変更を確認');dialog.id='selection-diff-dialog';
  const help=document.createElement('p');help.textContent=saveConflict
    ? `${page}：左はディスク上の最新内容、右は編集中の内容です。保存する変更を選んでください。選ばなかった差分にはディスク上の内容を使います。`
    : `${page}：採用する変更を選択してください。チェックを外した箇所は元の文章を残します。`;
  const parts=diffParts(before,after),accepted=new Set<number>();
  const controls=document.createElement('div');controls.className='actions diff-controls';
  const count=document.createElement('span');count.className='muted';count.role='status';
  const updateCount=()=>{count.textContent=`${accepted.size} / ${parts.filter(part=>part.kind==='change').length}件の変更を採用`;};
  for(const [label,checked] of [['すべて採用',true],['すべて見送り',false]] as const){const button=document.createElement('button');button.type='button';button.textContent=label;button.onclick=()=>{body.querySelectorAll<HTMLInputElement>('[data-diff-part]').forEach(input=>{input.checked=checked;if(checked)accepted.add(Number(input.dataset.diffPart));else accepted.delete(Number(input.dataset.diffPart));});updateCount();};controls.append(button);}
  const list=document.createElement('div');list.className='selectable-diff';
  parts.forEach((part,index)=>{
    const section=document.createElement('section');section.className=`diff-part diff-${part.kind}`;
    if(part.kind==='same'){const context=document.createElement('details');context.className='diff-context';const summary=document.createElement('summary');summary.textContent=`変更のない文章（${part.before.length}行）`;const pre=document.createElement('pre');pre.textContent=part.before.join('\n');context.append(summary,pre);section.append(context);list.append(section);return;}
    if(part.kind==='change'){if(!previous||previous.accepted.includes(index))accepted.add(index);const label=document.createElement('label');const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=accepted.has(index);checkbox.dataset.diffPart=String(index);checkbox.onchange=()=>{if(checkbox.checked)accepted.add(index);else accepted.delete(index);updateCount();};label.append(checkbox,document.createTextNode('この変更を採用'));section.append(label);}
    const columns=document.createElement('div');columns.className='selection-diff-columns';
    for(const [label,lines] of [['変更前',part.before],['変更後',part.after]] as const){const column=document.createElement('div');const heading=document.createElement('strong');heading.textContent=label;const pre=document.createElement('pre');pre.textContent=lines.join('\n');column.append(heading,pre);columns.append(column);}
    section.append(columns);list.append(section);
  });
  controls.append(count);updateCount();
  const label=document.createElement('label');label.textContent='再作成への指示（任意）';const feedback=document.createElement('textarea');feedback.rows=2;feedback.value=previous?.feedback||'';label.append(feedback);
  label.hidden=!allowRetry;
  const error=document.createElement('p');error.role='alert';error.textContent=failure;
  const actions=document.createElement('div');actions.className='actions diff-footer';
  body.append(help,controls,list,label,error,actions);
  return new Promise(resolve=>{
    let result:{action:'restore'|'retry'|'adopt';feedback:string;content:string;accepted:number[]}={action:'restore',feedback:'',content:before,accepted:[...accepted]};
    const finish=(action:'restore'|'retry'|'adopt')=>{void(async()=>{
      const content=acceptDiff(parts,accepted);
      if(action==='adopt'){try{for(const code of content.matchAll(/```mermaid\s*\n([\s\S]*?)\n```/g))await(await import('mermaid')).default.parse(code[1]);}catch(e){error.textContent=`図の構文を確認してください: ${String(e)}`;return;}}
      if(!dialog.open||signal?.aborted)return;
      result={action,feedback:feedback.value.trim(),content,accepted:[...accepted]};dialog.close();
    })();};
    for(const [text,action] of [[saveConflict?'キャンセル':'破棄','restore'],['再作成','retry'],[saveConflict?'選んだ変更を保存':'選んだ変更を反映','adopt']] as const){if(action==='retry'&&!allowRetry)continue;const button=document.createElement('button');button.type='button';button.textContent=text;button.dataset.diffAction=action;button.dataset.uiIcon=action==='adopt'?'check':action==='retry'?'refresh':'close';if(action==='adopt')button.className='primary';button.onclick=()=>finish(action);actions.append(button);}
    const cancel=()=>dialog.close();
    dialog.addEventListener('close',()=>{signal?.removeEventListener('abort',cancel);resolve(result);dialog.remove();},{once:true});
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  });
}
