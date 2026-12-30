// GET-only and uncached. Ordinary reads and all asset downloads are anonymous.
// Private recovery metadata may use its separately provisioned temporary read token.
export const MAX_JSON_BYTES = 256 * 1024;
export const REQUEST_TIMEOUT_MS = 12_000;
const API = "https://api.github.com";
const CANARY_PATH = "/repos/AyobamiH/agentproof-release-canary";
const RECOVERY_TAG = "v0.0.0-rc.2026101801";
const RECOVERY_API_PATHS = new Set([CANARY_PATH,
  CANARY_PATH + "/git/ref/tags/" + RECOVERY_TAG,
  CANARY_PATH + "/releases/416342082"]);
export class RecoveryReadRefusal extends Error {
  constructor(configuration = false) {
    const code = configuration ? "recovery_read_configuration_invalid" : "recovery_read_credentials_unavailable";
    super("read_only_release:" + code);
    this.code = code; this.status = configuration ? 409 : 503;
  }
}
function numericHeader(headers,name,maximum) {
  const raw=headers.get(name);
  if(typeof raw!=="string"||!/^\d{1,10}$/.test(raw))return null;
  const value=Number(raw);
  return Number.isSafeInteger(value)&&value<=maximum?value:null;
}
class RecoveryProviderReadRefusal extends RecoveryReadRefusal {
  constructor(apiPath,response) {
    super();this.code="public_readback_unavailable";
    this.message="read_only_release:"+this.code;
    this.diagnostic=Object.freeze({
      endpoint:apiPath===CANARY_PATH?"repository":apiPath.includes("/git/ref/")?"tag":"release",
      upstreamStatus:response.status,
      rateLimitRemaining:numericHeader(response.headers,"x-ratelimit-remaining",1000000),
      rateLimitReset:numericHeader(response.headers,"x-ratelimit-reset",9999999999),
      retryAfterSeconds:numericHeader(response.headers,"retry-after",9999999999),
    });
  }
}
function recoveryReadHeaders(config,subject,apiPath) {
  const token=config?.token,until=config?.until;
  if(config?.reader===undefined&&token===undefined&&until===undefined)return {};
  if(config.enabled!=="false"||config.recoveryEnabled!=="true"||
    subject.owner!=="AyobamiH"||subject.repository!=="agentproof-release-canary"||
    subject.ownerId!==47716486||subject.repositoryId!==1423718326||
    subject.releaseId!==416342082||subject.tagName!==RECOVERY_TAG||
    !RECOVERY_API_PATHS.has(apiPath))throw new RecoveryReadRefusal(true);
  if(config.reader!==undefined){
    if(typeof config.reader?.fetch!=="function"||token!==undefined||until!==undefined)
      throw new RecoveryReadRefusal(true);
    return {};
  }
  const cutoff=typeof until==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(until)
    ?Date.parse(until):NaN;
  const remaining=cutoff-Date.now();
  if(typeof token!=="string"||!/^github_pat_[A-Za-z0-9_]{40,200}$/.test(token)||
    !Number.isFinite(cutoff)||new Date(cutoff).toISOString()!==until||
    remaining<=0||remaining>86400000)throw new RecoveryReadRefusal();
  return {authorization:"Bearer "+token};
}
const TRUSTED_DOWNLOAD_HOSTS = new Set([
  "github.com", "release-assets.githubusercontent.com",
  "objects.githubusercontent.com", "github-releases.githubusercontent.com",
]);
function required(ok,code){if(!ok)throw new Error("read_only_release:"+code);}
async function readBytes(response,max,signal){
  const contentLength=Number(response.headers.get("content-length")??"0");
  required(!contentLength || (Number.isSafeInteger(contentLength) && contentLength<=max),"response_too_large");
  required(response.body,"empty_response");
  const reader=response.body.getReader(),chunks=[];let size=0;
  const abort=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener("abort",abort,{once:true});
  try{while(true){
    required(!signal.aborted,"provider_read_timeout");
    const part=await reader.read();required(!signal.aborted,"provider_read_timeout");
    if(part.done)break;size+=part.value.byteLength;
    required(size<=max,"response_too_large");chunks.push(part.value);
  }}finally{signal.removeEventListener("abort",abort);void reader.cancel().catch(()=>{});}
  return new Uint8Array(Buffer.concat(chunks));
}
async function publicGet(url,accept,maxBytes,allowAssetRedirect=false,options={},metadataHeaders={}){
  const timeoutMs=options.timeoutMs??REQUEST_TIMEOUT_MS;
  required(Number.isSafeInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=REQUEST_TIMEOUT_MS,"invalid_timeout");
  const signal=AbortSignal.timeout(timeoutMs),fetcher=options.fetcher??fetch;
  let next=new URL(url),hops=0;
  while(true){
    required(!signal.aborted,"provider_read_timeout");
    required(next.protocol==="https:" && next.username==="" && next.password==="" && next.port==="" &&
      !next.hash && (hops===0 ? next.hostname==="api.github.com" || next.hostname==="github.com" :
      TRUSTED_DOWNLOAD_HOSTS.has(next.hostname)),"unsupported_download_host");
    const authenticated=metadataHeaders.authorization!==undefined||options.appReader!==undefined;
    if(authenticated&&(!RECOVERY_API_PATHS.has(next.pathname)||next.origin!==API||
      next.search||allowAssetRedirect||hops!==0))throw new RecoveryReadRefusal(true);
    const read=options.appReader?options.appReader.fetch.bind(options.appReader):fetcher;
    const targetUrl=options.appReader?"https://opstruth.internal"+next.pathname:next.href;
    const response=await read(targetUrl,{method:"GET",redirect:"manual",cache:"no-store",signal,
      headers:{"accept":accept,"user-agent":"opstruth-independent-release-verifier/1.0",
        "x-github-api-version":"2022-11-28",...metadataHeaders}});
    if([301,302,303,307,308].includes(response.status)){
      void response.body?.cancel().catch(()=>{});
      required(allowAssetRedirect && ++hops<=3,"unexpected_redirect");
      const location=response.headers.get("location");required(location,"missing_redirect_location");
      const target=new URL(location,next);
      required(TRUSTED_DOWNLOAD_HOSTS.has(target.hostname)&&target.protocol==="https:",
        "redirect_target_rejected");
      next=target;continue;
    }
    if(!response.ok||response.status!==200){
      void response.body?.cancel().catch(()=>{});
      if(next.origin===API&&RECOVERY_API_PATHS.has(next.pathname)&&
        (response.status===429||(response.status===403&&
          (numericHeader(response.headers,"x-ratelimit-remaining",1000000)===0||
            numericHeader(response.headers,"retry-after",9999999999)!==null))))
        throw new RecoveryProviderReadRefusal(next.pathname,response);
      if(authenticated&&([401,403].includes(response.status)||(options.appReader&&response.status===503)))throw new RecoveryReadRefusal();
      required(false,"provider_not_available");
    }
    return readBytes(response,maxBytes,signal);
  }
}
async function jsonGet(path,options,metadataHeaders){
  required(/^\/repos\/AyobamiH\/agentproof-release-canary(?:\/[A-Za-z0-9._/-]+)?$/.test(path),
    "unexpected_api_path");
  const bytes=await publicGet(API+path,"application/vnd.github+json",MAX_JSON_BYTES,false,options,metadataHeaders);
  const raw=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  required(!raw.includes("\u0000"),"invalid_json");
  const data=JSON.parse(raw);
  required(data&&typeof data==="object"&&!Array.isArray(data),"invalid_json");
  return data;
}
export class PublicReleaseReader {
  #recoveryRead;
  #readUnavailable=null;
  constructor(subject,options={},recoveryRead){
    this.subject=subject;this.assets=new Map();this.options=options;
    this.#recoveryRead=recoveryRead;this.assertRecoveryReadAccess();
  }
  assertRecoveryReadAccess(){
    if(this.#readUnavailable)throw this.#readUnavailable;
    recoveryReadHeaders(this.#recoveryRead,this.subject,CANARY_PATH);
  }
  async #metadata(apiPath){
    try{
      const options={...this.options,appReader:this.#recoveryRead?.reader};
      return await jsonGet(apiPath,options,recoveryReadHeaders(this.#recoveryRead,this.subject,apiPath));
    }catch(error){
      // Preserve only fixed categories and allowlisted numeric retry hints across
      // the byte verifier's UNPROVEN result; never retain credentials or bodies.
      if(error instanceof RecoveryReadRefusal&&error.status===503)this.#readUnavailable=error;
      throw error;
    }
  }
  async observe(subject){
    required(JSON.stringify(subject)===JSON.stringify(this.subject),"subject_changed");
    required(subject.owner==="AyobamiH"&&subject.repository==="agentproof-release-canary"&&
      subject.ownerId===47716486&&subject.repositoryId===1423718326,"repository_not_allowed");
    const repo=await this.#metadata("/repos/AyobamiH/agentproof-release-canary");
    required(repo.id===subject.repositoryId&&repo.owner?.id===subject.ownerId&&
      repo.owner?.login===subject.owner&&repo.name===subject.repository&&
      repo.private===false,"repository_identity_changed");
    const ref=await this.#metadata("/repos/AyobamiH/agentproof-release-canary/git/ref/tags/"+subject.tagName);
    required(ref.ref==="refs/tags/"+subject.tagName&&ref.object?.type==="commit"&&
      ref.object.sha===subject.tagCommit,"tag_commit_changed");
    const release=await this.#metadata("/repos/AyobamiH/agentproof-release-canary/releases/"+subject.releaseId);
    required(release.id===subject.releaseId&&release.tag_name===subject.tagName&&
      Array.isArray(release.assets)&&release.assets.length===2,"release_identity_changed");
    const pkg=release.assets.find(x=>x.id===subject.packageAssetId);
    const provenance=release.assets.find(x=>x.id===subject.provenanceAssetId);
    required(pkg?.state==="uploaded"&&pkg?.name===subject.packageAssetName&&
      provenance?.state==="uploaded"&&pkg.digest===subject.packageDigest&&
      provenance.digest===subject.provenanceDigest&&
      typeof pkg.browser_download_url==="string"&&typeof provenance.browser_download_url==="string",
      "release_asset_changed");
    this.assets=new Map([[pkg.id,pkg.browser_download_url],[provenance.id,provenance.browser_download_url]]);
    return{owner:subject.owner,repository:subject.repository,ownerId:subject.ownerId,
      repositoryId:subject.repositoryId,releaseId:subject.releaseId,tagName:subject.tagName,
      tagCommit:subject.tagCommit,prerelease:release.prerelease,draft:release.draft,
      publishedAt:release.published_at,observedAt:new Date().toISOString(),packageAssetId:subject.packageAssetId,
      packageAssetName:subject.packageAssetName,packageDigest:pkg.digest,
      provenanceAssetId:subject.provenanceAssetId,provenanceDigest:provenance.digest,
      assetCount:release.assets.length};
  }
  async downloadAsset(id,maxBytes){
    required(this.assets.has(id)&&[this.subject.packageAssetId,this.subject.provenanceAssetId].includes(id),
      "asset_not_observed");
    const url=this.assets.get(id),parsed=new URL(url);
    required(parsed.protocol==="https:"&&parsed.hostname==="github.com"&&
      parsed.pathname.startsWith("/AyobamiH/agentproof-release-canary/releases/download/"+
        this.subject.tagName+"/"),"download_url_not_allowlisted");
    return publicGet(url,"application/octet-stream",maxBytes,true,this.options);
  }
}

// Only the binding-only recovery path selects these private Worker settings.
// Only a fixed metadata service binding is accepted. No App key enters this Worker.
export function createRecoveryReleaseReader(subject,env,options={}){
  return new PublicReleaseReader(subject,options,Object.freeze({
    reader:env.RECOVERY_APP_READER,enabled:env.ENABLED,recoveryEnabled:env.READBACK_RECOVERY_ENABLED,
    token:env.RECOVERY_GITHUB_READ_TOKEN,until:env.RECOVERY_GITHUB_READ_UNTIL,
  }));
}
