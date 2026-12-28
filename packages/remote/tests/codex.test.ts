import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  realpath,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import {
  CodexController,
  RemoteActionError,
  type Snapshot,
} from "../src/server/codex"
import { readCodexProjects } from "../src/server/projects"
import { truncationSuffix } from "../src/subagent-history"

let root: string
let project: string
let data: string
let controller: CodexController
const changes: [string | undefined, string | null | undefined][] = []
const fixture = String.raw`
// Run through the test runner's native executable, not a Unix shebang.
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
    case "initialize": return params.capabilities?.experimentalApi ? respond(id, {}) : errorResponse(id,"missing plan capability")
    case "model/list": return respond(id, { data: [{id:"m",model:"m",displayName:"Model",isDefault:true,serviceTiers:[{id:"priority"}],inputModalities:["image","text"],supportedReasoningEfforts:[{reasoningEffort:"high"}]},{id:"basic",inputModalities:["text"]}] })
    case "thread/start": {
      if(process.env.FIXTURE_FAIL_START==="1") return errorResponse(id,"failed to create native thread",-32603)
      let threadId
      do { next++; threadId=next===1?"remote-thread":"remote-thread-"+next } while (persisted[threadId])
      current={id:threadId,cwd:params.cwd,active:false}
      live.set(threadId,current)
      return respond(id,{thread:metadata(current),model:"m",reasoningEffort:"high"})
    }
    case "thread/list": {
      if(params.cwd!==process.env.FIXTURE_PROJECT||params.useStateDbOnly!==true||params.archived!==false||
          params.modelProviders!==undefined||params.sortKey!=="updated_at"||params.sortDirection!=="desc"||JSON.stringify([...params.sourceKinds].sort())!==JSON.stringify(["appServer","cli","exec","unknown","vscode"]))
        return errorResponse(id,"Unscoped history query",-32603)
      const owned=Object.values(persisted).filter(t=>t.id.startsWith("remote-thread")&&!t.archived).map(t=>metadata(t))
      const external=externalHistory()
      const externalEntries=externalVisible(external)?[external.thread]:[]
      if(params.includedThreadIds) {
        if(params.limit!==1||params.includedThreadIds.length!==1||params.cursor!==undefined)
          return errorResponse(id,"Invalid history recheck",-32603)
        const candidate=params.includedThreadIds[0]
        if(candidate==="history-archived-now") return respond(id,{data:[],nextCursor:null})
        const found=[...owned,...validHistory,...page2,...externalEntries].find(x=>x.id===candidate)
        return respond(id,{data:found?[candidate==="history-active-now"?{...found,status:{type:"active"}}:found]:[],nextCursor:null})
      }
      if(params.limit!==20) return errorResponse(id,"Unbounded page",-32603)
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
        return respond(id,{data:[{id:"external-turn",status:"interrupted",items:external.items}],nextCursor:null})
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
      if (params.collaborationMode || "serviceTier" in params || params.input.some(v=>v.type==="image"))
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
function draftId() {
  const draft = controller.snapshot().draft
  if (!draft) throw new Error("Expected local draft")
  return draft.id
}
async function until(predicate: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("Timed out waiting for fixture")
}
// Explicit argv preserves a path containing spaces on every OS, without
// relying on executable permissions, a .cmd shim, or a shell.
function fixtureCommand() {
  return {
    codexPath: process.execPath,
    codexArgs: [join(root, "mock codex.js")],
  }
}
beforeEach(async () => {
  changes.length = 0
  root = await realpath(await mkdtemp(join(tmpdir(), "remote-codex-")))
  project = join(root, "project")
  data = join(root, "data")
  await mkdir(project)
  await writeFile(fixtureCommand().codexArgs[0], fixture)
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: (id, draft) => changes.push([id, draft]),
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
})
afterEach(async () => {
  await controller.close()
  await rm(root, { recursive: true, force: true })
})
test("lists models, whitelists projects, persists only the created thread, streams text", async () => {
  expect(controller.snapshot().models).toEqual([
    {
      id: "m",
      name: "Model",
      efforts: ["high"],
      isDefault: true,
      fast: true,
      images: true,
    },
    {
      id: "basic",
      name: "basic",
      efforts: [],
      isDefault: false,
      fast: false,
      images: false,
    },
  ])
  await expect(controller.createThread("not-allowed")).rejects.toThrow(
    "Unknown project",
  )
  await controller.createThread("p")
  const originalDraft = draftId()
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().activeThreadId).toBe(originalDraft)
  const before = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/start")
  try {
    await controller.selectThread("unknown")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("unknown_thread")
  }
  await expect(
    controller.send(draftId(), "Hi", "other", undefined, "bad"),
  ).rejects.toThrow("Unsupported model")
  await controller.send(draftId(), "Hi", "m", "high", "first")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(controller.snapshot().threads[0]?.title).toBe("Hi")
  expect(controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().materializedDraftId).toBe(originalDraft)
  expect(controller.promotedThreadId(originalDraft)).toBe("remote-thread")
  expect(controller.promotedThreadId("remote-thread")).toBeNull()
  await controller.send(
    originalDraft,
    "Repeated draft",
    undefined,
    undefined,
    "first",
  )
  expect(controller.snapshot().messages.map((m) => m.text)).not.toContain(
    "Repeated draft",
  )
  expect(
    (
      JSON.parse(await readFile(join(data, "threads.json"), "utf8")) as {
        id: string
      }[]
    )[0].id,
  ).toBe("remote-thread")
  await controller.send(
    "remote-thread",
    "Repeated",
    undefined,
    undefined,
    "first",
  )
  expect(controller.snapshot().messages.map((m) => m.text)).not.toContain(
    "Repeated",
  )
})
test("displays safe parent MCP and dynamic tool lifecycle in live and restored messages", async () => {
  await controller.close()
  const frames: Snapshot[] = []
  const options = {
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    env: { ...process.env, FIXTURE_PROJECT: project },
  }
  controller = new CodexController({
    ...options,
    onChange: () => frames.push(structuredClone(controller.snapshot())),
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(draftId(), "mcp-activity", undefined, undefined, "mcp")
  await until(() => !controller.snapshot().busy)
  for (const text of [
    "MCP tool: inProgress\nworkspace / search_files",
    "Dynamic tool: inProgress\nrun_check",
    "Command execution: inProgress\nrg -n 'example phrase' src --glob '*.ts'",
  ]) {
    expect(
      frames.some((frame) =>
        frame.messages.some(
          (message) => message.role === "tool" && message.text === text,
        ),
      ),
    ).toBe(true)
  }
  const expected: Snapshot["messages"] = [
    {
      id: "parent-mcp",
      role: "tool",
      text: "MCP tool: completed\nworkspace / search_files\n123 ms",
    },
    {
      id: "parent-dynamic",
      role: "tool",
      text: "Dynamic tool: failed\nrun_check\n8 ms",
    },
    {
      id: "parent-command",
      role: "tool",
      text: "Command execution: completed · Exit 0 · 11 ms\nrg -n 'example phrase' src --glob '*.ts'",
    },
    {
      id: "parent-unsafe",
      role: "tool",
      text: "MCP tool: completed\nlookup",
    },
  ]
  expect(
    controller.snapshot().messages.filter((message) => message.role === "tool"),
  ).toEqual(expected)
  expect(JSON.stringify(frames)).not.toContain("PRIVATE_")
  expect(JSON.stringify(frames)).not.toContain("unowned_tool")
  await controller.close()
  controller = new CodexController({ ...options, onChange: () => {} })
  await controller.start()
  await controller.selectThread("remote-thread")
  expect(
    controller.snapshot().messages.filter((message) => message.role === "tool"),
  ).toEqual(expected)
  expect(JSON.stringify(controller.snapshot())).not.toContain("PRIVATE_")
})

test("accepts one native command approval and rejects duplicate resolution", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "approval", undefined, undefined, "1")
  await until(() => controller.snapshot().approvals.length === 1)
  const approval = controller.snapshot().approvals[0]
  expect(approval.description).toContain("echo hi")
  await expect(
    controller.approve("unknown", approval.id, "accept"),
  ).rejects.toThrow()
  await controller.approve("remote-thread", approval.id, "accept")
  await expect(
    controller.approve("remote-thread", approval.id, "accept"),
  ).rejects.toThrow()
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain("accept")
})
test("file change approval shows complete patch; unsupported permissions are rejected", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "file", undefined, undefined, "1")
  await until(() => controller.snapshot().approvals.length === 1)
  const approval = controller.snapshot().approvals[0]
  expect(approval.description).toContain("+hello")
  await controller.approve("remote-thread", approval.id, "decline")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain("decline")
  await controller.send(
    "remote-thread",
    "unsupported",
    undefined,
    undefined,
    "2",
  )
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().approvals).toEqual([])
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "unsupported",
  )
})
test("interrupts a turn without allowing overlapping turns", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "hold", undefined, undefined, "1")
  await expect(
    controller.send("remote-thread", "overlap", undefined, undefined, "2"),
  ).rejects.toThrow()
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "in progress",
  )
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Turn interrupted",
  )
})
test("steers only the exact native active turn, uses native user item once, and does not start another turn", async () => {
  await controller.createThread("p")
  const draft = draftId()
  expect(controller.snapshot().activeTurnId).toBeNull()
  await expect(
    controller.steer(draft, "turn", "text", "draft"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
  await controller.send(draft, "hold", undefined, undefined, "start")
  expect(controller.snapshot().activeTurnId).toBe("turn")
  await expect(
    controller.steer("remote-thread", "stale", "wrong turn", "wrong"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await expect(
    controller.steer("child-v1", "turn", "child", "child"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
  await expect(
    controller.steer("remote-thread", "turn", "  ", "empty"),
  ).rejects.toThrow()
  await controller.steer(
    "remote-thread",
    "turn",
    "Continue with this",
    "steer-1",
  )
  await controller.steer(
    "remote-thread",
    "turn",
    "Continue with this",
    "steer-1",
  )
  expect(controller.snapshot().busy).toBe(true)
  expect(controller.snapshot().activeTurnId).toBe("turn")
  expect(
    controller.snapshot().messages.filter((m) => m.id === "steered-steer-1"),
  ).toEqual([
    { id: "steered-steer-1", role: "user", text: "Continue with this" },
  ])
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().activeTurnId).toBeNull()
  // Lost successful ACK replay is idempotent even after the turn completed.
  await controller.steer(
    "remote-thread",
    "turn",
    "Continue with this",
    "steer-1",
  )
  await expect(
    controller.steer("remote-thread", "turn", "too late", "new-request"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await controller.send(
    "remote-thread",
    "hold-next",
    undefined,
    undefined,
    "start-next",
  )
  expect(controller.snapshot().activeTurnId).toBe("turn-next")
  await expect(
    controller.steer("remote-thread", "turn", "stale", "new-request"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await expect(
    controller.steer("remote-thread", "turn-next", "reused request", "steer-1"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await controller.steer(
    "remote-thread",
    "turn-next",
    "Next turn steer",
    "steer-2",
  )
  const trace = (
    await readFile(join(project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((m) => m === "turn/start")).toHaveLength(2)
  expect(trace.filter((m) => m === "turn/steer")).toHaveLength(2)
  expect(trace.filter((m) => m === "turn/interrupt")).toHaveLength(1)
  await controller.interrupt("remote-thread")
})

test("steer preserves pending approval and Stop remains usable before ACK", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "approval", undefined, undefined, "start")
  await until(() => controller.snapshot().approvals.length === 1)
  const approval = controller.snapshot().approvals[0]
  const pending = controller.steer(
    "remote-thread",
    "turn",
    "delayed-ack",
    "steer",
  )
  await until(() =>
    controller.snapshot().messages.some((m) => m.id === "steered-steer"),
  )
  await expect(
    controller.steer("remote-thread", "turn", "delayed-ack", "steer"),
  ).rejects.toMatchObject({ code: "busy" })
  expect(controller.snapshot().approvals).toEqual([approval])
  await controller.approve("remote-thread", approval.id, "accept")
  await until(() => !controller.snapshot().busy)
  await pending
  expect(controller.snapshot().activeTurnId).toBeNull()
  expect(controller.snapshot().approvals).toEqual([])
  await controller.send("remote-thread", "hold", undefined, undefined, "second")
  const stopping = controller.steer(
    "remote-thread",
    "turn",
    "delayed-ack",
    "stop",
  )
  await until(() =>
    controller.snapshot().messages.some((m) => m.id === "steered-stop"),
  )
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  await stopping
  expect(controller.snapshot().activeTurnId).toBeNull()
  const trace = (
    await readFile(join(project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((m) => m === "turn/steer")).toHaveLength(2)
  expect(trace.filter((m) => m === "turn/interrupt")).toHaveLength(1)
})

test("native steer rejection is explicit but ambiguous delivery is never replayed or stops the turn", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "hold", undefined, undefined, "start")
  for (const [text, code] of [
    ["native-stale", "stale_turn"],
    ["native-mismatch", "stale_turn"],
    ["native-compact", "codex_rejected"],
  ] as const) {
    await expect(
      controller.steer("remote-thread", "turn", text, "rejected"),
    ).rejects.toMatchObject({ code })
  }
  await controller.steer("remote-thread", "turn", "accepted", "rejected")
  for (const text of ["native-unknown", "bad-ack"]) {
    await expect(
      controller.steer("remote-thread", "turn", text, text),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
    await expect(
      controller.steer("remote-thread", "turn", text, text),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
  }
  expect(controller.snapshot().busy).toBe(true)
  expect(controller.snapshot().activeTurnId).toBe("turn")
  expect(
    controller
      .snapshot()
      .messages.filter((m) => m.id === "steered-native-unknown"),
  ).toHaveLength(1)
  expect(JSON.stringify(controller.snapshot())).not.toContain("PRIVATE_")
  const trace = (
    await readFile(join(project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((m) => m === "turn/steer")).toHaveLength(6)
  expect(trace.filter((m) => m === "turn/start")).toHaveLength(1)
  expect(trace).not.toContain("turn/interrupt")
  await controller.interrupt("remote-thread")
})

async function withShortRpcTimeout(run: () => Promise<void>) {
  const originalSetTimeout = globalThis.setTimeout
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (args[1] === 60_000) args[1] = 50
    return originalSetTimeout(...args)
  }) as typeof setTimeout)
  try {
    await run()
  } finally {
    clock.mockRestore()
  }
}

test("late start and compact rejections release only the affected slot", async () => {
  const other = await parallelTask("parallel-A")
  const id = await controller.createThread("p")
  await controller.send(id, "late-compact", undefined, undefined, "start")
  const thread = controller.snapshot(id).activeThreadId!
  await until(() => !controller.snapshot(thread).busy)
  for (const action of [
    () => controller.compact(thread),
    () => controller.send(thread, "late-reject", undefined, undefined, "next"),
  ]) {
    await withShortRpcTimeout(async () => {
      await expect(action()).rejects.toMatchObject({ code: "dispatch_unknown" })
    })
    expect(controller.snapshot(thread)).toMatchObject({
      busy: true,
      activeTurnId: null,
      runningCount: 2,
    })
    await until(() => !controller.snapshot(thread).busy)
    expect(controller.snapshot(other.id)).toMatchObject({
      activeTurnId: other.turn,
      runningCount: 1,
    })
  }
  await controller.send(thread, "retry", undefined, undefined, "retry")
  await until(() => !controller.snapshot(thread).busy)
})

for (const text of ["late-accept", "late-start"]) {
  test(text + " restores Stop without releasing a running turn", async () => {
    const draft = await controller.createThread("p")
    await withShortRpcTimeout(async () => {
      await expect(
        controller.send(draft, text, undefined, undefined, text),
      ).rejects.toMatchObject({ code: "dispatch_unknown" })
    })
    if (text === "late-start")
      await until(() => scopedTexts(draft).includes("still running"))
    else await until(() => controller.snapshot(draft).activeTurnId === "turn")
    expect(controller.snapshot(draft).busy).toBe(true)
    await controller.interrupt("remote-thread", "turn")
    await until(() => !controller.snapshot(draft).busy)
  })
}

test("a timed-out steer ACK leaves the native parent alive and cannot be replayed", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "hold", undefined, undefined, "start")
  await withShortRpcTimeout(async () => {
    await expect(
      controller.steer("remote-thread", "turn", "delayed-ack", "timeout"),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
  })
  expect(controller.snapshot().busy).toBe(true)
  expect(controller.snapshot().activeTurnId).toBe("turn")
  expect(controller.snapshot().error).toBeNull()
  // Late success is intentionally not treated as a reason to replay.
  await Bun.sleep(300)
  await expect(
    controller.steer("remote-thread", "turn", "delayed-ack", "timeout"),
  ).rejects.toMatchObject({ code: "dispatch_unknown" })
  expect(
    controller.snapshot().messages.filter((m) => m.id === "steered-timeout"),
  ).toHaveLength(1)
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().activeTurnId).toBeNull()
})

test("revoked project hides native turn id and prevents steer without stopping an active turn", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(draftId(), "hold", undefined, undefined, "start")
  expect(controller.snapshot().activeTurnId).toBe("turn")
  allow = false
  await expect(
    controller.steer("remote-thread", "turn", "denied", "steer"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
  expect(controller.snapshot().activeTurnId).toBeNull()
  expect(controller.snapshot().busy).toBe(true)
  expect(controller.snapshot().messages).toEqual([])
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("turn/steer")
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
})

test("restarts and restores only Remote-owned threads", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "persist", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
  await expect(controller.selectThread("foreign-id")).rejects.toThrow()
})

test("refreshes imported project access and preserves only stop ability after in-flight revocation", async () => {
  await controller.close()
  let allow = true
  const imported = { id: "imported", name: "Imported", path: project }
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () => (allow ? [imported] : []),
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().projects).toEqual([
    { id: "imported", name: "Imported" },
  ])
  await controller.createThread("imported")
  await controller.send(draftId(), "hold", undefined, undefined, "1")
  allow = false
  await expect(
    controller.send("remote-thread", "revoked", undefined, undefined, "2"),
  ).rejects.toThrow("Unknown thread")
  const revoked = controller.snapshot()
  expect(revoked.projects).toEqual([])
  expect(revoked.threads).toEqual([])
  expect(revoked.messages).toEqual([])
  expect(revoked.activeThreadId).toBe("remote-thread")
  expect(revoked.busy).toBe(true)
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().activeThreadId).toBeNull()
  await expect(controller.selectThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
  await expect(controller.createThread("imported")).rejects.toThrow(
    "Unknown project",
  )
  allow = true
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
})
test("declines pending approval when a fresh project check detects revoked access", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(draftId(), "approval", undefined, undefined, "1")
  await until(() => controller.snapshot().approvals.length === 1)
  const pending = controller.snapshot().approvals[0]
  allow = false
  await expect(
    controller.approve("remote-thread", pending.id, "accept"),
  ).rejects.toThrow("Unknown thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().approvals).toEqual([])
  expect(controller.snapshot().messages).toEqual([])
})
test("manual projects win over imported aliases and hidden persisted entries survive restart", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "persist", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () => [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().threads).toEqual([])
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Manual", path: project }],
    getProjects: async () => [
      { id: "alias", name: "Imported alias", path: project },
    ],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().projects).toEqual([{ id: "p", name: "Manual" }])
  expect(controller.snapshot().threads).toHaveLength(1)
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
})
test("polls and revokes the imported project list without a browser action", async () => {
  await checkProjectRevocation(false)
}, 12_000)

test("revokes cached imported conversations after Codex disconnects", async () => {
  await checkProjectRevocation(true)
}, 12_000)

async function checkProjectRevocation(disconnect: boolean) {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  if (disconnect) {
    await controller.send(
      draftId(),
      "context-disconnected",
      undefined,
      undefined,
      "disconnect",
    )
    await until(() => !!controller.snapshot().error)
    expect(controller.snapshot().messages.length).toBeGreaterThan(0)
  }
  allow = false
  // Allow a real periodic refresh without any write or read action triggering it.
  const deadline = Date.now() + 8000
  while (controller.snapshot().projects.length && Date.now() < deadline)
    await Bun.sleep(50)
  expect(controller.snapshot().projects).toEqual([])
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().messages).toEqual([])
  expect(controller.snapshot().activeThreadId).toBeNull()
}

test("a malformed Codex configuration immediately revokes imports on action", async () => {
  await controller.close()
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome)
  const config = join(codexHome, "config.toml")
  await writeFile(
    config,
    `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
  )
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: () => readCodexProjects({ CODEX_HOME: codexHome }),
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  const id = controller.snapshot().projects[0].id
  await writeFile(config, "invalid = [")
  await expect(controller.createThread(id)).rejects.toThrow("Unknown project")
  expect(controller.snapshot().projects).toEqual([])
})

