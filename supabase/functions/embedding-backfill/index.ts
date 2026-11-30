import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {createClient} from "npm:@supabase/supabase-js@2";
const __treanSafeLog = (level: "log"|"warn"|"error", ...args: any[]) => {
  const secrets = ["SUPABASE_SERVICE_ROLE_KEY","SUPABASE_ANON_KEY","GEMINI_API_KEY","OPENROUTER_API_KEY","GROQ_API_KEY","NVIDIA_NIM_API_KEY","NVIDIA_API_KEY","CLOUDFLARE_API_TOKEN","CLOUDFLARE_API_KEY","YOUTUBE_API_KEY","TREAN_VIDEO_WORKER_SECRET","TREAN_VIDEO_WORKER_TOKEN"].map(k=>Deno.env.get(k)||"").filter(v=>v.length>=12);
  const clean = (value:any,depth=0):any => {
    if (depth>5) return "[truncated]";
    if (typeof value==="string") {
      let s=value;
      for (const secret of secrets) s=s.split(secret).join("[REDACTED]");
      return s.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,"$1[REDACTED]").replace(/((?:api[_-]?key|worker[_-]?(?:secret|token)|authorization|password|refresh[_-]?token)\s*[:=]\s*)[^,\s}]+/gi,"$1[REDACTED]");
    }
    if (Array.isArray(value)) return value.slice(0,30).map(v=>clean(v,depth+1));
    if (value && typeof value==="object") {
      const out:any={};
      for (const [k,v] of Object.entries(value).slice(0,50)) out[k]=/(secret|token|api.?key|authorization|password|cookie|prompt|messages|transcript|content|email|ip|request.?body|output.?text)/i.test(k)?"[REDACTED]":clean(v,depth+1);
      return out;
    }
    return value;
  };
  const target = level==="error" ? console.error : level==="warn" ? console.warn : console.log;
  target(...args.map(v=>clean(v)));
};

