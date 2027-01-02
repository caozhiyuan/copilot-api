export const mockCodex = String.raw`
// Run through the test runner's native executable, not a Unix shebang.
if (process.argv.slice(2).join(" ")==="--version") { console.log("codex-cli 0.180.0"); process.exit(0) }
if (JSON.stringify(process.argv.slice(2))!==JSON.stringify(["app-server","--listen","stdio://"])) process.exit(2)
const readline = require("node:readline")
const fs = require("node:fs")
const path = require("node:path")
const historyPath = path.join(process.env.FIXTURE_PROJECT, "fixture-history.json")
const tracePath = path.join(process.env.FIXTURE_PROJECT, "fixture-rpc.log")
// An independent test process writes this durable history. The native fixture
// deliberately rereads it per RPC instead of copying it into its live map.
const externalPath = path.join(process.env.FIXTURE_PROJECT, "external-history.json")
const externalHistory = () => {
  try { return JSON.parse(fs.readFileSync(externalPath,"utf8")) } catch { return null }
}
const externalVisible = (value) => value && !value.thread.archived && value.provider === "current"
let persisted = {}
try { persisted = JSON.parse(fs.readFileSync(historyPath, "utf8")) } catch {}
const live = new Map()
const childReads = new Map()
let lateProbe
const parallelTurns = new Map()
const parallelRequests = new Map()
const parallelChildren = new Map()
const parallelEvent = (thread, method, params) => send({method,params:{threadId:thread.id,...params}})
const parallelFinish = (task, status) => {
  task.thread.active = false
  parallelTurns.delete(task.thread.id)
  persist(task.thread)
  parallelEvent(task.thread,"turn/completed",{turn:{id:task.turnId,status}})
}
const detailItems = [
  {id:"child-user",type:"userMessage",content:[{type:"text",text:"Review task"},{type:"localImage",path:"PRIVATE_IMAGE_PATH"}]},
  {id:"child-command",type:"commandExecution",status:"completed",command:"bun test --isolate --coverage 'tests/example file.test.ts'",commandActions:[{type:"unknown",command:"PRIVATE_PARSED_ACTION"}],cwd:"PRIVATE_OTHER_PROJECT",aggregatedOutput:"PRIVATE_COMMAND_LOG",exitCode:0,durationMs:120},
  {id:"child-plan",type:"plan",text:"Check tests"},
  {id:"child-file",type:"fileChange",status:"failed",changes:[{path:"/PRIVATE_OTHER_PROJECT/config.ts",diff:"PRIVATE_DIFF"}]},
  {id:"child-thinking",type:"reasoning",summary:["PRIVATE_REASONING"],content:["PRIVATE_REASONING"]},
  {id:"child-answer",type:"agentMessage",text:"Review complete"},
  {id:"child-tool",type:"functionCallOutput",output:"PRIVATE_TOOL_LOG"},
  {id:"child-mcp",type:"mcpToolCall",status:"completed",server:"workspace",tool:"search_files",arguments:{secret:"PRIVATE_ARG"},result:"PRIVATE_RESULT"},
  {id:"child-dynamic",type:"dynamicToolCall",status:"failed",tool:"run_check",arguments:{secret:"PRIVATE_ARG"},contentItems:["PRIVATE_RESULT"]},
  {id:"child-other-delegation",type:"functionCallOutput",kind:"delegation",isSteer:false,output:"<codex_delegation><source_thread_id>foreign-parent</source_thread_id><input>PRIVATE_FOREIGN</input></codex_delegation>"},
  {id:"child-delegation",type:"functionCallOutput",kind:"delegation",isSteer:false,output:"<codex_delegation><source_thread_id>remote-thread</source_thread_id><input>Parent delegated task</input></codex_delegation>"}
]
const webSearchItems = [
  {id:"web-search",type:"webSearch",query:"fallback ignored",action:{type:"search",query:"Codex streaming",queries:["Codex streaming","App Server protocol"]},results:[{body:"PRIVATE_SEARCH_RESULT"}],completedAtMs:1760000001000},
  {id:"web-open",type:"webSearch",query:"",action:{type:"openPage",url:"https://user:PRIVATE_PASS@example.test/private/PRIVATE_PATH?token=PRIVATE_QUERY#PRIVATE_HASH"},results:null,completedAtMs:1760000001000},
  {id:"web-find",type:"webSearch",query:"",action:{type:"findInPage",url:"https://example.test/PRIVATE_PATH?q=PRIVATE_QUERY",pattern:"streaming"},results:null,completedAtMs:1760000001000},
  {id:"web-old",type:"webSearch",query:"Legacy search",action:null,results:[{body:"PRIVATE_LEGACY_RESULT"}]},
  {id:"web-other",type:"webSearch",query:"Fallback search",action:{type:"other"},results:null},
  {id:"web-secret",type:"webSearch",query:"",action:{type:"search",query:"sk-PRIVATE_API_KEY_abcdefghijklmnopqrstuvwxyz123456789",queries:null},results:null,completedAtMs:1760000001000},
]
let current, prompt, n=0, next=0, restoredTurns=[], activeTurnId="turn"
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n")
const respond = (id, result) => send({ id, result })
const errorResponse = (id, message, code=-32600) => send({id,error:{code,message}})
const persist = (thread) => { persisted[thread.id] = thread; fs.writeFileSync(historyPath,JSON.stringify(persisted)) }
const nativeHistoryMeta=(id, overrides={})=>({
  id,cwd:process.env.FIXTURE_PROJECT,parentThreadId:null,ephemeral:false,source:"cli",
  status:{type:"notLoaded"},updatedAt:1760000000,name:null,preview:"History "+id,turns:[],
  ...overrides
})
const validHistory=[
  nativeHistoryMeta("history-cli",{name:"CLI conversation",preview:"Ignored preview"}),
  nativeHistoryMeta("history-desktop",{source:"vscode",status:{type:"idle"},preview:" Desktop   conversation "}),
  ...["history-archived-now","history-active-now","history-moved","history-child-now","history-source-change","history-resume-fail","history-resume-active","history-turn-active"].map(id=>nativeHistoryMeta(id)),
  nativeHistoryMeta("history-active",{status:{type:"active"}})
]
const hiddenHistory=[
  nativeHistoryMeta("history-other-project",{source:"unknown",cwd:path.dirname(process.env.FIXTURE_PROJECT)}),
  nativeHistoryMeta("history-child",{source:"unknown",parentThreadId:"other"}),
  nativeHistoryMeta("history-ephemeral",{ephemeral:true}),
  nativeHistoryMeta("history-archived",{source:"unknown",archived:true}),
  nativeHistoryMeta("history-error",{status:{type:"systemError"}}),
  nativeHistoryMeta("history-source",{source:{subAgent:"review"}}),
  nativeHistoryMeta("history-unknown-parent",{source:"unknown",parentThreadId:undefined}),
  nativeHistoryMeta("history-invalid-time",{updatedAt:"invalid"}),
]
const page2=[
  nativeHistoryMeta("history-page2",{source:"appServer",name:"Second page"}),
  nativeHistoryMeta("history-exec",{source:"exec",name:"Exec conversation"}),
  nativeHistoryMeta("history-unknown",{source:"unknown",name:"Unknown-source conversation"}),
]
const hiddenPage2=[
  nativeHistoryMeta("history-subagent-null",{source:{subAgent:"compact"}}),
  nativeHistoryMeta("history-nonenumerated-source",{source:"unexpectedSource"}),
  nativeHistoryMeta("history-unknown-ephemeral",{source:"unknown",ephemeral:true}),
]
const metadata = (thread, turns=[]) => ({...nativeHistoryMeta(thread.id),id:thread.id,cwd:thread.cwd,source:"vscode",turns,status:{type:thread.active?"active":"idle"}})
const event = (method, params) => send({ method, params: { threadId: current.id, ...params } })
const usage = (last,window)=>({total:{totalTokens:999999},last:{totalTokens:last},modelContextWindow:window})
const tokenEvent = (threadId,last,window)=>send({method:"thread/tokenUsage/updated",params:{threadId,turnId:"turn",tokenUsage:usage(last,window)}})
const finish = (status) => {
  current.active=false; persist(current)
  event("turn/completed", { turn: { id:activeTurnId, status } })
}
readline.createInterface({input:process.stdin}).on("line", line => {
  const { id, method, params, result, error } = JSON.parse(line)
  if (method) fs.appendFileSync(tracePath, method+"\n")
  switch(method) {
    case "initialize":
      fs.writeFileSync(path.join(process.env.FIXTURE_PROJECT,"fixture-client-info.json"),JSON.stringify(params.clientInfo))
      return params.capabilities?.experimentalApi ? respond(id, {}) : errorResponse(id,"missing plan capability")
    case "model/list": return respond(id, { data: [{id:"m",model:"m",displayName:"Model",isDefault:true,serviceTiers:[{id:"priority"}],inputModalities:["image","text"],supportedReasoningEfforts:["high","xhigh","max"].map(reasoningEffort=>({reasoningEffort}))},{id:"basic",inputModalities:["text"]}] })
    case "config/read": {
      if (process.env.FIXTURE_PROJECT_DEFAULTS) {
        if (params.includeLayers !== false || params.excludeOrigins !== true) return errorResponse(id, "invalid config projection")
        const config=params.cwd===process.env.FIXTURE_PROJECT ?
          {model:"m",model_reasoning_effort:"high",secret_fixture:"PRIVATE_CONFIG_CANARY"} :
          {model:null,model_reasoning_effort:null}
        if (process.env.FIXTURE_PROJECT_DEFAULTS==="error") return errorResponse(id,"PRIVATE_RPC_FAILURE")
        if (process.env.FIXTURE_PROJECT_DEFAULTS==="delay") return setTimeout(()=>respond(id,{config}),300)
        return respond(id,{config})
      }
      return respond(id,{config:{model:process.env.FIXTURE_CONFIG_MODEL||process.env.FIXTURE_MODEL||"m"}})
    }
    case "thread/unsubscribe":
      live.delete(params.threadId)
      return respond(id,{status:"unsubscribed"})
    case "experimentalFeature/list":
      return respond(id,{data:[{name:"goals",enabled:process.env.FIXTURE_DISABLED_THREAD_GOALS!=="1"}],nextCursor:null})
    case "thread/settings/update": {
      const thread=live.get(params.threadId)
      if(!thread || process.env.FIXTURE_NO_GOAL_SETTINGS) return errorResponse(id,"unsupported",-32601)
      fs.appendFileSync(path.join(process.env.FIXTURE_PROJECT,"fixture-goal-settings.log"),JSON.stringify(params)+"\n")
      const mode=params.collaborationMode
      thread.settings={model:mode?.settings.model??params.model??"m",effort:mode?.settings.reasoning_effort??params.effort??"high",serviceTier:params.serviceTier??null,collaborationMode:{mode:mode?.mode??"default"}}
      parallelEvent(thread,"thread/settings/updated",{threadSettings:thread.settings})
      return respond(id,{})
    }
    case "thread/goal/get":
    case "thread/goal/set":
    case "thread/goal/clear": {
      const thread=live.get(params.threadId)||(method==="thread/goal/get"?persisted[params.threadId]:null)
      if(process.env.FIXTURE_NO_GOALS) return errorResponse(id,"unsupported",-32601)
      if(!thread) return errorResponse(id,"no such thread")
      if(method==="thread/goal/get") {
        const replacement=path.join(process.env.FIXTURE_PROJECT,"fixture-replace-goal.json")
        if(fs.existsSync(replacement)) {
          thread.goal=JSON.parse(fs.readFileSync(replacement,"utf8"))
          fs.unlinkSync(replacement)
          persist(thread)
        }
        return respond(id,{goal:thread.goal || null})
      }
      if(params.origin!=="user") return errorResponse(id,"explicit origin required")
      if(method==="thread/goal/clear") {
        delete thread.goal;persist(thread)
        parallelEvent(thread,"thread/goal/cleared",{})
        return respond(id,{cleared:true})
      }
      thread.goal={threadId:thread.id, objective:params.objective??thread.goal.objective, status:params.status, createdAt:thread.goal?.createdAt??Date.now(), timeUsedSeconds:7, extra:"PRIVATE"}
      persist(thread)
      parallelEvent(thread,"thread/goal/updated",{goal:thread.goal})
      if(process.env.FIXTURE_UNCERTAIN_GOAL) return errorResponse(id,"private persistence error",-32603)
      if(process.env.FIXTURE_AUTOMATIC_GOAL_TURNS==="1"&&params.status==="active"&&!thread.active) {
        const turnId=thread.id+"-goal-"+(++n)
        thread.active=true
        thread.activeTurnId=turnId
        parallelTurns.set(thread.id,{thread,turnId,tag:"automatic-goal"})
        persist(thread)
        parallelEvent(thread,"turn/started",{turn:{id:turnId}})
      }
      return respond(id,{goal:thread.goal})
    }
    case "skills/list": {
      // Reject a scan of the default working directory or any unscoped request.
      if(!params.forceReload||!Array.isArray(params.cwds)||params.cwds.length!==1)
        return errorResponse(id,"Unscoped skills query")
      const cwd=params.cwds[0]
      if(process.env.FIXTURE_SKILLS_ERROR==="1") return errorResponse(id,"PRIVATE_SKILL_LIST_ERROR")
      const skills=[
        {name:"review",description:"Review code",path:path.join(cwd,".agents","skills","review","SKILL.md"),enabled:true,interface:{PRIVATE:"PRIVATE_SKILL_INTERFACE"}},
        {name:"disabled",description:"Disabled",path:path.join(cwd,"disabled","SKILL.md"),enabled:false},
        {name:"invalid",description:"Relative",path:"relative/SKILL.md",enabled:true},
        {name:"hidden",description:"Missing enabled",path:path.join(cwd,"hidden","SKILL.md")},
      ]
      if(fs.existsSync(path.join(cwd,"fixture-disable-skill"))) skills[0].enabled=false
      const result={data:[{cwd,skills,errors:[]},{cwd:path.dirname(cwd),skills:[{name:"foreign",description:"Foreign",path:path.join(path.dirname(cwd),"foreign","SKILL.md"),enabled:true}],errors:[]}]}
      if(process.env.FIXTURE_DELAY_SKILLS==="1") return setTimeout(()=>respond(id,result),200)
      return respond(id,result)
    }
    case "thread/start": {
      if(process.env.FIXTURE_FAIL_START==="1") return errorResponse(id,"failed to create native thread",-32603)
      let threadId
      do { next++; threadId=next===1?"remote-thread":"remote-thread-"+next } while (persisted[threadId])
      current={id:threadId,cwd:process.env.FIXTURE_WRONG_START_CWD==="1"?path.dirname(params.cwd):params.cwd,active:false}
      live.set(threadId,current)
      return respond(id,{thread:metadata(current),model:process.env.FIXTURE_MODEL||"m",reasoningEffort:process.env.FIXTURE_EFFORT||"high"})
    }
    case "thread/list": {
      if(params.cwd!==process.env.FIXTURE_PROJECT||params.useStateDbOnly!==true||typeof params.archived!=="boolean"||
          params.modelProviders!==undefined||params.sortKey!=="updated_at"||params.sortDirection!=="desc"||JSON.stringify([...params.sourceKinds].sort())!==JSON.stringify(["appServer","cli","exec","unknown","vscode"]))
        return errorResponse(id,"Unscoped history query",-32603)
      const owned=Object.values(persisted).filter(t=>t.id.startsWith("remote-thread")&&!t.archived).map(t=>metadata(t))
      const external=externalHistory()
      const externalEntries=externalVisible(external)?[external.thread]:[]
      if(params.includedThreadIds) {
        if(params.limit!==1||params.includedThreadIds.length!==1||params.cursor!==undefined)
          return errorResponse(id,"Invalid history recheck",-32603)
        const candidate=params.includedThreadIds[0]
        if(params.archived) {
          const found=persisted[candidate]
          return respond(id,{data:found?.archived?[metadata(found)]:[],nextCursor:null})
        }
        if(candidate==="history-archived-now") return respond(id,{data:[],nextCursor:null})
        const found=[...owned,...validHistory,...page2,...externalEntries].find(x=>x.id===candidate)
        return respond(id,{data:found?[candidate==="history-active-now"?{...found,status:{type:"active"}}:found]:[],nextCursor:null})
      }
      if(params.archived||params.limit!==20) return errorResponse(id,"Unbounded page",-32603)
      if(params.cursor==="PRIVATE_NATIVE_CURSOR") return respond(id,{data:[...page2,page2[2],...hiddenPage2],nextCursor:null})
      if(params.cursor!==undefined) return errorResponse(id,"Invalid native cursor",-32603)
      return respond(id,{data:[...owned,...owned.slice(0,1),...externalEntries,...validHistory,...hiddenHistory].slice(0,20),nextCursor:"PRIVATE_NATIVE_CURSOR"})
    }
    case "thread/read": {
      if(params.threadId==="history-external") {
        if(params.includeTurns!==false) return errorResponse(id,"External metadata only")
        const external=externalHistory()
        return external?respond(id,{thread:external.thread}):errorResponse(id,"Unknown external thread")
      }
      if(params.threadId.startsWith("history-")) {
        if(params.includeTurns!==false) return errorResponse(id,"History metadata only",-32603)
        const found=[...validHistory,...page2].find(x=>x.id===params.threadId)
        if(!found) return errorResponse(id,"thread not loaded: "+params.threadId)
        if(params.threadId==="history-moved") return respond(id,{thread:{...found,cwd:path.dirname(process.env.FIXTURE_PROJECT)}})
        if(params.threadId==="history-child-now") return respond(id,{thread:{...found,parentThreadId:"another"}})
        if(params.threadId==="history-source-change") return respond(id,{thread:{...found,source:{subAgent:"review"}}})
        return respond(id,{thread:found})
      }
      if(params.threadId.startsWith("detail-parallel-")) {
        const child = parallelChildren.get(params.threadId)
        if(!child || params.includeTurns!==false) return errorResponse(id,"Invalid parallel child")
        const count=(childReads.get(params.threadId)||0)+1
        childReads.set(params.threadId,count)
        if(count===2) setTimeout(()=>{
          send({method:"turn/started",params:{threadId:child.id,turn:{id:"child-turn"}}})
          send({method:"item/agentMessage/delta",params:{threadId:child.id,turnId:"child-turn",itemId:"same-child-item",delta:child.text+" live"}})
        },75)
        return respond(id,{thread:{id:child.id,cwd:child.parent.cwd,parentThreadId:child.parent.id,ephemeral:false,historyMode:"paginated"}})
      }
      if(params.threadId.startsWith("detail-")) {
        if(params.includeTurns!==false) return errorResponse(id,"Unbounded child read rejected",-32603)
        if(params.threadId==="detail-missing") return errorResponse(id,"thread not loaded: "+params.threadId)
        const readCount=(childReads.get(params.threadId)||0)+1
        childReads.set(params.threadId,readCount)
        if(params.threadId==="detail-late-slow" && lateProbe!==undefined) {
          respond(lateProbe,{data:[{id:"expired-turn",status:"inProgress",items:[]}]})
          lateProbe=undefined
        }
        if(params.threadId==="detail-live" && readCount===2) {
          const childEvent=(method, fields, childId="detail-live")=>send({method,params:{threadId:childId,turnId:"live-turn",...fields}})
          // A pre-subscription event must not become a hidden child cache.
          childEvent("item/agentMessage/delta",{itemId:"pre-watch",delta:"PRIVATE_BEFORE_FEED"})
          setTimeout(()=>{
            childEvent("turn/started",{turn:{id:"live-turn"}})
            childEvent("item/started",{item:{id:"live-text",type:"agentMessage",text:""}})
            childEvent("item/agentMessage/delta",{itemId:"live-text",delta:"Live "})
            childEvent("item/agentMessage/delta",{itemId:"suffix",delta:"suffix only"})
            childEvent("item/started",{item:{id:"live-tool",type:"commandExecution",status:"inProgress",command:"git status --short",cwd:"PRIVATE_CWD",aggregatedOutput:"PRIVATE_OUTPUT"}})
            childEvent("item/reasoning/delta",{itemId:"hidden-reasoning",delta:"PRIVATE_REASONING"})
            childEvent("item/agentMessage/delta",{itemId:"foreign-text",delta:"PRIVATE_FOREIGN"},"detail-v2")
          },100)
          setTimeout(()=>{
            childEvent("item/agentMessage/delta",{itemId:"live-text",delta:"reply"})
            childEvent("item/completed",{item:{id:"live-text",type:"agentMessage",text:"Live reply"}})
            childEvent("item/agentMessage/delta",{itemId:"live-text",delta:"PRIVATE_LATE"})
            childEvent("item/completed",{item:{id:"live-tool",type:"commandExecution",status:"completed",command:"git status --short",aggregatedOutput:"PRIVATE_TOOL_RESULT",exitCode:0,durationMs:25}})
            childEvent("turn/completed",{turn:{id:"live-turn",status:"completed"}})
            childEvent("turn/completed",{turn:{id:"live-turn",status:"completed"}})
          },300)
        }
        const wrongParent=params.threadId==="detail-wrong-parent"
        const wrongCwd=params.threadId==="detail-wrong-cwd" || (params.threadId==="detail-moved" && readCount>1)
        return respond(id,{thread:{
          id:params.threadId,parentThreadId:wrongParent?"foreign-parent":current.id,
          cwd:wrongCwd?path.dirname(current.cwd):current.cwd,ephemeral:params.threadId==="detail-ephemeral",
          historyMode:["detail-legacy","detail-late-legacy"].includes(params.threadId)?"legacy":"paginated",turns:[],
          ...(params.threadId.startsWith("detail-late-")&&{status:{type:params.threadId==="detail-late-idle"&&readCount>1?"idle":"active"}})
        }})
      }
      if(params.threadId==="broken-read") return errorResponse(id,"failed to read persisted history",-32603)
      const found=live.get(params.threadId)||persisted[params.threadId]
      if(!found) return errorResponse(id,"thread not loaded: "+params.threadId)
      // Some real Codex builds reject even metadata-only reads of blank
      // threads. The controller must not depend on either read or resume.
      if(!persisted[params.threadId]) return errorResponse(id,"failed to load pending thread metadata",-32603)
      return respond(id,{thread:metadata(found)})
    }
    case "thread/items/list": {
      if(params.threadId==="history-external") {
        const external=externalHistory()
        if(!external||external.thread.historyMode!=="paginated"||!Number.isInteger(params.limit)||params.limit<1||params.limit>50||params.sortDirection!=="desc"||params.deferImages!==true) return errorResponse(id,"Invalid external items request")
        fs.appendFileSync(path.join(process.env.FIXTURE_PROJECT,"external-limits.log"),params.limit+"\n")
        const items=external.items.slice().reverse().slice(0,params.limit).map(item=>external.supportsDeferImages&&item.type==="userMessage"?{...item,content:item.content.map(part=>part.type==="image"?{type:"image",imageRef:{id:"PRIVATE_IMAGE_REF",url:"PRIVATE_IMAGE_REF_URL"}}:part)}:item)
        const result={data:items.map(item=>({turnId:"external-turn",item})),nextCursor:null}
        if(external.pause) {
          const ready=path.join(process.env.FIXTURE_PROJECT,"external-read-started")
          const release=path.join(process.env.FIXTURE_PROJECT,"external-read-release")
          fs.writeFileSync(ready,"")
          const timer=setInterval(()=>{
            if(!fs.existsSync(release)) return
            fs.unlinkSync(release); clearInterval(timer); respond(id,result)
          },10)
          return
        }
        return respond(id,result)
      }
      if(params.threadId.startsWith("detail-parallel-")) {
        const child=parallelChildren.get(params.threadId)
        if(!child||params.limit!==50||params.sortDirection!=="desc") return errorResponse(id,"Invalid child history")
        return respond(id,{data:[{turnId:"child-history",item:{type:"agentMessage",id:"same-child-history",text:child.text+" history"}}],nextCursor:null})
      }
      if(!params.threadId.startsWith("detail-")||params.limit!==50||params.sortDirection!=="desc")
        return errorResponse(id,"Unexpected item page",-32603)
      if(params.threadId==="detail-unsupported") return errorResponse(id,"method unsupported",-32601)
      const data=(params.threadId==="detail-websearch"?webSearchItems:detailItems).map(item=>({turnId:"agent-turn",item})).reverse()
      const result={data,nextCursor:null,backwardsCursor:null}
      if(params.threadId==="detail-big"||params.threadId==="detail-timeout") {
        const oversized=()=> {
          respond(id,{data:[{turnId:"agent-turn",item:{id:"oversized",type:"agentMessage",text:"x".repeat(17*1024*1024)}}]})
          event("item/agentMessage/delta",{itemId:"parent-after-read",delta:"PARENT_SURVIVED"})
          if(current.active) finish("completed")
        }
        if(params.threadId==="detail-timeout") return setTimeout(oversized,6500)
        return oversized()
      }
      if(params.threadId==="detail-delay") return setTimeout(()=>respond(id,result),250)
      return respond(id,result)
    }
    case "thread/turns/list":
      if(params.threadId==="history-external") {
        const external=externalHistory()
        if(!external||external.thread.historyMode!=="legacy"||params.limit>20||!params.limit||params.itemsView!=="full"||params.sortDirection!=="desc"||params.deferImages!==true) return errorResponse(id,"Invalid external turns request")
        const failed=external.thread.status?.type==="systemError"
        return respond(id,{data:[{id:"external-turn",status:failed?"failed":"interrupted",...(failed&&{error:{message:"PRIVATE_USAGE_LIMIT_DETAIL",codexErrorInfo:"usageLimitExceeded"}}),items:external.items}],nextCursor:null})
      }
      if(params.threadId===current?.id) {
        if(params.itemsView!=="full"||params.sortDirection!=="desc"||params.limit>20||!params.limit)
          return errorResponse(id,"Expected bounded newest-first page",-32603)
        if(current.large && params.limit===20)
          return respond(id,{data:[{items:[{text:"x".repeat(17*1024*1024)}]}]})
        return respond(id,{data:restoredTurns.slice().reverse().slice(0,params.limit),nextCursor:null})
      }
      if(params.threadId.startsWith("detail-late-")) {
        const legacy=params.threadId==="detail-late-legacy"
        if(params.limit!==1||params.sortDirection!=="desc"||params.itemsView!==(legacy?"full":"notLoaded")) return errorResponse(id,"Invalid active turn probe")
        if(params.threadId==="detail-late-unsupported") return errorResponse(id,"Unsupported turn probe",-32601)
        if(params.threadId==="detail-late-slow") {
          // Hold the probe until the final mandatory read has been sent.
          send({method:"item/completed",params:{threadId:params.threadId,turnId:"expired-turn",item:{type:"reasoning",id:"unverified",summary:[],content:[]}}})
          lateProbe=id
          return
        }
        if(params.threadId.startsWith("detail-late-init-")) {
          const emit=(method,fields,turnId="existing-turn")=>send({method,params:{threadId:params.threadId,turnId,...fields}})
          const reason={type:"reasoning",id:"PRIVATE_INIT_ID",summary:["PRIVATE_INIT_SUMMARY"],content:[]}
          emit("item/completed",{item:{...reason,id:"PRIVATE_OTHER_ID"}},"other-turn")
          emit("item/reasoning/textDelta",{itemId:reason.id,delta:"PRIVATE_INIT_TEXT"})
          if(params.threadId==="detail-late-init-reply") {
            emit("item/completed",{item:reason})
            emit("item/completed",{item:reason})
            emit("item/agentMessage/delta",{itemId:"reply",delta:"Visible text"})
          }
        }
        if(params.threadId==="detail-late-race") send({method:"turn/completed",params:{threadId:params.threadId,turn:{id:"existing-turn",status:"completed"}}})
        return respond(id,{data:[{id:"existing-turn",status:"inProgress",items:legacy?detailItems:[]}],nextCursor:null})
      }
      if(params.threadId!=="detail-legacy"||params.limit!==1||params.itemsView!=="full"||params.sortDirection!=="desc")
        return errorResponse(id,"Unexpected legacy page",-32603)
      return respond(id,{data:[{id:"agent-turn",items:detailItems}],nextCursor:null,backwardsCursor:null})
    case "thread/resume": {
      if(Object.keys(params).length!==2||!params.excludeTurns) return errorResponse(id,"Expected metadata-only resume",-32603)
      if(params.threadId==="history-external") {
        const external=externalHistory()
        if(!externalVisible(external)) return errorResponse(id,"no rollout found for thread id "+params.threadId)
        current={id:external.thread.id,cwd:external.thread.cwd,active:false}
        live.set(current.id,current)
        tokenEvent(current.id,12345,400000)
        return respond(id,{model:"m",reasoningEffort:"high",thread:external.thread})
      }
      if(params.threadId.startsWith("history-")) {
        if(params.threadId==="history-resume-fail") {
          tokenEvent(params.threadId,99999,100000)
          return errorResponse(id,"Native resume unavailable",-32603)
        }
        const found=[...validHistory,...page2].find(x=>x.id===params.threadId)
        if(!found) return errorResponse(id,"no rollout found for thread id "+params.threadId)
        current={id:found.id,cwd:found.cwd,active:false}
        live.set(current.id,current)
        const status=params.threadId==="history-resume-active"?{type:"active"}:{type:"idle"}
        restoredTurns=[{
          id:"historical-turn",status:params.threadId==="history-turn-active"?"inProgress":"completed",
          items:[{id:"historical-user",type:"userMessage",content:[{type:"text",text:"Prior user request"}]},
            {id:"historical-assistant",type:"agentMessage",text:"Prior Codex reply"}]
        }]
        tokenEvent("foreign-context",777777,1)
        tokenEvent(found.id,12345,400000)
        if(process.env.FIXTURE_DELAY_HISTORY==="1")
          return setTimeout(()=>respond(id,{model:"m",reasoningEffort:"high",thread:{...found,status,turns:[]}}),250)
        return respond(id,{model:"m",reasoningEffort:"high",thread:{...found,status,turns:[]}})
      }
      // Match real Codex: an empty loaded thread has no persisted rollout.
      if(!persisted[params.threadId]) return errorResponse(id,"no rollout found for thread id "+params.threadId)
      current=persisted[params.threadId]
      live.set(current.id,current)
      if(current.contextUsage) tokenEvent(current.id,current.contextUsage.last,current.contextUsage.window)
      tokenEvent("foreign-context",777777,1)
      restoredTurns=[{id:"done",status:"completed",items:[{type:"agentMessage",id:"a",text:"Saved reply"},...(current.subagentItems||[]),...(current.contextItems||[]),...(current.toolItems||[])]}]
      if(current.large) restoredTurns.push({id:"next",status:"completed",items:[{type:"agentMessage",id:"b",text:"Latest reply"}]})
      return respond(id,{thread:metadata(current),model:current.model,reasoningEffort:current.effort,collaborationMode:current.mode,serviceTier:current.tier})
    }
    case "thread/archive": {
      const found=live.get(params.threadId)||persisted[params.threadId]
      if(!found||found.active||found.failArchive) return errorResponse(id,"failed to archive session",-32603)
      persist({...found,archived:true})
      live.delete(found.id)
      return respond(id,{})
    }
    case "thread/compact/start": {
      current=live.get(params.threadId)
      prompt=current?.prompt
      if (Object.keys(params).length!==1 || !current || params.threadId!==current.id || prompt==="reject-compact") return errorResponse(id,"Cannot compact")
      if (prompt==="late-compact") return setTimeout(()=>errorResponse(id,"Cannot compact"),250)
      const thread=current
      const previousTurnId=thread.activeTurnId
      const turnId="manual-turn-"+(++n)
      const item={type:"contextCompaction",id:turnId+"-item"}
      thread.active=true
      thread.activeTurnId=turnId
      respond(id,{})
      // Each native compact has a new turn ID. The test releases the two
      // phases explicitly so STARTED arrives after the RPC acknowledgement
      // and completion cannot overtake the idle-only assertion under load.
      const startPath=path.join(thread.cwd,thread.id+"-compact-start")
      const finishPath=path.join(thread.cwd,thread.id+"-compact-finish")
      let started=false
      const timer=setInterval(()=>{
        if(!started && fs.existsSync(startPath)) {
          fs.unlinkSync(startPath)
          started=true
          // A delayed completion from the preceding turn must not settle
          // the just-dispatched compact before its own start notification.
          parallelEvent(thread,"turn/completed",{turn:{id:previousTurnId,status:"completed"}})
          parallelEvent(thread,"turn/started",{turn:{id:turnId}})
          parallelEvent(thread,"item/started",{turnId,item})
        }
        if(!started || !fs.existsSync(finishPath)) return
        fs.unlinkSync(finishPath)
        clearInterval(timer)
        parallelEvent(thread,"item/completed",{turnId,item})
        thread.active=false; persist(thread)
        parallelEvent(thread,"turn/completed",{turn:{id:turnId,status:"completed"}})
      },10)
      return
    }
    case "turn/start":
      current=live.get(params.threadId)
      if(!current) return errorResponse(id,"thread not loaded: "+params.threadId)
      prompt=params.input[0].text||""
      activeTurnId=prompt==="hold-next"?"turn-next":"turn"
      if (prompt==="late-reject") return setTimeout(()=>errorResponse(id,"thread not found: "+params.threadId),250)
      if (prompt==="late-accept") return setTimeout(()=>respond(id,{turn:{id:"turn"}}),250)
      if (prompt==="late-start") {
        setTimeout(()=>event("turn/started",{turn:{id:"turn"}}),150)
        return setTimeout(()=>{
          errorResponse(id,"late failure")
          event("item/agentMessage/delta",{turnId:"turn",itemId:"after",delta:"still running"})
        },250)
      }
      current.prompt=prompt
      current.activeTurnId=activeTurnId
      if(prompt.startsWith("parallel-")) {
        const thread=current
        if(thread.active) return errorResponse(id,"Overlapping native turn")
        const tag=prompt
        const turnId=thread.id+"-native-"+(++n)
        thread.active=true
        thread.activeTurnId=turnId
        thread.model=params.model||thread.model||"m"
        thread.effort=params.effort||thread.effort||null
        if(params.collaborationMode) {
          thread.mode=params.collaborationMode
          thread.model=thread.mode.settings.model
          thread.effort=thread.mode.settings.reasoning_effort
        }
        if("serviceTier" in params) thread.tier=params.serviceTier
        const task={thread,turnId,tag}
        parallelTurns.set(thread.id,task)
        persist(thread)
        parallelEvent(thread,"turn/started",{turn:{id:turnId}})
        respond(id,{turn:{id:turnId}})
        parallelEvent(thread,"item/started",{turnId,item:{type:"userMessage",id:"same-user",content:params.input}})
        parallelEvent(thread,"item/agentMessage/delta",{turnId,itemId:"same-reply",delta:tag+" first"})
        setTimeout(()=>{
          if(parallelTurns.get(thread.id)!==task) return
          parallelEvent(thread,"item/agentMessage/delta",{turnId,itemId:"same-reply",delta:" tail"})
          parallelEvent(thread,"thread/tokenUsage/updated",{turnId,tokenUsage:usage(tag.endsWith("A")?111:222,400000)})
        },60)
        if(tag.includes("approval")||tag.includes("ask")) {
          const rpc="request:"+thread.id
          parallelRequests.set(rpc,task)
          if(tag.includes("ask"))
            send({id:rpc,method:"item/tool/requestUserInput",params:{threadId:thread.id,turnId,itemId:"same-ask",questions:[{id:"q",question:"Target?",isSecret:false,isOther:false,options:[{label:"Web",description:"Browser"}]}]}})
          else
            send({id:rpc,method:"item/commandExecution/requestApproval",params:{threadId:thread.id,turnId,itemId:"same-cmd",command:"echo "+tag,cwd:thread.cwd}})
        }
        if(tag.includes("child")) {
          const childId="detail-parallel-"+thread.id
          parallelChildren.set(childId,{id:childId,parent:thread,text:tag})
          parallelEvent(thread,"item/completed",{turnId,item:{id:"same-spawn",type:"subAgentActivity",kind:"started",agentThreadId:childId,agentPath:"/root/"+tag,model:thread.model,reasoningEffort:"high"}})
        }
        // A notification using the exact same item ID but foreign thread must
        // never be applied to either loaded parent.
        send({method:"item/agentMessage/delta",params:{threadId:"unowned-parent",turnId,itemId:"same-reply",delta:"PRIVATE_FOREIGN_PARALLEL"}})
        return
      }
      if (params.collaborationMode || "serviceTier" in params || params.input.some(v=>v.type==="image"||v.type==="skill"))
        fs.writeFileSync(path.join(process.env.FIXTURE_PROJECT,"last-turn.json"),JSON.stringify(params))
      if (params.collaborationMode) {
        current.mode=params.collaborationMode
        current.model=current.mode.settings.model
        current.effort=current.mode.settings.reasoning_effort
      }
      if ("serviceTier" in params) current.tier=params.serviceTier
      if(prompt==="missing-turn") return errorResponse(id,"thread not found: "+params.threadId)
      current.active=true
      current.model=params.model||current.model
      current.effort=params.effort||current.effort
      current.large=prompt==="large-history"
      current.failArchive=prompt==="archive-fail"
      persist(current)
      if(prompt==="turn-uncertain") return errorResponse(id,"turn dispatch failed",-32603)
      event("turn/started",{turn:{id:activeTurnId}});
      if(prompt==="native-settings") event("thread/settings/updated",{threadSettings:{model:"m",effort:"xhigh",serviceTier:null,collaborationMode:{mode:"default"}}})
      respond(id,{turn:{id:activeTurnId}});
      event("item/started",{item:{type:"userMessage",id:"u"+(++n),content:params.input}});
      event("item/agentMessage/delta",{itemId:"a"+n,delta:"Hello "});
      event("item/agentMessage/delta",{itemId:"a"+n,delta:"world"});
      if(prompt==="ask"||prompt==="secret") return send({id:"server-request",method:"item/tool/requestUserInput",params:{
        threadId:current.id,turnId:"turn",itemId:"ask",questions:[
          {id:"q",question:"Which target?",isSecret:prompt==="secret",isOther:false,options:[{label:"Web",description:"Browser"}]},
          {id:"note",question:"Any notes?",isSecret:false,isOther:true,options:null}
        ]
      }})
      if(prompt==="extra-permissions") return send({id:"server-request",method:"item/commandExecution/requestApproval",params:{threadId:current.id,turnId:"turn",itemId:"cmd",command:"echo hi",cwd:current.cwd,additionalPermissions:{}}})
      if(prompt==="approval") return eventApproval();
      if(prompt==="unsupported") return send({id:"server-request",method:"item/permissions/requestApproval",params:{threadId:current.id,turnId:"turn"}});
      if(prompt==="file") {
        event("item/started",{item:{type:"fileChange",id:"file",changes:[{path:"hello.txt",kind:{type:"add"},diff:"+hello"}],status:"inProgress"}});
        return send({id:"file-approval",method:"item/fileChange/requestApproval",params:{threadId:current.id,turnId:"turn",itemId:"file"}});
      }
      if(prompt==="hold"||prompt==="hold-next") return;
      if(prompt==="context") {
        tokenEvent(current.id,35000,400000)
        tokenEvent("child-context",999999,1)
        tokenEvent(current.id,-4,400000)
        tokenEvent(current.id,12345,-1)
        const compact={id:"compact-item",type:"contextCompaction"}
        event("item/started",{item:compact,turnId:"turn"})
        event("thread/compacted",{turnId:"turn"})
        event("contextCompacted",{turnId:"turn"})
        event("item/completed",{item:compact,turnId:"turn"})
        event("item/completed",{item:compact,turnId:"turn"})
        event("item/started",{item:compact,turnId:"turn"})
        current.contextUsage={last:35000,window:400000}
        current.contextItems=[compact]
      }
      if(prompt==="context-null") tokenEvent(current.id,0,null)
      if(prompt==="context-overflow") tokenEvent(current.id,410000,400000)
      if(prompt==="context-pending"||prompt==="context-failed"||prompt==="context-disconnected") {
        event("item/started",{item:{id:"pending-compact",type:"contextCompaction"},turnId:"turn"})
        if(prompt==="context-pending") return
        if(prompt==="context-disconnected") return setTimeout(()=>process.exit(0),50)
        finish("failed");return
      }
      if(prompt==="web-search-activity") {
        const item = webSearchItems[0]
        const {completedAtMs,...started}=item
        event("item/started",{turnId:activeTurnId,item:started,startedAtMs:1760000000000})
        current.toolItems=webSearchItems
        for(const item of webSearchItems.slice(0,3)) event("item/completed",{turnId:activeTurnId,item,completedAtMs:item.completedAtMs})
        event("item/completed",{turnId:activeTurnId,item,completedAtMs})
        send({method:"item/completed",params:{threadId:"unowned-parent",turnId:activeTurnId,item:{...item,id:"foreign-web",query:"FOREIGN_SEARCH",action:null}}})
      }
      if(prompt==="mcp-activity") {
        const tools=[
          {id:"parent-mcp",type:"mcpToolCall",server:"workspace",tool:"search_files",status:"inProgress",arguments:{token:"PRIVATE_MCP_ARGUMENT"}},
          {id:"parent-dynamic",type:"dynamicToolCall",tool:"run_check",status:"inProgress",arguments:{value:"PRIVATE_DYNAMIC_ARGUMENT"}},
          {id:"parent-command",type:"commandExecution",command:"rg -n 'example phrase' src --glob '*.ts'",status:"inProgress",aggregatedOutput:"PRIVATE_COMMAND_OUTPUT",commandActions:[{type:"unknown",command:"PRIVATE_ACTION"}]}
        ]
        for(const item of tools) event("item/started",{turnId:activeTurnId,item})
        event("item/mcpToolCall/progress",{turnId:activeTurnId,itemId:"parent-mcp",message:"PRIVATE_MCP_PROGRESS"})
        current.toolItems=[
          {...tools[0],status:"completed",durationMs:123,result:{content:[{type:"text",text:"PRIVATE_MCP_RESULT"}]}},
          {...tools[1],status:"failed",durationMs:8,contentItems:[{type:"inputText",text:"PRIVATE_DYNAMIC_RESULT"}],error:"PRIVATE_DYNAMIC_ERROR"},
          {...tools[2],status:"completed",exitCode:0,durationMs:11},
          {id:"parent-unsafe",type:"mcpToolCall",server:"sk-PRIVATE_SERVER_KEY",tool:"lookup",status:"completed",result:"PRIVATE_EXTRA_RESULT"}
        ]
        for(const item of current.toolItems) event("item/completed",{turnId:activeTurnId,item})
        event("item/completed",{turnId:activeTurnId,item:current.toolItems[0]})
        send({method:"item/completed",params:{threadId:"unowned-parent",turnId:activeTurnId,item:{type:"mcpToolCall",id:"foreign-mcp",server:"foreign",tool:"unowned_tool",status:"completed"}}})
      }
      if(prompt==="subagents"||prompt.startsWith("child-details")) {
        const spawn = (id,receiver,model,reasoningEffort,status,prompt)=>({
          id,type:"collabAgentToolCall",tool:"spawnAgent",status:"completed",senderThreadId:current.id,
          receiverThreadIds:[receiver],model,reasoningEffort,prompt,
          agentsStates:{[receiver]:{status,message:"PRIVATE_CHILD_RESULT"}}
        })
        const v2=(id,agentThreadId,kind,agentPath,model=null,reasoningEffort=null)=>({
          id,type:"subAgentActivity",kind,agentThreadId,agentPath,model,reasoningEffort
        })
        event("item/started",{item:{id:"begin",type:"collabAgentToolCall",tool:"spawnAgent",status:"inProgress",senderThreadId:current.id,receiverThreadIds:[],agentsStates:{},model:"model-a",reasoningEffort:"high",prompt:"Check code"}})
        current.subagentItems=[
          spawn("spawn-v1","child-v1","model-a","high","running","Check code"),
          {id:"wait-v1",type:"collabAgentToolCall",tool:"wait",status:"completed",senderThreadId:current.id,receiverThreadIds:["child-v1"],agentsStates:{"child-v1":{status:"completed",message:"PRIVATE_CHILD_RESULT"}},prompt:null,model:null,reasoningEffort:null},
          {id:"tool-completed-only",type:"collabAgentToolCall",tool:"sendInput",status:"completed",senderThreadId:current.id,receiverThreadIds:["child-unknown"],agentsStates:{},prompt:"Parent assignment"},
          spawn("spawn-running","child-running","model-b",null,"running","Keep running"),
          v2("v2-start","child-v2","started","/root/worker","model-c","xhigh"),
          {...spawn("late-v1","child-v2","requested-model","low","running",null),prompt:null},
          v2("v2-complete","child-v2","completed","/root/worker"),
          v2("v2-mailbox","child-v2","interacted","/root/worker"),
          v2("v2-stop","child-stopped","interrupted","/root/halted",null,null),
          {...spawn("nested","not-our-agent","wrong","high","running","FOREIGN_ASSIGNMENT"),senderThreadId:"foreign-parent"},
          v2("self",current.id,"started","/root/self","hidden","high")
        ]
        if(prompt.startsWith("child-details")) {
          const details=["detail-live","detail-v2","detail-legacy","detail-missing","detail-ephemeral","detail-wrong-parent","detail-wrong-cwd","detail-moved","detail-unsupported","detail-big","detail-timeout","detail-delay"]
          if(prompt==="child-details-websearch") details.push("detail-websearch")
          if(prompt==="child-details-late") details.push("detail-late-paginated","detail-late-legacy","detail-late-unsupported","detail-late-race","detail-late-idle","detail-late-init-thinking","detail-late-init-reply","detail-late-slow")
          for(const id of details) {
            current.subagentItems.push(v2("activity-"+id,id,"started","/root/"+id,"model-c","high"))
          }
        }
        for(const item of current.subagentItems) event("item/completed",{item})
        send({method:"item/completed",params:{threadId:"foreign-parent",turnId:"other",item:v2("foreign","foreign-id","started","/root/foreign","wrong","high")}})
        if(prompt==="child-details-hold") return
      }
      if(prompt==="bounded-agents") {
        current.subagentItems=Array.from({length:70},(_,i)=>({
          id:"call-"+i,type:"collabAgentToolCall",tool:"spawnAgent",status:"completed",senderThreadId:current.id,
          receiverThreadIds:["child-bounded-"+i],model:"x".repeat(2000),reasoningEffort:"y".repeat(200),prompt:"z".repeat(2000),
          agentsStates:{["child-bounded-"+i]:{status:"running",message:"PRIVATE_CHILD_RESULT"}}
        }))
        for(const item of current.subagentItems) event("item/completed",{item})
      }
      event("item/completed",{item:{type:"agentMessage",id:"a"+n,text:"Hello world"}});
      finish("completed");
      break;
    case "turn/steer": {
      const task=parallelTurns.get(params.threadId)
      if(task) {
        if(params.expectedTurnId!==task.turnId || params.input.length!==1 ||
            params.input[0].type!=="text" || !params.clientUserMessageId)
          return errorResponse(id,"Invalid parallel steer")
        const item={type:"userMessage",id:"steer-"+params.clientUserMessageId,content:params.input}
        parallelEvent(task.thread,"item/started",{turnId:task.turnId,item})
        parallelEvent(task.thread,"item/completed",{turnId:task.turnId,item})
        respond(id,{turnId:task.turnId})
        if(params.input[0].text==="parallel-finish") parallelFinish(task,"completed")
        if(params.input[0].text==="parallel-fail") parallelFinish(task,"failed")
        return
      }
      current=live.get(params.threadId)
      activeTurnId=current?.activeTurnId||"turn"
      if(Object.keys(params).sort().join(",")!=="clientUserMessageId,expectedTurnId,input,threadId"
        ||params.threadId!==current?.id||typeof params.clientUserMessageId!=="string"
        ||params.input.length!==1||params.input[0].type!=="text"||params.input[0].text_elements.length!==0)
        return errorResponse(id,"Incorrect steer payload",-32603)
      if(!current.active) return errorResponse(id,"no active turn to steer")
      if(params.expectedTurnId!==activeTurnId)
        return errorResponse(id,"expected active turn id \u0060"+params.expectedTurnId+"\u0060 but found \u0060"+activeTurnId+"\u0060")
      const text=params.input[0].text
      if(text==="native-stale") return errorResponse(id,"no active turn to steer")
      if(text==="native-mismatch") return errorResponse(id,"expected active turn id \u0060"+activeTurnId+"\u0060 but found \u0060PRIVATE_NEW_TURN\u0060")
      if(text==="native-compact") return errorResponse(id,"cannot steer a compact turn")
      const item={type:"userMessage",id:"steered-"+params.clientUserMessageId,content:params.input}
      event("item/started",{turnId:activeTurnId,item})
      event("item/completed",{turnId:activeTurnId,item})
      if(text==="native-unknown") return errorResponse(id,"PRIVATE_INTERNAL_ERROR",-32603)
      if(text==="bad-ack") return respond(id,{turnId:"PRIVATE_WRONG_ACK"})
      if(text==="delayed-ack") {
        const idBefore=activeTurnId
        return setTimeout(()=>respond(id,{turnId:idBefore}),250)
      }
      return respond(id,{turnId:activeTurnId})
    }
    case "turn/interrupt": {
      const task=parallelTurns.get(params.threadId)
      if(task) {
        if(params.turnId!==task.turnId) return errorResponse(id,"Wrong parallel turn")
        respond(id,{})
        parallelFinish(task,"interrupted")
        return
      }
      current=live.get(params.threadId)
      activeTurnId=current?.activeTurnId||"turn"
      if(!current || params.turnId!==activeTurnId) return errorResponse(id,"Wrong interrupt")
      respond(id,{});finish("interrupted");break;
    }
    case undefined:
      if(parallelRequests.has(id)) {
        const task=parallelRequests.get(id)
        parallelRequests.delete(id)
        parallelEvent(task.thread,"item/completed",{turnId:task.turnId,item:{type:"agentMessage",id:"same-approval-result",text:result?.answers ? JSON.stringify(result.answers) : result?.decision || "unsupported"}})
        if(parallelTurns.get(task.thread.id)===task) parallelFinish(task,"completed")
        return
      }
      if (id === "approval" || id === "file-approval" || id === "server-request") {
        event("item/completed",{item:{type:"agentMessage",id:"approval-result",text:result?.answers ? JSON.stringify(result.answers) : result?.decision || (error ? "unsupported" : "missing")}});
        finish("completed")
      }
  }
})
function eventApproval() {
  return send({ id:"approval",method:"item/commandExecution/requestApproval",params:{threadId:current.id,turnId:"turn",itemId:"cmd",command:"echo hi",cwd:current.cwd} })
}
`.trimStart()
