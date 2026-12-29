const $=s=>document.querySelector(s);
const state={groups:[],selected:new Set(),settings:null};
async function api(path,options={}){
  const response=await fetch("/api/"+path,{...options,headers:{"Content-Type":"application/json",...(options.headers||{})},cache:"no-store"});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||"Request failed ("+response.status+")");
  return data;
}
function note(id,text){$(id).textContent=text||""}
function showDashboard(show){$("#login-panel").hidden=show;$("#dashboard").hidden=!show;$("#logout").hidden=!show}
$("#login-form").addEventListener("submit",async e=>{
  e.preventDefault();note("#login-note","Signing in…");
  try{await api("login",{method:"POST",body:JSON.stringify({password:$("#password").value})});$("#password").value="";showDashboard(true);await refreshAll();}
  catch(err){note("#login-note",err.message)}
});
$("#logout").addEventListener("click",async()=>{try{await api("logout",{method:"POST"})}catch{}showDashboard(false)});
async function refreshStatus(){
  try{const s=await api("status");$("#wa-state").textContent=s.connected?"Connected · "+(s.phone||""):(s.lastError||s.state||"Disconnected");$("#connection-pill").textContent=s.connected?"CONNECTED":String(s.state||"DISCONNECTED").toUpperCase();$("#connection-pill").className="pill "+(s.connected?"on":"off")}
  catch(e){$("#wa-state").textContent=e.message}
}
$("#pair").addEventListener("click",async()=>{
  const phone=$("#phone").value.replace(/\D/g,"");if(phone.length<8||phone.length>15){note("#pair-help","Country code के साथ सही नंबर डालें।");$("#pair-result").hidden=false;return}
  $("#pair").disabled=true;$("#pair").textContent="Requesting…";$("#pair-result").hidden=true;
  try{const d=await api("pair",{method:"POST",body:JSON.stringify({phone})});$("#pair-code").textContent=d.code;$("#pair-help").textContent=d.message;$("#pair-result").hidden=false}
  catch(e){$("#pair-result").hidden=false;$("#pair-code").textContent="";$("#pair-help").textContent=e.message}
  finally{$("#pair").disabled=false;$("#pair").textContent="Get Pairing Code";await refreshStatus()}
});
$("#refresh-status").addEventListener("click",refreshStatus);
$("#disconnect").addEventListener("click",async()=>{
  if(!confirm("WhatsApp session disconnect और reset करना है?"))return;
  try{await api("disconnect",{method:"POST"});$("#pair-result").hidden=true;await refreshStatus();note("#pair-help","Session reset हो गया।")}
  catch(e){note("#pair-help",e.message)}
});
$("#percentage").addEventListener("input",()=>$("#percentage-value").textContent=$("#percentage").value+"%");
async function loadGroups(){
  $("#load-groups").disabled=true;note("#group-note","Loading groups…");
  try{const d=await api("groups");state.groups=d.groups||[];renderGroups();note("#group-note",state.groups.length+" groups loaded.")}
  catch(e){note("#group-note",e.message)}
  finally{$("#load-groups").disabled=false}
}
function renderGroups(){
  const root=$("#groups");root.replaceChildren();
  if(!state.groups.length){root.textContent="No groups found.";return}
  for(const g of state.groups){
    const label=document.createElement("label");label.className="group";
    const input=document.createElement("input");input.type="checkbox";input.checked=state.selected.has(g.id);input.addEventListener("change",()=>input.checked?state.selected.add(g.id):state.selected.delete(g.id));
    const name=document.createElement("span");name.textContent=g.name;
    const count=document.createElement("small");count.textContent=String(g.participants||0)+" members";
    label.append(input,name,count);root.append(label);
  }
}
$("#load-groups").addEventListener("click",loadGroups);
$("#save-groups").addEventListener("click",saveSettings);
$("#save-settings").addEventListener("click",saveSettings);
async function saveSettings(){
  const payload={autoReplyEnabled:$("#auto-enabled").checked,replyPercentage:Number($("#percentage").value),replyLanguage:$("#language").value,replyStyle:$("#style").value,autoReplyGroups:[...state.selected]};
  try{const d=await api("settings",{method:"PUT",body:JSON.stringify(payload)});state.settings=d.settings;note("#group-note","Settings saved.");}
  catch(e){note("#group-note",e.message)}
}
async function loadSettings(){
  const d=await api("settings");state.settings=d;state.selected=new Set(d.autoReplyGroups||[]);
  $("#auto-enabled").checked=d.autoReplyEnabled===true;$("#percentage").value=d.replyPercentage??50;$("#percentage-value").textContent=$("#percentage").value+"%";$("#language").value=d.replyLanguage||"Hindi";$("#style").value=d.replyStyle||"Natural and friendly";renderGroups();renderKeys(d.apiKeys||[]);
}
function renderKeys(keys){
  const root=$("#keys");root.replaceChildren();$("#key-count").textContent=keys.length+" KEYS";
  if(!keys.length){root.textContent="No API keys added.";return}
  for(const key of keys){
    const row=document.createElement("div");row.className="key-row";
    const info=document.createElement("div");const title=document.createElement("strong");title.textContent=key.label+" · "+key.provider;const status=document.createElement("small");status.className="status "+key.status;status.textContent=(key.status||"unknown").toUpperCase()+(key.healthMessage?" · "+key.healthMessage:"");info.append(title,status);
    const actions=document.createElement("div");actions.className="key-actions";
    const check=document.createElement("button");check.className="secondary";check.textContent="Verify";check.addEventListener("click",async()=>{check.disabled=true;try{await api("keys/"+encodeURIComponent(key.id)+"/check",{method:"POST"});await loadSettings();note("#api-note","Key verification completed.")}catch(e){note("#api-note",e.message)}finally{check.disabled=false}});
    const del=document.createElement("button");del.className="danger";del.textContent="Delete";del.addEventListener("click",async()=>{if(!confirm("Delete this API key?"))return;try{await api("keys/"+encodeURIComponent(key.id),{method:"DELETE"});await loadSettings()}catch(e){note("#api-note",e.message)}});
    actions.append(check,del);row.append(info,actions);root.append(row);
  }
}
$("#add-key").addEventListener("click",async()=>{
  const secret=$("#api-key").value.trim();if(!secret){note("#api-note","API key डालें।");return}
  $("#add-key").disabled=true;note("#api-note","Verifying and saving key…");
  try{await api("keys",{method:"POST",body:JSON.stringify({provider:$("#provider").value,secret})});$("#api-key").value="";await loadSettings();note("#api-note","API key check complete.")}
  catch(e){note("#api-note",e.message)}
  finally{$("#add-key").disabled=false}
});
async function refreshAll(){await Promise.all([refreshStatus(),loadSettings()]);}
(async()=>{
  try{await refreshStatus();await loadSettings();showDashboard(true)}
  catch{showDashboard(false)}
  setInterval(()=>{if(!$("#dashboard").hidden)refreshStatus()},8000);
})();
