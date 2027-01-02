import test from "node:test";
import assert from "node:assert/strict";
import { stableJson } from "../../../src/utils.js";
import { PublicReleaseReader, createRecoveryReleaseReader, RecoveryReadRefusal } from "../src/github-reader.mjs";
import { evaluate, evaluateRecovery, handle } from "../src/worker.mjs";
import { fixture, recoveryFixture, target, stamp, githubRunId } from "./fixtures.mjs";

const original={...target,releaseId:416342082,tagName:"v0.0.0-rc.2026101801"};
const api="https://api.github.com/repos/AyobamiH/agentproof-release-canary";
const fakeToken=label=>"github_"+"pat_"+label.repeat(40);
const readSettings=(now=Date.now())=>({
  ENABLED:"false",READBACK_RECOVERY_ENABLED:"true",
  RECOVERY_GITHUB_READ_TOKEN:fakeToken("r"),
  RECOVERY_GITHUB_READ_UNTIL:new Date(now+60000).toISOString(),
});
const originalFixture=()=>recoveryFixture(undefined,undefined,original);
function metadata(f,url){
  const s=f.subject;
  if(url===api)return {id:s.repositoryId,name:s.repository,private:false,owner:{id:s.ownerId,login:s.owner}};
  if(url===api+"/git/ref/tags/"+s.tagName)return {ref:"refs/tags/"+s.tagName,object:{type:"commit",sha:s.tagCommit}};
  if(url===api+"/releases/"+s.releaseId)return {
    id:s.releaseId,tag_name:s.tagName,draft:false,prerelease:true,
    published_at:f.receipt.payload.after.publishedAt,
    assets:[
      {id:s.packageAssetId,name:s.packageAssetName,state:"uploaded",digest:s.packageDigest,
        browser_download_url:"https://github.com/AyobamiH/agentproof-release-canary/releases/download/"+s.tagName+"/"+s.packageAssetName},
      {id:s.provenanceAssetId,name:"provenance.json",state:"uploaded",digest:s.provenanceDigest,
        browser_download_url:"https://github.com/AyobamiH/agentproof-release-canary/releases/download/"+s.tagName+"/provenance.json"},
    ],
  };
  throw Error("unexpected_fixture_metadata_request");
}
function publicFetch(f,calls,expectedToken,{redirects=true}={}){
  return async(url,init)=>{
    url=String(url);calls.push({url,method:init.method,authorization:init.headers.authorization});
    assert.equal(init.method,"GET");assert.equal(init.redirect,"manual");assert.equal(init.cache,"no-store");
    assert(init.signal instanceof AbortSignal);
    if(new URL(url).origin==="https://api.github.com"){
      assert.equal(init.headers.authorization,expectedToken? "Bearer "+expectedToken:undefined);
      return Response.json(metadata(f,url));
    }
    assert.equal(init.headers.authorization,undefined,"no credential on any asset request or redirect hop");
    const provenance=url.endsWith("provenance.json");
    const name=provenance?"provenance.json":f.subject.packageAssetName;
    if(redirects&&new URL(url).hostname==="github.com")
      return new Response(null,{status:302,headers:{location:"https://release-assets.githubusercontent.com/"+name}});
    return new Response(await f.reader.downloadAsset(provenance?f.subject.provenanceAssetId:f.subject.packageAssetId));
  };
}
function isReadRefusal(code,status){
  return error=>error instanceof RecoveryReadRefusal&&error.code===code&&error.status===status;
}

test("private recovery independently observes three authenticated metadata GETs and anonymous asset bytes",async t=>{
  const f=await originalFixture(),calls=[],before=stableJson(f.receipt);
  Object.assign(f.env,readSettings());
  t.mock.method(globalThis,"fetch",publicFetch(f,calls,f.env.RECOVERY_GITHUB_READ_TOKEN));
  const result=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.equal(result.state,"VERIFIED");assert.equal(result.signed,true);
  assert.equal(result.report.runId,f.body.runId);
  assert.equal(result.report.receiptPayloadDigest,f.receipt.proof.payloadDigest);
  assert.equal(stableJson(f.receipt),before);
  assert.deepEqual(calls.filter(x=>x.authorization).map(x=>x.url),
    [api,api+"/git/ref/tags/"+original.tagName,api+"/releases/416342082"]);
  assert.equal(calls.length,7);assert(calls.every(x=>x.method==="GET"));
  assert(!JSON.stringify(result).includes(f.env.RECOVERY_GITHUB_READ_TOKEN));
  const reader=createRecoveryReleaseReader(f.subject,f.env);
  assert(!JSON.stringify(reader).includes(f.env.RECOVERY_GITHUB_READ_TOKEN),"credential is not enumerable reader state");
});

