/** Short decisions and small forms should not inherit the workspace dialog layout. */
export function isCompactDialog(dialog:HTMLDialogElement):boolean{
  return dialog.dataset.dialogSize==='compact'||dialog.matches([
    '[data-confirm-action]','[data-request-text]','[data-screenshot-destination]',
    '[data-image-presentation]','#unsaved-changes-dialog','#file-delete-dialog',
    '#workspace-dialog','#new-page-dialog','#new-folder-dialog',
    '#terminal-directory-dialog','#execution-failure-dialog',
    '#ai-note-insert-dialog',
  ].join(','));
}

/** Only content-heavy browser dialogs benefit from an in-page maximize control. */
export function canExpandDialog(dialog:HTMLDialogElement):boolean{
  return !isCompactDialog(dialog)&&dialog.matches([
    '[data-dialog-expandable]','#panel-settings',
    '#image-save-dialog','#save-conflict-dialog','#proofreading-dialog',
    '#selection-diff-dialog','.image-comparison-dialog','#markdown-table-dialog',
    '[data-manuscript-search]','#asset-organizer-dialog',
    '#terminal-handoff-dialog','#ai-notes-dialog','#external-change-tray-dialog','#ai-collab-hub-dialog','#glossary-batch-replace-dialog','#outline-generation-review-dialog',
  ].join(','));
}

/** Native title bars own window controls. Keep decisions such as Cancel and Save. */
export function removeNativeWindowControls(dialog:HTMLDialogElement):void{
  dialog.querySelectorAll('button').forEach(button=>{
    if(button.hasAttribute('data-dialog-expand')||button.textContent?.trim()==='閉じる')button.remove();
  });
  dialog.querySelectorAll('.dialog-auto-header,.panel-header > .actions').forEach(element=>{
    if(!element.textContent?.trim()&&!element.children.length)element.remove();
  });
}
