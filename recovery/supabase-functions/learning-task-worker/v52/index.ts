import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {createClient} from "npm:@supabase/supabase-js@2";
import {PDFDocument} from "npm:pdf-lib@1.17.1";
const __treanSafeLog = (level: "log"|"warn"|"error", ...args: any[]) => {
  const secrets = ["SUPABASE_SERVICE_ROLE_KEY","SUPABASE_ANON_KEY","GEMINI_API_KEY","OPENROUTER_API_KEY","GROQ_API_KEY","NVIDIA_NIM_API_KEY","NVIDIA_API_KEY","CLOUDFLARE_API_TOKEN","CLOUDFLARE_API_KEY","CF_API_TOKEN","CF_API_KEY","WORKERS_AI_API_TOKEN","CLOUDFLARE_WORKERS_AI_TOKEN","YOUTUBE_API_KEY","TREAN_VIDEO_WORKER_SECRET","TREAN_VIDEO_WORKER_TOKEN"].map(k=>Deno.env.get(k)||"").filter(v=>v.length>=12);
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

let __treanCurrentIpHash: string|null = null;
let __treanCurrentUserId: string|null = null;
const __TREAN_SECURITY_FN = "learning-task-worker";
const __TREAN_BODY_LIMIT = 65536;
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
  __treanCurrentIpHash = ipHash;
  __treanCurrentUserId = null;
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
      __treanCurrentUserId = user.id;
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
      __treanCurrentUserId = user.id;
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



const C={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization,apikey,content-type,x-client-info,x-worker-secret","Access-Control-Allow-Methods":"POST,OPTIONS"};
const R=(x:any,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{...C,"Content-Type":"application/json"}});
const db=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const envFirst=(names:string[])=>names.map(n=>Deno.env.get(n)).find(v=>typeof v==="string"&&v.trim())?.trim()||"";const cfAccount=envFirst(["CLOUDFLARE_ACCOUNT_ID","CF_ACCOUNT_ID","CLOUDFLARE_ACCOUNT"]);const cfToken=envFirst(["CLOUDFLARE_API_TOKEN","CLOUDFLARE_API_KEY","CF_API_TOKEN","CF_API_KEY","WORKERS_AI_API_TOKEN","CLOUDFLARE_WORKERS_AI_TOKEN"]);const providers=[{name:"Cloudflare Workers AI",secret:"__CF__",base:"https://api.cloudflare.com/client/v4/accounts/"+cfAccount+"/ai/v1",models:[envFirst(["CLOUDFLARE_WORKERS_AI_MODEL","CF_WORKERS_AI_MODEL"])||"@cf/meta/llama-3.3-70b-instruct-fp8-fast"]},{name:"OpenRouter",secret:"OPENROUTER_API_KEY",base:(Deno.env.get("OPENROUTER_BASE_URL")||"https://openrouter.ai/api/v1"),models:["openrouter/free","deepseek/deepseek-v4-flash","google/gemini-2.5-flash"]},{name:"Groq",secret:"GROQ_API_KEY",base:"https://api.groq.com/openai/v1",models:["openai/gpt-oss-20b","openai/gpt-oss-120b"]},{name:"NVIDIA NIM",secret:"NVIDIA_NIM_API_KEY",base:(Deno.env.get("NVIDIA_NIM_BASE_URL")||"https://integrate.api.nvidia.com/v1"),models:["deepseek-ai/deepseek-v4.1-flash","deepseek-ai/deepseek-v4-flash"]}];
let learningCatalogCache:any=null;
async function discoverLearningModelPool(){
 if(learningCatalogCache)return learningCatalogCache;
 const pool:any={"NVIDIA NIM":[],"OpenRouter":[],"Groq":[],"Cloudflare Workers AI":[Deno.env.get("CLOUDFLARE_WORKERS_AI_MODEL")||"@cf/meta/llama-3.3-70b-instruct-fp8-fast"]};
 const jobs=[
  (async()=>{const key=Deno.env.get("OPENROUTER_API_KEY")||"";if(!key)return;const base=Deno.env.get("OPENROUTER_BASE_URL")||"https://openrouter.ai/api/v1";const r=await fetch(base+"/models",{headers:{Authorization:"Bearer "+key},signal:AbortSignal.timeout(8000)});if(!r.ok)return;const d=await r.json();const rows=(d.data??[]).filter((m:any)=>m?.id&&m?.architecture?.output_modalities?.includes("text"));rows.sort((a:any,b:any)=>Number(a.pricing?.prompt??0)+Number(a.pricing?.completion??0)-Number(b.pricing?.prompt??0)-Number(b.pricing?.completion??0));pool["OpenRouter"]=rows.slice(0,100).map((m:any)=>m.id);})(),
  (async()=>{const key=Deno.env.get("GROQ_API_KEY")||"";if(!key)return;const r=await fetch("https://api.groq.com/openai/v1/models",{headers:{Authorization:"Bearer "+key},signal:AbortSignal.timeout(8000)});if(!r.ok)return;const d=await r.json();pool["Groq"]=(d.data??[]).filter((m:any)=>m?.id&&!/(whisper|guard|speech|audio|tts|transcrib|embedding|embed|moderation|vision|image)/i.test(m.id)).slice(0,40).map((m:any)=>m.id);})(),
  (async()=>{const key=Deno.env.get("NVIDIA_NIM_API_KEY")||"";if(!key)return;const base=Deno.env.get("NVIDIA_NIM_BASE_URL")||"https://integrate.api.nvidia.com/v1";const r=await fetch(base+"/models",{headers:{Authorization:"Bearer "+key},signal:AbortSignal.timeout(8000)});if(!r.ok)return;const d=await r.json();pool["NVIDIA NIM"]=(d.data??d.models??[]).filter((m:any)=>m?.id&&/(instruct|chat|reason|llama|qwen|deepseek|nemotron|mixtral|mistral|phi|gemma|gpt|flash)/i.test(m.id)&&!/(starcoder|gliner|pii|guard|embed|vision|audio|tts|transcrib|ocr|rerank|moderation|cosmos)/i.test(m.id)).slice(0,81).map((m:any)=>m.id);})()
 ];
 await Promise.allSettled(jobs);learningCatalogCache=pool;
 const total=Object.values(pool).reduce((n:any,x:any)=>n+x.length,0);
 __treanSafeLog("log","Background learning model catalog discovered",total,"candidate models",JSON.stringify({groq:pool["Groq"].length,nvidia:pool["NVIDIA NIM"].length,openrouter:pool["OpenRouter"].length}));
 return pool;
}
async function generate(prompt:string,maxTokens=2400,excludeModels:string[]=[]){
 const errors:string[]=[];const dynamic=await discoverLearningModelPool();
 for(const p of providers){const key=p.secret==="__CF__"?cfToken:Deno.env.get(p.secret)||"";if(!key||p.name==="Cloudflare Workers AI"&&!/^[a-f0-9]{32}$/i.test(cfAccount))continue;
  const discovered=dynamic[p.name]||[];const candidates=discovered.length?discovered:p.models;const models=[...new Set(candidates)].filter(m=>!excludeModels.includes(p.name+"/"+m)&&!excludeModels.includes(m)).slice(0,p.name==="Groq"?2:4);
  for(const model of models){try{let response=await fetch(p.base+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+key,"Content-Type":"application/json",...(p.name==="OpenRouter"?{"HTTP-Referer":"https://trean-ai.vercel.app","X-Title":"TREAN AI"}:{})},body:JSON.stringify({model,messages:[{role:"system",content:"You are TREAN AI, an accurate educational research assistant. Preserve source facts."},{role:"user",content:prompt}],temperature:.2,max_tokens:maxTokens}),signal:AbortSignal.timeout(20000)});let data=await response.json().catch(()=>({}));if(!response.ok&&(response.status===429||response.status>=500)){const retryAfter=Math.min(2000,Math.max(250,Number(response.headers.get("retry-after")||"0")*1000||500));await new Promise(resolve=>setTimeout(resolve,retryAfter));try{response=await fetch(p.base+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+key,"Content-Type":"application/json",...(p.name==="OpenRouter"?{"HTTP-Referer":"https://trean-ai.vercel.app","X-Title":"TREAN AI"}:{})},body:JSON.stringify({model,messages:[{role:"system",content:"You are TREAN AI, an accurate educational research assistant. Preserve source facts."},{role:"user",content:prompt}],temperature:.2,max_tokens:maxTokens}),signal:AbortSignal.timeout(20000)});data=await response.json().catch(()=>({}));}catch(retryError){errors.push(p.name+"/"+model+" retry: "+(retryError instanceof Error?retryError.message:"request failed"));}}if(!response.ok){errors.push(p.name+"/"+model+" HTTP "+response.status);continue;}const m=data.choices?.[0]?.message;const output=typeof m?.content==="string"?m.content:typeof m?.reasoning==="string"?m.reasoning:typeof m?.reasoning_content==="string"?m.reasoning_content:"";if(output.trim())return {text:output,provider:p.name,model,finishReason:data.choices?.[0]?.finish_reason??null};errors.push(p.name+"/"+model+": empty completion");}catch(e){errors.push(p.name+"/"+model+": "+(e instanceof Error?e.message:"request failed"));}}
 }
 const gem=Deno.env.get("GEMINI_API_KEY")||"";if(gem)for(const model of ["gemini-3.1-flash-lite","gemini-3.6-flash","gemini-3.8-flash"]){if(excludeModels.includes("Gemini/"+model))continue;try{const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":gem},body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:.2,maxOutputTokens:maxTokens}}),signal:AbortSignal.timeout(15000)});const data=await response.json().catch(()=>({}));if(!response.ok){errors.push("Gemini/"+model+" HTTP "+response.status);continue;}const output=data.candidates?.[0]?.content?.parts?.map((x:any)=>x.text||"").join("");if(output?.trim())return {text:output,provider:"Gemini",model,finishReason:data.candidates?.[0]?.finishReason??null};}catch(e){errors.push("Gemini/"+model+": "+(e instanceof Error?e.message:"request failed"));}}
 throw Error("All background learning models failed: "+errors.slice(0,12).join(" | ").slice(0,1800));
}
async function research(topic:string){const key=Deno.env.get("GEMINI_API_KEY")||"";if(key){try{const payload={contents:[{parts:[{text:"Research this topic using Google Search. Provide accurate educational information and source URLs. Topic: "+topic}]}],tools:[{google_search:{}}],generationConfig:{temperature:.2}};const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":key},body:JSON.stringify(payload),signal:AbortSignal.timeout(30000)});const data=await response.json().catch(()=>({}));if(response.ok){const candidate=data.candidates?.[0];const output=candidate?.content?.parts?.map((x:any)=>x.text||"").join("");if(output?.trim())return {text:output,provider:"Gemini Google Search",ground:candidate?.groundingMetadata||{}};}else __treanSafeLog("warn","Grounded research provider failed",response.status,data.error?.message||"request failed");}catch(e){__treanSafeLog("warn","Grounded research unavailable",e instanceof Error?e.message:"request failed");}}const fallback=await generate("Research this topic. Provide accurate educational detail and credible source URLs where known. Flag information that may require current verification. Topic: "+topic);return {text:fallback.text,provider:fallback.provider,ground:{}};}
function parse(text:string){const cleaned=String(text||"").trim().replace(/^\x60{3}(?:json)?\s*/i,"").replace(/\s*\x60{3}$/,"").trim();try{return JSON.parse(cleaned);}catch{const a=cleaned.indexOf("{"),b=cleaned.lastIndexOf("}");if(a>=0&&b>a)return JSON.parse(cleaned.slice(a,b+1));throw Error("AI returned invalid JSON");}}
function normalizeGroundText(v:string){return String(v||"").normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean).join(" ").trim();}
function canonicalConceptName(v:string){return String(v||"").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu," ").split(/\s+/).filter(Boolean).join(" ").trim();}
function isModelRefusalText(value:string){const t=String(value||"").normalize("NFKC").toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g," ").trim();return ["i'm sorry, but i can't help","i am sorry, but i cannot help","i cannot help with that","i can't help with that","i cannot assist with that request","i can't assist with that request","i'm unable to help with that","as an ai language model, i cannot"].some(x=>t.includes(x));}
function stripKnowledgeMarkup(value:string){return String(value||"").normalize("NFKC").replace(/[\x60*_#]/g,"").replace(/^\s*[-•]\s*/gm,"").replace(/[-=_]{3,}/g," ").replace(/\s+/g," ").trim();}
function isUsefulKnowledgeSegment(value:string){const clean=stripKnowledgeMarkup(value);if(clean.length<35||isModelRefusalText(clean))return false;const alnum=clean.replace(/[^\p{L}\p{N}]/gu,"").length;const words=clean.split(/\s+/).filter(x=>x.length>2);return alnum>=24&&words.length>=5;}
function deterministicFallbackExtraction(source:string,topic:string){if(isModelRefusalText(source))throw Error("Research source contains a model refusal, not educational content");const parts=source.split(/\n+/).flatMap(line=>line.split(/(?<=[.!?。！？])\s+/)).map(x=>x.trim()).filter(isUsefulKnowledgeSegment);const items:any[]=[];for(const p of parts){const content=stripKnowledgeMarkup(p);const evidence=p.slice(0,700);items.push({title:content.slice(0,90),content,evidence,knowledge_type:"key_point",subject:topic,topic,tags:["source-grounded","fallback"],concepts:[],relations:[]});if(items.length>=16)break;}if(!items.length)throw Error("Source contains no sufficiently substantive educational segments for fallback extraction");return {summary:"Source-grounded fallback extraction; review for completeness.",items};}
function isUsablePdfNoteText(value:string,sourceText:string){const text=String(value||"").normalize("NFKC").replace(/\s+/g," ").trim();const source=String(sourceText||"").normalize("NFKC").replace(/\s+/g," ").trim();if(!text||!source||text.length<80||isModelRefusalText(text))return false;const useful=text.toLowerCase().replaceAll("study notes prepared from pdf","").replaceAll("study notes prepared from the pdf","").replaceAll("notes prepared from pdf","").replaceAll("generated notes:","").trim();const words=useful.split(/\s+/).filter(x=>x.length>2);const stop=new Set(["about","after","also","and","are","because","between","from","into","that","this","with","which","when","where","will","have","has","been","were","their","there","these","those","such","than","then","them","they","you","your","the","for","not","can","use","using","used","was","what","how","why","does","did","more","most","very","some","each","other","over","under","based","important","section","notes","source","pdf","prepared","study","generated"]);const tokenize=(v:string)=>v.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(x=>x.length>=4&&!stop.has(x));const noteTerms=tokenize(useful);const sourceTerms=new Set(tokenize(source));const matched=noteTerms.filter(x=>sourceTerms.has(x)).length;const overlap=matched/Math.max(1,noteTerms.length);const minimumMatches=Math.min(6,Math.max(2,Math.ceil(noteTerms.length*.08)));return useful.length>=45&&words.length>=8&&noteTerms.length>=6&&matched>=minimumMatches&&overlap>=.08;}
function validateExtraction(value:any,sourceText:string){if(!value||typeof value!=="object"||Array.isArray(value)||!Array.isArray(value.items)||!value.items.length)throw Error("Knowledge extraction must contain a non-empty items array");const allowed=new Set(["definition","concept","example","formula","prerequisite","relationship","key_point"]);const source=normalizeGroundText(sourceText);if(isModelRefusalText(sourceText))throw Error("Research source is a model refusal, not educational content");const items=value.items.map((item:any,index:number)=>{if(!item||typeof item!=="object"||typeof item.title!=="string"||!item.title.trim()||typeof item.content!=="string"||!item.content.trim())throw Error("Knowledge item "+(index+1)+" is missing title or content");if(isModelRefusalText(String(item.title||"")+" "+String(item.content||"")))throw Error("Knowledge item contains a model refusal rather than educational content");const cleanContent=stripKnowledgeMarkup(item.content);const contentWords=cleanContent.split(/\s+/).filter((x:string)=>x.length>2);const contentChars=cleanContent.replace(/[^\p{L}\p{N}]/gu,"").length;if(cleanContent.length<25||contentChars<16||(!String(item.knowledge_type||"").toLowerCase().includes("formula")&&contentWords.length<4))throw Error("Knowledge item "+(index+1)+" has insufficient substantive content");const evidence=String(item.evidence||item.source_quote||"").trim();if(evidence.length<24||!source.includes(normalizeGroundText(evidence)))throw Error("Knowledge item "+(index+1)+" has no verifiable source quotation");return {...item,title:item.title.trim(),content:item.content.trim(),evidence,knowledge_type:allowed.has(String(item.knowledge_type||"").toLowerCase())?String(item.knowledge_type).toLowerCase():"key_point",tags:Array.isArray(item.tags)?item.tags.filter((x:any)=>typeof x==="string").slice(0,30):[],concepts:Array.isArray(item.concepts)?item.concepts.filter((x:any)=>x&&typeof x.name==="string"&&x.name.trim()).slice(0,30):[],relations:Array.isArray(item.relations)?item.relations.filter((x:any)=>x&&typeof x.target==="string"&&x.target.trim()).slice(0,30):[]};});return {summary:typeof value.summary==="string"?value.summary:"",items};}
function getUrls(text:string){return [...new Set(text.split(/\s+/).filter(x=>x.startsWith("http")).map(x=>x.replace(/[.,;]+$/,"")))];}
async function embed(text:string){const attempts:any[]=[];const gem=Deno.env.get("GEMINI_API_KEY")||"";if(gem){try{const payload={model:"models/gemini-embedding-001",content:{parts:[{text:text.slice(0,7000)}]},taskType:"RETRIEVAL_DOCUMENT",outputDimensionality:1536};const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":gem},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});const d=await r.json();if(!r.ok)throw Error(d.error?.message||"Gemini embedding failed");const values=d.embedding?.values;if(!Array.isArray(values)||values.length!==1536)throw Error("Invalid Gemini embedding dimensions");return {values,provider:"gemini",model:"gemini-embedding-001"};}catch(e){attempts.push("Gemini: "+(e instanceof Error?e.message:"failed"));}}const or=Deno.env.get("OPENROUTER_API_KEY")||"";if(or){try{const model=Deno.env.get("TREAN_EMBEDDING_FALLBACK_MODEL")||"openai/text-embedding-3-small";const r=await fetch((Deno.env.get("OPENROUTER_BASE_URL")||"https://openrouter.ai/api/v1")+"/embeddings",{method:"POST",headers:{Authorization:"Bearer "+or,"Content-Type":"application/json","HTTP-Referer":"https://trean-ai.vercel.app","X-Title":"TREAN AI Learning Worker"},body:JSON.stringify({model,input:text.slice(0,7000),dimensions:1536}),signal:AbortSignal.timeout(20000)});const d=await r.json();if(!r.ok)throw Error(d.error?.message||"OpenRouter embedding failed");const values=d.data?.[0]?.embedding;if(!Array.isArray(values)||values.length!==1536)throw Error("OpenRouter embedding dimensions incompatible with pgvector");return {values,provider:"openrouter",model};}catch(e){attempts.push("OpenRouter: "+(e instanceof Error?e.message:"failed"));}}__treanSafeLog("warn","All embedding providers failed:",attempts.join(" | "));return null;}
async function processPdfTextChunks(task:any,rawChunks:any[]){
 const {data:noteRows,error:noteReadError}=await db.from("learning_task_checkpoints").select("checkpoint_key,payload,status").eq("task_id",task.id).eq("status","completed").like("checkpoint_key","pdf_notes_chunk_%").order("checkpoint_key");
 if(noteReadError)throw noteReadError;
 const notesByKey=new Map<string,string>((noteRows??[]).filter((x:any)=>{const suffix=String(x.checkpoint_key).slice("pdf_notes_chunk_".length);const raw=rawChunks.find((r:any)=>r.checkpoint_key==="pdf_raw_chunk_"+suffix);return !!raw&&x.payload?.source_chunk===raw.checkpoint_key&&isUsablePdfNoteText(String(x.payload?.text??""),String(raw.payload?.raw_text??""));}).map((x:any)=>[x.checkpoint_key,String(x.payload.text)]));
 const pending=rawChunks.filter((x:any)=>!notesByKey.has("pdf_notes_chunk_"+x.checkpoint_key.slice("pdf_raw_chunk_".length)));
 const batch=pending.slice(0,2);
 for(const raw of batch){
  const suffix=raw.checkpoint_key.slice("pdf_raw_chunk_".length),noteKey="pdf_notes_chunk_"+suffix;
  const rawText=String(raw.payload?.raw_text??"");
  if(!rawText.trim())throw Error("PDF text chunk "+suffix+" is empty.");
  const prompt="Create accurate, detailed exam-ready study notes from this section of the uploaded PDF. Preserve definitions, formulas, worked examples, algorithms, code, diagrams described in text, key details and page references. Organize with headings and bullet points. Do not invent content. User instruction: "+task.instruction+"\n\nPDF section "+suffix+":\n"+rawText;
  let generated=await generate(prompt);
  if(!isUsablePdfNoteText(generated.text,rawText)){
   const retryPrompt=prompt+"\nIMPORTANT: The previous output was incomplete or only a heading. Produce substantive notes grounded in the source. If the source contains only a heading or fragment, explicitly say so and explain that no further detail is present. Do not return a generic preamble alone.";
   try{const retry=await generate(retryPrompt,3500,[generated.provider+"/"+generated.model]);if(isUsablePdfNoteText(retry.text,rawText))generated=retry;else generated={text:"This extracted PDF section contains only a short fragment or heading. Source text: "+rawText+" No further explanatory content is present in this chunk; inspect adjacent PDF sections for the detailed explanation.",provider:"Deterministic PDF note fallback",model:"source-fragment-review"};}catch(e){generated={text:"This extracted PDF section contains only a short fragment or heading. Source text: "+rawText+" No further explanatory content is present in this chunk; inspect adjacent PDF sections for the detailed explanation.",provider:"Deterministic PDF note fallback",model:"source-fragment-review"};}
  }
  if(!isUsablePdfNoteText(generated.text,rawText))throw Error("PDF note chunk "+suffix+" is still incomplete after retry and fallback.");
  const {error:writeError}=await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:noteKey,stage:"pdf_notes_chunk_completed",status:"completed",payload:{text:generated.text,provider:generated.provider,model:generated.model,source_chunk:raw.checkpoint_key},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});
  if(writeError)throw writeError;
  notesByKey.set(noteKey,generated.text);
  const completed=notesByKey.size,total=rawChunks.length;
  const progress=Math.min(38,12+Math.floor(26*completed/Math.max(1,total)));
  await db.from("learning_tasks").update({status:"discovering",stage:"processing_pdf_chunks",progress,updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);
 }
 const remaining=rawChunks.length-notesByKey.size;
 if(remaining>0){
  await db.from("learning_tasks").update({status:"queued",stage:"processing_pdf_chunks",progress:Math.min(38,12+Math.floor(26*notesByKey.size/Math.max(1,rawChunks.length))),next_retry_at:new Date(Date.now()+1000).toISOString(),updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);
  return {done:false,processed:batch.length,remaining};
 }
 const combined=rawChunks.map((raw:any)=>(notesByKey.get("pdf_notes_chunk_"+raw.checkpoint_key.slice("pdf_raw_chunk_".length))||"").slice(0,3800)).filter(Boolean).join("\n\n").slice(0,250000);
 return {done:true,researchResult:{text:combined,provider:"PDF text extraction + 100+ model learning pipeline",ground:{}}};
}
Deno.serve(async req=>{
  const __treanGuardResponse = await __treanRequestGuard(req);
  if (__treanGuardResponse) return __treanGuardResponse;
  const __treanOriginalHandler = async () => {
if(req.method==="OPTIONS")return new Response("ok",{headers:C});if(req.method!=="POST")return R({error:"POST required"},405);try{const {data:valid,error:authError}=await db.rpc("validate_video_worker_secret",{p_token:req.headers.get("x-worker-secret")});if(authError)throw authError;if(!valid)return R({error:"Unauthorized"},401);const {data:recovery,error:recoveryError}=await db.rpc("recover_stale_learning_tasks",{p_stale_minutes:30});if(recoveryError)__treanSafeLog("warn","stale learning task recovery failed",recoveryError.message);const {data:claimedTasks,error:claimError}=await db.rpc("claim_learning_tasks",{p_batch_size:1,p_max_active:8});if(claimError)throw claimError;const task=claimedTasks?.[0];if(!task)return R({idle:true,queue:"globally_bounded",max_active:8});
try{
const safeTaskPath=(value:any)=>typeof value==="string"&&value.length<=512&&value.startsWith(String(task.user_id)+"/")&&!value.startsWith("/")&&!value.includes("..")&&!value.includes("\\")&&!value.split("/").some((part:string)=>!part||part==="."||part==="..");
const safeTaskBucket=(value:any)=>value===undefined||value===null||value==="trean-chat-files";
if(!task.user_id)throw new Error("Learning task has no owner.");
if(task.scope?.document_path&&(!safeTaskPath(task.scope.document_path)||!safeTaskBucket(task.scope.document_bucket)))throw new Error("Task attachment failed ownership validation.");
if(task.scope?.document_text_path&&(!safeTaskPath(task.scope.document_text_path)||!safeTaskBucket(task.scope.document_text_bucket??task.scope.document_bucket)))throw new Error("Task extracted-text attachment failed ownership validation.");
const {data:researchCheckpoint}=await db.from("learning_task_checkpoints").select("payload").eq("task_id",task.id).eq("checkpoint_key","research_v1").maybeSingle();let researchResult:any;if(researchCheckpoint?.payload?.text){researchResult={text:researchCheckpoint.payload.text,provider:researchCheckpoint.payload.provider,ground:researchCheckpoint.payload.ground||{}};}else{if(task.scope?.document_text_path){
 const textBucket=task.scope.document_text_bucket||task.scope.document_bucket||"trean-chat-files";
 const {data:textFile,error:textFileError}=await db.storage.from(textBucket).download(task.scope.document_text_path);
 if(textFileError||!textFile)throw Error("Extracted PDF text file could not be read: "+(textFileError?.message||"missing file"));
 const fullText=await textFile.text();
 if(!fullText.trim())throw Error("PDF text extraction produced an empty document.");
 const chunkSize=60000,totalChunks=Math.ceil(fullText.length/chunkSize);
 for(let i=0;i<totalChunks;i++){
  const key="pdf_raw_chunk_"+String(i+1).padStart(3,"0");
  const {data:existing}=await db.from("learning_task_checkpoints").select("id,status,payload").eq("task_id",task.id).eq("checkpoint_key",key).maybeSingle();
  const expectedRaw=fullText.slice(i*chunkSize,(i+1)*chunkSize);
  if(!existing||existing.status!=="completed"||String(existing.payload?.raw_text??"").trim()!==expectedRaw.trim()){const {error:rawWriteError}=await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:key,stage:"pdf_text_extracted",status:"completed",payload:{raw_text:fullText.slice(i*chunkSize,(i+1)*chunkSize),chunk_index:i+1,total_chunks:totalChunks},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});if(rawWriteError)throw rawWriteError;}
 }
}
if(task.scope?.document_path){
 const {data:rawChunks,error:rawReadError}=await db.from("learning_task_checkpoints").select("checkpoint_key,payload,status").eq("task_id",task.id).eq("status","completed").like("checkpoint_key","pdf_raw_chunk_%").order("checkpoint_key");
 if(rawReadError)throw rawReadError;
 if(rawChunks?.length){
  const chunkRun=await processPdfTextChunks(task,rawChunks);
  if(!chunkRun.done)return R({task_id:task.id,status:"processing",...chunkRun});
  researchResult=chunkRun.researchResult;
 }else{
  const bucket=task.scope.document_bucket||"trean-chat-files";
  const {data:pdf,error:pdfError}=await db.storage.from(bucket).download(task.scope.document_path);
  if(pdfError||!pdf)throw Error("Uploaded PDF could not be read: "+(pdfError?.message||"missing file"));
  const bytes=new Uint8Array(await pdf.arrayBuffer());
  if(bytes.length>20*1024*1024)throw Error("PDF exceeds the 20 MB background-learning limit.");
  await db.from("learning_tasks").update({stage:"extracting_pdf_text",progress:12,updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);
  let pageTexts:{page:number,text:string}[]=[];
  try{
   const pdfjs:any=await import("npm:pdfjs-dist@4.10.38/legacy/build/pdf.mjs");
   pdfjs.GlobalWorkerOptions.workerSrc=import.meta.resolve("npm:pdfjs-dist@4.10.38/legacy/build/pdf.worker.mjs");
   const loading=pdfjs.getDocument({data:bytes,disableFontFace:true,useSystemFonts:true,isEvalSupported:false,verbosity:0});
   const parsed=await loading.promise;
   for(let pageNumber=1;pageNumber<=parsed.numPages;pageNumber++){
    const page=await parsed.getPage(pageNumber);const content=await page.getTextContent();
    const pageText=(content.items??[]).map((item:any)=>typeof item.str==="string"?item.str:"").join(" ").replace(/\s+/g," ").trim();
    if(pageText)pageTexts.push({page:pageNumber,text:pageText});page.cleanup();
   }
   await parsed.destroy();
  }catch(e){__treanSafeLog("warn","PDF text extraction fallback required",e instanceof Error?e.message:"PDF parser failed");pageTexts=[];}
  const extractedChars=pageTexts.reduce((n,p)=>n+p.text.length,0);
  if(extractedChars>=500){
   const fullText=pageTexts.map(p=>"[Page "+p.page+"] "+p.text).join("\n");
   const chunkSize=60000,totalChunks=Math.ceil(fullText.length/chunkSize);
   for(let i=0;i<totalChunks;i++){const key="pdf_raw_chunk_"+String(i+1).padStart(3,"0");const {error:writeError}=await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:key,stage:"pdf_text_extracted",status:"completed",payload:{raw_text:fullText.slice(i*chunkSize,(i+1)*chunkSize),chunk_index:i+1,total_chunks:totalChunks},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});if(writeError)throw writeError;}
   const {data:chunks,error:readError}=await db.from("learning_task_checkpoints").select("checkpoint_key,payload").eq("task_id",task.id).like("checkpoint_key","pdf_raw_chunk_%").order("checkpoint_key");if(readError)throw readError;
   const chunkRun=await processPdfTextChunks(task,chunks??[]);if(!chunkRun.done)return R({task_id:task.id,status:"processing",...chunkRun});researchResult=chunkRun.researchResult;
  }else{const ocr=await generateFromPdf("Transcribe readable text from every scanned PDF page faithfully. Preserve headings, page numbers, tables, formulas and lists. Return plain extracted text only; do not invent text.",bytes);const ocrText=String(ocr.text||"").trim();if(ocrText.length<40)throw Error("Scanned PDF OCR returned insufficient readable text.");const {error:ocrError}=await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:"pdf_raw_chunk_001",stage:"pdf_text_extracted",status:"completed",payload:{raw_text:ocrText,chunk_index:1,total_chunks:1,ocr:true,provider:ocr.provider,model:ocr.model},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});if(ocrError)throw ocrError;const {data:ocrRows,error:ocrReadError}=await db.from("learning_task_checkpoints").select("checkpoint_key,payload,status").eq("task_id",task.id).eq("status","completed").like("checkpoint_key","pdf_raw_chunk_%").order("checkpoint_key");if(ocrReadError)throw ocrReadError;const chunkRun=await processPdfTextChunks(task,ocrRows??[]);if(!chunkRun.done)return R({task_id:task.id,status:"processing",...chunkRun});researchResult=chunkRun.researchResult;}
 }
 }else if(!task.scope?.document_text_path){researchResult=await research(task.instruction);}await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:"research_v1",stage:"research_completed",status:"completed",payload:{text:researchResult.text,provider:researchResult.provider,ground:researchResult.ground||{}},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});}const chunks=researchResult.ground?.groundingChunks||[];const grounded=chunks.map((x:any)=>x.web||x).filter((x:any)=>x.uri).map((x:any)=>({url:x.uri,title:x.title||x.uri}));const sourceList=[...new Map([...grounded,...getUrls(researchResult.text).map(url=>({url,title:url}))].map(x=>[x.url,x])).values()];await db.from("learning_tasks").update({status:"synthesizing",stage:"saving_sources",progress:40,sources_discovered:sourceList.length,updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);for(const source of sourceList){await db.from("learning_task_sources").upsert({task_id:task.id,user_id:task.user_id,source_type:/youtube\.com|youtu\.be/i.test(source.url)?"youtube":"web",title:source.title,url:source.url,status:"discovered",metadata:{provider:researchResult.provider}},{onConflict:"task_id,url"});}await db.from("learning_tasks").update({progress:50,stage:"extracting_knowledge",updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);const {data:extractionCheckpoint}=await db.from("learning_task_checkpoints").select("payload,status").eq("task_id",task.id).eq("checkpoint_key","extraction_v1").maybeSingle();let result:any;let extraction:any;let cachedExtractionValid=false;try{if(extractionCheckpoint?.status==="completed"&&extractionCheckpoint.payload?.result){result=validateExtraction(extractionCheckpoint.payload.result,String(researchResult.text||""));cachedExtractionValid=true;extraction={provider:extractionCheckpoint.payload.provider||"cached extraction"};}}catch(e){__treanSafeLog("warn","Invalid final extraction checkpoint rebuilt",e instanceof Error?e.message:"invalid");}
if(!cachedExtractionValid){
 const sourceText=String(researchResult.text||"");
 const extractionChunkSize=9000;
 const extractionChunks:string[]=[];
 for(let offset=0;offset<sourceText.length;offset+=extractionChunkSize)extractionChunks.push(sourceText.slice(offset,offset+extractionChunkSize));
 if(!extractionChunks.length)throw Error("No research text available for knowledge extraction");
 const {data:partRows,error:partReadError}=await db.from("learning_task_checkpoints").select("checkpoint_key,payload").eq("task_id",task.id).eq("status","completed").like("checkpoint_key","extraction_part_%").order("checkpoint_key");
 if(partReadError)throw partReadError;
 const completedParts=new Map<string,any>();for(const row of partRows??[]){const m=String(row.checkpoint_key).match(/^extraction_part_(\d{3})$/);const i=m?Number(m[1])-1:-1;if(i<0||i>=extractionChunks.length)continue;try{const checked=validateExtraction({summary:row.payload?.summary,items:row.payload?.items},extractionChunks[i]);completedParts.set(row.checkpoint_key,{...row.payload,items:checked.items,summary:checked.summary});}catch(e){__treanSafeLog("warn","Invalid extraction part checkpoint rebuilt",row.checkpoint_key);}}
 const pendingParts=extractionChunks.map((_,i)=>i).filter(i=>!completedParts.has("extraction_part_"+String(i+1).padStart(3,"0")));
 const partsToProcess=pendingParts.slice(0,3);
 const schema='Return valid JSON only: {"summary":"...","items":[{"title":"...","content":"...","evidence":"EXACT quotation copied from SOURCE PART (at least 24 characters)","knowledge_type":"definition|concept|example|formula|prerequisite|relationship|key_point","subject":"...","topic":"...","difficulty_level":"beginner|intermediate|advanced","tags":[],"concepts":[{"name":"...","description":"..."}],"relations":[{"target":"...","type":"prerequisite|related|part_of|causes|contrasts_with|example_of"}]}]}';
 const providersUsed:string[]=[];
 for(const partIndex of partsToProcess){
  const partKey="extraction_part_"+String(partIndex+1).padStart(3,"0");
  const prompt="Extract distinct, accurate educational knowledge from PART "+(partIndex+1)+" OF "+extractionChunks.length+". Create 4-8 useful items only from this part. Preserve formulas, definitions, examples and important details. Avoid duplicates within this part. "+schema+"\nTopic: "+task.instruction+"\nSOURCE PART:\n"+extractionChunks[partIndex];
  const generated=await generate(prompt,6000);
  let candidate:any=generated;let parsed:any=null;let repairAttemptsUsed=0;const excluded=[generated.provider+"/"+generated.model];
  try{if(isTruncatedJson(candidate.text,candidate.finishReason))throw Error("truncated JSON");parsed=validateExtraction(parse(candidate.text),extractionChunks[partIndex]);}catch(_){}
  if(!parsed){try{const repairPrompt="Repair the JSON and include exact source quotations in evidence for every item. Return JSON only; never invent facts. "+schema+"\nSOURCE PART:\n"+extractionChunks[partIndex]+"\nINVALID RESPONSE:\n"+String(candidate.text||"").slice(0,10000);candidate=await generate(repairPrompt,6000,excluded);repairAttemptsUsed++;parsed=validateExtraction(parse(candidate.text),extractionChunks[partIndex]);}catch(e){__treanSafeLog("warn","Extraction repair failed; using deterministic fallback",String(e));}}
  if(!parsed){parsed=deterministicFallbackExtraction(extractionChunks[partIndex],String(task.instruction||task.title||"Learning"));candidate={provider:"Deterministic source fallback",model:"source-segmenter",finishReason:"fallback"};}
  if(!parsed.items.length)throw Error("No source-grounded extraction items");
  const {error:partWriteError}=await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:partKey,stage:"extraction_part_completed",status:"completed",payload:{summary:String(parsed.summary||""),items:parsed.items,provider:candidate.provider,model:candidate.model,part_index:partIndex+1,total_parts:extractionChunks.length,finish_reason:candidate.finishReason??null,repair_attempts:repairAttemptsUsed},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});
  if(partWriteError)throw partWriteError;
  completedParts.set(partKey,{summary:parsed.summary||"",items:parsed.items,provider:candidate.provider,model:candidate.model});
  providersUsed.push(candidate.provider);
 }
 const remainingParts=extractionChunks.length-completedParts.size;
 if(remainingParts>0){
  await db.from("learning_tasks").update({status:"queued",stage:"extracting_knowledge",progress:Math.min(70,50+Math.floor(20*completedParts.size/extractionChunks.length)),next_retry_at:new Date(Date.now()+1500).toISOString(),updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);
  return R({task_id:task.id,status:"processing",stage:"extracting_knowledge",completed_parts:completedParts.size,total_parts:extractionChunks.length,remaining_parts:remainingParts,resumable:true});
 }
 const allParts=Array.from(completedParts.entries()).sort((a,b)=>a[0].localeCompare(b[0])).map(x=>x[1]);
 const allItems=allParts.flatMap((x:any)=>Array.isArray(x.items)?x.items:[]);
 const seenItems=new Set<string>();
 const uniqueItems=allItems.filter((item:any)=>{const title=normalizeGroundText(String(item.title||""));const content=normalizeGroundText(String(item.content||""));const key=title+"::"+content;if(!title||!content||seenItems.has(key))return false;seenItems.add(key);return true;});
 result={summary:allParts.map((x:any)=>String(x.summary||"")).filter(Boolean).join("\n\n").slice(0,12000),items:uniqueItems};
 extraction={provider:[...new Set(allParts.map((x:any)=>x.provider).filter(Boolean))].join(", ")||"multi-provider resumable extraction"};
 if(!Array.isArray(result.items)||!result.items.length)throw Error("No knowledge items were produced from the source");
 const {error:finalWriteError}=await db.from("learning_task_checkpoints").upsert({task_id:task.id,user_id:task.user_id,checkpoint_key:"extraction_v1",stage:"extraction_completed",status:"completed",payload:{result,provider:extraction.provider,parts:extractionChunks.length},updated_at:new Date().toISOString()},{onConflict:"task_id,checkpoint_key"});
 if(finalWriteError)throw finalWriteError;
}
const validKnowledgeTypes=new Set(["concept","definition","summary","example","formula","question","answer","key_point","relationship","note"]);function normalizeKnowledgeType(raw:any,content:string,title:string){const t=String(raw||"").toLowerCase().trim().replace(/[ -]+/g,"_");if(validKnowledgeTypes.has(t))return t;const aliases:any={prerequisite:"key_point",important:"key_point",fact:"key_point",lesson:"summary",overview:"summary",topic:"concept",principle:"concept",term:"definition",code:"example",program:"example",application:"example",exercise:"question",solution:"answer",relation:"relationship",connection:"relationship",insight:"key_point",takeaway:"key_point",chapter:"summary",section:"summary",knowledge:"concept"};if(aliases[t])return aliases[t];const text=(String(title)+" "+String(content)).toLowerCase();if(/formula|equation|\\b\\d+\\s*[=+*/-]/.test(text))return "formula";if(/example|sample|code|program|demonstrat/.test(text))return "example";if(/define|definition|means|is called/.test(text))return "definition";if(/question|problem|exercise/.test(text))return "question";if(/answer|solution/.test(text))return "answer";return "key_point";}let created=0,embeddings=0,conceptsCreated=0,relationsCreated=0;for(const item of result.items||[]){if(!item.title||!item.content)continue;let saved:any;const {data:prior}=await db.from("knowledge_items").select("id,title,content").eq("user_id",task.user_id).eq("title",item.title).filter("metadata->>task_id","eq",task.id).maybeSingle();if(prior){saved=prior;}else{const {data:inserted,error:saveError}=await db.from("knowledge_items").insert({user_id:task.user_id,video_id:null,title:item.title,content:item.content,knowledge_type:normalizeKnowledgeType(item.knowledge_type,item.content,item.title),subject:item.subject||task.title,topic:item.topic||null,difficulty_level:item.difficulty_level||null,tags:item.tags||[],confidence:.75,metadata:{source_type:"autonomous_research",task_id:task.id,sources:sourceList,source_grounded:true,evidence:String(item.evidence||"").slice(0,1200),providers:{research:researchResult.provider,extraction:extraction.provider}}}).select("id,title,content").single();if(saveError)throw Error("Knowledge save failed: "+saveError.message);saved=inserted;created++;try{const embedded=await embed(saved.title+"\n\n"+saved.content);if(embedded){const {error}=await db.from("knowledge_items").update({embedding:embedded.values,embedding_model:embedded.model,embedding_version:"v2"}).eq("id",saved.id);if(!error)embeddings++;}}catch(e){__treanSafeLog("warn","Embedding skipped",e);}}// Build normalized concept nodes and directed knowledge relations from extraction.
for(const concept of (item.concepts||[])){const name=String(concept.name||"").trim();if(!name)continue;const canonical=canonicalConceptName(name);const {data:existingConcept}=await db.from("knowledge_concepts").select("aliases").eq("user_id",task.user_id).eq("canonical_name",canonical).maybeSingle();const mergedAliases=Array.from(new Set([...(Array.isArray(existingConcept?.aliases)?existingConcept.aliases:[]),name].map((x:any)=>String(x).trim()).filter(Boolean))).slice(0,50);const {data:node,error:nodeError}=await db.from("knowledge_concepts").upsert({user_id:task.user_id,canonical_name:canonical,description:String(concept.description||item.content).slice(0,2000),subject:item.subject||task.title,aliases:mergedAliases,updated_at:new Date().toISOString()},{onConflict:"user_id,canonical_name"}).select("id").single();if(nodeError)__treanSafeLog("warn","concept node upsert failed",nodeError.message);else conceptsCreated++;if(node){for(const relation of (item.relations||[])){const target=String(relation.target||"").trim();if(!target)continue;const targetCanonical=canonicalConceptName(target);const {data:targetNode}=await db.from("knowledge_concepts").upsert({user_id:task.user_id,canonical_name:targetCanonical,subject:item.subject||task.title,updated_at:new Date().toISOString()},{onConflict:"user_id,canonical_name"}).select("id").single();if(targetNode&&targetNode.id!==node.id){const {error:linkError}=await db.from("knowledge_concept_links").upsert({user_id:task.user_id,source_concept_id:node.id,target_concept_id:targetNode.id,relation_type:(["prerequisite","related","part_of","causes","contrasts_with","example_of"].includes(String(relation.type||"").toLowerCase())?String(relation.type).toLowerCase():"related"),confidence:.7,source_knowledge_item_id:saved.id,metadata:{task_id:task.id}},{onConflict:"user_id,source_concept_id,target_concept_id,relation_type"});if(!linkError)relationsCreated++;}}}}await db.from("learning_tasks").update({progress:Math.min(95,50+Math.floor(45*created/Math.max(1,(result.items||[]).length))),stage:"saving_knowledge",knowledge_items_created:created,updated_at:new Date().toISOString()}).eq("id",task.id).eq("user_id",task.user_id);}const {error:sourceStatusError}=await db.from("learning_task_sources").update({status:"completed"}).eq("task_id",task.id);if(sourceStatusError)throw sourceStatusError;await db.from("pipeline_observability_events").insert({user_id:task.user_id,task_id:task.id,pipeline:"learning_task",stage:"completed",event_type:"task_completed",success:true,metadata:{sources:sourceList.length,knowledge_items:created,embeddings,concepts:conceptsCreated,relations:relationsCreated,providers:{research:researchResult.provider,extraction:extraction.provider}}});const {error:completionError}=await db.from("learning_tasks").update({status:"completed",stage:"completed",progress:100,sources_discovered:sourceList.length,sources_processed:sourceList.length,knowledge_items_created:created,result_summary:result.summary||researchResult.text,completed_at:new Date().toISOString(),updated_at:new Date().toISOString(),error:null}).eq("id",task.id).eq("user_id",task.user_id);if(completionError)throw completionError;return R({task_id:task.id,status:"completed",sources:sourceList.length,knowledge_items:created,embeddings,research_provider:researchResult.provider,extraction_provider:extraction.provider});}catch(e){const message=String(e);__treanSafeLog("error","learning task failed",message);await db.from("pipeline_observability_events").insert({user_id:task.user_id,task_id:task.id,pipeline:"learning_task",stage:"failed",event_type:"task_failed",success:false,error_code:"LEARNING_TASK_FAILED",metadata:{error:message.slice(0,1000)}});const {data:retry,error:retryError}=await db.rpc("fail_learning_task",{p_task_id:task.id,p_error:message,p_max_retries:5});if(retryError)__treanSafeLog("error","learning task retry state failed",retryError.message);return R({task_id:task.id,status:retry?.[0]?.new_status??"failed",error:message,retry_count:retry?.[0]?.retry_count??null,next_retry_at:retry?.[0]?.next_retry_at??null});}}catch(e){return R({error:String(e)},500);}
  };
  const __treanResponse = await __treanOriginalHandler();
  if (__treanResponse.status === 401) await __treanEvent("authentication_failed","high",__treanCurrentIpHash,__treanCurrentUserId,{method:req.method});
  else if (__treanResponse.status === 403) await __treanEvent(__TREAN_SECURITY_FN === "trean-media" || __TREAN_SECURITY_FN === "learn-content" ? "suspicious_upload" : "authorization_denied","high",__treanCurrentIpHash,__treanCurrentUserId,{method:req.method});
  return __treanResponse;
});
