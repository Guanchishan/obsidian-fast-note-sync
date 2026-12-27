// Attachment conflicts: when this device changed a file and another device changed the server's version,
// neither side may silently replace the other. The local version is kept as a conflict copy and the
// server's version is downloaded. Runs the real handlers against an in-memory vault.
const assert=require('node:assert/strict');
const { loadTsModule }=require('./helpers/load_ts.cjs');
const noop=()=>{};
class TFile{constructor(p,bytes,mtime){this.path=p;this.bytes=bytes;this.stat={size:bytes.length,ctime:1,mtime};}}
let serverInfo=null,serverError=null,localHash=null,legacy=[];
class HttpApiService{constructor(){}async getFileInfo(){if(serverError)throw serverError;return serverInfo;}}
const logs=[];
const helpers={dump:noop,dumpError:noop,isLargeBinarySyncRisk:()=>false,isPathExcluded:()=>false,checkAndNotifyCaseConflict:()=>false,
 hashArrayBuffer:async b=>'h'+new Uint8Array(b)[0],getPluginDir:()=>'.obsidian/plugins/fns',logMemorySnapshot:noop,hashContent:p=>String(p.length),
 hashFileWithStat:async(_app,p)=>({hash:localHash,mtime:900,size:1}),hashFileAsync:async()=>localHash,getSafeCtime:()=>1,sleep:async()=>{},hashFileLegacyVariants:async()=>legacy,configAddPathExcluded:noop,notifySyncFailureOnce:noop};
