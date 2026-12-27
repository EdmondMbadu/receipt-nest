const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const Module=require('node:module');
const sharp=require('sharp');

test('bootstrap isolates workers while preserving full discovery and other function entry points',()=>{
  for(const target of ['', 'processReceipt','processAdminReceiptRetry','generateAiInsights']){
    const script=`const M=require('node:module'),a=M._load;let calls=[];M._load=function(r,p,m){if(r==='firebase-admin')return{apps:[],initializeApp:()=>calls.push('admin'),firestore:()=>({settings:()=>{}})};if(r==='firebase-functions')return{setGlobalOptions:()=>{}};if(r==='./receipt-processor'){calls.push('worker');return{processReceipt:1,processAdminReceiptRetry:2}};if(r==='./index'){calls.push('all');return{originalExports:3}};return a.apply(this,arguments)};const result=require('./lib/bootstrap');console.log(JSON.stringify({calls,keys:Object.keys(result)}));`;
    const result=spawnSync(process.execPath,['-e',script],{cwd:path.join(__dirname,'..'),encoding:'utf8',env:{...process.env,FUNCTION_TARGET:target}});
    assert.equal(result.status,0,result.stderr);
    const value=JSON.parse(result.stdout.trim());
    if(target.startsWith('process')){assert.deepEqual(value.keys,[target]);assert.deepEqual(value.calls,['admin','worker']);}
    else {assert.deepEqual(value.keys,['originalExports']);assert.deepEqual(value.calls,['all']);}
  }
});