const __treanRequestContext = new WeakMap<Request,{ipHash:string|null;userId:string|null}>();
const __TREAN_SECURITY_FN = "embedding-backfill";
const __TREAN_BODY_LIMIT = 16384;
const __treanHash = async (value: string) => {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2,"0")).join("");
};
const __treanIpHash = async (value: string) => {
  const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret) throw new Error("IP pseudonymization key unavailable");
  const key = await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signature = await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(value));
  return Array.from(new Uint8Array(signature)).map(x=>x.toString(16).padStart(2,"0")).join("");
};
const __treanValidateJson = (value: any, depth = 0): boolean => {
  if (depth > 12) return false;
  if (typeof value === "string") return value.length <= 60000;
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.length <= 500 && value.every(v => __treanValidateJson(v, depth + 1));
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length > 100) return false;
    return entries.every(([k,v]) => !["__proto__","prototype","constructor"].includes(k) && k.length <= 128 && __treanValidateJson(v, depth + 1));
  }
  return false;
};
const __treanAdmin = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {auth:{persistSession:false,autoRefreshToken:false}});
const __treanEvent = async (eventType: string, severity: string, ipHash: string|null, userId: string|null, metadata: Record<string,unknown> = {}) => {
  try {
    const admin = __treanAdmin();
    await admin.rpc("trean_security_record_event", {p_event_type:eventType,p_function_name:__TREAN_SECURITY_FN,p_user_id:userId,p_ip_hash:ipHash,p_severity:severity,p_metadata:metadata});
  } catch (_) {}
};
const __treanRate = async (admin: any, scope: string, subjectHash: string, limit: number, windowSeconds: number, userId: string|null, ipHash: string) => {
  const {data,error} = await admin.rpc("trean_security_rate_limit", {p_scope:scope,p_subject_hash:subjectHash,p_function_name:__TREAN_SECURITY_FN,p_limit:limit,p_window_seconds:windowSeconds,p_user_id:userId,p_ip_hash:ipHash});
  if (error || !data) return null;
  return data as {allowed:boolean;remaining:number;retry_after_seconds:number};
};
const __treanRequestGuard = async (req: Request): Promise<Response|null> => {
  if (req.method === "OPTIONS") return null;
  const ipValue = (req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || (req.headers.get("x-forwarded-for") || "").split(",").pop() || "unknown").trim().slice(0,128);
  const ipHash = await __treanIpHash(ipValue || "unknown");
  __treanRequestContext.set(req,{ipHash,userId:null});
  const limits: Record<string,{user:number;ip:number;window:number;workerIp?:number}> = {
    "trean-chat": {user:30,ip:120,window:60},
    "trean-media": {user:5,ip:25,window:600},
    "ai-provider-health": {user:3,ip:20,window:300,workerIp:10},
    "process-video": {user:5,ip:30,window:600,workerIp:60},
    "trean-agent-orchestrator": {user:8,ip:40,window:60},
    "embedding-backfill": {user:3,ip:20,window:600,workerIp:20},
    "learning-task-worker": {user:120,ip:180,window:60,workerIp:120},
    "ai-agent-test": {user:2,ip:10,window:600,workerIp:10},
    "youtube-metadata": {user:20,ip:80,window:60},
    "backend-health": {user:60,ip:180,window:60},
    "learn-content": {user:10,ip:40,window:600},
    "model-audit-worker": {user:10,ip:30,window:300,workerIp:10},
    "create-learning-task": {user:5,ip:25,window:600},
  };
  const maxBytes = __TREAN_BODY_LIMIT;
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await __treanEvent("payload_too_large","high",ipHash,null,{limit_bytes:maxBytes,declared_bytes:contentLength});
    return new Response(JSON.stringify({error:"Request body is too large"}),{status:413,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
  }
  let payload: any = null;
  let bodyBytes = 0;
  if (req.body) {
    const reader = req.clone().body?.getReader();
    if (reader) {
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const {done,value} = await reader.read();
          if (done) break;
          bodyBytes += value.byteLength;
          if (bodyBytes > maxBytes) {
            try { await reader.cancel(); } catch (_) {}
            await __treanEvent("payload_too_large","high",ipHash,null,{limit_bytes:maxBytes,actual_bytes:bodyBytes});
            return new Response(JSON.stringify({error:"Request body is too large"}),{status:413,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
          }
          chunks.push(value);
        }
        const bytes = new Uint8Array(bodyBytes);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
        const raw = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
        if (raw.trim()) {
          const type = (req.headers.get("content-type") ?? "").toLowerCase();
          if (!(type.includes("application/json") || type.includes("+json"))) {
            await __treanEvent("invalid_content_type","high",ipHash,null,{content_type:type.slice(0,80)});
            return new Response(JSON.stringify({error:"Only JSON requests are accepted"}),{status:415,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
          }
          try { payload = JSON.parse(raw); } catch (_) {
            await __treanEvent("invalid_json","medium",ipHash,null,{body_bytes:bodyBytes});
            return new Response(JSON.stringify({error:"Invalid JSON request body"}),{status:400,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
          }
          if (!payload || typeof payload !== "object" || Array.isArray(payload) || !__treanValidateJson(payload)) {
            await __treanEvent("invalid_payload_shape","high",ipHash,null,{body_bytes:bodyBytes});
            return new Response(JSON.stringify({error:"Invalid request structure or field limits exceeded"}),{status:400,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
          }
        }
      } catch (_) {
        await __treanEvent("request_body_read_failed","medium",ipHash,null,{});
        return new Response(JSON.stringify({error:"Could not read request body"}),{status:400,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
      }
    }
  }

  const rule = limits[__TREAN_SECURITY_FN];

  let userId: string|null = null;
  let identityHash: string|null = null;
  let isWorker = false;
  let admin: any = null;

  if (rule) {
    admin = __treanAdmin();
    const ipLimit = await __treanRate(admin,"ip",ipHash,rule.ip,rule.window,null,ipHash);
    if (!ipLimit) return new Response(JSON.stringify({error:"Security rate limiter is temporarily unavailable"}),{status:503,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
    if (!ipLimit.allowed) return new Response(JSON.stringify({error:"Too many requests. Please retry later."}),{status:429,headers:{"Content-Type":"application/json","Retry-After":String(ipLimit.retry_after_seconds),"Cache-Control":"no-store"}});
  }

  const workerSecret = req.headers.get("x-worker-secret") || (["model-audit-worker"].includes(__TREAN_SECURITY_FN) ? (req.headers.get("x-worker-token") || "") : "");
  const workerOnly = ["learning-task-worker","model-audit-worker","ai-agent-test"].includes(__TREAN_SECURITY_FN);
  const mixedWorker = ["embedding-backfill","ai-provider-health","process-video"].includes(__TREAN_SECURITY_FN);
  const auth = req.headers.get("authorization") || "";

  if (workerOnly || mixedWorker) {
    if (workerSecret) {
      admin = admin || __treanAdmin();
      let valid = false;
      if (__TREAN_SECURITY_FN === "model-audit-worker") {
        const {data:stored} = await admin.from("ai_model_audit_auth").select("token_hash").eq("id",true).maybeSingle();
        if (stored?.token_hash) {
          const hash = await __treanHash(workerSecret);
          valid = hash === stored.token_hash;
        }
      } else {
        const rpcName = ["process-video","learning-task-worker"].includes(__TREAN_SECURITY_FN) ? "validate_video_worker_secret" : "verify_trean_worker_secret";
        const rpcArgs = rpcName === "validate_video_worker_secret" ? {p_token:workerSecret} : {p_secret:workerSecret};
        const {data,error} = await admin.rpc(rpcName,rpcArgs);
        valid = !error && data === true;
      }
      if (!valid) {
        await __treanEvent("authentication_failed","high",ipHash,null,{method:req.method,auth_type:"worker"});
        return new Response(JSON.stringify({error:"Unauthorized"}),{status:401,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
      }
      isWorker = true;
      identityHash = await __treanHash("trean-worker:" + workerSecret);
    } else if (auth.startsWith("Bearer ") && mixedWorker) {
      const anon = createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_ANON_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
      const {data:{user},error} = await anon.auth.getUser(auth.slice(7));
      if (error || !user) {
        await __treanEvent("authentication_failed","high",ipHash,null,{method:req.method,auth_type:"bearer"});
        return new Response(JSON.stringify({error:"Unauthorized"}),{status:401,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
      }
      userId = user.id;
      __treanRequestContext.set(req,{ipHash,userId:user.id});
      identityHash = await __treanHash("trean-user:" + user.id);
    } else {
      await __treanEvent("authentication_failed","high",ipHash,null,{method:req.method,auth_type:"missing"});
      return new Response(JSON.stringify({error:"Authentication required"}),{status:401,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
    }
  } else if (rule) {
    if (!auth.startsWith("Bearer ")) {
      await __treanEvent("authentication_failed","high",ipHash,null,{method:req.method,auth_type:"missing"});
      return new Response(JSON.stringify({error:"Authentication required"}),{status:401,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
    }
    const anon = createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_ANON_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
    const {data:{user},error} = await anon.auth.getUser(auth.slice(7));
    if (error || !user) {
      await __treanEvent("authentication_failed","high",ipHash,null,{method:req.method,auth_type:"bearer"});
      return new Response(JSON.stringify({error:"Unauthorized"}),{status:401,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
    }
    userId = user.id;
      __treanRequestContext.set(req,{ipHash,userId:user.id});
    identityHash = await __treanHash("trean-user:" + user.id);
  }

  if (rule && identityHash) {
    const identityLimit = isWorker ? (rule.workerIp ?? rule.user) : rule.user;
    const userLimit = await __treanRate(admin,"user",identityHash,identityLimit,rule.window,userId,ipHash);
    if (!userLimit) return new Response(JSON.stringify({error:"Security rate limiter is temporarily unavailable"}),{status:503,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
    if (!userLimit.allowed) return new Response(JSON.stringify({error:"Too many requests. Please retry later."}),{status:429,headers:{"Content-Type":"application/json","Retry-After":String(userLimit.retry_after_seconds),"Cache-Control":"no-store"}});
  }

  if (__TREAN_SECURITY_FN === "youtube-metadata" && payload) {
    const url = String(payload.url ?? "");
    const videoId = String(payload.videoId ?? "");
    const playlistId = String(payload.playlistId ?? "");
    if (url && !/^https:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(url)) {
      await __treanEvent("invalid_input","medium",ipHash,userId,{field:"url"});
      return new Response(JSON.stringify({error:"Only valid YouTube URLs are accepted"}),{status:400,headers:{"Content-Type":"application/json"}});
    }
    if (videoId && !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return new Response(JSON.stringify({error:"Invalid YouTube video ID"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (playlistId && !/^[A-Za-z0-9_-]{10,80}$/.test(playlistId)) return new Response(JSON.stringify({error:"Invalid YouTube playlist ID"}),{status:400,headers:{"Content-Type":"application/json"}});
  }
  if (__TREAN_SECURITY_FN === "trean-chat" && payload?.messages && (!Array.isArray(payload.messages) || payload.messages.length > 50)) {
    return new Response(JSON.stringify({error:"Chat history is limited to 50 messages per request"}),{status:400,headers:{"Content-Type":"application/json"}});
  }
  if (__TREAN_SECURITY_FN === "trean-media" && payload) {
    if (!["image","image_edit","pdf"].includes(String(payload.action ?? ""))) return new Response(JSON.stringify({error:"Unsupported media action"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (payload.prompt !== undefined && (typeof payload.prompt !== "string" || payload.prompt.length > 4000)) return new Response(JSON.stringify({error:"Prompt must be at most 4,000 characters"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (payload.reference_path !== undefined && (typeof payload.reference_path !== "string" || payload.reference_path.length > 512 || payload.reference_path.includes("..") || payload.reference_path.includes("\\"))) {
      await __treanEvent("suspicious_upload","high",ipHash,userId,{reason:"invalid_reference_path"});
      return new Response(JSON.stringify({error:"Invalid reference image path"}),{status:400,headers:{"Content-Type":"application/json"}});
    }
  }
  if (__TREAN_SECURITY_FN === "learn-content" && payload) {
    if (payload.content !== undefined && (typeof payload.content !== "string" || payload.content.length > 50000)) return new Response(JSON.stringify({error:"Learning text is limited to 50,000 characters"}),{status:400,headers:{"Content-Type":"application/json"}});
    const allowed = ["application/pdf","text/plain","text/markdown","image/jpeg","image/png","image/webp","audio/mpeg","audio/mp4","audio/wav","audio/webm","audio/ogg","video/mp4","video/webm"];
    if (payload.mime_type && !allowed.includes(String(payload.mime_type).toLowerCase())) {
      await __treanEvent("suspicious_upload","high",ipHash,userId,{reason:"unsupported_declared_mime"});
      return new Response(JSON.stringify({error:"Unsupported upload type"}),{status:415,headers:{"Content-Type":"application/json"}});
    }
    if (payload.path !== undefined && (typeof payload.path !== "string" || payload.path.length > 512 || payload.path.includes("..") || payload.path.includes("\\"))) {
      await __treanEvent("suspicious_upload","high",ipHash,userId,{reason:"invalid_storage_path"});
      return new Response(JSON.stringify({error:"Invalid file path"}),{status:400,headers:{"Content-Type":"application/json"}});
    }
  }
  if (__TREAN_SECURITY_FN === "process-video" && payload?.video_id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(payload.video_id))) {
    return new Response(JSON.stringify({error:"Invalid video identifier"}),{status:400,headers:{"Content-Type":"application/json"}});
  }
  if (__TREAN_SECURITY_FN === "create-learning-task" && payload) {
    if (typeof payload.instruction !== "string" || payload.instruction.trim().length < 5 || payload.instruction.length > 5000) return new Response(JSON.stringify({error:"Instruction must be 5–5,000 characters"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (payload.title !== undefined && (typeof payload.title !== "string" || payload.title.length > 200)) return new Response(JSON.stringify({error:"Title must be at most 200 characters"}),{status:400,headers:{"Content-Type":"application/json"}});
  }
  if (__TREAN_SECURITY_FN === "trean-agent-orchestrator" && payload) {
    if (payload.topic !== undefined && (typeof payload.topic !== "string" || payload.topic.length > 4000)) return new Response(JSON.stringify({error:"Topic must be at most 4,000 characters"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (payload.context !== undefined && (typeof payload.context !== "string" || payload.context.length > 16000)) return new Response(JSON.stringify({error:"Context must be at most 16,000 characters"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (payload.knowledge_ids !== undefined && (!Array.isArray(payload.knowledge_ids) || payload.knowledge_ids.length > 50 || payload.knowledge_ids.some((id:any)=>typeof id!=="string"||!/^[0-9a-f-]{36}$/i.test(id)))) return new Response(JSON.stringify({error:"Invalid knowledge item identifiers"}),{status:400,headers:{"Content-Type":"application/json"}});
  }
  if (__TREAN_SECURITY_FN === "embedding-backfill" && payload) {
    if (payload.mode !== undefined && !["knowledge_items","transcript_chunks"].includes(String(payload.mode))) return new Response(JSON.stringify({error:"Invalid embedding mode"}),{status:400,headers:{"Content-Type":"application/json"}});
    if (payload.limit !== undefined && (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > 25)) return new Response(JSON.stringify({error:"Batch limit must be between 1 and 25"}),{status:400,headers:{"Content-Type":"application/json"}});
  }
  if (__TREAN_SECURITY_FN === "model-audit-worker" && payload?.batch_size !== undefined && (!Number.isInteger(payload.batch_size) || payload.batch_size < 1 || payload.batch_size > 10)) return new Response(JSON.stringify({error:"Audit batch size must be between 1 and 10"}),{status:400,headers:{"Content-Type":"application/json"}});
  return null;
};




const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info, x-worker-secret","Access-Control-Allow-Methods":"POST, OPTIONS"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
async function embed(key:string,text:string){const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":key},body:JSON.stringify({model:"models/gemini-embedding-001",content:{parts:[{text}]},taskType:"RETRIEVAL_DOCUMENT",outputDimensionality:1536})});const d=await r.json();if(!r.ok)throw new Error(d.error?.message??"Embedding provider failed");if(!Array.isArray(d.embedding?.values)||d.embedding.values.length!==1536)throw new Error("Invalid embedding dimensions");return d.embedding.values;}
let lastEmbeddingModel="gemini-embedding-001";let lastEmbeddingProvider="gemini";let embeddingProviderChecks:any[]=[];
async function embedBatch(key:string,texts:string[],allowFallback=true){
 const attempts:string[]=[];
 const candidates=[
  {provider:"gemini",model:"gemini-embedding-001",run:async()=>{
   const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":key},body:JSON.stringify({requests:texts.map(text=>({model:"models/gemini-embedding-001",content:{parts:[{text:text.slice(0,7000)}]},taskType:"RETRIEVAL_DOCUMENT",outputDimensionality:1536}))}),signal:AbortSignal.timeout(20000)});
   const d=await r.json();if(!r.ok)throw new Error(d.error?.message??"Gemini HTTP "+r.status);
   if(!Array.isArray(d.embeddings)||d.embeddings.length!==texts.length||d.embeddings.some((e:any)=>!Array.isArray(e.values)||e.values.length!==1536))throw new Error("Invalid Gemini embedding dimensions");
   return d.embeddings.map((e:any)=>e.values);
  }},
  {provider:"openrouter",model:Deno.env.get("TREAN_EMBEDDING_FALLBACK_MODEL")??"openai/text-embedding-3-small",run:async()=>{
   const openRouterKey=Deno.env.get("OPENROUTER_API_KEY")??"";if(!openRouterKey)throw new Error("OpenRouter key not configured");
   const model=Deno.env.get("TREAN_EMBEDDING_FALLBACK_MODEL")??"openai/text-embedding-3-small";
   const r=await fetch((Deno.env.get("OPENROUTER_BASE_URL")??"https://openrouter.ai/api/v1")+"/embeddings",{method:"POST",headers:{"Authorization":"Bearer "+openRouterKey,"Content-Type":"application/json","HTTP-Referer":"https://trean-ai.vercel.app","X-Title":"TREAN AI"},body:JSON.stringify({model,input:texts.map(t=>t.slice(0,7000)),dimensions:1536}),signal:AbortSignal.timeout(20000)});
   const d=await r.json();if(!r.ok)throw new Error(d?.error?.message??"OpenRouter HTTP "+r.status);
   const data=Array.isArray(d.data)?d.data.sort((x:any,y:any)=>(x.index??0)-(y.index??0)):[];
   if(data.length!==texts.length||data.some((x:any)=>!Array.isArray(x.embedding)||x.embedding.length!==1536))throw new Error("Embedding dimensions incompatible with pgvector schema (1536 required)");
   return data.map((x:any)=>x.embedding);
  }}
 ];
 if(!allowFallback)candidates.splice(1);for(const item of candidates){const started=Date.now();try{const vectors=await item.run();lastEmbeddingModel=item.model;lastEmbeddingProvider=item.provider;embeddingProviderChecks.push({provider:item.provider,capability:"embeddings",status:"healthy",model:item.model,latency_ms:Date.now()-started,error_message:null,checked_at:new Date().toISOString()});return vectors;}catch(e){const msg=e instanceof Error?e.message:"Embedding provider failed";const status=(e as any)?.status;const category=/quota|429|rate.?limit|resource exhausted/i.test(msg)?"quota":status===401||status===403?"authentication":status===404||status===410?"model_unavailable":"provider_error";attempts.push(item.provider+": "+msg);embeddingProviderChecks.push({provider:item.provider,capability:"embeddings",status:"offline",model:item.model,latency_ms:Date.now()-started,error_message:msg.slice(0,500),checked_at:new Date().toISOString(),metadata:{error_category:category,cooldown_seconds:category==="quota"?3600:category==="rate_limit"?300:900}});continue;}}
 throw new Error("No compatible embedding provider available: "+attempts.join(" | "));
}
Deno.serve(async(req)=>{
  const __treanGuardResponse = await __treanRequestGuard(req);
  if (__treanGuardResponse) return __treanGuardResponse;
  const __treanOriginalHandler = async () => {

 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});if(req.method!=="POST")return json({error:"POST required"},405);
 const base=Deno.env.get("SUPABASE_URL")!,anon=Deno.env.get("SUPABASE_ANON_KEY")!,service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,key=Deno.env.get("GEMINI_API_KEY")??"";
 const admin=createClient(base,service,{auth:{persistSession:false}});
 let body:any={};try{body=await req.json();}catch{}
 const workerSecret=req.headers.get("x-worker-secret")??"";let worker=false,userId:string|null=null;
 if(workerSecret){const {data,error}=await admin.rpc("verify_trean_worker_secret",{p_secret:workerSecret});worker=!!data&&!error;if(!worker)return json({error:"Invalid worker secret"},401);}
 else{const auth=req.headers.get("Authorization")??"";if(!auth.startsWith("Bearer "))return json({error:"Authentication required"},401);const userClient=createClient(base,anon,{auth:{persistSession:false}});const {data:{user},error}=await userClient.auth.getUser(auth.slice(7));if(error||!user)return json({error:"Unauthorized"},401);userId=user.id;}
 const reembedIncompatible=body.reembed_incompatible===true;if(reembedIncompatible&&!key)return json({error:"Gemini embedding credentials are required to re-embed into the canonical model."},503);if(!key&&!Deno.env.get("OPENROUTER_API_KEY"))return json({error:"No embedding provider configured (Gemini and OpenRouter are both unavailable)."},503);
 const limit=Math.max(1,Math.min(worker?20:25,Number(body.limit)||10)),mode=body.mode==="transcript_chunks"?"transcript_chunks":"knowledge_items";
 let rows:any[]=[];
 if(mode==="knowledge_items"){let query=admin.from("knowledge_items").select("id,title,content,user_id,embedding_model").order("created_at",{ascending:true}).limit(limit);query=reembedIncompatible?query.or("embedding.is.null,embedding_model.is.null,embedding_model.neq.gemini-embedding-001"):query.is("embedding",null);if(userId)query=query.eq("user_id",userId);const {data,error}=await query;if(error)return json({error:error.message},500);rows=data??[];}
 else{let query=admin.from("transcript_chunks").select("id,content,video_id,chunk_index,embedding_model").order("chunk_index",{ascending:true}).limit(limit);query=reembedIncompatible?query.or("embedding.is.null,embedding_model.is.null,embedding_model.neq.gemini-embedding-001"):query.is("embedding",null);if(userId){const {data:videos,error:ve}=await admin.from("videos").select("id").eq("user_id",userId);if(ve)return json({error:ve.message},500);const ids=(videos??[]).map(v=>v.id);if(!ids.length)return json({success:true,mode,processed:0,remaining:0});query=query.in("video_id",ids);}const {data,error}=await query;if(error)return json({error:error.message},500);rows=data??[];}
 let processed=0;const errors:any[]=[];
 const texts=rows.map(row=>mode==="knowledge_items"?String(row.title??"")+"\n\n"+String(row.content??""):String(row.content??""));
 for(let start=0;start<rows.length;start+=10){const batchRows=rows.slice(start,start+10),batchTexts=texts.slice(start,start+10);let vectors:any[]=[];
  try{vectors=await embedBatch(key,batchTexts,!reembedIncompatible);}catch(batchError){const message=batchError instanceof Error?batchError.message:"Embedding failed";__treanSafeLog("warn","batch embedding failed",message);if(/quota|rate.?limit|429|resource exhausted/i.test(message)){for(const row of batchRows)errors.push({id:row.id,error:message});break;}for(const text of batchTexts){try{vectors.push((await embedBatch(key,[text],!reembedIncompatible))[0]);}catch(e){const err=e instanceof Error?e.message:"Embedding failed";vectors.push(null);errors.push({id:batchRows[vectors.length-1]?.id,error:err});if(/quota|rate.?limit|429|resource exhausted/i.test(err)){for(let remainingIndex=vectors.length;remainingIndex<batchRows.length;remainingIndex++)errors.push({id:batchRows[remainingIndex]?.id,error:err});break;}}}}
  for(let i=0;i<batchRows.length;i++){const row=batchRows[i],vector=vectors[i];if(!vector){if(errors.length>=10)break;continue;}try{const table=mode==="knowledge_items"?"knowledge_items":"transcript_chunks";let query=admin.from(table).update({embedding:vector,embedding_model:lastEmbeddingModel,embedding_version:"v2"}).eq("id",row.id);if(mode==="knowledge_items"&&userId)query=query.eq("user_id",userId);const {error}=await query;if(error)throw error;processed++;}catch(e){errors.push({id:row.id,error:e instanceof Error?e.message:"Embedding update failed"});}}
  if(errors.length>=10)break;
 }
 let remainingQuery:any=mode==="knowledge_items"?admin.from("knowledge_items").select("id",{count:"exact",head:true}):admin.from("transcript_chunks").select("id",{count:"exact",head:true});if(reembedIncompatible)remainingQuery=remainingQuery.or("embedding.is.null,embedding_model.is.null,embedding_model.neq.gemini-embedding-001");else remainingQuery=remainingQuery.is("embedding",null);
 if(userId){if(mode==="knowledge_items")remainingQuery=remainingQuery.eq("user_id",userId);else{const {data:videos}=await admin.from("videos").select("id").eq("user_id",userId);remainingQuery=remainingQuery.in("video_id",(videos??[]).map(v=>v.id));}}
 const {count:remaining,error:countError}=await remainingQuery;if(countError)return json({error:countError.message},500);if(embeddingProviderChecks.length){const healthInsert=await admin.from("ai_provider_health_checks").insert(embeddingProviderChecks);if(healthInsert.error)__treanSafeLog("warn","embedding health persistence failed",healthInsert.error.message);embeddingProviderChecks=[];}
 if(worker)await admin.rpc("refresh_video_embedding_status");else if(userId)await admin.rpc("refresh_video_embedding_status_for_user",{p_user_id:userId});
 if(worker)await admin.from("embedding_backfill_runs").insert({mode,requested:rows.length,processed,remaining:remaining??null,errors,completed_at:new Date().toISOString()});
 return json({success:errors.length===0,worker,mode,reembed_incompatible:reembedIncompatible,requested:rows.length,processed,remaining:remaining??null,embedding_provider:lastEmbeddingProvider,embedding_model:lastEmbeddingModel,provider_checks:embeddingProviderChecks,errors});

  };
  const __treanResponse = await __treanOriginalHandler();
  if (__treanResponse.status === 401) await __treanEvent("authentication_failed","high",__treanRequestContext.get(req)?.ipHash??null,__treanRequestContext.get(req)?.userId??null,{method:req.method});
  else if (__treanResponse.status === 403) await __treanEvent(__TREAN_SECURITY_FN === "trean-media" || __TREAN_SECURITY_FN === "learn-content" ? "suspicious_upload" : "authorization_denied","high",__treanRequestContext.get(req)?.ipHash??null,__treanRequestContext.get(req)?.userId??null,{method:req.method});
  return __treanResponse;
});