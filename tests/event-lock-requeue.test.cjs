// A download holds a path's lock while it appends chunk after chunk, and each append fires a modify
// event. Those events must not each try the lock and requeue themselves (that flooded the 1000-line log
// with lock failures); the path keeps one pending event, which runs once the lock is free.
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const ts=require('typescript');
const root=path.join(__dirname,'..');
const load=(rel,ctx)=>{const m={exports:{}};const code=ts.transpileModule(fs.readFileSync(path.join(root,rel),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;vm.runInNewContext(code,{module:m,exports:m.exports,...ctx});return m.exports;};
let now=0;const timers=new Map();let nextId=1;
const window={setTimeout:(fn,ms)=>{const id=nextId++;timers.set(id,{at:now+ms,fn});return id;},clearTimeout:id=>timers.delete(id),addEventListener(){},removeEventListener(){}};
async function advance(ms){const end=now+ms;for(;;){let best=null;for(const [id,t] of timers)if(t.at<=end&&(!best||t.at<best[1].at))best=[id,t];if(!best)break;timers.delete(best[0]);now=best[1].at;best[1].fn();for(let i=0;i<20;i++)await Promise.resolve();}now=end;}
const logs=[];const dump=(...a)=>logs.push(a.join(' '));
const {LockManager}=load('src/lib/sync/lock_manager.ts',{require:()=>({dump,sleep:async()=>{}})});
class TFile{constructor(p){this.path=p;}}class TFolder{}
let modifies=0;
const {EventManager}=load('src/lib/utils/events_manager.ts',{console,window,require:id=>{
 if(id==='obsidian')return{TFile,TFolder,Platform:{},Menu:class{},MenuItem:class{},normalizePath:p=>p};
 if(id.includes('operator_file'))return{fileModify:async()=>{modifies++;},fileDelete:async()=>{},fileRename:async()=>{},fileDeleteByPath:async()=>{}};
 if(id.includes('operator_note'))return{noteModify:async()=>{},noteDelete:async()=>{},noteRename:async()=>{},noteDeleteByPath:async()=>{}};
 if(id.includes('operator_folder'))return{folderModify:async()=>{},folderDelete:async()=>{},folderRename:async()=>{}};
 if(id.includes('helpers'))return{dump,isPathInConfigSyncDirs:()=>false};
 return{$:k=>k,NoteHistoryModal:class{},ShareModal:class{}};
}});
(async()=>{
 const lockManager=new LockManager();
 const plugin={lockManager,websocket:{isAuth:true},settings:{syncUpdateDelay:0,manualSyncEnabled:false,readonlySyncEnabled:false}};
 const em=new EventManager(plugin);
 const file=new TFile('big.wav');
 // The download holds the lock while 168 chunks are appended.
 let release;const held=lockManager.withLock('big.wav',()=>new Promise(r=>{release=r;}));
 await Promise.resolve();
 assert.equal(lockManager.isLocked('big.wav'),true);
 logs.length=0;
 for(let i=0;i<168;i++){em.watchModify(file);await advance(30);}
 assert.equal(logs.filter(l=>l.includes('Failed to acquire lock')).length,0,'no lock failures logged while the path is busy');
 assert.ok(logs.length<=2,`a few lines at most, got ${logs.length}`);
 assert.equal(timers.size,1,'one pending event for the path');
 assert.equal(modifies,0);
 release();await held;
 await advance(5000);
 assert.equal(modifies,1,'the pending event runs exactly once after the lock is free');
 assert.equal(timers.size,0);
 // Uncontested events still run right away.
 em.watchModify(new TFile('small.png'));await advance(0);
 assert.equal(modifies,2);
 // A modify event while the WebSocket is not authenticated is kept and runs once it is.
 plugin.websocket.isAuth=false;
 em.watchModify(new TFile('offline.png'));await advance(5000);
 assert.equal(modifies,2,'nothing runs while not authenticated');
 plugin.websocket.isAuth=true;await advance(1000);
 assert.equal(modifies,3,'the kept event runs after authentication');
 // Event registration waits for the hash manager instead of giving up for the session.
 let ready=false;const registered=[];
 const p2={...plugin,fileHashManager:{isReady:()=>ready},registerEvent:e=>registered.push(e),registerDomEvent(){},registerInterval(){},register(){},
   app:{vault:{on:()=>'vault-event'},workspace:{on:()=>'ws-event'},metadataCache:{on:()=>'mc-event'}}};
 const em2=new EventManager(p2);
 em2.registerEvents();
 assert.equal(registered.length,0,'not registered while the hash manager loads');
 ready=true;
 await advance(1000);
 assert.ok(registered.length>0,'registered once the hash manager is ready');
 console.log('event lock requeue tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
