// 被打断的下载留下的残缺文件（大小是 512 KiB 的整数倍、比服务端版本小）不会被上传，而是重新下载服务端版本。
// A truncated leftover of an interrupted download (a whole multiple of 512 KiB, smaller than the server's
// version) is never uploaded; the server's version is downloaded again. In-memory vault, no network.
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const ts=require('typescript');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'src/lib/sync/operator_file.ts'),'utf8')+'\nexport {handleFileChunkDownloadComplete as testComplete, captureDownloadGuard as testCapture};\n';
const transpiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const noop=()=>{};
class TFile{constructor(p,bytes,mtime){this.path=p;this.bytes=bytes;this.stat={size:bytes.length,ctime:1,mtime};}}
let serverInfo=null,serverError=null,localHash=null,legacy=[];
class HttpApiService{constructor(){}async getFileInfo(){if(serverError)throw serverError;return serverInfo;}}
const logs=[];
const helpers={dump:noop,dumpError:noop,isLargeBinarySyncRisk:()=>false,isPathExcluded:()=>false,checkAndNotifyCaseConflict:()=>false,
 hashArrayBuffer:async b=>'h'+new Uint8Array(b)[0],getPluginDir:()=>'.obsidian/plugins/fns',logMemorySnapshot:noop,hashContent:p=>String(p.length),
 hashFileWithStat:async(_app,p)=>({hash:localHash,mtime:900,size:1}),hashFileAsync:async()=>localHash,getSafeCtime:()=>1,sleep:async()=>{},hashFileLegacyVariants:async()=>legacy,configAddPathExcluded:noop};
const m={exports:{}};
vm.runInNewContext(transpiled,{module:m,exports:m.exports,console,Uint8Array,ArrayBuffer,Map,Set,Date,JSON,AbortController,
 window:{setTimeout:()=>1,clearTimeout:noop},require:id=>{
 if(id==='obsidian')return{TFile,normalizePath:p=>p,Platform:{isMobile:false}};
 if(id==='../utils/helpers')return helpers;
 if(id.includes('http_api_service'))return{HttpApiService};
 if(id.includes('sync_log_manager'))return{SyncLogManager:{getInstance:()=>({addLog:(...a)=>logs.push(a),addOrUpdateLog:noop})}};
 if(id.includes('remote_path_guard'))return{blockAliasedRemoteMutation:()=>false};
 return {};
}});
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
 const MiB=1024*1024;
 const p='rec.mp4';
 const make=(size)=>{const f=fixture(p);const file=new TFile(p,[2],900);file.stat.size=size;f.files.set(p,file);f.synced.set(p,'h1');localHash='h2';return f;};
 const uploads=f=>f.sent.filter(x=>x[0]==='FileUploadCheck').length;
 const downloads=f=>f.sent.filter(x=>x[0]==='FileChunkDownload').length;
 // 1. Local edit path: 3 MiB leftover of a 129 MB recording
 {const f=make(3*MiB);serverInfo={path:p,contentHash:'h1',mtime:500,size:129003223,ctime:1};serverError=null;
  await m.exports.fileModify(f.files.get(p),f.plugin,true);
  assert.equal(uploads(f),0,'leftover not uploaded');assert.equal(downloads(f),1,'server version requested');}
 // 2. Server-driven upload request for the same leftover
 {const f=make(121*MiB);serverInfo={path:p,contentHash:'h1',mtime:500,size:141222346,ctime:1};serverError=null;
  await m.exports.receiveFileUpload({path:p,pathHash:'x',sessionId:'s1',chunkSize:512*1024,pageIndex:0},f.plugin);
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadChunk'||x[0]==='FileUploadCheck').length,0,'no upload');
  assert.equal(downloads(f),1,'server version requested');}
 // 3. Server unreachable: nothing is uploaded this time
 {const f=make(4*MiB);serverInfo=null;serverError=new Error('offline');
  await m.exports.fileModify(f.files.get(p),f.plugin,true);
  assert.equal(uploads(f),0,'held back while the server cannot be asked');assert.equal(downloads(f),0);}
 // 4. Server version is not larger: a normal upload
 for(const [name,info] of [['same size',{path:p,contentHash:'h1',mtime:800,size:4*MiB}],['no server record',null]]){
  const f=make(4*MiB);serverInfo=info;serverError=null;
  await m.exports.fileModify(f.files.get(p),f.plugin,true);
  assert.equal(uploads(f),1,name+': uploads');}
 // 5. Size not a multiple of 512 KiB: no server lookup needed, uploads as before
 {const f=make(129003223);serverInfo={path:p,contentHash:'h1',mtime:800,size:200000000};serverError=null;
  await m.exports.fileModify(f.files.get(p),f.plugin,true);
  assert.equal(uploads(f),1,'ordinary size uploads');}
 // 6. Downloading the server's version over a leftover makes no conflict copy of the leftover
 {const f=make(3*MiB);legacy=[];f.plugin.lastSyncMtime=new Map();
  const s={commitGuard:await m.exports.testCapture(f.plugin,p),path:p,sessionId:'d',contentHash:'h9',ctime:1,mtime:60,lastTime:1000,size:129003223,totalChunks:1,chunks:new Map([[0,Uint8Array.from([3]).buffer]]),pageIndex:1};
  f.plugin.fileDownloadSessions.set('d',s);
  await m.exports.testComplete(s,f.plugin);
  assert.equal(f.copies.length,0,'no conflict copy of the leftover');}
 console.log('truncated leftover tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
