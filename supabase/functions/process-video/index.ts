import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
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
const __TREAN_SECURITY_FN = "process-video";
const __TREAN_BODY_LIMIT = 32768;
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
const anonClient=()=>createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_ANON_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const admin=()=>createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
const xmlText=(xml:string)=>[...xml.matchAll(/<text[^>]*>(.*?)<\/text>/gs)].map(m=>m[1].replace(/<[^>]+>/g,"").replaceAll("&amp;","&").replaceAll("&quot;",'"').replaceAll("&#39;","'").replaceAll("&lt;","<").replaceAll("&gt;",">").trim()).filter(Boolean).join(" ");
async function embed(key:string,text:string){const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent",{method:"POST",headers:{"Content-Type":"application/json","X-goog-api-key":key},body:JSON.stringify({model:"models/gemini-embedding-001",content:{parts:[{text}]},taskType:"RETRIEVAL_DOCUMENT",outputDimensionality:1536})});const d=await r.json();if(!r.ok)throw new Error(d.error?.message??"Embedding generation failed");const values=d.embedding?.values;if(!Array.isArray(values)||values.length!==1536)throw new Error("Unexpected embedding dimensions");return values;}
const modelCatalogCache=new Map<string,{at:number,ids:string[]}>();
async function generateKnowledge(prompt:string,maxTokens=6000):Promise<{text:string;finishReason:string|null;provider:string;model:string}>{
 // Cloudflare Workers AI is the additional extraction fallback.
 const cfAccount=Deno.env.get("CLOUDFLARE_ACCOUNT_ID")??Deno.env.get("CF_ACCOUNT_ID")??"";
 const providers:any[]=[
  {name:"cloudflare",key:Deno.env.get("CLOUDFLARE_API_TOKEN")??Deno.env.get("CLOUDFLARE_API_KEY")??Deno.env.get("CF_API_TOKEN"),base:"https://api.cloudflare.com/client/v4/accounts/"+cfAccount+"/ai/v1",preferred:[Deno.env.get("CLOUDFLARE_WORKERS_AI_MODEL")??"@cf/meta/llama-3.3-70b-instruct-fp8-fast"]},
  {name:"groq",key:Deno.env.get("GROQ_API_KEY"),base:"https://api.groq.com/openai/v1",preferred:["openai/gpt-oss-120b","openai/gpt-oss-20b","llama-3.3-70b-versatile","llama-3.1-8b-instant","qwen/qwen3-32b","deepseek-r1-distill-llama-70b"]},
  {name:"gemini",key:Deno.env.get("GEMINI_API_KEY"),base:"https://generativelanguage.googleapis.com/v1beta",preferred:["gemini-3.1-flash-lite","gemini-2.5-flash","gemini-2.5-flash-lite"]},
  {name:"openrouter",key:Deno.env.get("OPENROUTER_API_KEY"),base:Deno.env.get("OPENROUTER_BASE_URL")??"https://openrouter.ai/api/v1",preferred:["openrouter/free","google/gemma-4-26b-a4b-it:free","qwen/qwen3-30b-a3b:free"]},
  {name:"nvidia",key:Deno.env.get("NVIDIA_NIM_API_KEY")??Deno.env.get("NVIDIA_API_KEY"),base:Deno.env.get("NVIDIA_NIM_BASE_URL")??"https://integrate.api.nvidia.com/v1",preferred:["deepseek-ai/deepseek-v4.1-flash","z-ai/glm-5.3-flash","minimaxai/minimax-m3.1-flash","stepfun-ai/step-5-preview"]}
 ];
 const errors:string[]=[];
 // Skip providers with recently confirmed hard failures/rate-limit cooldowns.
 const healthClient=admin();
 const {data:recentHealth}=await healthClient.from("ai_provider_health_checks").select("provider,status,error_message,checked_at").order("checked_at",{ascending:false}).limit(40);
 const providerCooldown=new Map<string,string>();
 for(const h of recentHealth??[]){if(providerCooldown.has(h.provider))continue;if(h.status!=="healthy"&&h.error_message){const msg=String(h.error_message);if(/HTTP 410|deprecated|gone/i.test(msg))providerCooldown.set(h.provider,"disabled: endpoint/model returned 410");else if(/free-models-per-day|daily.*limit|quota exceeded|rate limit/i.test(msg))providerCooldown.set(h.provider,"cooldown: provider quota/rate limit");}}
 const isChatModel=(id:string)=>!/(embed|embedding|rerank|guard|safety|moderation|translate|translat|parse|clip|nvclip|deplot|whisper|speech|tts|asr|reward|calibration)/i.test(id);
 async function discover(p:any):Promise<string[]>{
  if(!p.key)return [];
  if(p.name==="cloudflare")return p.preferred;
  const cached=modelCatalogCache.get(p.name);
  if(cached&&Date.now()-cached.at<10*60*1000)return cached.ids;
  try{
   const url=p.name==="gemini"?p.base+"/models?key="+encodeURIComponent(p.key):p.base+"/models";
   const r=await fetch(url,{headers:p.name==="gemini"?{}:{Authorization:"Bearer "+p.key},signal:AbortSignal.timeout(5000)});
   if(!r.ok){errors.push(p.name+" model discovery HTTP "+r.status);return [];}
   const d=await r.json();
   const ids=p.name==="gemini"?(d.models??[]).filter((m:any)=>Array.isArray(m.supportedGenerationMethods)&&m.supportedGenerationMethods.includes("generateContent")).map((m:any)=>String(m.name??"").replace(/^models\//,"")):(d.data??d.models??[]).map((m:any)=>String(m.id??m.name??""));
   const chatIds=ids.filter(isChatModel);
   modelCatalogCache.set(p.name,{at:Date.now(),ids:chatIds});
   return chatIds;
  }catch(e){errors.push(p.name+" model discovery: "+(e instanceof Error?e.message:"failed"));return cached?.ids??[];}
 }
 for(const p of providers){
  if(!p.key){errors.push(p.name+": key not configured");continue;}
  if(providerCooldown.has(p.name)){errors.push(p.name+": "+providerCooldown.get(p.name));continue;}
  const discovered=await discover(p);
  const candidates=[...p.preferred.filter((m:string)=>discovered.length===0||discovered.includes(m)),...discovered.filter((m:string)=>!p.preferred.includes(m))];
  // Avoid repeatedly invoking models that have already failed during this run.
  // Prefer models that passed the individual audit, then dynamically discovered candidates.
  const {data:auditHealthy}=await healthClient.from("ai_model_audit_results").select("model_id").eq("provider",p.name).eq("status","healthy").eq("eligible_for_routing",true).order("tested_at",{ascending:false}).limit(12);
  const audited=(auditHealthy??[]).map((x:any)=>x.model_id).filter((m:string)=>discovered.includes(m));
  const ordered=[...audited,...candidates.filter((m:string)=>!audited.includes(m))];
  for(const model of ordered.slice(0,4)){
   try{
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),30000);
    let r:any,d:any,text:string,finishReason:string|null=null;
    if(p.name==="gemini"){
     r=await fetch(p.base+"/models/"+encodeURIComponent(model)+":generateContent?key="+encodeURIComponent(p.key),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:.2,maxOutputTokens:maxTokens}}),signal:controller.signal});
     d=await r.json();clearTimeout(timer);if(!r.ok){errors.push(p.name+"/"+model+": "+(d.error?.message??"HTTP "+r.status));continue;}
     text=d.candidates?.[0]?.content?.parts?.map((x:any)=>x.text??"").join("").trim();finishReason=d.candidates?.[0]?.finishReason??null;
    }else{
     r=await fetch(p.base+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+p.key,"Content-Type":"application/json",...(p.name==="openrouter"?{"HTTP-Referer":"https://trean-ai.vercel.app","X-Title":"TREAN AI"}:{})},body:JSON.stringify({model,messages:[{role:"user",content:prompt}],temperature:.2,max_tokens:maxTokens}),signal:controller.signal});
     d=await r.json();clearTimeout(timer);if(!r.ok){errors.push(p.name+"/"+model+": "+(d.error?.message??"HTTP "+r.status));continue;}
     const message=d.choices?.[0]?.message;text=message?.content??message?.reasoning;finishReason=d.choices?.[0]?.finish_reason??null;
    }
    if(text&&String(text).trim())return {text:String(text).trim(),finishReason,provider:p.name,model};
    errors.push(p.name+"/"+model+": empty response");
   }catch(e){errors.push(p.name+"/"+model+": "+(e instanceof Error?e.message:"request failed"));}
  }
 }
 // Deterministic transcript-only fallback: preserve source text instead of leaving video stuck.
 const marker="Transcript section ";
 const at=prompt.lastIndexOf(marker);
 if(at>=0){
  const source=prompt.slice(prompt.indexOf(":\\n",at)+2).trim();
  if(source.length>80){
   const sentences=source.match(/[^.!?]+[.!?]+|[^.!?]+$/g)?.map((s:string)=>s.trim()).filter(Boolean)??[source];
   const items=sentences.slice(0,10).map((s:string,i:number)=>({title:"Transcript point "+(i+1),content:s,knowledge_type:"key_point",subject:null,topic:null,difficulty_level:"intermediate",tags:["transcript","fallback_extraction"]}));
   return {text:JSON.stringify({items,extraction_mode:"transcript_fallback",source_preserved:true}),finishReason:null,provider:"transcript_fallback",model:"deterministic"};
  }
 }
 throw new Error("All discovered AI models failed. "+errors.slice(-12).join(" | "));
}
async function parseTimedTextResponse(r:Response){
 if(!r.ok)return "";
 const body=await r.text();
 try{const data=JSON.parse(body);return (data.events??[]).flatMap((event:any)=>(event.segs??[]).map((seg:any)=>seg.utf8??"")).join(" ").replace(/\\s+/g," ").trim();}
 catch{return xmlText(body);}
}
async function captions(videoId:string):Promise<{text:string;language:string}>{
 const headers={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"};
 try{
  const watch=await fetch("https://www.youtube.com/watch?v="+encodeURIComponent(videoId),{headers,signal:AbortSignal.timeout(15000)});
  if(watch.ok){
   const html=await watch.text(),marker=html.indexOf("ytInitialPlayerResponse");
   if(marker>=0){
    const start=html.indexOf("{",marker),end=html.indexOf("</script>",start);
    if(start>=0&&end>start){
     try{
      const player=JSON.parse(html.slice(start,end).replace(/;\\s*$/,""));
      const tracks=player?.captions?.playerCaptionsTracklistRenderer?.captionTracks??[];
      const track=tracks.find((t:any)=>String(t.languageCode??"").toLowerCase().startsWith("en"))??tracks.find((t:any)=>t.kind==="asr");
      if(track?.baseUrl){const url=new URL(track.baseUrl);url.searchParams.set("fmt","json3");const transcript=await parseTimedTextResponse(await fetch(url.toString(),{headers}));if(transcript.length>80)return {text:transcript,language:String(track.languageCode??"und")};}
     }catch(e){__treanSafeLog("warn","caption track metadata parse failed",String(e));}
    }
   }
  }
 }catch(e){__treanSafeLog("warn","watch page caption discovery failed",String(e));}
 const requests=["en","en-US","en-GB"].flatMap(lang=>[{}, {kind:"asr"},{fmt:"json3"},{kind:"asr",fmt:"json3"}].map(options=>{const url=new URL("https://www.youtube.com/api/timedtext");url.searchParams.set("lang",lang);url.searchParams.set("v",videoId);for(const [k,v] of Object.entries(options))url.searchParams.set(k,v);return url.toString();}));
 const results=await Promise.allSettled(requests.map(async url=>parseTimedTextResponse(await fetch(url,{headers,signal:AbortSignal.timeout(10000)}))));
 const transcript=results.find(x=>x.status==="fulfilled"&&x.value.length>80);if(transcript&&transcript.status==="fulfilled")return {text:transcript.value,language:"en"};
 return {text:"",language:"und"}; // Captions unavailable: fall back to Gemini multimodal YouTube processing.
}
async function externalCaptions(videoId:string){
 try{const url="https://api.freetranscriptapi.com/v1/transcript?video_url="+encodeURIComponent(videoId)+"&lang=en";const r=await fetch(url,{signal:AbortSignal.timeout(15000)});if(!r.ok){__treanSafeLog("warn","external transcript API",r.status);return {text:"",language:"und"};}const d=await r.json();const segments=Array.isArray(d.transcript)?d.transcript:[];const text=segments.map((s:any)=>String(s.text??"")).join(" ").trim();if(text.length>80)return {text,language:String(d.language??"en")};}catch(e){__treanSafeLog("warn","external transcript fallback failed",e instanceof Error?e.message:"");}return {text:"",language:"und"};
}
async function transcribeFromOpenRouter(videoUrl:string,key:string){
 const models=["nvidia/nemotron-3.5-super-vl:free","google/gemma-4-26b-a4b:free","openrouter/free"];let last="";
 const prompt="Transcribe the complete educational video audio faithfully. Preserve technical terms, code, formulas, examples and explanations. Include timestamps approximately every 30-60 seconds when possible. Do not invent speech. If audio is unclear, mark [unclear]. Then provide a separate VIDEO CONTEXT section describing visible slides, code, diagrams or demonstrations. If the model cannot access the video or only covers part of it, clearly state that.";
 for(const model of models){try{const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);const r=await fetch((Deno.env.get("OPENROUTER_BASE_URL")??"https://openrouter.ai/api/v1")+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+key,"Content-Type":"application/json","HTTP-Referer":"https://trean-ai.vercel.app","X-Title":"TREAN AI Video Transcription"},body:JSON.stringify({model,messages:[{role:"user",content:[{type:"text",text:prompt},{type:"video_url",video_url:{url:videoUrl}}]}],max_tokens:12000,temperature:0.1}),signal:controller.signal});clearTimeout(timer);const d=await r.json();if(!r.ok){last=d.error?.message??"OpenRouter HTTP "+r.status;continue;}const text=d.choices?.[0]?.message?.content;if(typeof text==="string"&&text.trim().length>100)return text.trim();if(Array.isArray(text)){const joined=text.map((p:any)=>p.text??"").join("\\n").trim();if(joined.length>100)return joined;}last="OpenRouter returned an incomplete transcript";}catch(e){last=e instanceof Error?e.message:"OpenRouter video transcription failed";}}
 throw new Error("OpenRouter video transcription failed: "+last);
}
async function transcribeFromVideo(videoUrl:string,key:string){
 const models=["gemini-3.1-flash-lite","gemini-3.6-flash","gemini-3.8-flash"];let last="";
 const prompt="You are transcribing an educational video for a learning system. Carefully listen to the entire video audio. Produce a faithful, detailed transcript in the spoken language, preserving technical terms, code identifiers, formulas, examples and explanations. Include timestamps approximately every 30-60 seconds when possible. Do not invent speech. If audio is unclear, mark [unclear]. After the transcript, add a separate section called VIDEO CONTEXT with important visible slides, code, diagrams or demonstrations that complement the audio. If the video is too long to fully process, clearly state the covered time range and do not pretend it is complete.";
 for(const model of models){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);try{const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent",{method:"POST",headers:{"Content-Type":"application/json","X-goog-api-key":key},body:JSON.stringify({contents:[{parts:[{fileData:{fileUri:videoUrl,mimeType:"video/*"}},{text:prompt}]}],generationConfig:{temperature:0.1}}),signal:controller.signal});const d=await r.json();if(!r.ok){last=d.error?.message??"Multimodal video transcription failed";continue;}const text=d.candidates?.[0]?.content?.parts?.map((p:any)=>p.text??"").join("").trim();if(text&&text.length>100)return text;last="Gemini returned an incomplete transcript";}catch(e){last=e instanceof Error?e.message:"Video transcription failed";}finally{clearTimeout(timer);}}
 throw new Error("Captions unavailable and Gemini multimodal transcription failed: "+last);
}
async function persistCheckpointKnowledge(db:any,video:any,items:any[]){
 const allowed=new Set(["concept","definition","summary","example","formula","question","answer","key_point","relationship","note"]),levels=new Set(["beginner","intermediate","advanced"]);
 const normalize=(v:string)=>v.toLowerCase().replace(/[^a-z0-9\\s]/g," ").replace(/\\s+/g," ").trim();
 const tokenSet=(v:string)=>new Set(normalize(v).split(" ").filter((x:string)=>x.length>2));
 const similarity=(a:string,b:string)=>{const x=tokenSet(a),y=tokenSet(b);if(!x.size||!y.size)return 0;let n=0;for(const t of x)if(y.has(t))n++;return n/(x.size+y.size-n);};
 const {data:existingItems,error:existingError}=await db.from("knowledge_items").select("id,title,content").eq("video_id",video.id).eq("user_id",video.user_id);if(existingError)throw existingError;
 for(const item of items){const title=String(item.title??"").trim(),content=String(item.content??"").trim();if(!title||!content)continue;
 const payload={user_id:video.user_id,video_id:video.id,title:title.slice(0,300),content:content.slice(0,12000),knowledge_type:allowed.has(item.knowledge_type)?item.knowledge_type:"key_point",subject:item.subject?String(item.subject).slice(0,200):null,topic:item.topic?String(item.topic).slice(0,200):null,difficulty_level:levels.has(item.difficulty_level)?item.difficulty_level:null,tags:Array.isArray(item.tags)?item.tags.slice(0,20).map((x:any)=>String(x).slice(0,80)):[],confidence:0.85,metadata:{source:"video_processing",checkpointed:true}};
 const match=(existingItems??[]).find((x:any)=>normalize(x.title)===normalize(title)||similarity(x.content,content)>=0.88);
 const result=match?await db.from("knowledge_items").update({...payload,embedding:null,embedding_model:null,embedding_version:null}).eq("id",match.id).eq("user_id",video.user_id):await db.from("knowledge_items").insert(payload);
 if(result.error)throw result.error;
 if(!match)(existingItems??[]).push({id:"new",title,content});
 }
}
const wasTruncated=(reason:any)=>["length","max_tokens","max_output_tokens","token_limit"].includes(String(reason??"").toLowerCase());
async function processOne(db:any,job:any,key:string){const startedAt=Date.now();
 const {data:video,error}=await db.from("videos").select("id,user_id,youtube_video_id,title,youtube_url,duration_seconds,transcript,transcript_status,transcript_source,transcript_language").eq("id",job.video_id).eq("user_id",job.user_id).single();if(error||!video)throw new Error("Video not found or ownership mismatch");
 const heartbeat=async()=>{const {error}=await db.rpc("heartbeat_video_processing_job",{p_job_id:job.job_id,p_lock_token:job.lock_token,p_lease_seconds:3600});if(error)throw error;};await heartbeat();
 let transcript=String(video.transcript??""),transcriptSource=video.transcript_source??"youtube_timedtext",transcriptLanguage=String(video.transcript_language??"und")||"und";
 if(transcript.length<80){await db.from("videos").update({status:"processing",processing_stage:"extracting_transcript",processing_progress:10,updated_at:new Date().toISOString(),last_error:null}).eq("id",video.id).eq("user_id",video.user_id);const captionData=await captions(video.youtube_video_id);transcript=captionData.text;transcriptLanguage=captionData.language;transcriptSource="youtube_timedtext";if(!transcript){const external=await externalCaptions(video.youtube_video_id);transcript=external.text;if(transcript){transcriptSource="external_caption_api";transcriptLanguage=external.language;}}if(!transcript){const orKey=Deno.env.get("OPENROUTER_API_KEY")??"";if(orKey){try{transcript=await transcribeFromOpenRouter(video.youtube_url||("https://www.youtube.com/watch?v="+video.youtube_video_id),orKey);transcriptSource="openrouter_multimodal_video";}catch(e){__treanSafeLog("warn","OpenRouter video fallback failed",e instanceof Error?e.message:"");}}}if(!transcript)transcript=await transcribeFromVideo(video.youtube_url||("https://www.youtube.com/watch?v="+video.youtube_video_id),key);const {error:transcriptError}=await db.from("videos").update({transcript,transcript_status:"available",transcript_source:transcriptSource,transcript_language:transcriptLanguage,transcript_fetched_at:new Date().toISOString(),processing_stage:"chunking",processing_progress:30,updated_at:new Date().toISOString()}).eq("id",video.id).eq("user_id",video.user_id);if(transcriptError)throw transcriptError;}
 // Sentence/paragraph-aware chunking with bounded overlap keeps concepts intact.
 // Transcript-quality signals: repeated lines, low coverage, and suspiciously short extraction.
 const transcriptLines=transcript.split(/\\n+/).map((x:string)=>x.trim()).filter((x:string)=>x.length>20);const uniqueLines=new Set(transcriptLines.map((x:string)=>x.toLowerCase()));const repeatedLineRatio=transcriptLines.length?1-uniqueLines.size/transcriptLines.length:0;const durationSeconds=Number(video.duration_seconds||0);const coverageEstimate=durationSeconds>0?Math.min(1,transcript.length/(durationSeconds*2.2)):null;const qualityScore=Math.max(0,Math.min(1,0.55+(transcript.length>200?0.2:0)+(repeatedLineRatio<0.2?0.15:0)+(coverageEstimate===null||coverageEstimate>0.35?0.1:0)-Math.max(0,repeatedLineRatio-0.4)));await db.from("pipeline_observability_events").insert({user_id:video.user_id,video_id:video.id,job_id:job.job_id,pipeline:"video_processing",stage:"transcript_validation",event_type:"transcript_quality",success:qualityScore>=0.45,metadata:{transcript_chars:transcript.length,lines:transcriptLines.length,repeated_line_ratio:repeatedLineRatio,coverage_estimate:coverageEstimate,quality_score:qualityScore,source:transcriptSource}});if(transcript.length<80)throw new Error("Transcript quality validation failed: transcript too short");if(repeatedLineRatio>0.75&&transcriptLines.length>5)throw new Error("Transcript quality validation failed: excessive repeated text");
 const chunks:string[]=[];const normalized=transcript.replace(/\\r/g,"").replace(/[ \\t]+\\n/g,"\\n").trim();const units=normalized.split(/(?<=[.!?])\\s+|\\n{2,}/).map((x:string)=>x.trim()).filter(Boolean);let current="";
 for(const unit of units){if(unit.length>1800){if(current){chunks.push(current);current="";}for(let pos=0;pos<unit.length;pos+=1600)chunks.push(unit.slice(pos,pos+1800));continue;}if(current&&current.length+unit.length+1>1800){chunks.push(current);const tail=current.slice(-220);current=tail?tail+" "+unit:unit;}else current=current?current+" "+unit:unit;}if(current)chunks.push(current);
 const {data:existingChunks,error:chunkReadError}=await db.from("transcript_chunks").select("chunk_index,content").eq("video_id",video.id).order("chunk_index");if(chunkReadError)throw chunkReadError;
 if(!existingChunks?.length){const rows=chunks.map((content,i)=>({video_id:video.id,chunk_index:i,content,language:transcriptLanguage,token_count:Math.ceil(content.length/4),metadata:{source:transcriptSource}}));const {error}=await db.from("transcript_chunks").insert(rows);if(error)throw error;}
 await heartbeat();await db.from("videos").update({processing_stage:"generating_embeddings",processing_progress:45,updated_at:new Date().toISOString()}).eq("id",video.id).eq("user_id",video.user_id);
 let embeddedChunks=0;const embeddingFailures:string[]=["Embeddings deferred to background backfill to prevent video-processing timeouts"];
 await db.from("videos").update({processing_stage:"extracting_knowledge",processing_progress:75,updated_at:new Date().toISOString()}).eq("id",video.id).eq("user_id",video.user_id);
 const extractionWindow=6000,overlap=250,sections:any[]=[];for(let offset=0;offset<transcript.length;offset+=extractionWindow-overlap){const chunk=transcript.slice(offset,offset+extractionWindow);if(chunk.trim())sections.push({section_index:sections.length,content:chunk});}
 const {data:checkpoints,error:checkpointReadError}=await db.from("video_knowledge_extraction_checkpoints").select("section_index,status,extracted_items").eq("video_id",video.id).order("section_index");if(checkpointReadError)throw checkpointReadError;
 const completed=new Map<number,any>();for(const c of checkpoints??[])if(c.status==="completed")completed.set(c.section_index,c.extracted_items??[]);
 const remaining=sections.filter(s=>!completed.has(s.section_index));const MAX_SECTIONS_PER_RUN=2;
 for(const section of remaining.slice(0,MAX_SECTIONS_PER_RUN)){await heartbeat();const prompt="Return valid JSON containing an items array. Each item must have title, content, knowledge_type, subject, topic, difficulty_level, and tags. Extract 4-10 accurate educational knowledge items from THIS transcript section. Preserve definitions, formulas, examples, procedures, code, explanations and misconceptions. Avoid repeating general points; include context where necessary. Transcript section "+(section.section_index+1)+":\\n"+section.content;
  try{const generated=await generateKnowledge(prompt);let cleaned=generated.text.trim();if(cleaned.startsWith("```")){cleaned=cleaned.slice(cleaned.indexOf("\n")+1);const fence=cleaned.lastIndexOf("```");if(fence>=0)cleaned=cleaned.slice(0,fence);}cleaned=cleaned.trim();let parsed:any;try{if(wasTruncated(generated.finishReason))throw new Error("AI response was truncated before JSON parsing");parsed=JSON.parse(cleaned);}catch(parseError){const repaired=await generateKnowledge("Repair the following malformed JSON into valid JSON only, preserving the educational items. Required schema: {\"items\":[{\"title\":\"\",\"content\":\"\",\"knowledge_type\":\"key_point\",\"subject\":\"\",\"topic\":\"\",\"difficulty_level\":\"beginner\",\"tags\":[]}]} Do not add markdown fences. Malformed output:\\n"+cleaned);let fix=repaired.text.trim();if(wasTruncated(repaired.finishReason))throw new Error("JSON repair response was truncated");if(fix.startsWith("```")){fix=fix.slice(fix.indexOf("\\n")+1);const f=fix.lastIndexOf("```");if(f>=0)fix=fix.slice(0,f);}parsed=JSON.parse(fix);}const items=Array.isArray(parsed.items)?parsed.items:[];const {error}=await db.from("video_knowledge_extraction_checkpoints").upsert({video_id:video.id,section_index:section.section_index,status:"completed",extracted_items:items,error:null,updated_at:new Date().toISOString()},{onConflict:"video_id,section_index"});if(error)throw error;completed.set(section.section_index,items);await persistCheckpointKnowledge(db,video,items);
  }catch(e){const message=e instanceof Error?e.message:"Knowledge extraction failed";__treanSafeLog("warn","AI extraction failed; using transcript-based fallback for section",section.section_index,message);const paragraphs=section.content.split(/\\n+|(?<=[.!?])\\s+/).map((s:string)=>s.trim()).filter((s:string)=>s.length>45);const fallbackItems=paragraphs.slice(0,10).map((content:string,i:number)=>({title:"Transcript key point "+(section.section_index+1)+"."+(i+1),content,knowledge_type:"key_point",subject:null,topic:"Transcript extraction",difficulty_level:"intermediate",tags:["transcript","fallback_extraction"]}));if(!fallbackItems.length)fallbackItems.push({title:"Transcript section "+(section.section_index+1),content:section.content.slice(0,12000),knowledge_type:"summary",subject:null,topic:"Transcript extraction",difficulty_level:"intermediate",tags:["transcript","fallback_extraction"]});const {error:checkpointError}=await db.from("video_knowledge_extraction_checkpoints").upsert({video_id:video.id,section_index:section.section_index,status:"completed",extracted_items:fallbackItems,error:null,updated_at:new Date().toISOString()},{onConflict:"video_id,section_index"});if(checkpointError)throw checkpointError;completed.set(section.section_index,fallbackItems);await persistCheckpointKnowledge(db,video,fallbackItems);}
  const pct=Math.min(94,75+Math.floor(19*(completed.size/Math.max(1,sections.length))));await db.from("videos").update({processing_progress:pct,processing_stage:"extracting_knowledge",updated_at:new Date().toISOString()}).eq("id",video.id).eq("user_id",video.user_id);await heartbeat();}
 if(completed.size<sections.length){const pct=Math.min(94,75+Math.floor(19*(completed.size/Math.max(1,sections.length))));await db.from("videos").update({status:"processing",processing_stage:"extracting_knowledge",processing_progress:pct,last_error:null,updated_at:new Date().toISOString()}).eq("id",video.id).eq("user_id",video.user_id);const {error}=await db.rpc("fail_video_processing_job",{p_job_id:job.job_id,p_lock_token:job.lock_token,p_error:"Checkpoint continuation: "+completed.size+"/"+sections.length+" knowledge sections completed",p_error_code:"CONTINUATION",p_retry_delay_seconds:5});if(error)throw error;return {video_id:video.id,continuing:true,completed_sections:completed.size,total_sections:sections.length,transcript_reused:true,transcript_chunks:chunks.length,embedded_this_run:embeddedChunks};}
 const allItems=[...completed.entries()].sort((a,b)=>a[0]-b[0]).flatMap(x=>x[1]);const allowed=new Set(["concept","definition","summary","example","formula","question","answer","key_point","relationship","note"]),levels=new Set(["beginner","intermediate","advanced"]);const uniqueItems=new Map<string,any>();for(const item of allItems){const title=String(item.title??"").trim(),content=String(item.content??"").trim();if(!title||!content)continue;const key=title.toLowerCase().replace(/[^a-z0-9]+/g," ").trim();if(!uniqueItems.has(key))uniqueItems.set(key,item);}const validItems=[...uniqueItems.values()],savedRows:any[]=[];
 for(const item of validItems){const title=String(item.title??"").trim(),content=String(item.content??"").trim();const payload={user_id:video.user_id,video_id:video.id,title:title.slice(0,300),content:content.slice(0,12000),knowledge_type:allowed.has(item.knowledge_type)?item.knowledge_type:"key_point",subject:item.subject?String(item.subject).slice(0,200):null,topic:item.topic?String(item.topic).slice(0,200):null,difficulty_level:levels.has(item.difficulty_level)?item.difficulty_level:null,tags:Array.isArray(item.tags)?item.tags.slice(0,20).map((x:any)=>String(x).slice(0,80)):[],confidence:0.85,metadata:{source:"video_processing",checkpointed:true}};const {data:existing,error:lookupError}=await db.from("knowledge_items").select("id").eq("video_id",video.id).eq("user_id",video.user_id).eq("title",title.slice(0,300)).maybeSingle();if(lookupError)throw lookupError;const result=existing?await db.from("knowledge_items").update(payload).eq("id",existing.id).eq("user_id",video.user_id).select("id,title,content,embedding").single():await db.from("knowledge_items").insert(payload).select("id,title,content,embedding").single();if(result.error)throw result.error;savedRows.push(result.data);}
 let embeddedKnowledge=0;const knowledgeEmbeddingFailures:string[]=["Knowledge embeddings deferred to background backfill"];
 const {data:chunkStats}=await db.from("transcript_chunks").select("chunk_index").eq("video_id",video.id).not("embedding","is",null);const embeddingStatus="pending";await db.rpc("refresh_video_embedding_status_for_user",{p_user_id:video.user_id});const {error:doneError}=await db.from("videos").update({status:"completed",processing_stage:"completed",processing_progress:100,transcript_status:"available",embedding_status:embeddingStatus,processed_at:new Date().toISOString(),updated_at:new Date().toISOString(),last_error:null}).eq("id",video.id).eq("user_id",video.user_id);if(doneError)throw doneError;const {error:completeError}=await db.rpc("complete_video_processing_job",{p_job_id:job.job_id,p_lock_token:job.lock_token,p_result:{transcript_chunks:chunks.length,knowledge_items:savedRows.length,knowledge_sections:sections.length,checkpointed:true}});if(completeError)throw completeError;await db.from("pipeline_observability_events").insert({user_id:video.user_id,video_id:video.id,job_id:job.job_id,pipeline:"video_processing",stage:"completed",event_type:"job_completed",duration_ms:Date.now()-startedAt,success:true,metadata:{transcript_chunks:chunks.length,knowledge_items:savedRows.length,sections:sections.length,embedding_status:embeddingStatus,embedding_failures:embeddingFailures.length+knowledgeEmbeddingFailures.length,attempt:job.attempts}});
 return {video_id:video.id,transcript_reused:true,transcript_chunks:chunks.length,transcript_embeddings:embeddedChunks,knowledge_sections:sections.length,knowledge_items:savedRows.length,knowledge_embeddings:embeddedKnowledge,embedding_status:embeddingStatus,embedding_errors:[...embeddingFailures.slice(0,3),...knowledgeEmbeddingFailures.slice(0,3)],embedding_warning:"Video transcript and knowledge extraction completed independently of embedding quota. Embeddings are pending background backfill."};
}
Deno.serve(async(req)=>{
  const __treanGuardResponse = await __treanRequestGuard(req);
  if (__treanGuardResponse) return __treanGuardResponse;
  const __treanOriginalHandler = async () => {

 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});if(req.method!=="POST")return json({error:"POST required"},405);
 const workerToken=req.headers.get("x-worker-secret");let scheduled=false,userId:string|null=null,videoId:string|null=null;
 if(workerToken){const {data:valid,error}=await admin().rpc("validate_video_worker_secret",{p_token:workerToken});if(error||valid!==true)return json({error:"Invalid worker credential"},401);scheduled=true;}
 else{
  const auth=req.headers.get("Authorization")??"";if(!auth.startsWith("Bearer "))return json({error:"Authentication required"},401);
  const {data:{user},error}=await anonClient().auth.getUser(auth.slice(7));if(error||!user)return json({error:"Unauthorized"},401);userId=user.id;
  try{const body=await req.json();videoId=body.video_id?String(body.video_id):null;}catch{return json({error:"Invalid JSON"},400);}
 }
 const key=Deno.env.get("GEMINI_API_KEY")??"";const db=admin();
 if(scheduled){const recovery=await db.rpc("requeue_expired_video_processing_jobs");if(recovery.error)__treanSafeLog("error","expired lease recovery:",recovery.error.message);const terminal=await db.rpc("recover_terminal_video_jobs",{p_limit:100});if(terminal.error)__treanSafeLog("error","terminal job recovery:",terminal.error.message);}
 if(!scheduled){
  const {data:queued,error:queueError}=await db.from("video_processing_jobs").select("id,status,attempts,max_attempts,available_at").eq("video_id",videoId).eq("user_id",userId).in("status",["queued","retrying","processing"]).order("created_at",{ascending:false}).limit(1).maybeSingle();
  if(queueError)return json({error:queueError.message,code:"QUEUE_LOOKUP_FAILED"},500);
  if(!queued)return json({success:false,error:"No queued processing job exists for this video. Re-add or retry the video.",code:"JOB_NOT_FOUND"},404);
  return json({success:true,queued:true,job_id:queued.id,status:queued.status,attempts:queued.attempts,message:"Video accepted. Background worker will process the transcript and learning content."},202);
 }
 // Recover expired worker leases before claiming fresh work.
 const {data:staleRecovery,error:staleRecoveryError}=await db.rpc("recover_stale_video_processing_jobs",{p_stale_minutes:20});if(staleRecoveryError)__treanSafeLog("warn","stale job recovery failed",staleRecoveryError.message);
 const {data:jobs,error:claimError}=await db.rpc("claim_video_processing_jobs",{p_worker_id:"trean-"+crypto.randomUUID(),p_limit:2,p_lease_seconds:900,p_user_id:null,p_video_id:null});
 if(claimError)return json({error:claimError.message},500);if(!jobs?.length)return json({success:true,processed:0,message:"No jobs available"});
 const outcomes:any[]=[];
 for(const job of jobs){const jobStartedAt=Date.now();try{outcomes.push({success:true,...await processOne(db,job,key)});}catch(e){const message=e instanceof Error?e.message:"Processing failed";await db.from("pipeline_observability_events").insert({user_id:job.user_id,video_id:job.video_id,job_id:job.job_id,pipeline:"video_processing",stage:"failed",event_type:"job_failed",duration_ms:Date.now()-jobStartedAt,success:false,error_code:"VIDEO_PROCESSING_FAILED",metadata:{attempt:job.attempts,error:message.slice(0,1000)}});await db.from("videos").update({status:"processing",processing_stage:message.startsWith("Knowledge extraction section")?"extracting_knowledge":"processing",last_error:message,updated_at:new Date().toISOString()}).eq("id",job.video_id).eq("user_id",job.user_id);const {error}=await db.rpc("fail_video_processing_job",{p_job_id:job.job_id,p_lock_token:job.lock_token,p_error:message,p_error_code:"VIDEO_PROCESSING_FAILED",p_retry_delay_seconds:Math.min(3600,30*Math.pow(2,Math.max(0,job.attempts-1)))});if(error)__treanSafeLog("error","failed to release job:",error.message);outcomes.push({success:false,video_id:job.video_id,error:message});}}
 return json({success:outcomes.every(x=>x.success),processed:outcomes.length,outcomes});

  };
  const __treanResponse = await __treanOriginalHandler();
  if (__treanResponse.status === 401) await __treanEvent("authentication_failed","high",__treanRequestContext.get(req)?.ipHash??null,__treanRequestContext.get(req)?.userId??null,{method:req.method});
  else if (__treanResponse.status === 403) await __treanEvent(__TREAN_SECURITY_FN === "trean-media" || __TREAN_SECURITY_FN === "learn-content" ? "suspicious_upload" : "authorization_denied","high",__treanRequestContext.get(req)?.ipHash??null,__treanRequestContext.get(req)?.userId??null,{method:req.method});
  return __treanResponse;
});