test("new drafts never appear in Recent; switching views never materializes another draft", async () => {
  await controller.createThread("p")
  const firstDraft = draftId()
  expect(controller.snapshot().threads).toEqual([])
  await controller.send(firstDraft, "First A", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  const b = draftId()
  expect(b).not.toBe(firstDraft)
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "remote-thread",
  ])
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(controller.snapshot().messages.map((m) => m.text)).toContain("First A")
  // Another browser still holding the draft ID can use it, but it remains
  // absent from Recent and from the native index until that browser sends.
  expect(controller.snapshot(b).draft?.id).toBe(b)
  expect(controller.snapshot(null).threads.some((t) => t.id === b)).toBe(false)
  await controller.createThread("p")
  expect(draftId()).not.toBe(b)
  await controller.send(draftId(), "First B", undefined, undefined, "2")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(controller.snapshot().threads).toHaveLength(2)
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/start")).toHaveLength(2)
  expect(trace).not.toContain("thread/read")
})
test("does not resurrect empty drafts after Remote's app-server restarts", async () => {
  await controller.createThread("p")
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().draft).toBeNull()
})
test("archives completed threads using native archive, preserving Codex history", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "Persist A", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  await expect(controller.archiveThread(draftId())).rejects.toThrow(
    "Unknown thread",
  )
  await controller.send(draftId(), "Persist B", undefined, undefined, "2")
  await until(() => !controller.snapshot().busy)
  const b = controller.snapshot().activeThreadId!
  expect(await controller.archiveThread(b)).toEqual({ archived: true })
  expect(controller.snapshot().activeThreadId).toBeNull()
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "remote-thread",
  ])
  await controller.selectThread("remote-thread")
  expect(await controller.archiveThread("remote-thread")).toEqual({
    archived: true,
  })
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().messages).toEqual([])
  expect(controller.snapshot().activeThreadId).toBeNull()
  const actualHistory = JSON.parse(
    await readFile(join(project, "fixture-history.json"), "utf8"),
  ) as Record<string, { archived: boolean }>
  expect(actualHistory[b].archived).toBe(true)
  expect(actualHistory["remote-thread"].archived).toBe(true)
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().threads).toEqual([])
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
})
test("removes only an explicitly missing stale index entry and retains ambiguous failures", async () => {
  await controller.close()
  await writeFile(
    join(data, "threads.json"),
    JSON.stringify(
      ["stale", "broken-read"].map((id) => ({
        id,
        projectId: "p",
        path: project,
        title: "New conversation",
      })),
    ),
  )
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  try {
    await controller.archiveThread("broken-read")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("read_rejected")
  }
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "stale",
    "broken-read",
  ])
  await controller.createThread("p")
  const stillDraft = draftId()
  await expect(controller.selectThread("stale")).rejects.toThrow(
    "Codex conversation not found",
  )
  expect(controller.snapshot().draft?.id).toBe(stillDraft)
  expect(await controller.archiveThread("stale")).toEqual({ archived: false })
  expect(controller.snapshot().draft?.id).toBe(stillDraft)
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "broken-read",
  ])
  const saved = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(saved.map((t) => t.id)).toEqual(["broken-read"])
})
test("does not remove local index when Codex archive itself rejects the request", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "archive-fail", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "Codex rejected",
  )
  expect(controller.snapshot().threads).toHaveLength(1)
  const saved = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(saved[0].id).toBe("remote-thread")
})

test("a revoked project after draft index write but before dispatch does not persist an unsent draft", async () => {
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () => {
      const indexExists = await readFile(
        join(data, "threads.json"),
        "utf8",
      ).then(
        () => true,
        () => false,
      )
      return indexExists ? [] : [{ id: "p", name: "Project", path: project }]
    },
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await expect(
    controller.send(draftId(), "Never sent", undefined, undefined, "1"),
  ).rejects.toThrow("Unknown thread")
  expect(
    JSON.parse(await readFile(join(data, "threads.json"), "utf8")),
  ).toEqual([])
  await expect(
    readFile(join(project, "fixture-history.json"), "utf8"),
  ).rejects.toThrow()
})

test("native thread/start failure retains the same local draft and creates no recent history", async () => {
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project, FIXTURE_FAIL_START: "1" },
  })
  await controller.start()
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "Failed first send", undefined, undefined, "1"),
  ).rejects.toThrow("Codex rejected")
  expect(controller.snapshot().draft?.id).toBe(id)
  expect(controller.snapshot().activeThreadId).toBe(id)
  expect(controller.snapshot().threads).toEqual([])
  await expect(readFile(join(data, "threads.json"), "utf8")).rejects.toThrow()
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("turn/start")
})
test("uncertain dispatch retains materialized native index and deduplicates draft/native retries", async () => {
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "turn-uncertain", undefined, undefined, "1"),
  ).rejects.toMatchObject({ code: "dispatch_unknown" })
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().materializedDraftId).toBe(id)
  expect(controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(controller.snapshot().threads[0]?.id).toBe("remote-thread")
  for (const alias of [id, "remote-thread"]) {
    await expect(
      controller.send(alias, "turn-uncertain", undefined, undefined, "1"),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
  }
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "turn/start")).toHaveLength(1)
  const stored = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored[0].id).toBe("remote-thread")
  await controller.send(
    "remote-thread",
    "confirmed resend",
    undefined,
    undefined,
    "2",
  )
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "confirmed resend",
  )
})

test("definite missing native handle rolls back pre-dispatch history and preserves the local draft for retry", async () => {
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "missing-turn", undefined, undefined, "1"),
  ).rejects.toThrow("Codex dropped the new conversation")
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().draft?.id).toBe(id)
  expect(controller.snapshot().activeThreadId).toBe(id)
  expect(
    JSON.parse(await readFile(join(data, "threads.json"), "utf8")),
  ).toEqual([])
  await controller.send(id, "actual send", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().threads).toHaveLength(1)
  expect(controller.snapshot().threads[0].title).toBe("actual send")
})
test("invalid first input and index persistence failure keep only a local draft", async () => {
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "   ", undefined, undefined, "1"),
  ).rejects.toThrow("Invalid message")
  const before = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/start")
  // Force the atomic index rename to fail without touching any real files.
  await mkdir(join(data, "threads.json"))
  await expect(
    controller.send(id, "Hello", undefined, undefined, "2"),
  ).rejects.toThrow("Cannot save")
  expect(controller.snapshot().draft?.id).toBe(id)
  expect(controller.snapshot().threads).toEqual([])
  const after = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(after).not.toContain("turn/start")
})

test("shows last observed parent-thread V1 and V2 subagent metadata without child results", async () => {
  await controller.createThread("p")
  expect(controller.snapshot().subagents).toEqual([])
  await controller.send(draftId(), "subagents", undefined, undefined, "agents")
  await until(() => !controller.snapshot().busy)
  const agents = controller.snapshot().subagents
  expect(agents.map((agent) => agent.id)).toEqual([
    "child-v1",
    "child-unknown",
    "child-running",
    "child-v2",
    "child-stopped",
  ])
  expect(agents.find((agent) => agent.id === "child-v1")).toEqual({
    id: "child-v1",
    name: "child-v1",
    status: "completed",
    model: "model-a",
    effort: "high",
    prompt: "Check code",
  })
  expect(agents.find((agent) => agent.id === "child-unknown")?.status).toBe(
    "unknown",
  )
  expect(agents.find((agent) => agent.id === "child-running")?.status).toBe(
    "running",
  )
  expect(agents.find((agent) => agent.id === "child-v2")).toEqual({
    id: "child-v2",
    name: "worker",
    status: "completed",
    model: "model-c",
    effort: "xhigh",
    prompt: null,
  })
  expect(agents.find((agent) => agent.id === "child-stopped")).toEqual({
    id: "child-stopped",
    name: "halted",
    status: "interrupted",
    model: null,
    effort: null,
    prompt: null,
  })
  const snapshot = JSON.stringify(controller.snapshot())
  expect(snapshot).not.toContain("PRIVATE_CHILD_RESULT")
  expect(snapshot).not.toContain("FOREIGN_ASSIGNMENT")
  expect(snapshot).not.toContain("/root/worker")
  // A different view has no child metadata; reselecting a loaded parent preserves its own state.
  await controller.createThread("p")
  expect(controller.snapshot().subagents).toEqual([])
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().subagents).toEqual(agents)
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/start")).toHaveLength(1)
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(0)
  expect(trace).not.toContain("thread/read")
  await controller.archiveThread("remote-thread")
  expect(controller.snapshot().subagents).toEqual([])
})

test("bounds last-observed agents and parent-issued metadata sizes", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "bounded-agents",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !controller.snapshot().busy)
  const agents = controller.snapshot().subagents
  expect(agents).toHaveLength(50)
  expect(agents.some((a) => a.id === "child-bounded-0")).toBe(false)
  expect(agents.some((a) => a.id === "child-bounded-69")).toBe(true)
  for (const agent of agents) {
    expect(agent.model?.length).toBeLessThanOrEqual(128)
    expect(agent.effort?.length).toBeLessThanOrEqual(32)
    expect(agent.prompt?.length).toBeLessThanOrEqual(256)
  }
  expect(JSON.stringify(agents)).not.toContain("PRIVATE_CHILD_RESULT")
})

