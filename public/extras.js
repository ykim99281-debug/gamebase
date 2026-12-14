/* 홈 화면 작은 기능 모음 (index.html에서 불러와요) */
(function(){
const J=(k,d)=>{try{return JSON.parse(localStorage.getItem(k))||d}catch(e){return d}};
const kst=()=>new Date(Date.now()+9*36e5), today=()=>kst().toISOString().slice(0,10);

// 👋 인사말 + 놀이 시간
function greet(){const h=kst().getUTCHours();const m=h>=5&&h<11?'☀️ 좋은 아침이에요!':h<17&&h>=11?'😄 즐거운 오후예요!':h>=17&&h<22?'🌆 좋은 저녁이에요!':'🌙 늦었어요, 곧 잘 시간이에요!';
  const pm=J('pm',{});const t=pm.d===today()?pm.m:0;$('greet').innerHTML=m+(t?` <span class="muted">· 오늘 ${t}분 놀았어요</span>`:'')}
// ⏱ 놀이 시간 기록 (게임을 열었다가 돌아오면 계산해요)
const _seen=window.seen;
window.seen=function(s){_seen(s);try{localStorage.playing=JSON.stringify({s,t:Date.now()});const tr=J('tried',[]);if(!tr.includes(s)){tr.push(s);localStorage.tried=JSON.stringify(tr.slice(-300))}}catch(e){}};
function back(){const p=J('playing',null);if(!p)return;localStorage.removeItem('playing');const min=Math.min(60,Math.round((Date.now()-p.t)/6e4));if(min<1)return;
  const pm=J('pm',{});if(pm.d!==today()){pm.d=today();pm.m=0}pm.m+=min;pm.all=(pm.all||0)+min;localStorage.pm=JSON.stringify(pm);greet();
  if(pm.m>=60&&localStorage.restDay!==today()){localStorage.restDay=today();setTimeout(()=>toast('⏰ 오늘 1시간 넘게 놀았어요. 눈도 쉬어 줘요 👀'),600)}
  if(min>=2)ratePrompt(p.s)}
function ratePrompt(s){const rated=J('rated',[]);if(rated.includes(s)||!TOK)return;const wait=setInterval(()=>{const g=ALL.find(x=>x.slug===s);if(!g)return;clearInterval(wait);if(g.uid&&g.uid===ME)return;
  $('greet').innerHTML=`🎮 방금 한 「${esc(g.name)}」 어땠어요? `+[1,2,3,4,5].map(n=>`<a href="#" style="font-size:22px;text-decoration:none" onclick="RSLUG='${esc(s)}';rate(${n});markRated('${esc(s)}');return false">☆</a>`).join(' ')+' <a href="#" onclick="markRated(\''+esc(s)+'\');return false" class="muted">괜찮아요</a>'},300)}
window.markRated=function(s){const r=J('rated',[]);r.push(s);localStorage.rated=JSON.stringify(r.slice(-200));greet()};

// 🔎 최근 검색어
let qt;window.saveQ=function(q){clearTimeout(qt);if(q.length<2)return;qt=setTimeout(()=>{const l=J('qhist',[]).filter(x=>x!==q);l.unshift(q);localStorage.qhist=JSON.stringify(l.slice(0,6));drawQh()},1500)};
function drawQh(){const l=J('qhist',[]);$('qh').innerHTML=l.length?'<span class="muted" style="font-size:12px">최근 검색:</span>'+l.map(x=>`<button onclick="$('q').value=this.textContent;PAGE=1;draw()">${esc(x)}</button>`).join('')+'<button onclick="localStorage.removeItem(\'qhist\');drawQh()">✖ 지우기</button>':''}
window.drawQh=drawQh;

// 🎨 꾸미기 · 보기 설정
const ACC=['','green','orange','pink','teal'],ACN=['기본 파랑','초록','주황','분홍','청록'];
window.cycleAccent=function(){const k=(ACC.indexOf(localStorage.accent||'')+1)%ACC.length;if(ACC[k])localStorage.accent=ACC[k];else localStorage.removeItem('accent');document.documentElement.setAttribute('data-ac',ACC[k]);toast('🎨 '+ACN[k])};
window.toggleCompact=function(){const c=document.documentElement.classList.toggle('compact');c?localStorage.compact=1:localStorage.removeItem('compact');toast(c?'🧱 촘촘히 보기':'카드를 크게 봐요')};
window.toggleMotion=function(){const c=document.documentElement.classList.toggle('calm');c?localStorage.motion=1:localStorage.removeItem('motion');toast(c?'🐢 움직임을 줄였어요':'움직임을 원래대로 했어요')};
window.cyclePer=function(){const o=[12,24,48],k=(o.indexOf(PER)+1)%o.length;PER=o[k];localStorage.per=PER;PAGE=1;draw();toast('🔢 한 번에 '+PER+'개씩')};

// 📊 내 놀이 기록
window.myStats=function(){const pm=J('pm',{}),tr=J('tried',[]).filter(s=>ALL.some(g=>g.slug===s)),st=J('qstreak',{});
  const rows=[['🎮','해본 게임',tr.length+' / '+ALL.length+'개'],['⏱','오늘 논 시간',(pm.d===today()?pm.m:0)+'분'],['🕰','지금까지 논 시간',(pm.all||0)+'분'],['📅','퀘스트 연속',qs()+'일 (최고 '+(st.best||0)+'일)'],['⭐','보관함',FAVS.length+'개'],['❤️','좋아요 한 게임',LIKED.length+'개'],['👥','팔로우',J('fol',[]).length+'명']];
  $('myBody').innerHTML=rows.map(r=>`<div style="display:flex;gap:10px;padding:9px 0;border-bottom:1px solid #2a2f50"><span style="font-size:22px">${r[0]}</span><b style="flex:1">${r[1]}</b><span>${r[2]}</span></div>`).join('')+'<p class="muted" style="margin-top:8px">이 기록은 내 폰에만 저장돼요 🔒</p>';show('myBox')};

// ⬆ 맨 위로
addEventListener('scroll',()=>{$('totop').style.display=scrollY>600?'block':'none'},{passive:true});

// 🔗 주소로 검색/카테고리 공유 (?q=퍼즐 &cat=액션)
const u=new URLSearchParams(location.search);if(u.get('q'))$('q').value=u.get('q').slice(0,30);if(u.get('cat'))CAT=u.get('cat').slice(0,20);
greet();drawQh();window.addEventListener('pageshow',back);back();
})();