test("absent settings preserve anonymous recovery and the ordinary public reader never selects the secret",async t=>{
  const f=await recoveryFixture(),calls=[];
  t.mock.method(globalThis,"fetch",publicFetch(f,calls));
  const recovery=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.equal(recovery.state,"VERIFIED");
  assert(calls.every(x=>x.authorization===undefined));
  const g=await fixture(),ordinaryCalls=[];
  Object.assign(g.env,{RECOVERY_GITHUB_READ_TOKEN:fakeToken("o"),RECOVERY_GITHUB_READ_UNTIL:"invalid"});
  t.mock.method(globalThis,"fetch",publicFetch(g,ordinaryCalls));
  const ordinary=await evaluate(g.body,g.env,stamp,undefined,githubRunId);
  assert.equal(ordinary.state,"VERIFIED");
  assert(ordinaryCalls.every(x=>x.authorization===undefined));
});

test("configured malformed, partial, expired and non-canonical credentials fail before any read",async t=>{
  const now=Date.now();t.mock.method(Date,"now",()=>now);
  let calls=0;t.mock.method(globalThis,"fetch",async()=>{calls++;throw Error("must_not_fetch");});
  const good=readSettings(now),token=good.RECOVERY_GITHUB_READ_TOKEN;
  const changes=[
    {RECOVERY_GITHUB_READ_TOKEN:undefined},{RECOVERY_GITHUB_READ_UNTIL:undefined},
    {RECOVERY_GITHUB_READ_TOKEN:null},{RECOVERY_GITHUB_READ_TOKEN:""},
    {RECOVERY_GITHUB_READ_TOKEN:"gh"+"o_"+"x".repeat(40)},
    {RECOVERY_GITHUB_READ_TOKEN:"gh"+"s_"+"x".repeat(40)},
    {RECOVERY_GITHUB_READ_TOKEN:token+"\r\nX-Test: rejected"},
    {RECOVERY_GITHUB_READ_TOKEN:fakeToken("x")+"x".repeat(200)},
    {RECOVERY_GITHUB_READ_UNTIL:"not-a-date"},
    {RECOVERY_GITHUB_READ_UNTIL:new Date(now).toISOString()},
    {RECOVERY_GITHUB_READ_UNTIL:new Date(now-1).toISOString()},
    {RECOVERY_GITHUB_READ_UNTIL:new Date(now+86400001).toISOString()},
    {RECOVERY_GITHUB_READ_UNTIL:good.RECOVERY_GITHUB_READ_UNTIL.replace("Z","+00:00")},
    {RECOVERY_GITHUB_READ_UNTIL:good.RECOVERY_GITHUB_READ_UNTIL.replace(/\.\d{3}Z$/,"Z")},
  ];
  for(const change of changes){
    assert.throws(()=>createRecoveryReleaseReader(original,{...good,...change}),
      isReadRefusal("recovery_read_credentials_unavailable",503));
  }
  assert.doesNotThrow(()=>createRecoveryReleaseReader(original,
    {...good,RECOVERY_GITHUB_READ_UNTIL:new Date(now+86400000).toISOString()}));
  assert.equal(calls,0);
});