test("revoking a trusted project hides its subagent metadata", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(draftId(), "subagents", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().subagents).toHaveLength(5)
  allow = false
  await expect(
    controller.send("remote-thread", "revoked", undefined, undefined, "2"),
  ).rejects.toThrow("Unknown thread")
  expect(controller.snapshot().subagents).toEqual([])
})

test("reads bounded paginated and legacy child details using verified parent metadata only", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !controller.snapshot().busy)
  const baseline = controller.snapshot()
  const result = await controller.readSubagent("remote-thread", "detail-v2")
  expect(result.available).toBe(true)
  expect(result.parentThreadId).toBe("remote-thread")
  expect(result.agent.id).toBe("detail-v2")
  expect(result.messages.map((m) => m.text)).toEqual([
    "Review task\n[Image]",
    "Command execution: completed · Exit 0 · 120 ms\nbun test --isolate --coverage 'tests/example file.test.ts'",
    "Plan: Check tests",
    "File change: failed\nconfig.ts",
    "Review complete",
    "MCP tool: completed\nworkspace / search_files",
    "Dynamic tool: failed\nrun_check",
    "Parent delegated task",
  ])
  expect(JSON.stringify(result)).not.toContain("PRIVATE_")
  const legacy = await controller.readSubagent("remote-thread", "detail-legacy")
  expect(legacy.available).toBe(true)
  expect(legacy.messages).toEqual(result.messages)
  expect(legacy.legacyTurnId).toBe("agent-turn")
  expect(result.legacyTurnId).toBeUndefined()
  expect(controller.snapshot()).toEqual(baseline)
  const calls = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(calls.split("\n").filter((m) => m === "thread/read")).toHaveLength(4)
  expect(
    calls.split("\n").filter((m) => m === "thread/items/list"),
  ).toHaveLength(1)
  expect(
    calls.split("\n").filter((m) => m === "thread/turns/list"),
  ).toHaveLength(1)
  expect(calls).not.toContain("thread/resume")
})

test("streams only a verified open child feed, canonical item completion replaces deltas, and no global data leaks", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !controller.snapshot().busy)
  let notified = 0
  const feed = await controller.watchSubagent(
    "remote-thread",
    "detail-live",
    () => {
      notified++
    },
  )
  expect(feed.detail.available).toBe(true)
  expect(feed.snapshot()).toEqual({
    parentThreadId: "remote-thread",
    childId: "detail-live",
    revision: 0,
    settled: 0,
    items: [],
  })
  await until(() => (feed.snapshot()?.items.length ?? 0) >= 3)
  const live = feed.snapshot()!
  expect(live.items.find((item) => item.id === "live-text")).toMatchObject({
    text: "Live ",
    turnId: "live-turn",
    role: "assistant",
    partial: false,
    complete: false,
  })
  expect(live.items.find((item) => item.id === "suffix")).toMatchObject({
    text: "suffix only",
    partial: true,
    complete: false,
  })
  expect(live.items.find((item) => item.id === "live-tool")?.text).toBe(
    "Command execution: inProgress\ngit status --short",
  )
  expect(JSON.stringify(live)).not.toContain("PRIVATE_")
  await until(() => feed.snapshot()?.settled === 1)
  const done = feed.snapshot()!
  expect(done.revision).toBeGreaterThan(live.revision)
  expect(done.items.find((item) => item.id === "live-text")).toMatchObject({
    text: "Live reply",
    partial: false,
    complete: true,
  })
  expect(done.items.find((item) => item.id === "live-tool")).toMatchObject({
    text: "Command execution: completed · Exit 0 · 25 ms\ngit status --short",
    complete: true,
  })
  expect(JSON.stringify(done)).not.toContain("PRIVATE_")
  expect(notified).toBe(done.revision)
  expect(JSON.stringify(controller.snapshot())).not.toContain("Live reply")
  expect(controller.snapshot().busy).toBe(false)
  feed.close()
  feed.close()
  expect(feed.snapshot()).toBeNull()
  const reopened = await controller.watchSubagent(
    "remote-thread",
    "detail-live",
    () => {},
  )
  expect(reopened.snapshot()?.items).toEqual([])
  reopened.close()
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/resume")
  expect(trace).not.toContain("thread/subscribe")
})

function injectNative(
  threadId: string,
  method: string,
  fields: Record<string, unknown>,
) {
  // Deterministic synthetic native notifications for state-machine edge cases.
  const receiver = controller as unknown as {
    receive: (message: Record<string, unknown>) => void
  }
  receiver.receive({ method, params: { threadId, ...fields } })
}

function injectChild(
  method: string,
  fields: Record<string, unknown>,
  childId = "detail-v2",
) {
  injectNative(childId, method, { turnId: "synthetic-turn", ...fields })
}

test("web search main lifecycle updates the same tool row and restores native saved timing", async () => {
  await controller.close()
  const frames: Snapshot[] = []
  const options = {
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    env: { ...process.env, FIXTURE_PROJECT: project },
  }
  controller = new CodexController({
    ...options,
    onChange: () => frames.push(controller.snapshot()),
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "web-search-activity",
    undefined,
    undefined,
    "search",
  )
  await until(() => !controller.snapshot().busy)
  const started = "Web search: inProgress\nCodex streaming\nApp Server protocol"
  const done = "Web search: completed\nCodex streaming\nApp Server protocol"
  expect(
    frames.some((frame) =>
      frame.messages.some((m) => m.id === "web-search" && m.text === started),
    ),
  ).toBe(true)
  const tools = controller.snapshot().messages.filter((m) => m.role === "tool")
  expect(tools).toEqual([
    { id: "web-search", role: "tool", text: done },
    {
      id: "web-open",
      role: "tool",
      text: "Web search: completed\nOpen page: https://example.test",
    },
    {
      id: "web-find",
      role: "tool",
      text: "Web search: completed\nFind in page: https://example.test\nstreaming",
    },
  ])
  expect(JSON.stringify(frames)).not.toContain("PRIVATE_")
  expect(JSON.stringify(frames)).not.toContain("FOREIGN_SEARCH")
  expect(JSON.stringify(tools)).not.toContain("fallback ignored")
  await controller.close()
  controller = new CodexController({ ...options, onChange: () => {} })
  await controller.start()
  await controller.selectThread("remote-thread")
  const restored = controller
    .snapshot()
    .messages.filter((m) => m.role === "tool")
  expect(restored.slice(0, 3)).toEqual(tools)
  expect(restored.slice(3)).toEqual([
    { id: "web-old", role: "tool", text: "Web search\nLegacy search" },
    { id: "web-other", role: "tool", text: "Web search\nFallback search" },
    {
      id: "web-secret",
      role: "tool",
      text: "Web search: completed\n[Sensitive text omitted]",
    },
  ])
  expect(JSON.stringify(restored)).not.toContain("PRIVATE_")
})

test("web search child live and saved history share safe native summaries", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details-websearch",
    undefined,
    undefined,
    "child-web-search",
  )
  await until(() => !controller.snapshot().busy)
  const feed = await controller.watchSubagent(
    "remote-thread",
    "detail-websearch",
    () => {},
  )
  expect(feed.detail.available).toBe(true)
  expect(feed.detail.messages.map((m) => m.text)).toEqual([
    "Web search: completed\nCodex streaming\nApp Server protocol",
    "Web search: completed\nOpen page: https://example.test",
    "Web search: completed\nFind in page: https://example.test\nstreaming",
    "Web search\nLegacy search",
    "Web search\nFallback search",
    "Web search: completed\n[Sensitive text omitted]",
  ])
  const row = {
    id: "child-search-live",
    type: "webSearch",
    query: "bun integration",
    action: {
      type: "search",
      query: null,
      queries: ["bun integration", "bun integration", "test fixtures"],
    },
    results: [{ text: "PRIVATE_LIVE_RESULT" }],
  }
  const childId = "detail-websearch"
  injectChild("turn/started", { turn: { id: "synthetic-turn" } }, childId)
  injectChild(
    "item/started",
    { item: row, startedAtMs: 1760000000000 },
    childId,
  )
  expect(feed.snapshot()?.items).toMatchObject([
    {
      id: row.id,
      role: "tool",
      text: "Web search: inProgress\nbun integration\ntest fixtures",
      complete: false,
    },
  ])
  injectChild(
    "item/completed",
    { item: row, completedAtMs: 1760000001000 },
    childId,
  )
  injectChild(
    "item/completed",
    { item: row, completedAtMs: 1760000001000 },
    childId,
  )
  injectChild(
    "item/started",
    { item: row, startedAtMs: 1760000000000 },
    childId,
  )
  injectChild(
    "item/completed",
    { item: { ...row, id: "foreign" } },
    "detail-v2",
  )
  expect(feed.snapshot()?.items).toMatchObject([
    {
      id: row.id,
      role: "tool",
      text: "Web search: completed\nbun integration\ntest fixtures",
      complete: true,
    },
  ])
  expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
  expect(JSON.stringify(feed.detail)).not.toContain("PRIVATE_")
  expect(JSON.stringify(controller.snapshot())).not.toContain("bun integration")
  feed.close()
})

test("scopes thinking and responding to the active native turn, streams text, and ignores late item events", async () => {
  await controller.createThread("p")
  const draft = draftId()
  await controller.send(draft, "hold", undefined, undefined, "activity-parent")
  await until(() =>
    controller.snapshot().messages.some((m) => m.text === "Hello world"),
  )
  const initial = controller.snapshot()
  const threadId = initial.activeThreadId!
  const turnId = initial.activeTurnId!
  expect(initial.activity).toBe("working")
  const emit = (method: string, fields: Record<string, unknown>) =>
    injectNative(threadId, method, { turnId, ...fields })
  // A tool, and the model wait that follows it, cannot imply reasoning.
  const tool = {
    id: "non-reasoning-tool",
    type: "commandExecution",
    status: "inProgress",
    command: "git status --short",
  }
  emit("item/started", { item: tool })
  expect(controller.snapshot().activity).toBe("working")
  emit("item/completed", { item: { ...tool, status: "completed" } })
  expect(controller.snapshot().activity).toBe("working")
  injectNative("foreign-parent", "item/reasoning/textDelta", {
    turnId,
    itemId: "PRIVATE_FOREIGN_REASON",
    delta: "PRIVATE_FOREIGN_BODY",
  })
  emit("item/reasoning/textDelta", {
    turnId: "other-turn",
    itemId: "PRIVATE_STALE_REASON",
    delta: "PRIVATE_STALE_BODY",
  })
  expect(controller.snapshot().activity).toBe("working")
  const reason = {
    id: "PRIVATE_REASON_ID",
    type: "reasoning",
    summary: ["PRIVATE_REASON_SUMMARY"],
    content: ["PRIVATE_REASON_CONTENT"],
  }
  emit("item/started", { item: reason })
  expect(controller.snapshot(draft).activity).toBe("thinking")
  for (const method of [
    "item/reasoning/summaryPartAdded",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/textDelta",
  ]) {
    emit(method, { itemId: reason.id, delta: "PRIVATE_REASON_DELTA" })
    expect(controller.snapshot(threadId).activity).toBe("thinking")
  }
  expect(JSON.stringify(controller.snapshot())).not.toContain("PRIVATE_")
  expect(controller.snapshot(null).activity).toBeUndefined()
  expect(controller.snapshot().messages.some((m) => m.text === "Thought")).toBe(
    false,
  )
  emit("item/completed", { item: reason })
  emit("item/completed", { item: reason })
  expect(controller.snapshot().activity).toBe("working")
  const thoughts = controller
    .snapshot()
    .messages.filter((m) => m.text === "Thought")
  expect(thoughts).toHaveLength(1)
  expect(thoughts[0]?.id).toMatch(/^thought:[a-f0-9]{64}$/)
  expect(thoughts[0]?.role).toBe("status")
  emit("item/reasoning/textDelta", {
    itemId: reason.id,
    delta: "PRIVATE_LATE_REASON",
  })
  expect(controller.snapshot().activity).toBe("working")
  const itemId = "assistant-stream"
  emit("item/started", { item: { id: itemId, type: "agentMessage", text: "" } })
  expect(controller.snapshot().messages.some((m) => m.id === itemId)).toBe(
    false,
  )
  emit("item/agentMessage/delta", { itemId, delta: "First portion" })
  expect(controller.snapshot()).toMatchObject({
    busy: true,
    activity: "responding",
  })
  expect(
    controller.snapshot().messages.find((m) => m.id === itemId)?.text,
  ).toBe("First portion")
  // A delayed item/start must not erase an already-visible delta.
  emit("item/started", {
    item: { id: itemId, type: "agentMessage", text: "stale prefix" },
  })
  emit("item/agentMessage/delta", { itemId, delta: " and second" })
  expect(
    controller.snapshot().messages.find((m) => m.id === itemId)?.text,
  ).toBe("First portion and second")
  emit("item/completed", {
    item: { id: itemId, type: "agentMessage", text: "Canonical final answer" },
  })
  expect(controller.snapshot().activity).toBe("working")
  emit("item/agentMessage/delta", { itemId, delta: "LATE_DUPLICATE" })
  expect(
    controller
      .snapshot()
      .messages.filter((m) => m.id === itemId)
      .map((m) => m.text),
  ).toEqual(["Canonical final answer"])
  emit("item/started", {
    item: {
      id: "tool",
      type: "commandExecution",
      status: "inProgress",
      command: "git status --short",
    },
  })
  expect(controller.snapshot().activity).toBe("working")
  expect(JSON.stringify(controller.snapshot())).not.toContain("PRIVATE_")
  await controller.interrupt(threadId)
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().activity).toBeUndefined()
  await controller.send(
    threadId,
    "hold-next",
    undefined,
    undefined,
    "next-activity",
  )
  emit("item/reasoning/textDelta", {
    itemId: "old-reason",
    delta: "PRIVATE_OLD_TURN",
  })
  expect(controller.snapshot().activity).toBe("working")
  await controller.close()
  expect(controller.snapshot().activity).toBeUndefined()
})

