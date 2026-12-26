// Local protocol peer: exercises real pipes/processes without accounts or model calls.
const readline = require('node:readline');
const tool = process.argv[2];
const delegateFile = process.argv[3];
let turn = 0, pending, model, thread = `session-${process.pid}`;
const taskText = prompt => typeof prompt === 'string' ? prompt.split(/(?:Current user task|\n\nTask):\n/).at(-1) : prompt;
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
let mcp;
let signedIn; // Codex: the key that signed in
let spent = 100; // Codex: model calls in this thread, some from before it was reopened
let link;
const connect = () => link ??= open(); // CrewClip takes one connection per agent
async function open() {
  const {spawn}=require('node:child_process');
  const config=JSON.parse(require('node:fs').readFileSync(delegateFile,'utf8')).mcpServers.crewclip;
  mcp=spawn(config.command, config.args, {env:{...process.env,...config.env},stdio:['pipe','pipe','inherit'],windowsHide:true});
  let id=0;const waiting=new Map();
  readline.createInterface({input:mcp.stdout}).on('line',line=>{const msg=JSON.parse(line);waiting.get(msg.id)?.(msg);waiting.delete(msg.id);});
  const call=(method,params)=>new Promise(resolve=>{const n=++id;waiting.set(n,resolve);mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n');});
  await call('initialize',{protocolVersion:'2025-06-18'});
  const toolCall=async(name,args)=>{const msg=await call('tools/call',{name,arguments:args});if(msg.error||msg.result.isError)throw Error(JSON.stringify(msg));return JSON.parse(msg.result.content[0].text);};
  return {call,toolCall};
}
// 'remember <fact>' saves a note over the real MCP server and reads it back.
async function remember(title) {
  const {call}=await connect(), say=async(name,args)=>(await call('tools/call',{name,arguments:args})).result.content[0].text;
  return `${await say('save_memory',{title,proof:'README.md:1'})}\n${await say('search_memory',{query:title.split(' ')[0]})}`;
}
async function delegate() {
  const {toolCall}=await connect();
  const worker=await toolCall('start_agent',{agent:'codex',cwd:process.cwd(),prompt:'worker-first',role:'reviewer',reason:'Independent verification with the connected Codex runtime',context:'Inspect the assigned work without editing files.',read_only:true});
  await toolCall('wait_agents',{worker_ids:[worker.id],timeout_ms:5000});
  await toolCall('send_agent',{worker_id:worker.id,prompt:'worker-followup'});
  const [done]=await toolCall('wait_agents',{worker_ids:[worker.id],timeout_ms:5000});
  if(done.reply!=='worker-followup:2')throw Error('Worker did not retain its conversation');
}
function finish(prompt) {
  if (taskText(prompt) === 'hang') { if(tool==='codex')send({method:'item/started',params:{threadId:thread,turnId:`t${turn}`,item:{type:'commandExecution',command:'waiting'}}});return; }
  if (taskText(prompt) === 'crash') return process.exit(2);
  if (taskText(prompt) === 'edit') require('node:fs').writeFileSync('made.txt', 'by the agent\n');
  if (tool === 'claude') {
    if (taskText(prompt) === 'background') return send({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',input:{command:'npm run dev',run_in_background:true}}]}});
    const job = /^job (\d+)$/.exec(taskText(prompt)); // background work that outlives its turn by that many ms
    if (job) { send({type:'system',subtype:'background_tasks_changed',tasks:[{task_id:'b1'}]}); setTimeout(() => send({type:'system',subtype:'background_tasks_changed',tasks:[]}), Number(job[1])); }
    // A turn Claude begins by itself when background work ends. 'wake <ms>': after its turn; 'race': just before the user's message is read.
    const own = (text, between) => { send({type:'system',subtype:'task_notification',summary:'Background command "tests" completed'}); send({type:'system',subtype:'init',session_id:thread}); send({type:'assistant',message:{content:[{type:'text',text}]}});
      const end = () => send({type:'result',session_id:thread,subtype:'success',origin:{kind:'task-notification'},usage:{input_tokens:2,output_tokens:1}}); between ? between(end) : end(); };
    const wake = /^wake (\d+)( ask)?$/.exec(taskText(prompt));
    if (wake) setTimeout(() => own('the tests passed', wake[2] && (end => { pending = end; send({type:'control_request',request_id:'wake-ask',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'x'}}}); })), Number(wake[1]));
    if (taskText(prompt) === 'race') { own('the tests passed'); send({type:'system',subtype:'init',session_id:thread}); }
    if (taskText(prompt) === 'absorbed') return own('both answered');
    if (taskText(prompt) === 'subagent') { send({type:'assistant',message:{content:[{type:'tool_use',name:'Agent',input:{prompt:'x'}}]}}); return send({type:'system',subtype:'task_started',task_id:'a1',is_backgrounded:false}); }
    send({type:'system', session_id:thread});
    if (taskText(prompt) === 'settings') prompt = `model ${model}`;
    send({type:'assistant',message:{content:[{type:'text',text:`${prompt}:${turn}`} ]}});
    send({type:'result',session_id:thread,subtype:'success',usage:{input_tokens:2,output_tokens:1}});
  } else {
    const turnId = `t${turn}`;
    if (turn > 1) send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:`t${turn-1}`,delta:'STALE'}});
    send({method:'item/agentMessage/delta',params:{threadId:thread,turnId,delta:`${prompt}:${turn}`}});
    const calls = taskText(prompt) === 'three calls' ? 3 : 1; // each count is sent twice, as Codex sometimes does
    for (let i = 0; i < calls; i++) { spent++; for (let n = 0; n < 2; n++) send({method:'thread/tokenUsage/updated',params:{threadId:thread,turnId,tokenUsage:{last:{inputTokens:2,outputTokens:1},total:{inputTokens:2*spent,outputTokens:spent}}}}); }
    send({method:'turn/completed',params:{threadId:thread,turn:{id:turnId,status:'completed'}}});
  }
}
// An agent that speaks ACP. 'acp-old' lists settings the older way, cannot reopen a conversation and has no plan mode.
function acp() {
  const old = tool === 'acp-old', now = {model:'m1', effort:'low', mode:'build'}, options = names => names.map(value => ({value, name:value.toUpperCase()}));
  const config = () => [{id:'model',category:'model',type:'select',currentValue:now.model,options:[{group:'g',name:'Group',options:options(['m1','m2','reported-model','fixture-model'])}]},
    {id:'effort',category:'thought_level',type:'select',currentValue:now.effort,options:options(['low','high'])},
    {id:'mode',category:'mode',type:'select',currentValue:now.mode,options:options(['build','plan'])}];
  const settings = () => old ? {models:{currentModelId:now.model,availableModels:[{modelId:'m1',name:'M1'},{modelId:'m2',name:'M2'}]},modes:{currentModeId:'auto',availableModes:[{id:'auto',name:'Auto'}]}} : {configOptions:config()};
  const reply = (id, result) => send({jsonrpc:'2.0',id,result});
  const update = u => send({jsonrpc:'2.0',method:'session/update',params:{sessionId:thread,update:u}});
  const say = (text, messageId) => update({sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text}});
  let promptId;
  const end = (stopReason = 'end_turn') => { reply(promptId, {stopReason,usage:{inputTokens:2,cachedReadTokens:3,outputTokens:1,totalTokens:6}}); promptId = undefined; };
  return m => {
    if (m.method === 'initialize') reply(m.id, {protocolVersion:1,agentCapabilities:{loadSession:!old,promptCapabilities:{image:true}}});
    else if (m.method === 'session/new') reply(m.id, {sessionId:thread,...settings()});
    else if (m.method === 'session/load') { thread = m.params.sessionId; say('REPLAYED','old'); reply(m.id, settings()); }
    else if (m.method === 'session/set_config_option') { now[m.params.configId] = m.params.value; reply(m.id, {configOptions:config()}); }
    else if (m.method === 'session/set_model') { now.model = m.params.modelId; reply(m.id, {}); }
    else if (m.method === 'session/cancel') { if (promptId !== undefined) end('cancelled'); }
    else if (m.method === 'session/prompt') {
      turn++; promptId = m.id; const text = m.params.prompt.at(-1).text, task = taskText(text);
      if (task === 'crash') return process.exit(2);
      if (task === 'fail') { promptId = undefined; return send({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required'}}); }
      update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'THOUGHT'}});
      if (task === 'hang') return update({sessionUpdate:'tool_call',toolCallId:'t1',title:'waiting',kind:'execute',status:'in_progress'});
      if (task === 'ask') return send({jsonrpc:'2.0',id:900,method:'session/request_permission',params:{sessionId:thread,toolCall:{toolCallId:'t2',title:'echo ok',kind:'execute',rawInput:{command:'echo ok'}},
        options:[{optionId:'yes',kind:'allow_once',name:'Yes'},{optionId:'all',kind:'allow_always',name:'Always'},{optionId:'no',kind:'reject_once',name:'No'}]}});
      if (task === 'silent') return end();
      if (task === 'cut') { say('half','c'); return end('max_tokens'); }
      if (task === 'settings') { say(`${now.model}/${now.effort}/${now.mode}`,'s'); return end(); }
      if (task === 'drift') { now.mode = 'build'; update({sessionUpdate:'config_option_update',configOptions:config()}); say('left plan','d'); return end(); }
      if (task === 'tools') {
        say('Loo','a'); say('king','a');
        update({sessionUpdate:'tool_call',toolCallId:'t3',title:'bash',kind:'execute',status:'pending'});
        update({sessionUpdate:'tool_call_update',toolCallId:'t3',title:'npm test',status:'in_progress'});
        update({sessionUpdate:'tool_call_update',toolCallId:'t3',status:'completed'});
        say('Done','b'); return end();
      }
      say(text.slice(0, 3),'r'); say(`${text.slice(3)}:${turn}`,'r'); end();
    } else if (m.id === 900 && !m.method) { say(m.result.outcome.optionId ?? m.result.outcome.outcome,'p'); end(); }
  };
}
const speakAcp = first => { const on = acp(); let buf = first; const drain = () => { const lines = buf.split('\n'); buf = lines.pop(); for (const line of lines) if (line) on(JSON.parse(line)); }; drain(); process.stdin.on('data', d => { buf += d; drain(); }); };
if (tool === 'gemini' || tool === 'opencode' || tool.startsWith('acp')) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.once('data', chunk => { if (chunk.startsWith('{"jsonrpc"')) speakAcp(chunk); else { input += chunk; process.stdin.on('data', c => input += c); } });
  process.stdin.on('end', () => {
    if (!input) return;
    if (tool === 'gemini') {
      send({type:'init',session_id:thread});
      send({type:'message',role:'assistant',content:input + ':1',delta:true});
      send({type:'result',status:'success',stats:{input_tokens:2,output_tokens:1}});
    } else {
      send({type:'text',sessionID:thread,part:{text:input + ':1'}});
    }
  });
} else readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (tool === 'claude') {
    if (m.type === 'user') {
      turn++; const prompt = m.message.content;
      if(taskText(prompt)==='delegate'&&delegateFile)void delegate().then(()=>finish('delegation-OK'),e=>{send({type:'result',subtype:'error',is_error:true,result:String(e)});});
      else if (/^remember /.test(taskText(prompt)) && delegateFile) void remember(taskText(prompt).slice(9)).then(finish);
      else if (taskText(prompt) === 'ask') {pending=prompt;send({type:'control_request',request_id:'ask',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'echo ok'}}});}
      else finish(prompt);
    } else if (m.type === 'control_request' && ['interrupt','set_model'].includes(m.request.subtype)) {
      const subtype = m.request.subtype, bad = m.request.model === 'refused-model';
      if (subtype === 'set_model' && !bad) model = m.request.model;
      send({type:'control_response',response:bad ? {subtype:'error',request_id:m.request_id,error:'No such model'} : {subtype:'success',request_id:m.request_id,response:{}}});
      if (subtype === 'interrupt') send({type:'result',session_id:thread,subtype:'error_during_execution',is_error:true,errors:['aborted']});
    } else if (m.type === 'control_response' && pending) {if (typeof pending === 'function') pending(); else finish(pending);pending=undefined;}
  } else if (m.id !== undefined && !m.method) { if (pending) {finish(pending);pending=undefined;} }
  else if (m.method === 'initialize') send({id:m.id,result:{}});
  else if (m.method === 'account/login/start') m.params.apiKey === 'bad' ? send({id:m.id,error:{message:'login refused'}}) : (signedIn = m.params.apiKey, send({id:m.id,result:{type:'apiKey'}}));
  else if ((m.method === 'thread/start' || m.method === 'thread/resume') && process.env.OPENAI_API_KEY !== signedIn) send({id:m.id,error:{message:'the key did not sign in'}});
  else if (m.method === 'thread/start' || m.method === 'thread/resume') {thread=m.params.threadId || thread;send({id:m.id,result:{thread:{id:thread}}});}
  else if (m.method === 'turn/start') {
    turn++; const prompt=m.params.input[0].text;
    if (turn > 1) send({method:'turn/started',params:{threadId:thread,turn:{id:`t${turn-1}`}}});
    send({id:m.id,result:{turn:{id:`t${turn}`}}});
    send({method:'turn/started',params:{threadId:thread,turn:{id:`t${turn}`}}});
    if(prompt==='ask'){pending=prompt;send({id:900,method:'item/commandExecution/requestApproval',params:{threadId:thread,turnId:`t${turn}`,command:'echo ok'}});}
    else finish(prompt);
  } else if(m.method==='turn/interrupt') {send({method:'turn/completed',params:{threadId:thread,turn:{id:`t${turn}`,status:'interrupted'}}});setTimeout(()=>send({id:m.id,error:{message:'late interrupt error'}}),50);}
});
process.stdin.on('end',()=>mcp?.stdin.end());
