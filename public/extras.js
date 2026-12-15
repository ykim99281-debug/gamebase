/* 홈 화면 작은 기능 모음 (index.html에서 불러와요) */
(function(){
const J=(k,d)=>{try{return JSON.parse(localStorage.getItem(k))||d}catch(e){return d}};
const kst=()=>new Date(Date.now()+9*36e5), today=()=>kst().toISOString().slice(0,10);

// 👋 인사말 + 놀이 시간
function greet(){const h=kst().getUTCHours();const m=h>=5&&h<11?'☀️ 좋은 아침이에요!':h<17&&h>=11?'😄 즐거운 오후예요!':h>=17&&h<22?'🌆 좋은 저녁이에요!':'🌙 늦었어요, 곧 잘 시간이에요!';
  const pm=J('pm',{});const t=pm.d===today()?pm.m:0;$('greet').innerHTML=m+(t?` <span class="muted">· 오늘 ${t}분 놀았어요</span>`:'')+` <a href="#" onclick="setLim();return false" class="muted" style="text-decoration:none">⏳${LIM()?LIM()+'분':'끔'}</a>`+(COINS!=null?` · <a href="#" onclick="shopOpen();return false" style="text-decoration:none">🪙 ${COINS}</a>`:'')}
let COINS=null;
const LIM=()=>localStorage.lim==null?60:+localStorage.lim||0;
window.setLim=function(){const v=prompt('하루 놀이 시간 목표 (분)\n넘으면 쉬라고 알려줘요. 0이면 꺼요.',LIM());if(v===null)return;const n=Math.max(0,Math.min(600,parseInt(v)||0));localStorage.lim=n;localStorage.removeItem('restDay');greet();toast(n?'⏳ 하루 '+n+'분으로 정했어요':'⏳ 알림을 껐어요')};
// ⏱ 놀이 시간 기록 (게임을 열었다가 돌아오면 계산해요)
const _seen=window.seen;
window.seen=function(s){_seen(s);try{localStorage.playing=JSON.stringify({s,t:Date.now()});const tr=J('tried',[]);if(!tr.includes(s)){tr.push(s);localStorage.tried=JSON.stringify(tr.slice(-300));const n=tr.length,left=ALL.length?`(전체 ${ALL.length}개 중)`:'';if(n===1||n%5===0)setTimeout(()=>toast('🎉 새 게임 '+n+'개째 도전! '+left),500)}}catch(e){}};
function back(){const p=J('playing',null);if(!p)return;localStorage.removeItem('playing');const min=Math.min(60,Math.round((Date.now()-p.t)/6e4));if(min<1)return;
  const pm=J('pm',{});if(pm.d!==today()){pm.d=today();pm.m=0}pm.m+=min;pm.all=(pm.all||0)+min;localStorage.pm=JSON.stringify(pm);greet();
  if(LIM()&&pm.m>=LIM()&&localStorage.restDay!==today()){localStorage.restDay=today();setTimeout(()=>toast('⏰ 오늘 목표 '+LIM()+'분을 넘었어요. 눈도 쉬어 줘요 👀'),600)}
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

// 🪙 코인 상점
let SH=null,SHT='tt',TOP=null;
async function shopLoad(){const r=await fetch('/api/studio/coins',{headers:AH()});if(!r.ok)return null;SH=await r.json();COINS=SH.coins;if(!$('greet').querySelector('a[onclick^="rate"]'))greet();return SH}
if(TOK)shopLoad();
window.shopOpen=async function(){if(!TOK)return needLogin('코인 상점');show('shopBox');await shopLoad();shopDraw()};
function shopDraw(){if(!SH)return;const own=SH.owned,eq=SH.equip||{};
  const items=SH.items.filter(i=>i.kind===SHT).map(i=>{const has=own.includes(i.id);let btn;
    if(has&&(i.kind==='tt'||i.kind==='nc'||i.kind==='bg'))btn=eq[i.kind]===i.id?`<button class="btn sm rep" onclick="shopEq('','${i.kind}')">쓰는 중 ✔</button>`:`<button class="btn sm" onclick="shopEq('${esc(i.id)}','${i.kind}')">쓰기</button>`;
    else if(has)btn=`<button class="btn sm" onclick="shopAv('${esc(i.e)}')">그림으로 쓰기</button>`;
    else btn=`<button class="btn sm" ${SH.coins<i.price?'style="opacity:.5"':''} onclick="shopBuy('${esc(i.id)}')">🪙 ${i.price} 사기</button>`;
    return `<div style="display:flex;gap:10px;align-items:center;padding:9px 0;border-bottom:1px solid #2a2f50"><span style="font-size:${i.kind==='av'?30:20}px;min-width:34px;text-align:center">${i.kind==='tt'?'🏷':i.e}</span><b style="flex:1">${i.kind==='tt'?esc(i.e+' '+i.name):i.kind==='nc'?esc(i.name+' 이름색'):i.kind==='bg'?esc(i.name+' 프로필 배경'):esc(i.name)}</b>${btn}</div>`}).join('');
  $('shopBody').innerHTML=`<div style="font-size:22px;margin:6px 0">🪙 <b>${SH.coins}</b> 코인 ${SH.mult===2?'<span class="tag">🎉 코인 2배 이벤트!</span>':''}</div>
  <div class="muted" style="margin-bottom:8px">코인은 가짜 돈이에요(진짜 돈이랑 상관없어요). 출석·별점·댓글·게임 공개·퀘스트로 모아요.</div>
  ${SH.spun?'':'<button class="btn" style="width:100%;margin-bottom:8px" onclick="shopSpin()">🎰 오늘의 행운 뽑기 (하루 한 번!)</button>'}
  ${(()=>{const q=quest();return q.s.length>=3&&!SH.qdone?'<button class="btn" style="width:100%;margin-bottom:8px" onclick="shopQuest()">🎉 오늘의 퀘스트 보상 🪙 +5 받기</button>':''})()}
  <div class="muted" style="margin:2px 0">오늘 활동 코인 <b>${SH.today||0}</b>/30 (별점·댓글) · 출석 ${SH.checked?'✅':'⬜'}</div>
  <div style="margin:4px 0">📅 출석 ${[1,2,3,4,5,6,7].map(d=>d<=(SH.streak%7||(SH.streak?7:0))?'🟡':'⚪').join(' ')} <span class="muted">${SH.streak}일 연속</span></div>
  ${SH.sale?`<div class="tag" style="margin-bottom:6px">🔥 세일 중! 모든 상품 ${SH.sale}% 싸요</div>`:''}
  ${SH.claim?`<button class="btn" style="width:100%;margin-bottom:8px" onclick="shopBadges()">🏅 새 배지 보상 🪙 받기 (${SH.claim}개 × 15)</button>`:''}
  <div class="row" style="margin-bottom:6px"><button class="btn sm${SHT==='tt'?'':' rep'}" onclick="SHT2('tt')">🏷 칭호</button><button class="btn sm${SHT==='nc'?'':' rep'}" onclick="SHT2('nc')">🎨 이름색</button><button class="btn sm${SHT==='bg'?'':' rep'}" onclick="SHT2('bg')">🖼 배경</button><button class="btn sm${SHT==='av'?'':' rep'}" onclick="SHT2('av')">😀 그림</button><button class="btn sm${SHT==='top'?'':' rep'}" onclick="SHT2('top')">🏆 순위</button></div>
  ${SHT==='top'?(TOP?TOP.map((t,k)=>`<div style="display:flex;gap:8px;padding:7px 0;border-bottom:1px solid #2a2f50"><b>${['🥇','🥈','🥉'][k]||(k+1)+'.'}</b><span style="flex:1;${t.nc?'color:'+t.nc:''}">${esc(t.av||'')} ${esc(t.name)} ${t.tt?'<span class=\"tag\">'+esc(t.tt)+'</span>':''}</span><b>🪙 ${t.coins}</b></div>`).join('')||'<p class="muted">아직 아무도 없어요</p>':'<p class="muted">불러오는 중…</p>'):(items||'<p class="muted">상품이 없어요</p>')}
  ${(()=>{const my=ALL.filter(g=>ME&&g.uid===ME);return my.length?`<h4 style="margin:12px 0 4px">📣 내 게임 홍보 <span class="muted">(🪙 40 · 24시간 · 한 번에 1개)</span></h4>${my.map(g=>`<div style="display:flex;gap:8px;align-items:center;padding:5px 0"><b style="flex:1">${esc(g.name)}</b>${g.promo?'<span class="tag">📣 홍보 중</span>':`<button class="btn sm" onclick="shopPromo('${esc(g.slug)}')">홍보하기</button>`}</div>`).join('')}`:''})()}
  <h4 style="margin:12px 0 4px">👫 친구 초대</h4><div class="muted">친구가 이 링크로 가입하면 둘 다 🪙 20개! (친구 5명까지 · ${SH.refN}/5)</div><div style="display:flex;gap:6px;margin-top:4px"><input readonly value="${location.origin}/make.html?ref=${SH.ref}" style="flex:1;font-size:12px" onclick="this.select()"><button class="btn sm" onclick="navigator.clipboard.writeText(location.origin+'/make.html?ref=${SH.ref}').then(()=>toast('📋 복사했어요'))">복사</button></div>
  <h4 style="margin:12px 0 4px">📒 코인 기록</h4>${SH.log.length?SH.log.map(l=>`<div class="muted" style="display:flex;justify-content:space-between"><span>${esc(l.why)}</span><b style="color:${l.n>0?'#81c784':'#ef9a9a'}">${l.n>0?'+':''}${l.n}</b></div>`).join(''):'<span class="muted">아직 없어요</span>'}`}
window.SHT2=async k=>{SHT=k;shopDraw();if(k==='top'){TOP=await (await fetch('/api/studio/coins/top')).json();shopDraw()}};
window.shopBadges=async()=>{const j=await shopCall('/coins/badges');if(j)toast('🏅 🪙 +'+j.got)};
const shopCall=async(p,b)=>{const r=await fetch('/api/studio'+p,{method:'POST',headers:AH(),body:JSON.stringify(b||{})});const j=await r.json().catch(()=>({}));if(!r.ok){toast(j.error||'안 됐어요');return null}await shopLoad();shopDraw();return j};
window.shopBuy=async id=>{const j=await shopCall('/shop/buy',{id});if(j)toast('🎉 샀어요!')};
window.shopEq=async(id,kind)=>{const j=await shopCall('/shop/equip',{id,kind});if(j)toast(id?'✅ 적용했어요':'뗐어요')};
window.shopAv=async e=>{const j=await shopCall('/avatar',{e});if(j)toast('프로필 그림을 바꿨어요 '+e)};
window.shopPromo=async s=>{if(!confirm('코인 40개로 이 게임을 24시간 동안 맨 위에 올릴까요?'))return;const j=await shopCall('/shop/promote',{slug:s});if(j){toast('📣 홍보 시작! 24시간 동안 맨 위에 보여요');const g=ALL.find(x=>x.slug===s);if(g){g.promo=true;draw()}}};
window.shopSpin=async()=>{const j=await shopCall('/coins/spin');if(j)toast(j.got?'🎰 대박! 🪙 +'+j.got:'오늘은 이미 뽑았어요')};
window.shopQuest=async()=>{const j=await shopCall('/coins/quest');if(j)toast('🪙 +'+j.got)};

// ⬆ 맨 위로
addEventListener('scroll',()=>{$('totop').style.display=scrollY>600?'block':'none'},{passive:true});

// 🔗 주소로 검색/카테고리 공유 (?q=퍼즐 &cat=액션)
const u=new URLSearchParams(location.search);if(u.get('q'))$('q').value=u.get('q').slice(0,30);if(u.get('cat'))CAT=u.get('cat').slice(0,20);
greet();drawQh();window.addEventListener('pageshow',back);back();
})();