test('worker retains extraction and validation contracts for originals, failures and HEIC conversion',async t=>{
  const admin=require('firebase-admin');
  if(!admin.apps.length)admin.initializeApp({projectId:'demo-receipt-speed',storageBucket:'receipt-nest.firebasestorage.app'});
  const logger=require('firebase-functions').logger;
  const logs=[];
  for(const key of ['info','warn','error']){const old=logger[key];logger[key]=(...args)=>logs.push(args);t.after(()=>logger[key]=old);}
  let current,models=0;
  const originalLoad=Module._load;
  Module._load=function(request,parent,isMain){
    if(request==='@google-cloud/vertexai')return{VertexAI:class{
      constructor(){models++;}
      getGenerativeModel(config){return{generateContent:async request=>{
        current.requests.push({config,request});
        if(current.failStorage&&request.contents[0].parts[0].fileData)throw new Error(current.failStorage);
        if(current.modelError&&(current.failures===undefined||current.failures-->0))throw new Error(current.modelError);
        return{response:{candidates:[{content:{parts:[{text:current.response}]}}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:10,totalTokenCount:20}}};
      }}};
    }};
    if(request==='./receipt-processing-state'&&parent?.filename.endsWith('receipt-processor.js'))return{
      claimReceiptAttempt:async()=>current.claim===false?null:current.input,
      finishReceiptAttempt:async(ref,id,input,retry,proposed,failure)=>{current.result={proposed,failure};},
    };
    if(request==='./receipt-scan-storage'&&parent?.filename.endsWith('receipt-processor.js'))return{
      ...require('../lib/receipt-scan-storage'),
      saveReceiptScan:async(ref,bucket,id,path,bytes)=>{
        current.scan={id,path,bytes};
        if(current.holdScan)await current.holdScan;
        if(current.scanError)throw new Error('Scan storage failed');
      },
    };
    return originalLoad.apply(this,arguments);
  };
  const worker=require('../lib/receipt-processor');
  const legacy=process.env.RECEIPT_LEGACY_MODULE?require(process.env.RECEIPT_LEGACY_MODULE):null;
  Module._load=originalLoad;
  const db=admin.firestore(),storage=admin.storage();
  const oldCollection=db.collection,oldBucket=storage.bucket;
  db.collection=()=>({get:async()=>({docs:[]}),add:async()=>({id:'merchant-created'})});
  storage.bucket=()=>({name:'receipt-nest.firebasestorage.app',file:()=>({download:async()=>{current.downloads++;return[current.bytes];}})});
  t.after(()=>{db.collection=oldCollection;storage.bucket=oldBucket;});
  const normal={total:12.5,merchant:'Corner Cafe',date:'2026-08-14',currency:'USD',category:'Restaurants & Dining'};
  async function run(api,changes={}){
    current={requests:[],downloads:0,bytes:Buffer.from('unchanged original file'),response:JSON.stringify(normal),input:{userId:'u',file:{storagePath:'users/u/receipts/original.jpg',mimeType:'image/jpeg'}},...changes};
    await api.processReceipt.run({id:'attempt',time:new Date().toISOString(),params:{userId:'u',receiptId:'r1'},data:{}});
    return current;
  }
  for(const mime of ['image/jpeg','image/png','image/webp','application/pdf']){
    await t.test(`original ${mime} preserves exact bytes, request and extracted result`,async()=>{
      const input={userId:'u',file:{storagePath:'users/u/receipts/original_1',mimeType:mime}};
      const before=legacy?await run(legacy,{input}):null;
      const after=await run(worker,{input});
      assert.equal(after.downloads,1);assert.equal(after.requests.length,1);
      if(mime==='application/pdf')assert.equal(after.scan,undefined);
      else assert.deepEqual(after.scan,{id:'attempt',path:input.file.storagePath,bytes:after.bytes});
      const request=after.requests[0];
      assert.deepEqual(request.config,{model:'gemini-2.5-flash',generationConfig:{temperature:.1,maxOutputTokens:1024,responseMimeType:'application/json'}});
      assert.deepEqual(request.request.contents[0].parts[0],{inlineData:{mimeType:mime,data:after.bytes.toString('base64')}});
      assert.equal(after.result.failure,undefined);
      assert.equal(after.result.proposed.totalAmount,12.5);assert.equal(after.result.proposed.currency,'USD');assert.equal(after.result.proposed.date,'2026-08-14');
      assert.equal(after.result.proposed.merchant.canonicalName,'Corner Cafe');assert.equal(after.result.proposed.category.id,'restaurants');
      if(before){assert.deepEqual(after.result,before.result);assert.equal(request.request.contents[0].parts[1].text,before.requests[0].request.contents[0].parts[1].text);}
    });
  }
  await t.test('commits validated fields before a slow scan and keeps the worker alive until it finishes', async()=>{
    const {promise,resolve}=Promise.withResolvers();
    let finished=false;
    const work=run(worker,{holdScan:promise}).then(()=>{finished=true;});
    try {
      await new Promise(done=>setImmediate(done));
      assert.ok(current.scan);
      assert.equal(current.result?.proposed.totalAmount,12.5);
      assert.equal(finished,false);
    } finally {
      resolve();
      await work;
    }
    assert.ok(logs.some(([label,fields])=>label==='Receipt processing timing'&&fields.resultMs>=0&&fields.resultMs<=fields.workerMs));
  });
  await t.test('optional scan failures do not block original extraction and opt-outs skip scans', async()=>{
    const after=await run(worker,{scanError:true});
    assert.ok(after.scan);
    assert.equal(after.result.failure,undefined);
    assert.equal(after.result.proposed.totalAmount,12.5);
    for(const change of [
      {file:{...after.input.file,scanEnabled:false}},
      {email:{ingestMode:'attachment'}},
      {scan:{storagePath:'users/u/receipts/existing.jpg'}},
      {sourceBundle:{page:1}},
    ]){
      const value=await run(worker,{input:{...after.input,...change}});
      assert.equal(value.scan,undefined);
      assert.equal(value.requests.length,1);
    }
  });
  await t.test('receipt deletion removes only its own generated scan', async()=>{
    const {createHash,randomUUID}=require('node:crypto');
    const key=createHash('sha256').update('r1').digest('hex');
    const path=`users/u/receipts/scan_${key}_${randomUUID()}.jpg`;
    const deleted=[];
    const previous=storage.bucket;
    storage.bucket=()=>({file:name=>({delete:async options=>deleted.push({name,options})})});
    try {
      for(const candidate of [undefined,'users/u/receipts/photo.jpg',path.replace('users/u/','users/other/'),path]){
        await worker.cleanupReceiptScan.run({params:{userId:'u',receiptId:'r1'},data:{get:()=>candidate}});
      }
      assert.deepEqual(deleted,[{name:path,options:{ignoreNotFound:true}}]);
    } finally {
      storage.bucket=previous;
    }
  });
  await t.test('paid invoices retain the completed payment and date instead of the zero balance or issue date', async () => {
    const after = await run(worker, {
      input: {userId:'u', source:'email', email:{ingestMode:'attachment'}, file:{storagePath:'users/u/receipts/invoice.pdf',mimeType:'application/pdf'}},
      response: JSON.stringify({total:19.95,totalEvidence:'Payments $19.95',balanceDue:0,
        merchant:'Example Mail',date:'2026-12-03',dateEvidence:'Electronic 03-Dec-2026 CreditCard $19.95',
        currency:'USD',category:'Subscriptions'}),
    });
    assert.equal(after.requests.length, 1);
    const prompt = after.requests[0].request.contents[0].parts[1].text;
    assert.match(prompt, /Read every page/);
    assert.match(prompt, /Balance Due\/Amount Due is the unpaid remainder, not the payment/);
    assert.match(prompt, /Prefer the completed payment's date/);
    assert.equal(after.result.proposed.totalAmount, 19.95);
    assert.equal(after.result.proposed.date, '2026-12-03');
    assert.equal(after.result.proposed.extraction.totalAmount.rawText, 'Payments $19.95');
    assert.equal(after.result.proposed.extraction.date.rawText, 'Electronic 03-Dec-2026 CreditCard $19.95');
    const empty = await run(worker, {response:JSON.stringify({total:0,balanceDue:0,merchant:'Example Mail'})});
    assert.equal(empty.result.proposed.totalAmount, undefined);
  });
  // A busy model did no work, so it is asked again, a limited number of times. Other errors are final.
  for(const [message,requests] of [['429 quota exceeded',3],['503 unavailable',3],['GCS read deadline exceeded',1],['400 invalid argument',1]])await t.test(message,async()=>{
    const value=await run(worker,{modelError:message});
    assert.equal(value.requests.length,requests);assert.equal(value.downloads,1);assert.ok(value.result.failure);
  });
  await t.test('a receipt survives a busy moment without the customer noticing',async()=>{
    const value=await run(worker,{modelError:'[429 Too Many Requests] Resource exhausted',failures:1});
    assert.equal(value.requests.length,2);assert.equal(value.downloads,1);
    assert.equal(value.result.failure,undefined);assert.equal(value.result.proposed.totalAmount,12.5);
  });
  for(const response of ['{broken','',JSON.stringify({merchant:'Corner Cafe',date:'2026-08-14',currency:'USD'})])await t.test('partial or malformed extraction preserves the existing result/failure',async()=>{
    const before=legacy?await run(legacy,{response}):null;
    const after=await run(worker,{response});
    assert.equal(after.requests.length,1);assert.equal(after.downloads,1);
    if(before)assert.deepEqual(after.result,before.result);
    else if(response.startsWith('{"merchant'))assert.equal(after.result.proposed.totalAmount,undefined);
    else assert.ok(after.result.failure);
  });
  await t.test('HEIC conversion still yields the same JPEG bytes and settings',async()=>{
    const bytes=await sharp({create:{width:16,height:16,channels:3,background:'white'}}).png().toBuffer();
    const input={userId:'u',file:{storagePath:'users/u/receipts/original.heic',mimeType:'image/heic'}};
    const before=legacy?await run(legacy,{input,bytes}):null;
    const after=await run(worker,{input,bytes});
    assert.equal(after.downloads,1);assert.equal(after.requests.length,1);
    assert.equal(after.requests[0].request.contents[0].parts[0].inlineData.mimeType,'image/jpeg');
    if(before){assert.deepEqual(after.requests[0].request,before.requests[0].request);assert.deepEqual(after.result,before.result);}
  });
  await t.test('invalid HEIC is retained as a conversion failure without invoking a model',async()=>{
    const input={userId:'u',file:{storagePath:'users/u/receipts/broken.heic',mimeType:'image/heic'}};
    const value=await run(worker,{input});assert.equal(value.requests.length,0);assert.equal(value.result.failure.stage,'conversion');
  });
  await t.test('ownership checks and already claimed attempts remain ahead of all file/model access',async()=>{
    let value=await run(worker,{claim:false});assert.equal(value.requests.length,0);assert.equal(value.downloads,0);assert.equal(value.result,undefined);
    value=await run(worker,{input:{userId:'u',file:{storagePath:'users/other/receipts/original.jpg',mimeType:'image/jpeg'}}});
    assert.equal(value.requests.length,0);assert.equal(value.downloads,0);assert.ok(value.result.failure);
  });
  assert.ok(models>0);
  assert.ok(logs.some(([label,fields])=>label==='Receipt processing timing'&&fields.workerMs>=0));
});