const m={exports:loadTsModule('src/lib/sync/operator_file.ts',{
 fallbackEmpty:true,
 globals:{window:{setTimeout:()=>1,clearTimeout:noop}},
 mocks:id=>{
 if(id==='obsidian')return{TFile,normalizePath:p=>p,Platform:{isMobile:false}};
 if(id.endsWith('/utils/helpers'))return helpers;
 if(id.includes('http_api_service'))return{HttpApiService};
 if(id.includes('sync_log_manager'))return{SyncLogManager:{getInstance:()=>({addLog:(...a)=>logs.push(a),addOrUpdateLog:noop})}};
 if(id.includes('remote_path_guard'))return{blockAliasedRemoteMutation:()=>false};
 if(id.includes('file_cloud_preview'))return{};
 if(id.includes('i18n/lang'))return{$:k=>k};
 return undefined;
}},{appendSource:'export {handleFileChunkDownloadComplete as testComplete, captureDownloadGuard as testCapture};'})};
function fixture(p){
 const files=new Map(),copies=[],adapterCopies=[],sent=[],stored=new Map(),hashes=new Map(),synced=new Map();
 const plugin={settings:{syncEnabled:true,cloudPreviewEnabled:false,vault:'v'},syncState:{activeSyncContext:'ctx',pendingFilePushPageIndex:new Map(),announcedUploads:new Map()},
  isIgnoredFile:()=>false,pendingUploadHashes:new Map(),pendingDeleteFilePaths:new Set(),pendingFileDeleteAcks:new Set(),fileDownloadSessions:new Map(),lastSyncMtime:new Map([[p,500]]),downloadedFilesCount:0,totalFilesToDownload:0,
  app:{vault:{configDir:'.obsidian',getFileByPath:x=>files.get(x),getFolderByPath:()=>({}),createFolder:async()=>{},
   copy:async(f,to)=>{copies.push(to);files.set(to,new TFile(to,[...f.bytes],f.stat.mtime));},
   modifyBinary:async(f,b,o)=>{f.bytes=[...new Uint8Array(b)];f.stat.mtime=o?.mtime??f.stat.mtime;},
   createBinary:async(x,b)=>{files.set(x,new TFile(x,[...new Uint8Array(b)],50));},
   adapter:{stat:async x=>{const f=files.get(x);return f?{...f.stat,type:'file'}:null;},exists:async()=>false,mkdir:async()=>{},copy:async(a,b)=>adapterCopies.push([a,b])}}},
  lockManager:{withLock:async(_p,fn)=>fn()},addIgnoredFile:noop,removeIgnoredFile:noop,
  localStorageManager:{getMetadata:()=>0,setMetadata:noop,savePending:(k,v)=>stored.set(k,[...v]),loadPending:k=>new Map(stored.get(k)||[]),clearPending:k=>stored.delete(k)},
  fileHashManager:{getPathHash:x=>synced.get(x)??null,getValidHash:(x,mt,sz)=>{const h=hashes.get(x);return h&&h.mtime===mt&&h.size===sz?h.hash:null;},setFileHash:(x,h,mt,sz)=>{hashes.set(x,{hash:h,mtime:mt,size:sz});synced.set(x,h);}},
  concurrencyLimiter:{waitForSlot:async()=>true,releaseSlot:noop},websocket:{SendMessage:async(type,data)=>{sent.push([type,data]);}},
  recordSyncCompleted:noop,progressTracker:{recordDownloadComplete:noop},fileSyncTasks:{failed:0}};
 return{plugin,files,copies,adapterCopies,sent,synced,hashes};
}
(async()=>{
 const conflictName=/^pic\.conflict\.\d{14}\.png$/;
 // 1. Upload side: local h2 over base h1, server has h3 from another device.
 {const f=fixture('pic.png');f.files.set('pic.png',new TFile('pic.png',[2],900));f.synced.set('pic.png','h1');localHash='h2';
  serverInfo={path:'pic.png',contentHash:'h3',mtime:5800,size:1,ctime:1};serverError=null;
  await m.exports.fileModify(f.files.get('pic.png'),f.plugin,true);
  assert.equal(f.copies.length,1,'local version kept');assert.match(f.copies[0],conflictName);
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadCheck').length,0,'server version not overwritten');
  assert.equal(f.sent.filter(x=>x[0]==='FileChunkDownload').length,1,'server version requested');
  assert.equal(f.plugin.pendingUploadHashes.has('pic.png'),false);
  // A second pass for the same pair (failed download) does not copy again.
  await m.exports.fileModify(f.files.get('pic.png'),f.plugin,true);
  assert.equal(f.copies.length,1,'no second copy for the same conflict');}
 // 2. Server unchanged since the last sync: plain upload.
 for(const [name,info,err] of [['server at base',{path:'pic.png',contentHash:'h1',mtime:5800,size:1},null],['same mtime, other hash format',{path:'pic.png',contentHash:'hX',mtime:500,size:1},null],['lookup failed',null,new Error('offline')]]){
  const f=fixture('pic.png');f.files.set('pic.png',new TFile('pic.png',[2],900));f.synced.set('pic.png','h1');localHash='h2';serverInfo=info;serverError=err;
  await m.exports.fileModify(f.files.get('pic.png'),f.plugin,true);
  assert.equal(f.copies.length,0,name+': no copy');
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadCheck').length,1,name+': uploads as before');}
 // 3. JSON data files keep their copy in this plugin's folder.
 {const p='side-note-data/a.json';const f=fixture(p);f.files.set(p,new TFile(p,[2],900));f.synced.set(p,'h1');localHash='h2';
  serverInfo={path:p,contentHash:'h3',mtime:5800,size:1};serverError=null;
  await m.exports.fileModify(f.files.get(p),f.plugin,true);
  assert.equal(f.copies.length,0);assert.equal(f.adapterCopies.length,1);
  assert.match(f.adapterCopies[0][1],/^\.obsidian\/plugins\/fns\/conflict-files\/side-note-data__a\.conflict\.\d{14}\.json$/);}
 // 4. Download side: an unsynced local change is kept before the server's version is written.
 for(const [name,local,expectCopy] of [['unsynced local change','h2',true],['unchanged local file','h1',false]]){
  const f=fixture('pic.png');const file=new TFile('pic.png',[local==='h1'?1:2],local==='h1'?500:9000);f.files.set('pic.png',file);f.synced.set('pic.png','h1');
  if(local==='h1')f.hashes.set('pic.png',{hash:'h1',mtime:500,size:1});localHash=local;
  const s={commitGuard:await m.exports.testCapture(f.plugin,'pic.png'),path:'pic.png',sessionId:'a',contentHash:'h4',ctime:1,mtime:60,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([3]).buffer]]),pageIndex:1};
  f.plugin.fileDownloadSessions.set('a',s);
  await m.exports.testComplete(s,f.plugin);
  assert.equal(f.copies.length,expectCopy?1:0,name+': copy');
  if(expectCopy){assert.match(f.copies[0],conflictName);assert.deepEqual(f.files.get(f.copies[0]).bytes,[2],'the copy holds the local version');}
  assert.deepEqual(f.files.get('pic.png').bytes,[3],name+': server version written');}
 // 5. Download side, old-algorithm records (2.4.0.10 made needless copies of big recordings this way):
 // the local file is the server's version, but its new-algorithm hash matches neither the stored base nor the server.
 for(const [name,stat,variants] of [['same size and mtime as the server',{mtime:60},[]],['legacy hash equals the base',{mtime:9000},['hOLD']],['legacy hash equals the server',{mtime:9000},['h4']]]){
  const f=fixture('rec.mp4');const file=new TFile('rec.mp4',[2],stat.mtime);f.files.set('rec.mp4',file);f.synced.set('rec.mp4','hOLD');localHash='hNEW';legacy=variants;
  f.plugin.lastSyncMtime=new Map();
  const s={commitGuard:await m.exports.testCapture(f.plugin,'rec.mp4'),path:'rec.mp4',sessionId:'b',contentHash:'h4',ctime:1,mtime:60,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([3]).buffer]]),pageIndex:1};
  f.plugin.fileDownloadSessions.set('b',s);
  await m.exports.testComplete(s,f.plugin);
  assert.equal(f.copies.length,0,name+': no conflict copy');
  assert.deepEqual(f.files.get('rec.mp4').bytes,[3],name+': server version written');}
 legacy=[];
 // A real local change on a big file is still kept.
 {const f=fixture('rec.mp4');f.files.set('rec.mp4',new TFile('rec.mp4',[2],9000));f.synced.set('rec.mp4','hOLD');localHash='hNEW';legacy=['hOTHER'];
  f.plugin.lastSyncMtime=new Map();
  const s={commitGuard:await m.exports.testCapture(f.plugin,'rec.mp4'),path:'rec.mp4',sessionId:'c',contentHash:'h4',ctime:1,mtime:60,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([3]).buffer]]),pageIndex:1};
  f.plugin.fileDownloadSessions.set('c',s);
  await m.exports.testComplete(s,f.plugin);
  assert.equal(f.copies.length,1,'real change: copy kept');}
 legacy=[];
 // 6. Upload side after a full sync (2.5.1.1 made copies of unchanged big files this way):
 // the server's record is the same version, only stored with an older hash algorithm or with whole-second mtimes.
 for(const [name,info,variants] of [['server hash is the legacy hash of this content',{path:'pic.png',contentHash:'h3',mtime:5800,size:1,ctime:1},['h3']],['same size, mtime differs only in precision',{path:'pic.png',contentHash:'h3',mtime:922,size:1,ctime:1},[]]]){
  const f=fixture('pic.png');f.files.set('pic.png',new TFile('pic.png',[2],900));f.synced.set('pic.png','h1');localHash='h2';legacy=variants;
  f.plugin.lastSyncMtime=new Map();serverInfo=info;serverError=null;
  await m.exports.fileModify(f.files.get('pic.png'),f.plugin,true);
  assert.equal(f.copies.length,0,name+': no conflict copy');
  assert.equal(f.sent.filter(x=>x[0]==='FileChunkDownload').length,0,name+': server version not requested');
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadCheck').length,1,name+': uploads as before');}
 legacy=[];
 // 7. Download side: the cached hash for this stat is stale, but the content is already the incoming version.
 {const f=fixture('pic.png');f.files.set('pic.png',new TFile('pic.png',[2],9000));f.synced.set('pic.png','h1');
  f.hashes.set('pic.png',{hash:'hSTALE',mtime:9000,size:1});localHash='h4';f.plugin.lastSyncMtime=new Map();
  const s={commitGuard:await m.exports.testCapture(f.plugin,'pic.png'),path:'pic.png',sessionId:'d',contentHash:'h4',ctime:1,mtime:60,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([3]).buffer]]),pageIndex:1};
  f.plugin.fileDownloadSessions.set('d',s);
  await m.exports.testComplete(s,f.plugin);
  assert.equal(f.copies.length,0,'stale cache: no conflict copy');}
 // 8. Download side: same size, incoming mtime has milliseconds the local file system dropped.
 {const f=fixture('scan.png');f.files.set('scan.png',new TFile('scan.png',[2],9000));f.synced.set('scan.png','h1');localHash='h2';f.plugin.lastSyncMtime=new Map();
  const s={commitGuard:await m.exports.testCapture(f.plugin,'scan.png'),path:'scan.png',sessionId:'e',contentHash:'h4',ctime:1,mtime:9022,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([3]).buffer]]),pageIndex:1};
  f.plugin.fileDownloadSessions.set('e',s);
  await m.exports.testComplete(s,f.plugin);
  assert.equal(f.copies.length,0,'precision only: no conflict copy');}
 // 9. The server already holds exactly this content: record it, don't announce it (the server would answer the
 // upload check without a path, and the upload would end as "acknowledgement unavailable").
 for(const [name,base] of [['new to this device',null],['changed since the last sync, server has the same change','h1']]){
  const f=fixture('doc.pdf');f.files.set('doc.pdf',new TFile('doc.pdf',[2],9000));if(base)f.synced.set('doc.pdf',base);localHash='h2';
  f.plugin.lastSyncMtime=new Map();serverInfo={path:'doc.pdf',contentHash:'h2',mtime:7000,size:1,ctime:1};serverError=null;
  await m.exports.fileModify(f.files.get('doc.pdf'),f.plugin,true);
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadCheck').length,0,name+': not announced');
  assert.equal(f.copies.length,0,name+': no copy');
  assert.equal(f.synced.get('doc.pdf'),'h2',name+': recorded as synced');
  assert.equal(f.plugin.pendingUploadHashes.has('doc.pdf'),false,name+': nothing pending');}
 // 10. New file the server doesn't have, or the lookup fails: announced as before.
 for(const [name,info,err] of [['not on the server',null,new Error('HTTP 404')],['server has other content',{path:'doc.pdf',contentHash:'h9',mtime:7000,size:1,ctime:1},null]]){
  const f=fixture('doc.pdf');f.files.set('doc.pdf',new TFile('doc.pdf',[2],9000));localHash='h2';serverInfo=info;serverError=err;
  await m.exports.fileModify(f.files.get('doc.pdf'),f.plugin,true);
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadCheck').length,1,name+': announced');}
 console.log('attachment conflict tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