test("verified child feed reports only coarse native thinking state and visible partial text", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "child-activity",
  )
  await until(() => !controller.snapshot().busy)
  let notified = 0
  const feed = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      notified++
    },
  )
  expect(feed.snapshot()?.activity).toBeUndefined()
  injectChild("turn/started", { turn: { id: "synthetic-turn" } })
  expect(feed.snapshot()?.activity).toBe("working")
  const tool = {
    id: "child-non-reasoning-tool",
    type: "dynamicToolCall",
    tool: "lookup",
    status: "inProgress",
  }
  injectChild("item/started", { item: tool })
  expect(feed.snapshot()?.activity).toBe("working")
  injectChild("item/completed", { item: { ...tool, status: "completed" } })
  expect(feed.snapshot()?.activity).toBe("working")
  injectChild(
    "item/reasoning/textDelta",
    { itemId: "PRIVATE_CHILD_ID", delta: "PRIVATE_CHILD_REASON" },
    "detail-foreign",
  )
  expect(feed.snapshot()?.activity).toBe("working")
  injectChild("item/reasoning/summaryTextDelta", {
    itemId: "PRIVATE_CHILD_ID",
    delta: "PRIVATE_CHILD_REASON",
  })
  const count = notified
  expect(feed.snapshot()?.activity).toBe("thinking")
  injectChild("item/reasoning/textDelta", {
    itemId: "PRIVATE_CHILD_ID",
    delta: "PRIVATE_CHILD_MORE",
  })
  expect(notified).toBe(count)
  expect(feed.snapshot()?.items?.map(({ id }) => id)).toEqual([tool.id])
  injectChild("item/agentMessage/delta", {
    itemId: "child-answer",
    delta: "Visible child partial",
  })
  expect(feed.snapshot()).toMatchObject({
    activity: "responding",
    items: [
      { id: tool.id, complete: true },
      { id: "child-answer", text: "Visible child partial", complete: false },
    ],
  })
  const completedReason = {
    type: "reasoning",
    id: "PRIVATE_CHILD_ID",
    summary: ["PRIVATE_CHILD_FINAL"],
  }
  expect(feed.snapshot()?.items.some((m) => m.text === "Thought")).toBe(false)
  injectChild("item/completed", { item: completedReason })
  injectChild("item/completed", { item: completedReason })
  const thoughts = feed.snapshot()?.items.filter((m) => m.text === "Thought")
  expect(thoughts).toHaveLength(1)
  expect(thoughts?.[0]?.id).toMatch(/^thought:[a-f0-9]{64}$/)
  expect(thoughts?.[0]).toMatchObject({ role: "status", complete: true })
  injectChild("item/completed", {
    item: {
      type: "agentMessage",
      id: "child-answer",
      text: "Visible child final",
    },
  })
  expect(feed.snapshot()?.activity).toBe("working")
  injectChild("turn/completed", {
    turn: { id: "synthetic-turn", status: "completed" },
  })
  expect(feed.snapshot()?.activity).toBeUndefined()
  expect(feed.snapshot()?.items.filter((m) => m.text === "Thought")).toEqual(
    thoughts,
  )
  expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
  expect(controller.snapshot().activity).toBeUndefined()
  expect(JSON.stringify(controller.snapshot())).not.toContain("Visible child")
  feed.close()
})

test("late and reconnected child feeds seed only verified active turn IDs", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details-late",
    undefined,
    undefined,
    "late-child",
  )
  await until(() => !controller.snapshot().busy)
  for (const childId of ["detail-late-paginated", "detail-late-legacy"]) {
    for (let reconnect = 0; reconnect < 2; reconnect++) {
      const feed = await controller.watchSubagent(
        "remote-thread",
        childId,
        () => {},
      )
      expect(feed.detail.available).toBe(true)
      // Active native turn is working, not invented thinking or text.
      expect(feed.snapshot()?.activity).toBe("working")
      expect(feed.snapshot()?.items).toEqual([])
      injectNative(childId, "item/reasoning/summaryTextDelta", {
        turnId: "unrelated-turn",
        itemId: "old-reason",
        delta: "PRIVATE_STALE",
      })
      expect(feed.snapshot()?.activity).toBe("working")
      injectNative(childId, "item/reasoning/summaryTextDelta", {
        turnId: "existing-turn",
        itemId: "opaque-reason",
        delta: "PRIVATE_REASONING",
      })
      expect(feed.snapshot()?.activity).toBe("thinking")
      injectNative(childId, "item/agentMessage/delta", {
        turnId: "existing-turn",
        itemId: "late-visible",
        delta: "Public partial",
      })
      expect(feed.snapshot()?.activity).toBe("responding")
      expect(feed.snapshot()?.items).toMatchObject([
        {
          id: "late-visible",
          text: "Public partial",
          partial: true,
          complete: false,
        },
      ])
      expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
      feed.close()
    }
  }
  for (const childId of [
    "detail-late-unsupported",
    "detail-late-race",
    "detail-late-idle",
  ]) {
    const feed = await controller.watchSubagent(
      "remote-thread",
      childId,
      () => {},
    )
    expect(feed.detail.available).toBe(true)
    // A failed probe, settled turn, or now-idle metadata cannot seed activity.
    expect(feed.snapshot()?.activity).toBeUndefined()
    injectNative(childId, "item/reasoning/summaryTextDelta", {
      turnId: "existing-turn",
      itemId: "stale-reason",
      delta: "PRIVATE_STALE",
    })
    expect(feed.snapshot()?.activity).toBeUndefined()
    injectNative(childId, "turn/started", { turn: { id: "new-native-turn" } })
    expect(feed.snapshot()?.activity).toBe("working")
    feed.close()
  }
})

test("late child subscriptions keep only verified activity received during initialization", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details-late",
    undefined,
    undefined,
    "init-child",
  )
  await until(() => !controller.snapshot().busy)
  let notifications = 0
  const watch = (id: string) =>
    controller.watchSubagent("remote-thread", id, () => {
      notifications++
    })
  const thinking = await watch("detail-late-init-thinking")
  expect(thinking.snapshot()).toMatchObject({ activity: "thinking", items: [] })
  expect(thinking.snapshot()?.revision).toBeGreaterThan(0)
  const reply = await watch("detail-late-init-reply")
  expect(notifications).toBe(0)
  expect(reply.snapshot()).toMatchObject({
    activity: "responding",
    items: [
      { role: "status", text: "Thought", complete: true },
      { role: "assistant", text: "Visible text", partial: true },
    ],
  })
  expect(JSON.stringify([thinking.snapshot(), reply.snapshot()])).not.toContain(
    "PRIVATE_",
  )
  injectNative("detail-late-init-reply", "item/completed", {
    turnId: "existing-turn",
    item: { type: "agentMessage", id: "reply", text: "Final text" },
  })
  expect(reply.snapshot()?.activity).toBe("working")
  expect(notifications).toBe(1)
  thinking.close()
  reply.close()
})

test("a timed-out optional turn probe cannot block the final child metadata check", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details-late",
    undefined,
    undefined,
    "probe-timeout",
  )
  await until(() => !controller.snapshot().busy)
  const childId = "detail-late-slow"
  const feed = await controller.watchSubagent(
    "remote-thread",
    childId,
    () => {},
  )
  expect(feed.detail.available).toBe(true)
  expect(feed.detail.messages.some((m) => m.text === "Review complete")).toBe(
    true,
  )
  expect(feed.snapshot()?.activity).toBeUndefined()
  expect(feed.snapshot()).toMatchObject({ revision: 0, items: [] })
  injectNative(childId, "item/reasoning/textDelta", {
    turnId: "expired-turn",
    itemId: "late-item",
    delta: "PRIVATE_LATE",
  })
  expect(feed.snapshot()?.activity).toBeUndefined()
  expect(
    (await controller.readSubagent("remote-thread", childId)).available,
  ).toBe(true)
  feed.close()
})

test("child shell commands preserve native arguments, paths and line breaks within a fixed bound", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "reads",
  )
  await until(() => !controller.snapshot().busy)
  const feed = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  const cases = [
    "cat src/config.ts",
    "Get-Content -LiteralPath 'C:\\Example Folder\\file.ts'",
    "sed -n 1,5p /example/README.md",
    "cat first.ts && cat second.ts",
    "rg -n 'example phrase' 'src/example file.ts'",
    "git status\r\n--short",
    "bun run\u2028test",
    "printf 'example'\nExit 999 · 99 ms",
  ]
  for (const [index, command] of cases.entries()) {
    injectChild("item/completed", {
      item: {
        id: "cmd-" + index,
        type: "commandExecution",
        status: "completed",
        command,
        commandActions: [
          {
            type: "read",
            command: "PRIVATE_PARSED_ACTION",
            path: "PRIVATE_PATH",
          },
        ],
        aggregatedOutput: "PRIVATE_COMMAND_OUTPUT",
        cwd: "PRIVATE_CWD",
        exitCode: 0,
        durationMs: 25,
      },
    })
    expect(feed.snapshot()?.items.at(-1)?.text).toBe(
      "Command execution: completed · Exit 0 · 25 ms\n" + command,
    )
  }
  const prefix = "x".repeat(4095)
  injectChild("item/completed", {
    item: {
      id: "bounded-command",
      type: "commandExecution",
      status: "completed",
      command: prefix + "😀tail-not-visible",
      exitCode: 0,
      durationMs: 42,
    },
  })
  expect(feed.snapshot()?.items.at(-1)?.text).toBe(
    "Command execution: completed · Exit 0 · 42 ms\n"
      + prefix
      + truncationSuffix,
  )
  expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
  expect(JSON.stringify(feed.snapshot())).not.toContain("tail-not-visible")
  feed.close()
})

test("shares complete shell text across live and history while keeping other tool payloads private", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "summary",
  )
  await until(() => !controller.snapshot().busy)
  const feed = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  const items = [
    {
      id: "env",
      type: "commandExecution",
      status: "completed",
      command: "DEMO_ENV=example bun test",
    },
    {
      id: "curl",
      type: "commandExecution",
      status: "failed",
      command: 'curl -H "X-Example: sample" https://example.invalid/demo',
    },
    {
      id: "script",
      type: "commandExecution",
      status: "completed",
      command: 'node -e "console.log(123)"',
    },
    {
      id: "git-config",
      type: "commandExecution",
      status: "completed",
      command: "git -c core.quotepath=false status",
    },
    {
      id: "custom-run",
      type: "commandExecution",
      status: "completed",
      command: "bun run demo-script --coverage",
    },
    {
      id: "known-run",
      type: "commandExecution",
      status: "completed",
      command: "bun run typecheck --noEmit",
    },
    {
      id: "url",
      type: "commandExecution",
      status: "completed",
      command: "https://example.invalid/bun",
    },
    {
      id: "malformed",
      type: "commandExecution",
      status: "PRIVATE_STATUS",
      command: { secret: "PRIVATE_JSON" },
      exitCode: "PRIVATE_EXIT",
      durationMs: -1,
    },
    {
      id: "wrapper",
      type: "commandExecution",
      status: "completed",
      command: "bash -lc 'bun test --coverage'",
      commandActions: [
        { type: "unknown", command: "bun test --isolate --coverage" },
        {
          type: "search",
          command: 'rg "PRIVATE_QUERY" PRIVATE_PATH',
          query: "PRIVATE_QUERY",
          path: "PRIVATE_PATH",
        },
        { type: "unknown", command: "PRIVATE_WRAPPER" },
        { type: "unknown", command: "git status" },
      ],
    },
    {
      id: "files",
      type: "fileChange",
      status: "completed",
      changes: [
        { path: "/PRIVATE_DIR/ok.ts", diff: "PRIVATE_DIFF" },
        { path: "D:\\PRIVATE_DIR\\readme.md" },
        { path: "/PRIVATE_DIR/<script>" },
        { path: "/PRIVATE_DIR/sk-PRIVATE_KEY" },
        { path: "/PRIVATE_DIR/" + "x".repeat(100) },
        { path: "/PRIVATE_DIR/omitted.ts" },
      ],
    },
    {
      id: "mcp",
      type: "mcpToolCall",
      status: "completed",
      server: "<PRIVATE_SERVER>",
      tool: "search_files",
      arguments: { token: "PRIVATE_ARG" },
      result: "PRIVATE_RESULT",
    },
    {
      id: "dynamic",
      type: "dynamicToolCall",
      status: "failed",
      tool: "sk-PRIVATE_KEY",
      contentItems: ["PRIVATE_RESULT"],
      error: "PRIVATE_ERROR",
    },
    {
      id: "win",
      type: "commandExecution",
      status: "completed",
      command: '"C:\\Program Files\\Git\\bin\\git.exe" status --short',
    },
    {
      id: "ps",
      type: "commandExecution",
      status: "completed",
      command: "Get-ChildItem -Recurse 'C:\\Example Files'",
    },
    {
      id: "parsed-class",
      type: "commandExecution",
      status: "completed",
      command: "pwsh -Command Get-Location",
      commandActions: [
        {
          type: "read",
          command: "PRIVATE_WRAPPER",
          path: "D:\\PRIVATE_DIR\\config.ts",
          name: "PRIVATE_NAME",
        },
        {
          type: "search",
          command: "PRIVATE_WRAPPER",
          query: "PRIVATE_QUERY",
          path: "https://PRIVATE_URL/hidden.txt",
        },
        {
          type: "listFiles",
          command: "PRIVATE_WRAPPER",
          path: "/PRIVATE_DIR" + String.fromCharCode(10) + "/hidden.txt",
        },
      ],
    },
    {
      id: "opaque",
      type: "mcpToolCall",
      status: "completed",
      server: "aB123456789xyz87654321ABCDEF",
      tool: "search_files",
    },
    {
      id: "opaque-file",
      type: "fileChange",
      status: "completed",
      changes: [{ path: "/private/aB123456789xyz87654321ABCDEF.txt" }],
    },
    {
      id: "long-tool",
      type: "dynamicToolCall",
      status: "completed",
      tool: "x".repeat(200),
    },
  ]
  for (const item of items) injectChild("item/completed", { item })
  injectChild("item/completed", {
    item: {
      id: "child-command",
      type: "commandExecution",
      status: "completed",
      command: "bun test --isolate --coverage 'tests/example file.test.ts'",
      commandActions: [
        {
          type: "unknown",
          command: "bun test --isolate --coverage PRIVATE_TEST_PATH",
        },
      ],
      exitCode: 0,
      durationMs: 120,
    },
  })
  const live = feed.snapshot()!
  const byId = Object.fromEntries(
    live.items.map((item) => [item.id, item.text]),
  )
  expect(byId).toMatchObject({
    env: "Command execution: completed\nDEMO_ENV=example bun test",
    curl: 'Command execution: failed\ncurl -H "X-Example: sample" https://example.invalid/demo',
    script: 'Command execution: completed\nnode -e "console.log(123)"',
    "git-config":
      "Command execution: completed\ngit -c core.quotepath=false status",
    "custom-run":
      "Command execution: completed\nbun run demo-script --coverage",
    "known-run": "Command execution: completed\nbun run typecheck --noEmit",
    url: "Command execution: completed\nhttps://example.invalid/bun",
    malformed: "Command execution",
    wrapper: "Command execution: completed\nbash -lc 'bun test --coverage'",
    files: "File change: completed\nok.ts, readme.md, …",
    mcp: "MCP tool: completed\nsearch_files",
    dynamic: "Dynamic tool: failed",
    "long-tool": "Dynamic tool: completed",
    win: 'Command execution: completed\n"C:\\Program Files\\Git\\bin\\git.exe" status --short',
    ps: "Command execution: completed\nGet-ChildItem -Recurse 'C:\\Example Files'",
    "parsed-class": "Command execution: completed\npwsh -Command Get-Location",
    opaque: "MCP tool: completed\nsearch_files",
    "opaque-file": "File change: completed",
  })
  expect(byId["child-command"]).toBe(
    feed.detail.messages.find((item) => item.id === "child-command")?.text
      ?? "",
  )
  expect(JSON.stringify(live)).not.toContain("PRIVATE_")
  expect(JSON.stringify(live)).not.toContain("<script>")
  expect(JSON.stringify(live)).not.toContain("omitted.ts")
  expect(JSON.stringify(live)).not.toContain("aB123456789xyz87654321ABCDEF")
  expect(JSON.stringify(live)).not.toContain("hidden.txt")
  expect(
    live.items.every((item) => item.role === "tool" && item.complete),
  ).toBe(true)
  feed.close()
})

