import {request,identifier} from '../operations/operations-types';
import {hasSelection,identityName,section,unboundCount,validOrder,type ExchangePort,type ExchangeScope,type Section,type Parsed,type TestResult,type TestResponse,type Snapshot,type Selection,type Ask,type Bind,type RestoreCheck,type Credential} from './exchange-model';
import {downloadBlob as download} from '../../shared/ui/browser-download';
export function createExchangeService(port:ExchangePort,scope:ExchangeScope,paint:()=>void,ask:Ask,bind:Bind,save=download){
 const controller=new AbortController(),alive=()=>!controller.signal.aborted&&scope.valid(),t=port.tr;
 const state={section:'import-source' as Section,text:'',exportText:'',config:null as File|null,restoreFile:null as File|null,selectionFile:null as File|null,parsed:{tunnels:[],missing_keys:[]} as Parsed,results:null as TestResult[]|null,testing:false,security:{} as Awaited<ReturnType<ExchangePort['security']>>,securityLoaded:false,securityIssue:null as unknown,snapshots:[] as Snapshot[],snapshotsLoaded:false,snapshotsLoading:false,snapshotIssue:null as unknown,busy:false,issue:null as unknown,selection:{connections:true,remote_profiles:true,forwards:true,command_snippets:true,passwords:false} as Selection,fileVersion:0};
 let snapshotSerial=0,securitySerial=0;
 const notify=(key:string,values:Record<string,unknown>={},kind:'success'|'info'|'error'='success')=>{if(alive())port.notify(t(key,values),kind);};
 const fail=(key:string):never=>{throw new Error(t(key));};
 async function run(work:()=>Promise<void>){if(!alive()||state.busy)return;state.busy=true;state.issue=null;paint();try{await work();}catch(e){if(alive())state.issue=e;}finally{state.busy=false;state.testing=false;if(alive())paint();}}
 function ready(){if(!state.parsed.tunnels.length)fail('settings:import.parse_first');}
 function unlocked(key:string){return port.unlocked(t(key));}
 async function json<T>(url:string,options?:RequestInit){const response=await port.http(url,options);if(!response.ok)throw await port.responseError(response,t('settings:import.database_check_failed'));return await response.json() as T;}
 async function snapshotList(){const serial=++snapshotSerial;state.snapshotsLoading=true;state.snapshotIssue=null;paint();try{const result=await request<Snapshot[]>(port.api,'/api/config-snapshots',{signal:controller.signal});if(alive()&&serial===snapshotSerial){state.snapshots=result;state.snapshotsLoaded=true;}}catch(e){if(alive()&&serial===snapshotSerial)state.snapshotIssue=e;}finally{if(alive()&&serial===snapshotSerial){state.snapshotsLoading=false;paint();}}}
 async function security(){const serial=++securitySerial;state.securityIssue=null;paint();try{const value=await port.security();if(alive()&&serial===securitySerial){state.security=value;state.securityLoaded=true;}}catch(e){if(alive()&&serial===securitySerial)state.securityIssue=e;}finally{if(alive()&&serial===securitySerial)paint();}}
 function clear(){state.parsed={tunnels:[],missing_keys:[]};state.config=null;state.text='';state.results=null;state.fileVersion++;paint();}
 const question=(title:string,message:string,yes:string,danger=true,values:Record<string,unknown>={})=>ask({title:()=>t(title),message:()=>t(message,values),choices:[{value:'yes',label:()=>t(yes),danger},{value:'',label:()=>t('common:actions.cancel')}]});
 const parsed=(value:Parsed)=>{state.parsed={...value,tunnels:Array.isArray(value.tunnels)?value.tunnels:[],missing_keys:Array.isArray(value.missing_keys)?value.missing_keys:[]};state.results=null;notify(state.parsed.missing_keys.length?'settings:import.missing_keys':'settings:import.parse_success',{keys:state.parsed.missing_keys.join(', '),count:state.parsed.count??state.parsed.tunnels.length},state.parsed.missing_keys.length?'info':'success');};
 async function parseConfigText(){
  const text=state.text.trim();
  if(!text)fail('settings:import.paste_config');
  return request<Parsed>(port.api,'/api/import/parse-text',{method:'POST',body:JSON.stringify({text}),signal:controller.signal});
 }
 async function discard(token:string){await port.api('/api/restore/database/stage',{method:'DELETE',body:JSON.stringify({restore_token:token})}).catch(()=>{});}
 return {state,scope,signal:controller.signal,alive,snapshotList,security,clear,
  error:(value=state.issue)=>value?port.error(value,t('settings:import.unknown_error')):'',
  select(value:string,move=true){state.section=section(value);paint();port.heading(scope.key,state.section,move);if(state.section==='configSnapshots'&&!state.snapshotsLoaded&&!state.snapshotsLoading)void snapshotList();},
  order(index:number,value:string){if(!state.parsed.tunnels[index]||state.busy)return;state.parsed.tunnels[index]!.sort_order=validOrder(value)?Number(value):1;if(!validOrder(value))notify('settings:import.sort_invalid',{},'error');paint();},
  parse(fromFile=false){return run(async()=>{let result:Parsed;if(fromFile){const file=state.config;if(!file)fail('settings:import.select_config_file');const form=new FormData();form.append('config',file!);result=await json<Parsed>('/api/import/parse',{method:'POST',body:form,signal:controller.signal});}else{result=await parseConfigText();}if(alive())parsed(result);});},
  async previewConfig(text:string) {
   if (!alive() || state.busy) return false;
   await run(async () => {
    state.text = text;
    state.parsed = { tunnels: [], missing_keys: [] };
    state.results = null;
    paint();
    const result = await parseConfigText();
    if (alive()) parsed(result);
   });
   return true;
  },
  test(){return run(async()=>{ready();const tunnels=structuredClone(state.parsed.tunnels);state.testing=true;state.results=null;paint();const r=await request<TestResponse>(port.api,'/api/import/test',{method:'POST',body:JSON.stringify({tunnels}),signal:controller.signal});if(alive()){state.results=r.results;notify('settings:import.batch_test_complete',{ok:r.ok,failed:r.failed},r.failed?'error':'success');}});},
  save(){return run(async()=>{ready();if(!unlocked('settings:auto.config_selection_import_context'))return;const r=await request<{saved:number;errors:unknown[]}>(port.api,'/api/import/save',{method:'POST',body:JSON.stringify({tunnels:state.parsed.tunnels})});await port.reload();if(!alive())return;if(!r.errors.length)clear();notify(r.errors.length?'settings:import.import_partial':'settings:import.import_complete',{saved:r.saved,failed:r.errors.length},r.errors.length?'error':'success');});},
  bind(){return run(async()=>{ready();const parsedOwner=state.parsed,rows=parsedOwner.tunnels.map((row,i)=>({...row,binding_id:String(i),connection_id:i+1})).filter(r=>r.identity_name);if(!rows.length){notify('settings:import.no_identity_references');return;}const result=await bind(rows,'identity',{subtitleKey:'settings:import.bind_import_subtitle',finishKey:'settings:import.continue_import'},controller.signal);if(!result||!alive()||state.parsed!==parsedOwner)return;for(const binding of result){const row=parsedOwner.tunnels[Number(binding.binding_id)];if(row&&binding.identity_path){row.identity_file=binding.identity_path;row.missing_identity=false;}}parsedOwner.missing_keys=[...new Set(parsedOwner.tunnels.filter(r=>r.missing_identity).map(r=>String(r.identity_name||'')))];const remaining=parsedOwner.tunnels.filter(r=>r.missing_identity).length;notify(remaining?'settings:import.bindings_staged_with_remaining':'settings:import.bindings_staged',{count:result.length,remaining},remaining?'info':'success');});},
  exportConfig(){return run(async()=>{const r=await request<{config:string}>(port.api,'/api/export/config',{method:'POST',body:JSON.stringify({ids:[]})});if(alive()){state.exportText=r.config;notify('settings:import.config_generated');}});},
  copy(){return run(async()=>{await port.clipboard(state.exportText);notify('settings:import.copied');});},
  exportSelection(){return run(async()=>{const selection={...state.selection};if(!hasSelection(selection))fail('settings:auto.config_selection_choose');if(selection.passwords&&(await question('settings:auto.config_selection_password_title','settings:auto.config_selection_password_warning','settings:auto.config_selection_export')!=='yes'||!alive()))return;if(!alive())return;const data=await request<unknown>(port.api,'/api/config-selection/export',{method:'POST',body:JSON.stringify({selection})});if(alive()){save(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),`terma-config-${Date.now()}.terma-config.json`);notify(selection.passwords?'settings:auto.config_selection_exported_with_passwords':'settings:auto.config_selection_exported');}});},
  importSelection(){return run(async()=>{
   if(!unlocked('settings:auto.config_selection_import_context'))return;
   const file=state.selectionFile;
   if(!file)fail('settings:auto.config_selection_file');
   let payload:{selection?:Selection};
   try{payload=JSON.parse(await file!.text()) as typeof payload;}
   catch{fail('settings:auto.config_selection_invalid');}
   if(!payload!||!hasSelection(payload!.selection||{}))fail('settings:auto.config_selection_invalid');
   if(!alive())return;
   const answer=await ask({
    title:()=>t('settings:auto.config_selection_import_title'),
    message:()=>t('settings:auto.config_selection_import_confirm')+
     (payload!.selection?.passwords?'\n\n'+t('settings:auto.config_selection_import_password_warning'):''),
    choices:[{value:'yes',label:()=>t('settings:auto.config_selection_import'),danger:true},
     {value:'',label:()=>t('common:actions.cancel')}]
   });
   if(answer!=='yes'||!alive()||!unlocked('settings:auto.config_selection_import_context'))return;
   const r=await request<Record<string,number>>(port.api,'/api/config-selection/import',{
    method:'POST',body:JSON.stringify(payload!)
   });
   await port.reload();
   if(!alive())return;
   if(state.selectionFile===file){state.selectionFile=null;state.fileVersion++;}
   notify('settings:auto.config_selection_imported',{
    connections:r.connections||0,remote_profiles:r.remote_profiles||0,
    forwards:r.forwards||0,snippets:r.command_snippets||0,
    skipped:r.skipped_forwards?t('settings:auto.config_selection_skipped',{count:r.skipped_forwards}):''
   },r.skipped_forwards?'info':'success');
  });},
  database(){return run(async()=>{const answer=await ask({title:()=>t('settings:import.database_backup_title'),message:()=>t('settings:import.database_backup_message'),choices:[{value:'exclude',label:()=>t('settings:import.exclude_passwords')},{value:'include',label:()=>t('settings:import.include_passwords'),danger:true},{value:'',label:()=>t('common:actions.cancel')}]});if(!['exclude','include'].includes(answer)||!alive())return;const response=await port.http('/api/backup/database?include_passwords='+(answer==='include'?'1':'0'));if(!response.ok)throw await port.responseError(response,t('settings:import.backup_failed'));const blob=await response.blob();if(alive()){save(blob,`terma-${Date.now()}.db`);notify(answer==='include'?'settings:import.backup_with_passwords':'settings:import.backup_without_passwords');}});},
  bundle(){return run(async()=>{if(!unlocked('settings:import.bundle_download_context'))return;if(await question('settings:import.bundle_download_title','settings:import.bundle_download_confirm','settings:import.bundle_download_action',false)!=='yes'||!alive()||!unlocked('settings:import.bundle_download_context'))return;const response=await port.http('/api/backup/bundle');if(!response.ok)throw await port.responseError(response,t('settings:import.bundle_download_failed'));const blob=await response.blob();if(alive()){save(blob,`terma-backup-${Date.now()}.termabackup`);notify('settings:import.bundle_downloaded');}});},
  restore(){return run(async()=>{if(!unlocked('settings:import.database_restore_context'))return;const file=state.restoreFile;if(!file)fail('settings:import.select_database_backup');let check:RestoreCheck|null=null,bindings:Credential[]=[];try{
    check=await json<RestoreCheck>('/api/restore/database/check',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-Terma-Filename':encodeURIComponent(file!.name||'backup.db')},body:file!});if(!identifier(check.restore_token))fail('settings:import.database_check_failed');if(!alive())return;
    const result=await bind(check.connections||[],'credential',{subtitleKey:'settings:import.credential_restore_subtitle',upload_directory:check.upload_directory,password_replacement_allowed:check.password_replacement_allowed},controller.signal);if(result)bindings=result;if(!result||!alive())return;const inspected=check,remaining=unboundCount(check,bindings);
    const answer=await ask({title:()=>t('settings:import.database_restore_title'),message:()=>[t('settings:import.database_restore_confirm'),remaining?t('settings:import.unbound_warning',{count:remaining}):'',inspected.encrypted_bundle?t('settings:import.encrypted_bundle_warning'):(!inspected.encrypted_bundle&&inspected.connections.some(r=>r.identity_encrypted||r.password_encrypted))?t('settings:import.encrypted_without_metadata_warning'):''].filter(Boolean).join('\n\n'),choices:[{value:'yes',label:()=>t('settings:import.database_restore_action'),danger:true},{value:'',label:()=>t('common:actions.cancel')}]});if(answer!=='yes'||!alive()||!unlocked('settings:import.database_restore_context'))return;
    const response=await json<{unresolved_identities?:unknown[];encrypted_bundle?:boolean}>('/api/restore/database',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({restore_token:check.restore_token,credential_bindings:bindings})});await port.reload();if(!alive())return;if(state.restoreFile===file){state.restoreFile=null;state.fileVersion++;}const count=response.unresolved_identities?.length||0;notify(response.encrypted_bundle?'settings:import.bundle_restored':'settings:import.database_restored',{suffix:count?t('settings:import.restored_unbound_suffix',{count}):''});void snapshotList();
   }finally{bindings.forEach(b=>{b.password='';});bindings.length=0;if(check?.restore_token)await discard(check.restore_token);}});},
  createSnapshot(){return run(async()=>{await port.api('/api/config-snapshots',{method:'POST',body:JSON.stringify({reason:'手动快照'})});notify('settings:import.snapshot_created');if(alive())await snapshotList();});},
  snapshot(id:string,restore=false){return run(async()=>{if(!identifier(id)||!state.snapshots.some(s=>s.id===id))return;if(restore&&!unlocked('settings:import.snapshot_restore_context'))return;const stem=restore?'snapshot_restore':'snapshot_delete';if(await question('settings:import.'+stem+'_title','settings:import.'+stem+'_confirm',restore?'settings:import.snapshot_restore_action':'common:actions.delete')!=='yes'||!alive()||(restore&&!unlocked('settings:import.snapshot_restore_context')))return;await port.api('/api/config-snapshots/'+encodeURIComponent(id)+(restore?'/restore':''),{method:restore?'POST':'DELETE'});if(restore){await port.reload();notify('settings:import.snapshot_restored');}if(alive())await snapshotList();});},
  dispose(){controller.abort();snapshotSerial++;securitySerial++;state.config=null;state.selectionFile=null;state.restoreFile=null;state.text='';state.exportText='';state.parsed={tunnels:[],missing_keys:[]};state.results=null;}
 };
}