test("a credential cannot authorise another target or a public/enabled execution mode",async t=>{
  let calls=0;t.mock.method(globalThis,"fetch",async()=>{calls++;throw Error("must_not_fetch");});
  const env=readSettings();
  for(const change of [
    {owner:"Other"},{repository:"other"},{ownerId:1},{repositoryId:1},
    {releaseId:416342083},{tagName:"../other"},
  ])assert.throws(()=>createRecoveryReleaseReader({...original,...change},env),
    isReadRefusal("recovery_read_configuration_invalid",409));
  for(const change of [{ENABLED:"true"},{ENABLED:undefined},{READBACK_RECOVERY_ENABLED:"false"}])
    assert.throws(()=>createRecoveryReleaseReader(original,{...env,...change}),
      isReadRefusal("recovery_read_configuration_invalid",409));
  assert.equal(calls,0);
});

test("every metadata redirect is refused without credential forwarding or anonymous fallback",async()=>{
  for(const status of [301,302,303,307,308]){
    const env=readSettings(),calls=[];let cancelled=false;
    const reader=createRecoveryReleaseReader(original,env,{fetcher:async(url,init)=>{
      calls.push(url);assert.equal(url,api);assert.equal(init.method,"GET");
      assert.equal(init.redirect,"manual");assert.equal(init.headers.authorization,"Bearer "+env.RECOVERY_GITHUB_READ_TOKEN);
      return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(env.RECOVERY_GITHUB_READ_TOKEN));},
        cancel(){cancelled=true;}}),{status,headers:{location:"https://example.invalid/not-allowed"}});
    }});
    await assert.rejects(reader.observe(original),/read_only_release:unexpected_redirect/);
    assert.equal(calls.length,1);assert.equal(cancelled,true);
  }
});

test("all allowed asset redirect hosts remain anonymous even while recovery authentication is configured",async()=>{
  const f=await originalFixture(),calls=[],env=readSettings();
  const hosts=["github.com","release-assets.githubusercontent.com","objects.githubusercontent.com","github-releases.githubusercontent.com"];
  const reader=createRecoveryReleaseReader(f.subject,env,{fetcher:async(url,init)=>{
    calls.push(url);assert.equal(init.method,"GET");assert.equal(init.headers.authorization,undefined);
    const index=hosts.indexOf(new URL(url).hostname);assert(index>=0);
    return index<hosts.length-1?new Response(null,{status:302,headers:{location:"https://"+hosts[index+1]+"/package"}}):
      new Response(new Uint8Array([1,2,3]));
  }});
  reader.assets.set(f.subject.packageAssetId,
    "https://github.com/AyobamiH/agentproof-release-canary/releases/download/"+f.subject.tagName+"/"+f.subject.packageAssetName);
  assert.deepEqual(await reader.downloadAsset(f.subject.packageAssetId,10),new Uint8Array([1,2,3]));
  assert.equal(calls.length,4);
});

test("an asset redirect cannot send credentials or reach an API or untrusted host",async()=>{
  const f=await originalFixture();
  for(const location of [api,"https://example.invalid/asset","http://release-assets.githubusercontent.com/asset"]){
    let calls=0;
    const reader=createRecoveryReleaseReader(f.subject,readSettings(),{fetcher:async(_url,init)=>{
      calls++;assert.equal(init.headers.authorization,undefined);
      return new Response(null,{status:302,headers:{location}});
    }});
    reader.assets.set(f.subject.packageAssetId,
      "https://github.com/AyobamiH/agentproof-release-canary/releases/download/"+f.subject.tagName+"/"+f.subject.packageAssetName);
    await assert.rejects(reader.downloadAsset(f.subject.packageAssetId,10),/redirect_target_rejected/);
    assert.equal(calls,1);
  }
});

test("upstream auth rejection is a redacted retryable refusal and never falls back anonymously",async t=>{
  for(const status of [401,403]){
    const f=await originalFixture();Object.assign(f.env,readSettings());
    let calls=0,cancelled=false;
    t.mock.method(globalThis,"fetch",async(url,init)=>{
      calls++;assert.equal(url,api);assert.equal(init.headers.authorization,"Bearer "+f.env.RECOVERY_GITHUB_READ_TOKEN);
      return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(f.env.RECOVERY_GITHUB_READ_TOKEN));},
        cancel(){cancelled=true;}}),{status});
    });
    const result=await evaluateRecovery(f.recovery,f.env,stamp);
    assert.deepEqual(result,{state:"BLOCKED",signed:false,reasonCode:"recovery_read_credentials_unavailable",status:503});
    assert.equal(calls,1);assert.equal(cancelled,true);
    assert(!JSON.stringify(result).includes(f.env.RECOVERY_GITHUB_READ_TOKEN));
  }
});