test("bounds live messages and isolates viewers; another view selection does not revoke an authorized feed", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !controller.snapshot().busy)
  await expect(
    controller.watchSubagent("remote-thread", "detail-wrong-parent", () => {}),
  ).rejects.toThrow()
  await expect(
    controller.watchSubagent("remote-thread", "detail-wrong-cwd", () => {}),
  ).rejects.toThrow()
  await expect(
    controller.watchSubagent("remote-thread", "detail-unsupported", () => {}),
  ).rejects.toThrow()
  await expect(
    controller.watchSubagent("remote-thread", "foreign-id", () => {}),
  ).rejects.toThrow()
  injectChild("item/agentMessage/delta", {
    itemId: "no-feed",
    delta: "PRIVATE_NOT_CACHED",
  })
  let invalidations = 0
  const feed = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      invalidations++
    },
  )
  const other = await controller.watchSubagent(
    "remote-thread",
    "detail-legacy",
    () => {},
  )
  expect(feed.snapshot()?.items).toEqual([])
  for (let i = 0; i < 65; i++)
    injectChild("item/agentMessage/delta", {
      itemId: "item-" + i,
      delta: "测试".repeat(10000),
    })
  const bounded = feed.snapshot()!
  expect(bounded.items.length).toBeLessThanOrEqual(50)
  expect(
    bounded.items.every((item) => Buffer.byteLength(item.text) <= 16 * 1024),
  ).toBe(true)
  expect(
    bounded.items.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0),
  ).toBeLessThanOrEqual(128 * 1024)
  expect(bounded.items.length).toBeGreaterThan(0)
  for (const item of bounded.items) {
    expect(item.text).not.toContain("�")
    expect(item.text).toEndWith("[… display truncated]")
  }
  injectChild("item/agentMessage/delta", { itemId: "item-64", delta: "!" })
  expect(feed.snapshot()).toEqual(bounded)
  expect(other.snapshot()?.items).toEqual([])
  expect(JSON.stringify(bounded)).not.toContain("PRIVATE_NOT_CACHED")
  const before = invalidations
  await controller.createThread("p")
  expect(feed.snapshot()).toEqual(bounded)
  expect(other.snapshot()).not.toBeNull()
  expect(invalidations).toBe(before)
  // These viewers own their feed lifetimes; a different browser changing
  // selection must not close them. Project revocation still closes them.
  feed.close()
  other.close()
  await controller.selectThread("remote-thread")
  const revoked = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      invalidations++
    },
  )
  allow = false
  await expect(
    controller.readSubagent("remote-thread", "detail-v2"),
  ).rejects.toThrow()
  expect(revoked.snapshot()).toBeNull()
  expect(controller.snapshot().subagents).toEqual([])
  const finalCount = invalidations
  injectChild("item/agentMessage/delta", {
    itemId: "late",
    delta: "PRIVATE_REVOKED",
  })
  expect(invalidations).toBe(finalCount)
})

test("callback errors unregister a live feed and disconnect invalidates other viewers", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !controller.snapshot().busy)
  const throwing = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      throw new Error("consumer closed")
    },
  )
  injectChild("item/agentMessage/delta", { itemId: "one", delta: "message" })
  expect(throwing.snapshot()).toBeNull()
  const remaining = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  injectChild("item/agentMessage/delta", { itemId: "two", delta: "fresh" })
  expect(remaining.snapshot()?.items.map((item) => item.text)).toEqual([
    "fresh",
  ])
  await controller.close()
  expect(remaining.snapshot()).toBeNull()
})

test("explicit native child cwd or parent changes invalidate verified live feeds immediately", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !controller.snapshot().busy)
  let notifications = 0
  const first = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      notifications++
    },
  )
  injectChild("thread/settings/updated", { threadSettings: { cwd: project } })
  expect(first.snapshot()).not.toBeNull()
  injectChild("thread/settings/updated", { threadSettings: { cwd: root } })
  expect(first.snapshot()).toBeNull()
  expect(notifications).toBe(1)

  const second = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      notifications++
    },
  )
  const receiver = controller as unknown as {
    receive: (message: Record<string, unknown>) => void
  }
  receiver.receive({
    method: "thread/started",
    params: {
      thread: {
        id: "detail-v2",
        parentThreadId: "unrelated-parent",
        cwd: project,
      },
    },
  })
  expect(second.snapshot()).toBeNull()
  expect(notifications).toBe(2)
})

test("limits concurrent verified feeds and releases capacity on close", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !controller.snapshot().busy)
  const feeds = []
  for (let i = 0; i < 8; i++)
    feeds.push(
      await controller.watchSubagent("remote-thread", "detail-v2", () => {}),
    )
  await expect(
    controller.watchSubagent("remote-thread", "detail-v2", () => {}),
  ).rejects.toThrow("Too many subagent feeds")
  feeds[0].close()
  const replacement = await controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  expect(replacement.snapshot()?.revision).toBe(0)
  replacement.close()
  for (const feed of feeds) feed.close()
})

test("rejects unknown children, wrong parent and cwd before reading history; unsupported is unavailable", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !controller.snapshot().busy)
  await expect(
    controller.readSubagent("foreign-parent", "detail-v2"),
  ).rejects.toThrow("Unknown subagent")
  await expect(
    controller.readSubagent("remote-thread", "foreign-child"),
  ).rejects.toThrow("Unknown subagent")
  await expect(
    controller.readSubagent("remote-thread", "detail-wrong-parent"),
  ).rejects.toThrow("mismatch")
  await expect(
    controller.readSubagent("remote-thread", "detail-wrong-cwd"),
  ).rejects.toThrow("mismatch")
  const missing = await controller.readSubagent(
    "remote-thread",
    "detail-missing",
  )
  expect(missing.reason).toBe("metadata_unavailable")
  expect(missing.messages).toEqual([])
  const ephemeral = await controller.readSubagent(
    "remote-thread",
    "detail-ephemeral",
  )
  expect(ephemeral.reason).toBe("history_unavailable")
  const before = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/items/list")
  const unsupported = await controller.readSubagent(
    "remote-thread",
    "detail-unsupported",
  )
  expect(unsupported.reason).toBe("history_unavailable")
  // A valid first metadata check is not enough if child cwd changes during reading.
  await expect(
    controller.readSubagent("remote-thread", "detail-moved"),
  ).rejects.toThrow("mismatch")
})

test("discards an oversized known child read and preserves subsequent parent events", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details-hold",
    undefined,
    undefined,
    "agents",
  )
  await until(() =>
    controller.snapshot().subagents.some((a) => a.id === "detail-big"),
  )
  expect(controller.snapshot().busy).toBe(true)
  const detail = await controller.readSubagent("remote-thread", "detail-big")
  expect(detail.available).toBe(false)
  expect(detail.reason).toBe("history_too_large")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "PARENT_SURVIVED",
  )
  expect(controller.snapshot().error).toBeNull()
  expect(
    (await controller.readSubagent("remote-thread", "detail-v2")).available,
  ).toBe(true)
})

test("timeout never kills parent; late oversized child reply is consumed before new detail", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details-hold",
    undefined,
    undefined,
    "agents",
  )
  await until(() =>
    controller.snapshot().subagents.some((a) => a.id === "detail-timeout"),
  )
  const pending = controller.readSubagent("remote-thread", "detail-timeout")
  await expect(
    controller.readSubagent("remote-thread", "detail-v2"),
  ).rejects.toThrow("in progress")
  const result = await pending
  expect(result.reason).toBe("read_timeout")
  expect(controller.snapshot().busy).toBe(true)
  // Distinct read-only resource IDs can proceed through bounded slots even
  // while the timed-out oversized result is still draining. A late result
  // must not be applied to a different child or kill the native parent.
  expect(
    (await controller.readSubagent("remote-thread", "detail-v2")).available,
  ).toBe(true)
  // The fixture deliberately delays a 17 MiB response. Allow time for its
  // serialization and drain under root parallel-suite load.
  await until(() => !controller.snapshot().busy, 3500)
  expect(controller.snapshot().error).toBeNull()
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "PARENT_SURVIVED",
  )
  expect(
    (await controller.readSubagent("remote-thread", "detail-v2")).available,
  ).toBe(true)
}, 12000)

test("a delayed child response remains explicitly bound to its parent across other view selections", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !controller.snapshot().busy)
  const pending = controller.readSubagent("remote-thread", "detail-delay")
  const observed = pending.then(
    (detail) => detail,
    (error: unknown) => String(error),
  )
  for (let i = 0; i < 100; i++) {
    const calls = await readFile(join(project, "fixture-rpc.log"), "utf8")
    if (calls.includes("thread/items/list")) break
    await Bun.sleep(10)
  }
  const otherDraft = await controller.createThread("p")
  expect(controller.snapshot(otherDraft).subagents).toEqual([])
  await controller.selectThread("remote-thread")
  expect(await observed).toMatchObject({
    parentThreadId: "remote-thread",
    agent: { id: "detail-delay" },
    available: true,
  })
  expect(
    (await controller.readSubagent("remote-thread", "detail-v2")).available,
  ).toBe(true)
})

test("revoked parent project blocks a delayed child response", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !controller.snapshot().busy)
  const pending = controller.readSubagent("remote-thread", "detail-delay")
  const observed = pending.then(
    () => "unexpected",
    (error: unknown) => String(error),
  )
  for (let i = 0; i < 100; i++) {
    const calls = await readFile(join(project, "fixture-rpc.log"), "utf8")
    if (calls.includes("thread/items/list")) break
    await Bun.sleep(10)
  }
  allow = false
  expect(await observed).toContain("Unknown subagent")
  expect(controller.snapshot().subagents).toEqual([])
})

test("lists only scoped idle native histories, uses an opaque page cursor and resumes the same existing ID", async () => {
  await controller.createThread("p")
  const localDraft = draftId()
  const first = await controller.listHistory("p")
  expect(first.entries.slice(0, 2)).toEqual([
    {
      id: "history-cli",
      projectId: "p",
      title: "CLI conversation",
      updatedAt: 1760000000,
      source: "cli",
      status: "notLoaded",
    },
    {
      id: "history-desktop",
      projectId: "p",
      title: "Desktop conversation",
      updatedAt: 1760000000,
      source: "vscode",
      status: "idle",
    },
  ])
  expect(first.entries).toHaveLength(11)
  expect(
    first.entries.find((entry) => entry.id === "history-active")?.status,
  ).toBe("active")
  expect(first.nextCursor).toMatch(/^[0-9a-f-]{36}$/)
  expect(JSON.stringify(first)).not.toContain("PRIVATE_NATIVE_CURSOR")
  expect(JSON.stringify(first)).not.toContain(project)
  expect(controller.snapshot().draft?.id).toBe(localDraft)
  await expect(controller.resumeHistory("p", "history-page2")).rejects.toThrow(
    "History listing expired",
  )
  await expect(
    controller.listHistory("p", "PRIVATE_NATIVE_CURSOR"),
  ).rejects.toThrow("History listing expired")
  const second = await controller.listHistory("p", first.nextCursor!)
  expect(second.entries.map((e) => [e.id, e.source])).toEqual([
    ["history-page2", "appServer"],
    ["history-exec", "exec"],
    ["history-unknown", "unknown"],
  ])
  expect(second.nextCursor).toBeNull()

  await controller.resumeHistory("p", "history-desktop")
  const resumed = controller.snapshot()
  expect(resumed.draft).toBeNull()
  expect(resumed.activeThreadId).toBe("history-desktop")
  expect(resumed.activeModel).toBe("m")
  expect(resumed.activeEffort).toBe("high")
  expect(resumed.threads.map((t) => t.id)).toEqual(["history-desktop"])
  expect(resumed.messages.map((m) => m.text)).toEqual([
    "Prior user request",
    "Prior Codex reply",
  ])
  const stored = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored.map((t) => t.id)).toEqual(["history-desktop"])

  await controller.resumeHistory("p", "history-desktop")
  expect(controller.snapshot().threads).toHaveLength(1)
  const refreshed = await controller.listHistory("p")
  expect(refreshed.entries.some((e) => e.id === "history-desktop")).toBe(true)
  await controller.send(
    "history-desktop",
    "Continue original",
    undefined,
    undefined,
    "continue",
  )
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(1)
  expect(trace).not.toContain("thread/start")
})

function externalFixture(
  overrides: Record<string, unknown> = {},
  items: unknown[] = [],
) {
  return {
    thread: {
      id: "history-external",
      cwd: project,
      name: "Independent CLI task",
      source: "cli",
      parentThreadId: null,
      ephemeral: false,
      status: { type: "notLoaded" },
      updatedAt: 1760000000,
      historyMode: "paginated",
      ...overrides,
    },
    provider: "current",
    items,
    pause: false,
    supportsDeferImages: false,
  }
}

async function writeExternalHistory(value: ReturnType<typeof externalFixture>) {
  // Separate executable/process writes the synthetic durable history while
  // the original Remote fixture stays running, with no thread/resume RPC.
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));",
      join(project, "external-history.json"),
    ],
    {
      stdin: Buffer.from(JSON.stringify(value)),
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  expect(await writer.exited).toBe(0)
}

