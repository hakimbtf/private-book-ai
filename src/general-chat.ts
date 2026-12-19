import "./general-chat.css";

interface ChatSummary { id:string; title:string; updated_at:string }
interface Message { id:string; role:"user"|"assistant"; content:string; timestamp:string }

const app=document.getElementById("app") as HTMLElement;
const workerUrl=new URLSearchParams(location.search).get("worker")||"https://private-book-edge-auth.hakimbtf.workers.dev";
let token=localStorage.getItem("private-pdf-account-token")||"";
let username=localStorage.getItem("private-pdf-account-name")||"";
let chatId="";

function escapeHtml(raw:string){return raw.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;")}
async function post(path:string,body:object):Promise<{ok:boolean,data:any}>{const response=await fetch(`${workerUrl.replace(/\/$/,"")}${path}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});return{ok:response.ok,data:await response.json().catch(()=>({}))}}

function renderAuth(mode:"login"|"register"="login",status=""){
 app.innerHTML=`<main class="shell auth-shell"><section class="auth-card">  <span class="pill">Cloudflare Llama 3.1 8B</span><h1>Private AI Chat</h1><p>Open-weights general chat hosted on Cloudflare with saved conversations.</p><div class="auth-tabs"><button class="auth-tab ${mode==="login"?"active":""}" data-mode="login">Log in</button><button class="auth-tab ${mode==="register"?"active":""}" data-mode="register">Create account</button></div><form id="auth-form"><label for="username">Username</label><input id="username" autocomplete="username" minlength="3" maxlength="32" required><label for="password">Password</label><input id="password" type="password" autocomplete="${mode==="login"?"current-password":"new-password"}" minlength="8" maxlength="128" required><button class="btn btn-primary" type="submit">${mode==="login"?"Log in":"Create account"}</button></form><div id="auth-status" class="status ${status.startsWith("Error")?"error":""}">${escapeHtml(status)}</div></section></main>`;
 document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach(button=>button.addEventListener("click",()=>renderAuth(button.dataset.mode as "login"|"register")));
 document.getElementById("auth-form")?.addEventListener("submit",event=>{event.preventDefault();void submitAuth(mode)});
}

async function submitAuth(mode:"login"|"register"){
 const usernameInput=document.getElementById("username") as HTMLInputElement,passwordInput=document.getElementById("password") as HTMLInputElement,status=document.getElementById("auth-status") as HTMLElement;
 status.textContent=mode==="login"?"Logging in...":"Creating account...";
 const result=await post(`/account/${mode}`,{username:usernameInput.value,password:passwordInput.value});
 if(!result.ok){status.textContent=`Error: ${result.data.error||"Account request failed."}`;status.className="status error";return}
 token=result.data.token;username=result.data.username;localStorage.setItem("private-pdf-account-token",token);localStorage.setItem("private-pdf-account-name",username);await renderHome();
}

async function renderHome(){
 app.innerHTML=`<main class="shell"><header class="topbar"><div class="brand"><span class="pill">Cloudflare</span><strong>Private AI Chat</strong><span class="username">${escapeHtml(username)}</span></div><div class="controls"><a class="btn" href="./upload.html" style="text-decoration:none">PDF Chats</a><button id="logout-btn" class="btn" type="button">Log out</button></div></header><div class="main-grid"><aside class="chat-list-pane"><div class="chat-list-header"><h2>Chats</h2><button id="new-chat-btn" class="btn btn-primary" type="button">New</button></div><div id="chat-list" class="chat-list"><div class="status">Loading...</div></div></aside><section class="chat-pane"><div id="messages" class="messages"><div class="message">  <div class="message-meta">Llama 3.1 8B</div><div>Start a new chat or reopen a saved conversation.</div></div></div><form id="chat-form" class="composer"><textarea id="question" placeholder="Ask anything..." required></textarea><button id="ask-btn" class="btn btn-primary" type="submit">Send</button></form></section></div></main>`;
 document.getElementById("logout-btn")?.addEventListener("click",logout);
 document.getElementById("new-chat-btn")?.addEventListener("click",createChat);
 document.getElementById("chat-form")?.addEventListener("submit",sendMessage);
 const questionInput=document.getElementById("question") as HTMLTextAreaElement|null;
 questionInput?.addEventListener("keydown",(event)=>{
   if(event.key==="Enter"&&!event.shiftKey){
     event.preventDefault();
     document.getElementById("chat-form")?.dispatchEvent(
       new SubmitEvent("submit",{bubbles:true,cancelable:true})
     );
   }
 });
 await loadChatList();
}

async function loadChatList(){
 const list=document.getElementById("chat-list") as HTMLElement;
 const result=await post("/account/general-chats",{token});
 if(!result.ok){await logout();return}
 const chats=(result.data.chats||[]) as ChatSummary[];
 if(!chats.length){list.innerHTML=`<div class="status">No chats yet.</div>`;return}
 list.innerHTML=chats.map(chat=>`<article class="chat-item"><button class="chat-open" type="button" data-open-chat="${escapeHtml(chat.id)}"><strong>${escapeHtml(chat.title)}</strong><span>${escapeHtml(chat.updated_at.slice(0,10))}</span></button><button class="chat-delete" type="button" data-delete-chat="${escapeHtml(chat.id)}" title="Delete chat">×</button></article>`).join("");
 document.querySelectorAll<HTMLButtonElement>("[data-open-chat]").forEach(button=>button.addEventListener("click",()=>void openChat(button.dataset.openChat||"")));
 document.querySelectorAll<HTMLButtonElement>("[data-delete-chat]").forEach(button=>button.addEventListener("click",()=>void deleteChat(button.dataset.deleteChat||"")));
}

async function createChat(){
 const result=await post("/account/general-chat-create",{token,title:"New chat"});
 if(!result.ok)return;
 chatId=result.data.chatId;renderMessages([]);await loadChatList();
}

async function openChat(id:string){
 const result=await post("/account/general-chat-load",{token,chatId:id});if(!result.ok)return;
 chatId=id;renderMessages(result.data.messages as Message[]);
}

async function deleteChat(id:string){await post("/account/general-chat-delete",{token,chatId:id});if(chatId===id){chatId="";renderMessages([])}await loadChatList()}

function renderMessages(messages:Message[]){
 const container=document.getElementById("messages");if(!container)return;
 container.innerHTML=messages.length?messages.map(message=>`<article class="message ${message.role==="user"?"user":""}"><div class="message-meta">${message.role==="user"?"You":"Llama 3.1"}</div><div>${escapeHtml(message.content)}</div></article>`).join(""):`<div class="message"><div class="message-meta">Llama 3.1 8B</div><div>Start a private conversation.</div></div>`;
 container.scrollTop=container.scrollHeight;
}

async function sendMessage(event:SubmitEvent){
 event.preventDefault();if(!chatId)await createChat();
 const input=document.getElementById("question") as HTMLTextAreaElement,askButton=document.getElementById("ask-btn") as HTMLButtonElement;
 const question=input.value.trim();if(!question)return;input.value="";askButton.disabled=true;
 const container=document.getElementById("messages") as HTMLElement;
 container.insertAdjacentHTML("beforeend",`<article class="message user"><div class="message-meta">You</div><div>${escapeHtml(question)}</div></article>`);
 const assistant=document.createElement("article");assistant.className="message";  assistant.innerHTML=`<div class="message-meta">Llama 3.1 8B</div><div>Thinking...</div>`;container.appendChild(assistant);container.scrollTop=container.scrollHeight;
 const result=await post("/account/general-chat-send",{token,chatId,question});askButton.disabled=false;
 if(!result.ok){assistant.innerHTML=`<div class="message-meta">Error</div><div class="error">${escapeHtml(result.data.error||"Chat failed.")}</div>`;return}
 assistant.innerHTML=`<div class="message-meta">Llama 3.1 • ${escapeHtml(result.data.model)}</div><div>${escapeHtml(result.data.answer)}</div>`;container.scrollTop=container.scrollHeight;await loadChatList();
}

async function logout(){if(token)await post("/account/logout",{token});token="";username="";chatId="";localStorage.removeItem("private-pdf-account-token");localStorage.removeItem("private-pdf-account-name");renderAuth("login")}
async function start(){if(!token){renderAuth("login");return}const result=await post("/account/general-chats",{token});if(!result.ok){token="";localStorage.removeItem("private-pdf-account-token");localStorage.removeItem("private-pdf-account-name");renderAuth("login");return}await renderHome()}
void start();
