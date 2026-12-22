// 翻譯小助手 - Built with esbuild
"use strict";(()=>{var l=[{code:"auto",name:"Auto Detect",nativeName:"\u81EA\u52A8\u68C0\u6D4B",rtl:!1},{code:"zh-CN",name:"Chinese (Simplified)",nativeName:"\u4E2D\u6587\uFF08\u7B80\u4F53\uFF09",rtl:!1,flag:"\u{1F1E8}\u{1F1F3}"},{code:"zh-TW",name:"Chinese (Traditional)",nativeName:"\u4E2D\u6587\uFF08\u7E41\u9AD4\uFF09",rtl:!1,flag:"\u{1F1F9}\u{1F1FC}"},{code:"en",name:"English",nativeName:"English",rtl:!1,flag:"\u{1F1FA}\u{1F1F8}"},{code:"ja",name:"Japanese",nativeName:"\u65E5\u672C\u8A9E",rtl:!1,flag:"\u{1F1EF}\u{1F1F5}"},{code:"ko",name:"Korean",nativeName:"\uD55C\uAD6D\uC5B4",rtl:!1,flag:"\u{1F1F0}\u{1F1F7}"},{code:"fr",name:"French",nativeName:"Fran\xE7ais",rtl:!1,flag:"\u{1F1EB}\u{1F1F7}"},{code:"de",name:"German",nativeName:"Deutsch",rtl:!1,flag:"\u{1F1E9}\u{1F1EA}"},{code:"es",name:"Spanish",nativeName:"Espa\xF1ol",rtl:!1,flag:"\u{1F1EA}\u{1F1F8}"},{code:"pt",name:"Portuguese",nativeName:"Portugu\xEAs",rtl:!1,flag:"\u{1F1F5}\u{1F1F9}"},{code:"ru",name:"Russian",nativeName:"\u0420\u0443\u0441\u0441\u043A\u0438\u0439",rtl:!1,flag:"\u{1F1F7}\u{1F1FA}"},{code:"ar",name:"Arabic",nativeName:"\u0627\u0644\u0639\u0631\u0628\u064A\u0629",rtl:!0,flag:"\u{1F1F8}\u{1F1E6}"},{code:"hi",name:"Hindi",nativeName:"\u0939\u093F\u0928\u094D\u0926\u0940",rtl:!1,flag:"\u{1F1EE}\u{1F1F3}"},{code:"th",name:"Thai",nativeName:"\u0E44\u0E17\u0E22",rtl:!1,flag:"\u{1F1F9}\u{1F1ED}"},{code:"vi",name:"Vietnamese",nativeName:"Ti\u1EBFng Vi\u1EC7t",rtl:!1,flag:"\u{1F1FB}\u{1F1F3}"},{code:"id",name:"Indonesian",nativeName:"Bahasa Indonesia",rtl:!1,flag:"\u{1F1EE}\u{1F1E9}"},{code:"ms",name:"Malay",nativeName:"Bahasa Melayu",rtl:!1,flag:"\u{1F1F2}\u{1F1FE}"},{code:"tr",name:"Turkish",nativeName:"T\xFCrk\xE7e",rtl:!1,flag:"\u{1F1F9}\u{1F1F7}"},{code:"pl",name:"Polish",nativeName:"Polski",rtl:!1,flag:"\u{1F1F5}\u{1F1F1}"},{code:"nl",name:"Dutch",nativeName:"Nederlands",rtl:!1,flag:"\u{1F1F3}\u{1F1F1}"},{code:"sv",name:"Swedish",nativeName:"Svenska",rtl:!1,flag:"\u{1F1F8}\u{1F1EA}"},{code:"da",name:"Danish",nativeName:"Dansk",rtl:!1,flag:"\u{1F1E9}\u{1F1F0}"},{code:"fi",name:"Finnish",nativeName:"Suomi",rtl:!1,flag:"\u{1F1EB}\u{1F1EE}"},{code:"no",name:"Norwegian",nativeName:"Norsk",rtl:!1,flag:"\u{1F1F3}\u{1F1F4}"}],N={google:{id:"google",name:"Google Translate",displayName:"Google \u7FFB\u8B6F",requiresApiKey:!1,supportsBatch:!0,supportsGlossary:!1,maxTextLength:5e3,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!1,description:"Free tier available, good general purpose"},deepl:{id:"deepl",name:"DeepL",displayName:"DeepL",requiresApiKey:!0,supportsBatch:!0,supportsGlossary:!0,maxTextLength:1e5,languages:["zh-CN","zh-TW","en","ja","ko","fr","de","es","pt","ru","it","nl","pl","tr"],isPremium:!0,description:"High quality, supports glossary, best for European languages"},openai:{id:"openai",name:"OpenAI GPT",displayName:"OpenAI GPT",requiresApiKey:!0,supportsBatch:!0,supportsGlossary:!0,maxTextLength:128e3,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!0,description:"Best quality with custom prompts, supports all languages"},anthropic:{id:"anthropic",name:"Anthropic Claude",displayName:"Claude",requiresApiKey:!0,supportsBatch:!0,supportsGlossary:!0,maxTextLength:2e5,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!0,description:"Excellent for nuanced translation, long context"},gemini:{id:"gemini",name:"Google Gemini",displayName:"Gemini",requiresApiKey:!0,supportsBatch:!0,supportsGlossary:!0,maxTextLength:1e6,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!0,description:"Large context window, cost-effective"},bing:{id:"bing",name:"Microsoft Translator",displayName:"Bing \u7FFB\u8B6F",requiresApiKey:!1,supportsBatch:!0,supportsGlossary:!1,maxTextLength:5e3,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!1,description:"Free tier available, good for Asian languages"},youdao:{id:"youdao",name:"Youdao",displayName:"\u6709\u9053\u7FFB\u8B6F",requiresApiKey:!0,supportsBatch:!1,supportsGlossary:!1,maxTextLength:5e3,languages:["zh-CN","zh-TW","en","ja","ko","fr","de","es","ru"],isPremium:!1,description:"Good for Chinese-English"},caiyun:{id:"caiyun",name:"Caiyun Translator",displayName:"\u5F69\u96F2\u5C0F\u8B6F",requiresApiKey:!0,supportsBatch:!0,supportsGlossary:!1,maxTextLength:5e3,languages:["zh-CN","zh-TW","en","ja","ko"],isPremium:!1,description:"Specialized in Chinese-English-Japanese-Korean"},volcengine:{id:"volcengine",name:"VolcEngine",displayName:"\u706B\u5C71\u5F15\u64CE",requiresApiKey:!0,supportsBatch:!0,supportsGlossary:!0,maxTextLength:1e4,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!0,description:"ByteDance translation, good for Asian languages"},custom:{id:"custom",name:"Custom API",displayName:"\u81EA\u5B9A\u7FA9 API",requiresApiKey:!0,supportsBatch:!1,supportsGlossary:!1,maxTextLength:5e4,languages:l.map(e=>e.code).filter(e=>e!=="auto"),isPremium:!0,description:"Bring your own OpenAI-compatible endpoint"},txhy:{id:"txhy",name:"Tencent Hy Translate",displayName:"\u9A30\u8A0A Hy \u7FFB\u8B6F",requiresApiKey:!1,supportsBatch:!0,supportsGlossary:!1,maxTextLength:1e4,languages:["zh-CN","zh-TW","en","ja","ko","fr","de","es","pt","ru","ar","it","th","tr","vi","ms","id","fil","hi","pl","cs","nl","km","my","fa","gu","ur","te","mr","he","bn","ta","uk","bo","kk","mn","ug","yue"],isPremium:!1,description:"\u9A30\u8A0A\u6DF7\u5143\u7FFB\u8B6F\u514D\u8CBB\u670D\u52D9\uFF0C\u533F\u540D\u767B\u5165\u7121\u9700 API Key"}};async function h(e,t=3e4){return new Promise((n,i)=>{let r=setTimeout(()=>i(new Error("Message timeout")),t);chrome.runtime.sendMessage(e,o=>{clearTimeout(r),chrome.runtime.lastError?i(new Error(chrome.runtime.lastError.message)):n(o)})})}function E(e,t){if(document.getElementById(e))return;let n=document.createElement("style");n.id=e,n.textContent=t,document.head.appendChild(n)}async function x(e,t=!0){try{let r=(await new Promise(o=>chrome.storage.local.get(["preferences"],u=>o(u??{})))).preferences?.[e];return typeof r=="boolean"?r:t}catch{return t}}function v(e,t){chrome.storage.onChanged.addListener((n,i)=>{if(i!=="local"||!n.preferences)return;let r=n.preferences.oldValue??{},o=n.preferences.newValue??{},u=r[e],c=o[e];u!==c&&t(c!==!1)})}var d={brand:"#4f46e5",success:"#10b981",danger:"#ef4444",dangerOnDark:"#fecaca",dangerBgOnDark:"rgba(127, 29, 29, 0.9)",muted:"#9ca3af",panel:"#16202e",hintBar:"#142235",overlayMenu:"rgba(24, 24, 24, 0.96)",inputPanel:"#1f2937",inputText:"#f9fafb",select:"#298cff",box:"#5ecfff",panelBorder:"#698098",panelButton:"#263a50",panelLink:"#bae2ff",markText:"#141821",markOutline:"#2177b6",markMissingBg:"#e2f2ff",noticeButton:"#2b2b2b",noticeBorder:"#6b6b6b"};var s=null,p=null,g=!1,S="it-input-styles",P=`
.it-input-preview {
  position: absolute;
  z-index: 2147483000;
  background: ${d.inputPanel};
  color: ${d.inputText};
  border-radius: 8px;
  padding: 10px 14px;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 13px;
  line-height: 1.5;
  max-width: 400px;
  box-shadow: 0 8px 24px rgba(0,0,0,0.35);
  animation: it-input-fade 0.15s ease-out;
}
.it-input-preview .it-input-label {
  font-size: 10px;
  opacity: 0.5;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin-bottom: 4px;
}
.it-input-preview .it-input-actions {
  margin-top: 8px;
  display: flex;
  gap: 8px;
}
.it-input-preview button {
  padding: 4px 10px;
  border-radius: 5px;
  border: 1px solid rgba(255,255,255,0.2);
  background: rgba(255,255,255,0.1);
  color: white;
  cursor: pointer;
  font-size: 11px;
}
.it-input-preview button.it-primary {
  background: ${d.success};
  border-color: ${d.success};
}
.it-input-preview button:hover { opacity: 0.85; }
@keyframes it-input-fade {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
.it-input-icon {
  position: absolute;
  z-index: 2147482999;
  width: 18px;
  height: 18px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
  background: ${d.brand};
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: white;
  pointer-events: auto;
}
.it-input-icon.it-visible { opacity: 0.9; }
.it-input-icon:hover { opacity: 1; }
`;function L(e){let t=e.tagName;if(t==="TEXTAREA")return!0;if(t==="INPUT"){let n=e.type;return["text","search","url","email"].includes(n)}return!!(e.getAttribute("contenteditable")==="true"||e.isContentEditable)}function A(e){return e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement?e.value.trim():e.textContent?.trim()??""}async function C(e){if(!g)return;let t=A(e);if(!(!t||t.length<2)&&s)try{let n=await h({type:"TRANSLATE_TEXT",payload:{text:t,targetLang:s.targetLang,engine:s.engine}});if(n.ok&&n.data){let i=n.data.translations[0]?.translated??"";T(e,t,i)}else T(e,t,`\u932F\u8AA4\uFF1A${n.error?.message??"\u7FFB\u8B6F\u5931\u6557"}`)}catch(n){T(e,t,`\u932F\u8AA4\uFF1A${n.message}`)}}function T(e,t,n){if(m(),!s)return;s.lastResult.set(e,{original:t,translated:n??""});let i=e.getBoundingClientRect(),r=document.createElement("div");r.className="it-input-preview",r.id="it-input-preview";let o=document.createElement("div");o.className="it-input-label",o.textContent="\u8B6F\u6587\uFF08Enter \u61C9\u7528 / Esc \u95DC\u9589\uFF09";let u=document.createElement("div");u.className="it-input-translation",u.textContent=n??"\u22EF";let c=document.createElement("div");c.className="it-input-actions";let f=document.createElement("button");f.className="it-apply-btn it-primary",f.textContent="\u61C9\u7528",f.addEventListener("click",()=>{n&&R(e,n)});let b=document.createElement("button");b.className="it-copy-btn",b.textContent="\u8907\u88FD",b.addEventListener("click",async()=>{n&&await navigator.clipboard.writeText(n).catch(()=>{})}),c.append(f,b),r.append(o,u,c),r.style.left=`${i.left}px`,r.style.top=`${i.bottom+window.scrollY+6}px`,document.body.appendChild(r)}function R(e,t){if(e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement){let n=e.value;e.value=t,e.dispatchEvent(new Event("input",{bubbles:!0})),e.dataset.itOriginal=n}else if(e.isContentEditable){let n=e.textContent??"";e.textContent=t,e.dispatchEvent(new Event("input",{bubbles:!0})),e.dataset.itOriginal=n}m()}function m(){document.getElementById("it-input-preview")?.remove()}document.addEventListener("focusin",e=>{if(!g)return;let t=e.target;L(t)&&(p=t,I(t))});document.addEventListener("focusout",()=>{setTimeout(()=>{document.getElementById("it-input-preview")||(p=null,w())},200)});document.addEventListener("keydown",e=>{if(g&&(e.ctrlKey||e.metaKey)&&e.key==="Enter"){let t=e.target;L(t)&&!e.shiftKey&&(e.preventDefault(),C(t))}e.key==="Escape"&&m()});var a=null;function I(e){if(!g||!s)return;E(S,P),a||(a=document.createElement("div"),a.className="it-input-icon",a.textContent="\u8B6F",a.title="\u7FFB\u8B6F\u8F38\u5165\u5167\u5BB9 (Ctrl+Enter)",a.addEventListener("mousedown",n=>{n.preventDefault(),n.stopPropagation(),p&&C(p)}),document.body.appendChild(a));let t=e.getBoundingClientRect();a.style.left=`${t.right-24}px`,a.style.top=`${t.top+window.scrollY+4}px`,a.classList.add("it-visible")}function w(){a?.classList.remove("it-visible")}document.addEventListener("mousedown",e=>{let t=document.getElementById("it-input-preview");t&&!t.contains(e.target)&&m()},!0);async function y(){if(g=await x("enableInputTranslation"),!!g)try{let e=await h({type:"GET_PREFERENCES"});e.ok&&e.data&&(s={targetLang:e.data.targetLanguage??"zh-CN",engine:e.data.defaultEngine??"google",lastResult:new Map})}catch{s={targetLang:"zh-CN",engine:"google",lastResult:new Map}}}v("enableInputTranslation",e=>{if(g=e,!e){m(),w(),p=null;return}s||y()});document.readyState==="loading"?document.addEventListener("DOMContentLoaded",y):y();})();