test("views fresh independently persisted history without resuming or disturbing a running Remote thread", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "hold", undefined, undefined, "local-turn")
  await until(() =>
    controller.snapshot().messages.some((m) => m.text === "Hello world"),
  )
  const initial = structuredClone(controller.snapshot())
  expect(initial.busy).toBe(true)
  const index = await readFile(join(data, "threads.json"), "utf8")
  const items = [
    {
      id: "user",
      type: "userMessage",
      content: [{ type: "text", text: "Check build" }],
    },
    { id: "saved", type: "agentMessage", text: "First saved progress" },
    {
      id: "tool",
      type: "mcpToolCall",
      server: "workspace",
      tool: "search_files",
      status: "inProgress",
      arguments: { token: "PRIVATE_TOOL_ARG" },
    },
    { id: "hidden", type: "reasoning", summary: ["PRIVATE_REASONING"] },
  ]
  await writeExternalHistory(externalFixture({}, items))
  const list = await controller.listHistory("p")
  expect(
    list.entries.find((entry) => entry.id === "history-external")?.status,
  ).toBe("notLoaded")
  const first = await controller.viewHistory("p", "history-external")
  expect(first.messages.map((message) => message.text)).toEqual([
    "Check build",
    "First saved progress",
    "MCP tool: inProgress\nworkspace / search_files",
  ])
  expect(JSON.stringify(first)).not.toContain("PRIVATE_")
  await writeExternalHistory(
    externalFixture({ status: { type: "active" }, updatedAt: 1760000001 }, [
      ...items.slice(0, 2),
      {
        ...items[2],
        status: "completed",
        durationMs: 20,
        result: "PRIVATE_TOOL_RESULT",
      },
      { ...items[3], completedAtMs: 1760000001000 },
      { id: "new", type: "agentMessage", text: "Second saved progress" },
    ]),
  )
  // Manual Refresh works independently of the original short-lived list entry.
  const now = Date.now
  const clock = spyOn(Date, "now").mockImplementation(() => now() + 180_000)
  try {
    const next = await controller.viewHistory("p", "history-external")
    expect(next.entry).toMatchObject({
      id: "history-external",
      status: "active",
      updatedAt: 1760000001,
    })
    expect(next.messages.map((message) => message.text)).toEqual([
      "Check build",
      "First saved progress",
      "MCP tool: completed\nworkspace / search_files\n20 ms",
      "Thought",
      "Second saved progress",
    ])
    expect(JSON.stringify(next)).not.toContain("PRIVATE_")
  } finally {
    clock.mockRestore()
  }
  expect(controller.snapshot()).toEqual(initial)
  expect(await readFile(join(data, "threads.json"), "utf8")).toBe(index)
  const calls = (
    await readFile(join(project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(calls.filter((method) => method === "thread/items/list")).toHaveLength(
    2,
  )
  expect(calls.filter((method) => method === "thread/start")).toHaveLength(1)
  expect(calls.filter((method) => method === "turn/start")).toHaveLength(1)
  expect(calls).not.toContain("thread/resume")
  expect(calls).not.toContain("thread/archive")
  await controller.interrupt(initial.activeThreadId!)
})

test("History View preserves image-only, mixed content and complete shell commands without raw image or tool payloads", async () => {
  const items = [
    {
      id: "image-only",
      type: "userMessage",
      content: [{ type: "image", url: "data:image/png;base64,PRIVATE_IMAGE" }],
    },
    {
      id: "mixed",
      type: "userMessage",
      content: [
        { type: "text", text: "Before" },
        { type: "localImage", path: "PRIVATE_LOCAL_PATH" },
        { type: "text", text: "After" },
        { type: "image", url: "https://example.invalid/PRIVATE_URL" },
        { type: "image", imageRef: { url: "PRIVATE_DEFERRED_REF" } },
        { type: "imageRef", imageRef: "PRIVATE_STANDALONE_REF" },
      ],
    },
    {
      id: "shell",
      type: "commandExecution",
      status: "completed",
      command: "rg -n 'example phrase' src --glob '*.ts'",
      exitCode: 0,
      durationMs: 11,
      aggregatedOutput: "PRIVATE_OUTPUT",
    },
  ]
  await writeExternalHistory(externalFixture({}, items))
  const view = await controller.viewHistory("p", "history-external")
  expect(view.messages.map((message) => message.text)).toEqual([
    "[Image]",
    "Before\n[Image]\nAfter\n[Image]\n[Image]\n[Image]",
    "Command execution: completed · Exit 0 · 11 ms\nrg -n 'example phrase' src --glob '*.ts'",
  ])
  expect(JSON.stringify(view)).not.toContain("PRIVATE_")
  expect(JSON.stringify(view)).not.toContain("base64")
  expect(controller.snapshot().threads).toEqual([])
})

test("History View preserves bounded web search actions, omits sensitive text and result contents", async () => {
  const items = [
    {
      id: "search",
      type: "webSearch",
      query: "ignored",
      action: {
        type: "search",
        query: "first",
        queries: ["first", "second", "third", "fourth", "fifth", "sixth"],
      },
      results: [{ text: "PRIVATE_RESULT" }],
      completedAtMs: 1760000001000,
    },
    {
      id: "open",
      type: "webSearch",
      query: "",
      action: {
        type: "openPage",
        url: "https://user:PRIVATE_USERINFO@example.test:8443/PRIVATE_PATH?a=PRIVATE_QUERY#PRIVATE_HASH",
      },
      results: null,
    },
    {
      id: "find",
      type: "webSearch",
      query: "",
      action: {
        type: "findInPage",
        url: "https://example.test/PRIVATE_PATH",
        pattern: "match",
      },
      results: null,
      completedAtMs: -1,
    },
    {
      id: "unknown",
      type: "webSearch",
      query: "Find docs https://example.test/PRIVATE_PATH?key=PRIVATE_TOKEN",
      action: { type: "other" },
      results: null,
      completedAtMs: 0,
    },
    {
      id: "safe-fallback",
      type: "webSearch",
      query: "Legacy query",
      action: { type: "malformed" },
      results: null,
    },
    {
      id: "bounded",
      type: "webSearch",
      query: "long query " + "x ".repeat(4000),
      action: null,
      results: null,
    },
    {
      id: "credential",
      type: "webSearch",
      query: "sk-PRIVATE_API_KEY_abcdefghijklmnopqrstuvwxyz123456789",
      action: null,
      results: null,
    },
  ]
  await writeExternalHistory(externalFixture({}, items))
  const view = await controller.viewHistory("p", "history-external")
  const byId = Object.fromEntries(view.messages.map((m) => [m.id, m.text]))
  expect(byId).toMatchObject({
    search: "Web search: completed\nfirst\nsecond\nthird\nfourth\nfifth",
    open: "Web search\nOpen page: https://example.test:8443",
    find: "Web search\nFind in page: https://example.test\nmatch",
    unknown: "Web search\nFind docs https://example.test",
    "safe-fallback": "Web search\nLegacy query",
    credential: "Web search\n[Sensitive text omitted]",
  })
  expect(byId.bounded.length).toBeLessThan(4096)
  expect(JSON.stringify(view)).not.toContain("PRIVATE_")
  expect(JSON.stringify(view)).not.toContain("sixth")
  expect(controller.snapshot().threads).toEqual([])
})

function largeSyntheticPngDataUrl(): string {
  // Valid synthetic 1024x1024 RGB PNG. Uncompressed IDAT exceeds 3 MiB,
  // with no user files, credentials, or image generation service involved.
  const chunk = (type: string, bytes: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type), bytes])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(bytes.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(Bun.hash.crc32(payload) >>> 0)
    return Buffer.concat([size, payload, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1024, 0)
  header.writeUInt32BE(1024, 4)
  header[8] = 8
  header[9] = 2
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      deflateSync(Buffer.alloc((1024 * 3 + 1) * 1024), { level: 0 }),
    ),
    chunk("IEND", Buffer.alloc(0)),
  ])
  expect(png.length).toBeGreaterThan(3 * 1024 * 1024)
  return "data:image/png;base64," + png.toString("base64")
}

test("History View shrinks oversized native item pages and rejects an oversized newest item without interrupting a parent", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "hold",
    undefined,
    undefined,
    "oversized-view-parent",
  )
  await until(() =>
    controller.snapshot().messages.some((m) => m.text === "Hello world"),
  )
  const initial = structuredClone(controller.snapshot())
  const image = {
    id: "large-image",
    type: "userMessage",
    content: [{ type: "image", url: largeSyntheticPngDataUrl() }],
  }
  const latest = {
    id: "latest",
    type: "agentMessage",
    text: "Latest saved answer",
  }
  const limits = join(project, "external-limits.log")
  // A native server honoring image deferral returns the latest large image as
  // a tiny imageRef. Even the newest image-only item can be shown safely.
  await writeExternalHistory({
    ...externalFixture({}, [latest, image]),
    supportsDeferImages: true,
  })
  const deferred = await controller.viewHistory("p", "history-external")
  expect(deferred.messages).toEqual([
    { id: "latest", role: "assistant", text: "Latest saved answer" },
    { id: "large-image", role: "user", text: "[Image]" },
  ])
  expect(JSON.stringify(deferred)).not.toContain("PRIVATE_IMAGE_REF")
  expect(JSON.stringify(deferred)).not.toContain("base64")
  expect((await readFile(limits, "utf8")).trim()).toBe("50")
  // Older/other servers may ignore deferral; retain the shrinking fallback.
  await writeFile(limits, "")
  await writeExternalHistory(externalFixture({}, [image, latest]))
  expect(
    (await controller.viewHistory("p", "history-external")).messages,
  ).toEqual([{ id: "latest", role: "assistant", text: "Latest saved answer" }])
  expect((await readFile(limits, "utf8")).trim().split("\n")).toEqual([
    "50",
    "25",
    "12",
    "6",
    "3",
    "1",
  ])
  await writeFile(limits, "")
  await writeExternalHistory(externalFixture({}, [latest, image]))
  await expect(
    controller.viewHistory("p", "history-external"),
  ).rejects.toMatchObject({ code: "history_too_large" })
  expect((await readFile(limits, "utf8")).trim().split("\n")).toEqual([
    "50",
    "25",
    "12",
    "6",
    "3",
    "1",
  ])
  expect(controller.snapshot()).toEqual(initial)
  await controller.interrupt(initial.activeThreadId!)
}, 15000)

test("views bounded legacy history, rejects unauthorized exact metadata and never resumes active external history", async () => {
  const items = Array.from({ length: 70 }, (_, i) => ({
    id: "item-" + i,
    type: "agentMessage",
    text: "Saved " + i,
  }))
  await writeExternalHistory(externalFixture({ historyMode: "legacy" }, items))
  const legacy = await controller.viewHistory("p", "history-external")
  expect(legacy.messages).toHaveLength(50)
  expect(legacy.messages[0]?.text).toBe("Saved 20")
  expect(legacy.messages.at(-1)?.text).toBe("Saved 69")
  expect(controller.snapshot().threads).toEqual([])
  for (const overrides of [
    { archived: true },
    { ephemeral: true },
    { parentThreadId: "other" },
    { cwd: root },
    { source: { subAgent: "review" } },
    { status: { type: "systemError" } },
  ]) {
    await writeExternalHistory(externalFixture(overrides, items))
    await expect(
      controller.viewHistory("p", "history-external"),
    ).rejects.toThrow()
  }
  await writeExternalHistory({
    ...externalFixture({}, items),
    provider: "different",
  })
  await expect(
    controller.viewHistory("p", "history-external"),
  ).rejects.toThrow()
  await writeExternalHistory(
    externalFixture({ status: { type: "active" } }, items),
  )
  await controller.listHistory("p")
  await expect(
    controller.resumeHistory("p", "history-external"),
  ).rejects.toMatchObject({ code: "thread_not_idle" })
  await expect(
    controller.viewHistory("missing", "history-external"),
  ).rejects.toThrow()
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/resume")
  expect(trace).not.toContain("thread/start")
  await expect(readFile(join(data, "threads.json"), "utf8")).rejects.toThrow()
})

test("discards view results if external history is archived or imported project trust is revoked during native read", async () => {
  const items = [
    { id: "saved", type: "agentMessage", text: "PRIVATE_IN_FLIGHT_CONTENT" },
  ]
  const fixture = { ...externalFixture({}, items), pause: true }
  const ready = join(project, "external-read-started")
  const release = join(project, "external-read-release")
  const waitForRead = async () => {
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      try {
        await readFile(ready)
        await rm(ready)
        return
      } catch {
        await Bun.sleep(10)
      }
    }
    throw new Error("External fixture read did not start")
  }
  await writeExternalHistory(fixture)
  const archived = controller.viewHistory("p", "history-external")
  const archiveCheck = expect(archived).rejects.toThrow()
  await waitForRead()
  await writeExternalHistory(externalFixture({ archived: true }, items))
  await writeFile(release, "")
  await archiveCheck
  await controller.close()
  let trusted = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      trusted ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await writeExternalHistory(fixture)
  const revoked = controller.viewHistory("p", "history-external")
  const trustCheck = expect(revoked).rejects.toThrow()
  await waitForRead()
  trusted = false
  await writeFile(release, "")
  await trustCheck
  expect(controller.snapshot().projects).toEqual([])
  expect(controller.snapshot().threads).toEqual([])
})

test("lists and resumes both exec and unknown top-level histories without including protected sources", async () => {
  const first = await controller.listHistory("p")
  expect(first.entries.some((e) => e.id === "history-other-project")).toBe(
    false,
  )
  expect(first.entries.some((e) => e.id === "history-child")).toBe(false)
  expect(first.entries.some((e) => e.id === "history-unknown-parent")).toBe(
    false,
  )
  expect(first.entries.some((e) => e.id === "history-archived")).toBe(false)
  expect(first.entries.some((e) => e.id === "history-source")).toBe(false)
  const second = await controller.listHistory("p", first.nextCursor!)
  expect(second.entries.map((e) => [e.id, e.source])).toEqual([
    ["history-page2", "appServer"],
    ["history-exec", "exec"],
    ["history-unknown", "unknown"],
  ])
  for (const id of [
    "history-subagent-null",
    "history-nonenumerated-source",
    "history-unknown-ephemeral",
  ]) {
    await expect(controller.resumeHistory("p", id)).rejects.toThrow(
      "History listing expired",
    )
  }
  for (const id of ["history-exec", "history-unknown"]) {
    await controller.resumeHistory("p", id)
    expect(controller.snapshot().activeThreadId).toBe(id)
    expect(controller.snapshot().messages.map((m) => m.text)).toEqual([
      "Prior user request",
      "Prior Codex reply",
    ])
  }
  await controller.resumeHistory("p", "history-unknown")
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "history-unknown",
    "history-exec",
  ])
  const stored = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored.map((t) => t.id)).toEqual(["history-unknown", "history-exec"])
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(2)
  expect(trace).not.toContain("thread/start")
})

test("lists Remote-created native history and resumes its existing ownership without duplicating or renaming it", async () => {
  await controller.createThread("p")
  const blank = draftId()
  const empty = await controller.listHistory("p")
  expect(empty.entries.some((e) => e.id === blank)).toBe(false)
  await controller.send(blank, "Original title", undefined, undefined, "owned")
  await until(() => !controller.snapshot().busy)
  const [original] = controller.snapshot().threads
  expect(original?.id).toBe("remote-thread")
  const indexBefore = await readFile(join(data, "threads.json"), "utf8")
  const page = await controller.listHistory("p")
  const owned = page.entries.filter((e) => e.id === original.id)
  expect(owned).toHaveLength(1)
  expect(owned[0]?.source).toBe("vscode")
  expect(owned[0]?.projectId).toBe("p")
  expect(page.entries.some((e) => e.id === "history-other-project")).toBe(false)

  await controller.createThread("p")
  expect(controller.snapshot().draft).not.toBeNull()
  await controller.resumeHistory("p", original.id)
  expect(controller.snapshot().activeThreadId).toBe(original.id)
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().threads).toEqual([original])
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Original title",
  )
  expect(await readFile(join(data, "threads.json"), "utf8")).toBe(indexBefore)
  await controller.resumeHistory("p", original.id)
  expect(controller.snapshot().threads).toEqual([original])
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(
    trace.split("\n").filter((method) => method === "thread/resume"),
  ).toHaveLength(0)
  expect(
    trace.split("\n").filter((method) => method === "thread/start"),
  ).toHaveLength(1)
  await controller.archiveThread(original.id)
  expect(
    (await controller.listHistory("p")).entries.some(
      (e) => e.id === original.id,
    ),
  ).toBe(false)
  await expect(controller.resumeHistory("p", original.id)).rejects.toThrow(
    "History listing expired",
  )
  expect(controller.snapshot().threads).toEqual([])
})