test("recovery preserves provider quota minimums without confusing them with credential rejection",async t=>{
  for(const authenticated of [false,true])for(const status of [403,429]){
    const f=await originalFixture(),before=stableJson(f.recovery);let calls=0,cancelled=false;
    if(authenticated)Object.assign(f.env,readSettings());
    t.mock.method(globalThis,"fetch",async(url,init)=>{
      calls++;assert.equal(url,api);assert.equal(init.method,"GET");
      assert.equal(init.headers.authorization,authenticated?"Bearer "+f.env.RECOVERY_GITHUB_READ_TOKEN:undefined);
      return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode("private provider error body"));},
        cancel(){cancelled=true;}}),{status,headers:{"x-ratelimit-remaining":"0",
        "x-ratelimit-reset":"1798513200","retry-after":"7200","x-provider-secret":"must-not-escape"}});
    });
    const result=await evaluateRecovery(f.recovery,f.env,stamp);
    assert.deepEqual(result,{state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",status:503,
      diagnostic:{endpoint:"repository",upstreamStatus:status,rateLimitRemaining:0,
        rateLimitReset:1798513200,retryAfterSeconds:7200}});
    assert.equal(calls,1);assert.equal(cancelled,true);assert.equal(stableJson(f.recovery),before);
    assert(!JSON.stringify(result).includes("must-not-escape"));
    assert(!JSON.stringify(result).includes("private provider error body"));
  }
});

test("quota diagnostics reject malformed and oversized header values",async t=>{
  for(const value of ["-1","1.5","Infinity","99999999999","token-shaped-content"]){
    const f=await originalFixture();Object.assign(f.env,readSettings());let calls=0;
    t.mock.method(globalThis,"fetch",async()=>{
      calls++;return new Response("never expose this body",{status:429,headers:{
        "x-ratelimit-remaining":value,"x-ratelimit-reset":value,"retry-after":value}});
    });
    const result=await evaluateRecovery(f.recovery,f.env,stamp);
    assert.deepEqual(result,{state:"BLOCKED",signed:false,reasonCode:"public_readback_unavailable",status:503,
      diagnostic:{endpoint:"repository",upstreamStatus:429,rateLimitRemaining:null,
        rateLimitReset:null,retryAfterSeconds:null}});
    assert.equal(calls,1);
  }
});

test("expiry between metadata calls refuses the next request without changing receipt identity",async t=>{
  const f=await originalFixture(),before=stableJson(f.receipt),now=Date.now();let clock=now,calls=0;
  t.mock.method(Date,"now",()=>clock);
  Object.assign(f.env,readSettings(now),{RECOVERY_GITHUB_READ_UNTIL:new Date(now+1000).toISOString()});
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    calls++;assert.equal(url,api);assert.equal(init.headers.authorization,"Bearer "+f.env.RECOVERY_GITHUB_READ_TOKEN);
    clock=now+1001;return Response.json(metadata(f,url));
  });
  const result=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.deepEqual(result,{state:"BLOCKED",signed:false,reasonCode:"recovery_read_credentials_unavailable",status:503});
  assert.equal(calls,1);assert.equal(stableJson(f.receipt),before);
});

test("legitimate private credential rotation can resume the same evidence without new authority",async t=>{
  const f=await originalFixture(),before=stableJson(f.recovery),now=Date.now(),calls=[];
  t.mock.method(Date,"now",()=>now);
  Object.assign(f.env,readSettings(now),{RECOVERY_GITHUB_READ_UNTIL:new Date(now-1).toISOString()});
  t.mock.method(globalThis,"fetch",async()=>{throw Error("expired_credentials_must_not_fetch");});
  const unavailable=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.equal(unavailable.reasonCode,"recovery_read_credentials_unavailable");assert.equal(unavailable.status,503);
  Object.assign(f.env,readSettings(now),{RECOVERY_GITHUB_READ_TOKEN:fakeToken("n")});
  t.mock.method(globalThis,"fetch",publicFetch(f,calls,f.env.RECOVERY_GITHUB_READ_TOKEN));
  const resumed=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.equal(resumed.state,"VERIFIED");assert.equal(resumed.report.runId,f.body.runId);
  assert.equal(stableJson(f.recovery),before);assert.equal(calls.length,7);
});