test("ignores a native history ID already owned by another project", async () => {
  await controller.close()
  const other = join(root, "other-project")
  await mkdir(other)
  await writeFile(
    join(data, "threads.json"),
    JSON.stringify([
      {
        id: "history-desktop",
        projectId: "q",
        title: "Other project owner",
        path: other,
      },
    ]),
  )
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [
      { id: "p", name: "Project", path: project },
      { id: "q", name: "Other project", path: other },
    ],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(
    (await controller.listHistory("p")).entries.some(
      (entry) => entry.id === "history-desktop",
    ),
  ).toBe(false)
  await expect(
    controller.resumeHistory("p", "history-desktop"),
  ).rejects.toThrow("History listing expired")
  expect(controller.snapshot().threads).toEqual([
    { id: "history-desktop", projectId: "q", title: "Other project owner" },
  ])
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/resume")
})

test("fresh list and metadata rechecks reject archived, active, wrong-project, child and failed resumes without discarding draft", async () => {
  await controller.createThread("p")
  const original = draftId()
  await controller.listHistory("p")
  for (const id of [
    "history-archived-now",
    "history-active-now",
    "history-moved",
    "history-child-now",
    "history-source-change",
    "history-resume-fail",
    "history-resume-active",
    "history-turn-active",
  ]) {
    await expect(controller.resumeHistory("p", id)).rejects.toThrow()
    const snapshot = controller.snapshot()
    expect(snapshot.draft?.id).toBe(original)
    expect(snapshot.activeThreadId).toBe(original)
    expect(snapshot.threads).toEqual([])
    expect(snapshot.messages).toEqual([])
  }
  await expect(readFile(join(data, "threads.json"), "utf8")).rejects.toThrow()
})

test("history candidates and opaque cursors expire and are bound to the registered project", async () => {
  await controller.close()
  const other = join(root, "other-project")
  await mkdir(other)
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [
      { id: "p", name: "Project", path: project },
      { id: "q", name: "Other", path: other },
    ],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  const page = await controller.listHistory("p")
  await expect(controller.listHistory("q", page.nextCursor!)).rejects.toThrow(
    "History listing expired",
  )
  await expect(controller.resumeHistory("q", "history-cli")).rejects.toThrow(
    "History listing expired",
  )
  const expired = Date.now() + 121000
  const clock = spyOn(Date, "now").mockImplementation(() => expired)
  try {
    await expect(controller.listHistory("p", page.nextCursor!)).rejects.toThrow(
      "History listing expired",
    )
    await expect(controller.resumeHistory("p", "history-cli")).rejects.toThrow(
      "History listing expired",
    )
  } finally {
    clock.mockRestore()
  }
})

test("revoked history project invalidates cached candidate and requires a fresh list on retrust", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  const page = await controller.listHistory("p")
  allow = false
  await expect(controller.resumeHistory("p", "history-cli")).rejects.toThrow(
    "Unknown project",
  )
  expect(controller.snapshot().threads).toEqual([])
  allow = true
  await expect(controller.listHistory("p", page.nextCursor!)).rejects.toThrow(
    "History listing expired",
  )
  await expect(controller.resumeHistory("p", "history-cli")).rejects.toThrow(
    "History listing expired",
  )
  await controller.listHistory("p")
  await controller.resumeHistory("p", "history-cli")
  expect(controller.snapshot().activeThreadId).toBe("history-cli")
})

test("history list and idle history adoption remain available during a different running parent", async () => {
  await controller.listHistory("p")
  await controller.createThread("p")
  await controller.send(draftId(), "hold", undefined, undefined, "1")
  const page = await controller.listHistory("p")
  expect(page.entries.find((e) => e.id === "remote-thread")?.status).toBe(
    "active",
  )
  expect(page.entries.some((e) => e.id === "history-cli")).toBe(true)
  await controller.resumeHistory("p", "history-cli")
  expect(controller.snapshot("history-cli").activeThreadId).toBe("history-cli")
  expect(controller.snapshot("history-cli").busy).toBe(false)
  expect(controller.snapshot("remote-thread").busy).toBe(true)
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot("remote-thread").busy)
})

test("reports latest real context instead of cumulative tokens and canonical compaction without duplicates", async () => {
  await controller.createThread("p")
  expect(controller.snapshot().contextUsage).toBeNull()
  await controller.send(draftId(), "context", undefined, undefined, "ctx")
  await until(() => !controller.snapshot().busy)
  const snapshot = controller.snapshot()
  expect(snapshot.contextUsage).toEqual({
    usedTokens: 35000,
    windowTokens: 400000,
  })
  expect(snapshot.messages.filter((m) => m.id === "compact-item")).toEqual([
    {
      id: "compact-item",
      role: "status",
      text: "Context compaction completed",
    },
  ])
  expect(
    snapshot.messages.filter((m) => m.text.includes("ompact")),
  ).toHaveLength(1)

  // Unknown context window and a legitimate zero token event remain distinct.
  await controller.send(
    "remote-thread",
    "context-null",
    undefined,
    undefined,
    "ctx-null",
  )
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().contextUsage).toEqual({
    usedTokens: 0,
    windowTokens: null,
  })
  // Do not cap or fabricate percentages when upstream reports above-window use.
  await controller.send(
    "remote-thread",
    "context-overflow",
    undefined,
    undefined,
    "ctx-over",
  )
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().contextUsage).toEqual({
    usedTokens: 410000,
    windowTokens: 400000,
  })
})

test("compaction start updates only once and confirms interruption or missing completion accurately", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "context-pending",
    undefined,
    undefined,
    "ctx",
  )
  await until(() =>
    controller
      .snapshot()
      .messages.some((m) => m.text === "Compacting context…"),
  )
  expect(
    controller.snapshot().messages.filter((m) => m.id === "pending-compact"),
  ).toHaveLength(1)
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(
    controller.snapshot().messages.find((m) => m.id === "pending-compact")
      ?.text,
  ).toBe("Context compaction interrupted")
  await controller.send(
    "remote-thread",
    "context-failed",
    undefined,
    undefined,
    "ctx-failed",
  )
  await until(() => !controller.snapshot().busy)
  expect(
    controller.snapshot().messages.find((m) => m.id === "pending-compact")
      ?.text,
  ).toBe("Context compaction ended without confirmation")
})

test("connection failure ends pending compaction without claiming a compression result", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "context-disconnected",
    undefined,
    undefined,
    "ctx",
  )
  await until(() => !!controller.snapshot().error)
  expect(
    controller.snapshot().messages.find((m) => m.id === "pending-compact")
      ?.text,
  ).toBe("Context compaction ended without confirmation")
  expect(controller.snapshot().busy).toBe(false)
})

test("owned resume restores pre-response context event and historical compaction; switch/draft/archive reset usage", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "context", undefined, undefined, "ctx")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  expect(controller.snapshot().contextUsage).toBeNull()
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().contextUsage).toEqual({
    usedTokens: 35000,
    windowTokens: 400000,
  })
  expect(
    controller.snapshot().messages.find((m) => m.id === "compact-item")?.text,
  ).toBe("Context compaction completed")
  await controller.archiveThread("remote-thread")
  expect(controller.snapshot().contextUsage).toBeNull()
})

test("history import buffers only verified native resume context and discards failed import context", async () => {
  await controller.createThread("p")
  await controller.listHistory("p")
  await expect(
    controller.resumeHistory("p", "history-resume-fail"),
  ).rejects.toThrow()
  expect(controller.snapshot().contextUsage).toBeNull()
  await controller.resumeHistory("p", "history-desktop")
  expect(controller.snapshot().contextUsage).toEqual({
    usedTokens: 12345,
    windowTokens: 400000,
  })
  await controller.createThread("p")
  expect(controller.snapshot().contextUsage).toBeNull()
})

test("revoking the active project's trust clears context usage and compaction metadata", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send(draftId(), "context", undefined, undefined, "ctx")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().contextUsage?.usedTokens).toBe(35000)
  allow = false
  await expect(
    controller.send(
      "remote-thread",
      "revoked",
      undefined,
      undefined,
      "blocked",
    ),
  ).rejects.toThrow("Unknown thread")
  expect(controller.snapshot().contextUsage).toBeNull()
  expect(controller.snapshot().messages).toEqual([])
})

test("dropping project trust while restored token usage is buffered never exposes the pending native context", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: {
      ...process.env,
      FIXTURE_PROJECT: project,
      FIXTURE_DELAY_HISTORY: "1",
    },
  })
  await controller.start()
  await controller.listHistory("p")
  const pending = controller.resumeHistory("p", "history-desktop")
  const observed = pending.then(
    () => "unexpected",
    (error: unknown) => String(error),
  )
  for (let i = 0; i < 100; i++) {
    const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
    if (trace.includes("thread/resume")) break
    await Bun.sleep(10)
  }
  expect(controller.snapshot().contextUsage).toBeNull()
  allow = false
  expect(await observed).toContain("Unknown project")
  expect(controller.snapshot().contextUsage).toBeNull()
  expect(controller.snapshot().threads).toEqual([])
})

test("resuming oversized history shrinks the page, preserves order and restores model settings", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "large-history", "m", "high", "1")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().activeModel).toBe("m")
  expect(controller.snapshot().activeEffort).toBe("high")
  await controller.createThread("p")
  expect(controller.snapshot().activeModel).toBeNull()
  expect(controller.snapshot().activeEffort).toBeNull()
  // A cached live view does not re-read history on every switch. Restart to
  // force the bounded native history read and preserve this regression.
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.selectThread("remote-thread")
  const state = controller.snapshot()
  expect(state.messages.map((m) => m.text)).toEqual([
    "Saved reply",
    "Latest reply",
  ])
  expect(state.activeModel).toBe("m")
  expect(state.activeEffort).toBe("high")
  expect(state.error).toBeNull()
  await controller.send("remote-thread", "Continue", undefined, "high", "2")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Continue",
  )
}, 10000)

test("Plan and Fast use native thread settings, persist across resume and explicitly switch off", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "Plan work", undefined, undefined, "1", {
    plan: true,
    fast: true,
  })
  await until(() => !controller.snapshot().busy)
  const last = async () =>
    JSON.parse(
      await readFile(join(project, "last-turn.json"), "utf8"),
    ) as Record<string, unknown>
  expect(await last()).toMatchObject({
    collaborationMode: {
      mode: "plan",
      settings: {
        model: "m",
        reasoning_effort: "high",
        developer_instructions: null,
      },
    },
    serviceTier: "priority",
  })
  expect(controller.snapshot()).toMatchObject({ plan: true, fast: true })
  await controller.createThread("p")
  expect(controller.snapshot()).toMatchObject({ plan: false, fast: false })
  await controller.selectThread("remote-thread")
  expect(controller.snapshot()).toMatchObject({ plan: true, fast: true })
  await controller.send("remote-thread", "Implement", "m", "high", "2", {
    plan: false,
    fast: false,
  })
  await until(() => !controller.snapshot().busy)
  expect(await last()).toMatchObject({
    collaborationMode: {
      mode: "default",
      settings: { model: "m", reasoning_effort: "high" },
    },
    serviceTier: null,
  })
  expect(controller.snapshot()).toMatchObject({ plan: false, fast: false })
})

test("rejects unsupported modes before publishing a draft and handles image-only input without echoing data", async () => {
  await controller.createThread("p")
  const id = draftId()
  const images = ["data:image/png;base64,iVBORw0KGgo="]
  for (const options of [{ fast: true }, { images }]) {
    await expect(
      controller.send(id, "msg", "basic", undefined, "one", options),
    ).rejects.toMatchObject({ code: "unsupported_options" })
    expect(controller.snapshot().threads).toEqual([])
  }
  await controller.send(id, "", "m", undefined, "one", { images })
  await until(() => !controller.snapshot().busy)
  const last = JSON.parse(
    await readFile(join(project, "last-turn.json"), "utf8"),
  ) as { input: unknown[] }
  expect(last.input).toEqual([{ type: "image", url: images[0] }])
  expect(controller.snapshot().messages[0]?.text).toBe("[Image]")
  expect(JSON.stringify(controller.snapshot())).not.toContain("base64")
  expect(await readFile(join(data, "threads.json"), "utf8")).not.toContain(
    "base64",
  )
})

test("answers native questions once, rejects invalid options, secret prompts and additional permissions", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "ask", "m", undefined, "1", { plan: true })
  await until(() => controller.snapshot().approvals.length === 1)
  const pending = controller.snapshot().approvals[0]
  expect(pending.questions?.[0].question).toBe("Which target?")
  await expect(
    controller.approve(pending.threadId, pending.id, "accept"),
  ).rejects.toThrow()
  await expect(
    controller.approve(pending.threadId, pending.id, ["Other", "Notes"]),
  ).rejects.toThrow()
  await controller.approve(pending.threadId, pending.id, ["Web", "Notes"])
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    JSON.stringify({ q: { answers: ["Web"] }, note: { answers: ["Notes"] } }),
  )
  await expect(
    controller.approve(pending.threadId, pending.id, ["Web", "Notes"]),
  ).rejects.toThrow()
  for (const msg of ["secret", "extra-permissions"]) {
    await controller.send(pending.threadId, msg, undefined, undefined, msg)
    await until(() => !controller.snapshot().busy)
    expect(controller.snapshot().approvals).toEqual([])
  }
})

test("manual compact is idle-only and uses the native item lifecycle", async () => {
  await controller.createThread("p")
  await expect(controller.compact(draftId())).rejects.toThrow()
  await controller.send(draftId(), "reject-compact", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  const id = "remote-thread"
  await expect(controller.compact(id)).rejects.toThrow()
  expect(controller.snapshot().busy).toBe(false)
  await controller.send(id, "hello", undefined, undefined, "2")
  await until(() => !controller.snapshot().busy)
  const finishCompact = async () => {
    expect(controller.snapshot(id).activeTurnId).toBeNull()
    await writeFile(join(project, id + "-compact-start"), "")
    await until(() =>
      controller
        .snapshot(id)
        .messages.some(
          (m) =>
            m.id.startsWith("manual-turn-") && m.text === "Compacting context…",
        ),
    )
    const turnId = controller.snapshot(id).activeTurnId
    expect(turnId).toMatch(/^manual-turn-/)
    expect(controller.snapshot(id).busy).toBe(true)
    await writeFile(join(project, id + "-compact-finish"), "")
    await until(() => !controller.snapshot(id).busy)
    expect(
      controller.snapshot(id).messages.find((m) => m.id === turnId + "-item")
        ?.text,
    ).toBe("Context compaction completed")
    return turnId
  }
  await controller.compact(id)
  expect(controller.snapshot(id).busy).toBe(true)
  await expect(controller.compact(id)).rejects.toThrow()
  const firstTurn = await finishCompact()
  const other = await parallelTask("parallel-compact")
  await controller.compact(id)
  expect(controller.snapshot(id).busy).toBe(true)
  expect(controller.snapshot(other.id).activeTurnId).toBe(other.turn)
  expect(await finishCompact()).not.toBe(firstTurn)
  expect(controller.snapshot(other.id).busy).toBe(true)
  await controller.interrupt(other.id)
})

function scopedTexts(threadId: string) {
  return controller.snapshot(threadId).messages.map((message) => message.text)
}

async function parallelTask(
  tag: string,
  projectId = "p",
  model?: string,
  effort?: string,
  options?: Parameters<CodexController["send"]>[5],
) {
  const draft = await controller.createThread(projectId)
  await controller.send(draft, tag, model, effort, "request-" + tag, options)
  const state = controller.snapshot(draft)
  if (!state.activeThreadId || !state.activeTurnId)
    throw new Error("Expected a live materialized scoped turn")
  return { draft, id: state.activeThreadId, turn: state.activeTurnId }
}

test("runs two native parents concurrently, isolates interleaved items and settings, and targets Stop/Steer exactly", async () => {
  const a = await parallelTask("parallel-A", "p", "m", "high", {
    plan: true,
    fast: true,
  })
  const b = await parallelTask("parallel-B", "p", "basic")
  expect(a.id).not.toBe(b.id)
  expect(a.turn).not.toBe(b.turn)
  await until(
    () =>
      scopedTexts(a.id).includes("parallel-A first tail")
      && scopedTexts(b.id).includes("parallel-B first tail"),
  )
  expect(controller.snapshot(a.draft).activeThreadId).toBe(a.id)
  expect(controller.snapshot(a.draft).materializedDraftId).toBe(a.draft)
  expect(controller.snapshot(a.id)).toMatchObject({
    activeThreadId: a.id,
    activeTurnId: a.turn,
    activeModel: "m",
    activeEffort: "high",
    plan: true,
    fast: true,
    busy: true,
    contextUsage: { usedTokens: 111, windowTokens: 400000 },
  })
  expect(controller.snapshot(b.id)).toMatchObject({
    activeThreadId: b.id,
    activeTurnId: b.turn,
    activeModel: "basic",
    plan: false,
    fast: false,
    busy: true,
    contextUsage: { usedTokens: 222, windowTokens: 400000 },
  })
  expect(scopedTexts(a.id)).not.toContain("parallel-B first tail")
  expect(scopedTexts(b.id)).not.toContain("parallel-A first tail")
  expect(JSON.stringify(controller.snapshot(a.id))).not.toContain(
    "PRIVATE_FOREIGN_PARALLEL",
  )
  expect(JSON.stringify(controller.snapshot(b.id))).not.toContain(
    "PRIVATE_FOREIGN_PARALLEL",
  )
  expect(controller.snapshot(null)).toMatchObject({
    activeThreadId: null,
    messages: [],
    approvals: [],
    subagents: [],
    runningCount: 2,
  })
  expect(controller.snapshot(null).threads.filter((t) => t.busy)).toHaveLength(
    2,
  )
  expect(controller.snapshot("unowned-parent").messages).toEqual([])
  await controller.selectThread(a.id)
  expect(controller.snapshot().activeThreadId).toBe(a.id)
  await expect(
    controller.send(a.id, "overlap", undefined, undefined, "overlap"),
  ).rejects.toThrow()
  await expect(
    controller.steer(a.id, b.turn, "cross-turn", "cross-turn"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  // Selection has no bearing on the explicit target of a steer.
  await controller.steer(b.id, b.turn, "steer B only", "parallel-steer")
  await controller.steer(b.id, b.turn, "steer B only", "parallel-steer")
  expect(
    scopedTexts(b.id).filter((text) => text === "steer B only"),
  ).toHaveLength(1)
  expect(scopedTexts(a.id)).not.toContain("steer B only")
  await expect(controller.archiveThread(b.id)).rejects.toThrow()
  await controller.interrupt(a.id)
  await until(() => !controller.snapshot(a.id).busy)
  expect(scopedTexts(a.id)).toContain("Turn interrupted")
  expect(controller.snapshot(b.id).activeTurnId).toBe(b.turn)
  expect(controller.snapshot(b.id).busy).toBe(true)
  await controller.archiveThread(a.id)
  expect(controller.snapshot(a.id).activeThreadId).toBeNull()
  expect(controller.snapshot(b.id).busy).toBe(true)
  await controller.steer(b.id, b.turn, "parallel-fail", "fail-b")
  await until(() => !controller.snapshot(b.id).busy)
  expect(scopedTexts(b.id)).toContain("Turn failed")
  expect(controller.snapshot(null).runningCount).toBe(0)
  const trace = (
    await readFile(join(project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((method) => method === "turn/start")).toHaveLength(2)
  expect(trace.filter((method) => method === "turn/steer")).toHaveLength(2)
  expect(trace.filter((method) => method === "turn/interrupt")).toHaveLength(1)
  expect(trace.filter((method) => method === "thread/resume")).toHaveLength(0)
})

test("parallel approvals and user inputs belong to their exact parent even when another view is selected", async () => {
  const a = await parallelTask("parallel-approval-A")
  const b = await parallelTask("parallel-ask-B")
  await until(
    () =>
      controller.snapshot(a.id).approvals.length === 1
      && controller.snapshot(b.id).approvals.length === 1,
  )
  const approvalA = controller.snapshot(a.id).approvals[0]
  const approvalB = controller.snapshot(b.id).approvals[0]
  expect(approvalA.threadId).toBe(a.id)
  expect(approvalB.threadId).toBe(b.id)
  expect(
    controller.snapshot(null).threads.filter((t) => t.approvalCount === 1),
  ).toHaveLength(2)
  await expect(
    controller.approve(a.id, approvalB.id, "accept"),
  ).rejects.toThrow()
  await expect(
    controller.approve(b.id, approvalA.id, "accept"),
  ).rejects.toThrow()
  await controller.approve(a.id, approvalA.id, "accept")
  await until(() => !controller.snapshot(a.id).busy)
  expect(scopedTexts(a.id)).toContain("accept")
  expect(controller.snapshot(b.id).busy).toBe(true)
  expect(controller.snapshot(b.id).approvals).toEqual([approvalB])
  await expect(
    controller.approve(a.id, approvalA.id, "accept"),
  ).rejects.toThrow()
  await controller.approve(b.id, approvalB.id, ["Web"])
  await until(() => !controller.snapshot(b.id).busy)
  expect(scopedTexts(b.id)).toContain('{"q":{"answers":["Web"]}}')
  expect(scopedTexts(a.id)).not.toContain('{"q":{"answers":["Web"]}}')
  expect(controller.snapshot(null).runningCount).toBe(0)
})

test("caps active native parents at four, never materializes an over-limit draft, and releases on completion", async () => {
  const tasks: Awaited<ReturnType<typeof parallelTask>>[] = []
  for (const tag of ["parallel-A", "parallel-B", "parallel-C", "parallel-D"])
    tasks.push(await parallelTask(tag))
  expect(controller.snapshot(null)).toMatchObject({
    runningCount: 4,
    maxActiveThreads: 4,
  })
  const extra = await controller.createThread("p")
  await expect(
    controller.send(extra, "parallel-E", undefined, undefined, "limit"),
  ).rejects.toThrow()
  expect(controller.snapshot(extra).draft?.id).toBe(extra)
  expect(controller.snapshot(null).threads).toHaveLength(4)
  await controller.interrupt(tasks[0].id)
  await until(() => !controller.snapshot(tasks[0].id).busy)
  await controller.send(extra, "parallel-E", undefined, undefined, "limit")
  const final = controller.snapshot(extra)
  expect(final.activeTurnId).toBeTruthy()
  expect(final.draft).toBeNull()
  expect(controller.snapshot(null).runningCount).toBe(4)
  await Promise.all(tasks.slice(1).map((task) => controller.interrupt(task.id)))
  await controller.interrupt(final.activeThreadId!)
  await until(() => controller.snapshot(null).runningCount === 0)
  expect(controller.snapshot(null).threads).toHaveLength(5)
})

test("child reads and feeds are scoped to two concurrently running verified parents", async () => {
  const a = await parallelTask("parallel-child-A")
  const b = await parallelTask("parallel-child-B")
  const ca = "detail-parallel-" + a.id
  const cb = "detail-parallel-" + b.id
  await until(
    () =>
      controller.snapshot(a.id).subagents.length === 1
      && controller.snapshot(b.id).subagents.length === 1,
  )
  expect(controller.snapshot(a.id).subagents[0].id).toBe(ca)
  expect(controller.snapshot(b.id).subagents[0].id).toBe(cb)
  await expect(controller.readSubagent(a.id, cb)).rejects.toThrow()
  await expect(controller.readSubagent(b.id, ca)).rejects.toThrow()
  const fa = await controller.watchSubagent(a.id, ca, () => {})
  const fb = await controller.watchSubagent(b.id, cb, () => {})
  expect(fa.detail.messages.map((m) => m.text)).toContain(
    "parallel-child-A history",
  )
  expect(fb.detail.messages.map((m) => m.text)).toContain(
    "parallel-child-B history",
  )
  await controller.selectThread(a.id)
  await until(
    () =>
      fa.snapshot()?.items.some((m) => m.text === "parallel-child-A live")
        === true
      && fb.snapshot()?.items.some((m) => m.text === "parallel-child-B live")
        === true,
  )
  expect(fa.snapshot()?.items.map((m) => m.text)).not.toContain(
    "parallel-child-B live",
  )
  expect(fb.snapshot()?.items.map((m) => m.text)).not.toContain(
    "parallel-child-A live",
  )
  await controller.interrupt(a.id)
  await until(() => !controller.snapshot(a.id).busy)
  await controller.archiveThread(a.id)
  expect(fa.snapshot()).toBeNull()
  expect(fb.snapshot()).not.toBeNull()
  expect(controller.snapshot(b.id).busy).toBe(true)
  fb.close()
  await controller.interrupt(b.id)
})

test("revoking one project hides only that parent's content and approvals, other project keeps running", async () => {
  const other = join(root, "other-project")
  await mkdir(other)
  let allow = true
  await controller.close()
  controller = new CodexController({
    ...fixtureCommand(),
    dataDir: data,
    projects: [{ id: "q", name: "Other", path: other }],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    env: { ...process.env, FIXTURE_PROJECT: project },
    onChange: () => {},
  })
  await controller.start()
  const a = await parallelTask("parallel-A")
  const b = await parallelTask("parallel-B", "q")
  allow = false
  await expect(
    controller.steer(a.id, a.turn, "blocked", "revoked-a"),
  ).rejects.toThrow()
  expect(controller.snapshot(a.id).messages).toEqual([])
  expect(controller.snapshot(a.id).activeTurnId).toBeNull()
  expect(controller.snapshot(null).threads.map((t) => t.id)).toEqual([b.id])
  expect(controller.snapshot(b.id).activeTurnId).toBe(b.turn)
  await controller.interrupt(a.id) // stop remains available on the now-hidden live parent
  await controller.steer(b.id, b.turn, "parallel-finish", "finish-b")
  await until(() => !controller.snapshot(b.id).busy)
  expect(scopedTexts(b.id)).toContain("Turn completed")
})

test("simultaneous admissions serialize the index and reserve at most four parent slots", async () => {
  const drafts = await Promise.all(
    Array.from({ length: 5 }, () => controller.createThread("p")),
  )
  expect(new Set(drafts).size).toBe(5)
  const results = await Promise.allSettled(
    drafts.map((draft, i) =>
      controller.send(
        draft,
        "parallel-slot-" + i,
        undefined,
        undefined,
        "slot-" + i,
      ),
    ),
  )
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4)
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1)
  const overview = controller.snapshot(null)
  expect(overview.runningCount).toBe(4)
  expect(overview.threads).toHaveLength(4)
  const index = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(new Set(index.map((t) => t.id))).toEqual(
    new Set(overview.threads.map((t) => t.id)),
  )
  for (let i = 0; i < drafts.length; i++) {
    const state = controller.snapshot(drafts[i])
    if (results[i].status === "fulfilled")
      expect(state.activeTurnId).toBeTruthy()
    else expect(state.draft?.id).toBe(drafts[i])
  }
  await Promise.all(overview.threads.map((t) => controller.interrupt(t.id)))
  await until(() => controller.snapshot(null).runningCount === 0)
})

test("a terminal event from a previous native turn cannot corrupt a new turn or another running parent", async () => {
  const a = await parallelTask("parallel-A")
  const b = await parallelTask("parallel-B")
  await controller.interrupt(a.id)
  await until(() => !controller.snapshot(a.id).busy)
  await controller.send(a.id, "parallel-A-next", undefined, undefined, "next-a")
  const next = controller.snapshot(a.id).activeTurnId!
  expect(next).not.toBe(a.turn)
  await until(() => controller.snapshot(a.id).contextUsage?.usedTokens === 222)
  const receiver = controller as unknown as {
    receive(message: Record<string, unknown>): void
  }
  receiver.receive({
    method: "item/agentMessage/delta",
    params: {
      threadId: a.id,
      turnId: a.turn,
      itemId: "same-reply",
      delta: "PRIVATE_STALE_PARENT",
    },
  })
  receiver.receive({
    method: "turn/completed",
    params: { threadId: a.id, turn: { id: a.turn, status: "completed" } },
  })
  receiver.receive({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: a.id,
      turnId: a.turn,
      tokenUsage: { last: { totalTokens: 999 }, modelContextWindow: 400000 },
    },
  })
  expect(controller.snapshot(a.id).contextUsage?.usedTokens).toBe(222)
  expect(controller.snapshot(a.id).activeTurnId).toBe(next)
  await expect(controller.interrupt(a.id, a.turn)).rejects.toMatchObject({
    code: "stale_turn",
  })
  expect(controller.snapshot(a.id).activeTurnId).toBe(next)
  expect(controller.snapshot(b.id).activeTurnId).toBe(b.turn)
  expect(JSON.stringify(controller.snapshot(a.id))).not.toContain(
    "PRIVATE_STALE_PARENT",
  )
  expect(JSON.stringify(controller.snapshot(b.id))).not.toContain(
    "PRIVATE_STALE_PARENT",
  )
  await controller.interrupt(a.id)
  await controller.interrupt(b.id)
})

test("concurrent history resume keeps the winning browser's loaded state", async () => {
  const id = "history-cli"
  await controller.listHistory("p")
  await Promise.all([
    controller.resumeHistory("p", id),
    expect(controller.resumeHistory("p", id)).rejects.toMatchObject({
      code: "busy",
    }),
  ])
  expect(controller.snapshot(id).activeThreadId).toBe(id)
  expect(scopedTexts(id)).toContain("Prior Codex reply")
  expect(
    controller.snapshot(null).threads.filter((t) => t.id === id),
  ).toHaveLength(1)
})

test("reply deltas and usage notify the native and original draft views, completion broadcasts", async () => {
  const task = await parallelTask("parallel-A")
  await until(() => controller.snapshot(task.id).contextUsage !== null)
  expect(changes.slice(-2)).toEqual([
    [task.id, task.draft],
    [task.id, task.draft],
  ])
  await controller.interrupt(task.id, task.turn)
  await until(() => !controller.snapshot(task.id).busy)
  expect(changes.at(-1)).toEqual([undefined, undefined])
})