test("configured credentials are absent from health and cannot arrive through the recovery request",async t=>{
  const f=await originalFixture();Object.assign(f.env,readSettings());
  let calls=0;t.mock.method(globalThis,"fetch",async()=>{calls++;throw Error("must_not_fetch");});
  const health=await (await handle(new Request("https://verifier.test/health"),f.env)).json();
  assert(!JSON.stringify(health).includes(f.env.RECOVERY_GITHUB_READ_TOKEN));
  assert(!JSON.stringify(health).includes(f.env.RECOVERY_GITHUB_READ_UNTIL));
  const result=await evaluateRecovery({...f.recovery,token:fakeToken("c")},f.env,stamp);
  assert.equal(result.reasonCode,"unexpected_recovery_fields");assert.equal(result.signed,false);
  assert(!JSON.stringify(result).includes(fakeToken("c")));assert.equal(calls,0);
});

test("a cutoff reached after asset bytes arrive cannot produce a late verification signature",async t=>{
  const f=await originalFixture(),before=stableJson(f.recovery),now=Date.now(),calls=[];
  let clock=now;
  t.mock.method(Date,"now",()=>clock);
  Object.assign(f.env,readSettings(now),{RECOVERY_GITHUB_READ_UNTIL:new Date(now+1000).toISOString()});
  const fetchBytes=publicFetch(f,calls,f.env.RECOVERY_GITHUB_READ_TOKEN);
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const response=await fetchBytes(url,init);
    if(new URL(url).hostname==="release-assets.githubusercontent.com"&&String(url).endsWith("provenance.json"))
      clock=now+1001;
    return response;
  });
  const result=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.deepEqual(result,{state:"BLOCKED",signed:false,reasonCode:"recovery_read_credentials_unavailable",status:503});
  assert.equal(calls.length,7);assert.equal(stableJson(f.recovery),before);
});

test("the recovery RPC reports wrong original-target configuration before outbound reads",async t=>{
  const f=await recoveryFixture();Object.assign(f.env,readSettings());
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{calls++;throw Error("must_not_fetch");});
  const result=await evaluateRecovery(f.recovery,f.env,stamp);
  assert.deepEqual(result,{state:"BLOCKED",signed:false,reasonCode:"recovery_read_configuration_invalid",status:409});
  assert.equal(calls,0);
});

test("quota minimum beyond the recovery budget remains explicit",async t=>{
  for(const minimum of [1000000,9999999999]){
    const f=await originalFixture();Object.assign(f.env,readSettings());let calls=0;
    t.mock.method(globalThis,"fetch",async()=>{
      calls++;return new Response(null,{status:429,headers:{"retry-after":String(minimum)}});
    });
    const result=await evaluateRecovery(f.recovery,f.env,stamp);
    assert.equal(result.reasonCode,"public_readback_unavailable");
    assert.equal(result.diagnostic.retryAfterSeconds,minimum);
    assert.equal(result.signed,false);assert.equal(calls,1);
  }
});

test("private App reader preserves the canary boundary and cannot fall back", async t => {
  const calls = [];
  const reader = {async fetch(url, init) {
    calls.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.headers.authorization, undefined);
    return new Response(null, {status:503});
  }};
  const env = {ENABLED:"false", READBACK_RECOVERY_ENABLED:"true", RECOVERY_APP_READER:reader};
  const recovery = createRecoveryReleaseReader(original,env);
  await assert.rejects(recovery.observe(original), /recovery_read_credentials_unavailable/);
  assert.throws(()=>createRecoveryReleaseReader(original,{...env,...readSettings()}), /configuration_invalid/);
  assert.deepEqual(calls, ["https://opstruth.internal/repos/AyobamiH/agentproof-release-canary"]);
});
