# GameBase — 게임용 미니 Firebase
실행: `npm install && npm start` → http://localhost:3000 (콘솔), /demo.html (데모 게임). Admin Key는 시작 시 출력됩니다.
기능: 이메일 인증(scrypt+서명 토큰) · 실시간 문서 DB(WebSocket 구독) · 보안 규칙(public/auth/owner/none) · 리더보드 · 멀티플레이 방 · 관리 콘솔 · JS SDK(public/gamebase.js)
테스트: `npm test`
SDK 예시:
  const gb = new GameBase(); await gb.signup(email, pw, name);
  gb.collection('notes').subscribe(docs => ...); gb.joinRoom('lobby', {score:0}); gb.setState({score:1});
  gb.submitScore('race', 12.3, 'asc'); gb.topScores('race');

## 배포
환경변수: `ADMIN_KEY`(필수, 콘솔 관리자 키) · `PORT`(기본 3000) · `DATA_FILE` · `UPLOAD_DIR` · `TRUST_PROXY=1`(프록시/로드밸런서 뒤에서 IP 제한 정확히) · 헬스체크 `/healthz`
- **Docker:** `echo ADMIN_KEY=$(openssl rand -hex 16) > .env && docker compose up -d --build`
- **Render:** New → Blueprint → 이 저장소 선택 (`render.yaml` = 무료 체험, 재시작 시 데이터 초기화 / 영구 저장은 `render-paid.yaml`을 `render.yaml`로 교체)
- **Fly.io:** `fly.toml` 상단 주석의 명령 순서대로
- 데이터(`/data`)는 반드시 영구 볼륨에 두세요. 인스턴스는 **1개만** 실행해야 합니다(JSON 파일 저장 + 메모리 내 실시간 상태). HTTPS는 플랫폼이 제공합니다.

## 데이터 영구 저장 (Postgres)
기본은 JSON 파일이라 무료 서버가 재시작되면 데이터가 사라져요. `DATABASE_URL` 환경변수에 Postgres 주소를 넣으면 계정·데이터·랭킹이 DB에 저장돼서 **재시작·재배포에도 남아요**(서버가 켜질 때 자동으로 테이블을 만듭니다).
- 무료 Postgres: Neon(neon.tech), Supabase 등에서 프로젝트를 만들고 연결 주소(`postgres://...`)를 복사
- Render → gamebase 서비스 → Environment → `DATABASE_URL` 추가 → 저장하면 자동 재배포
- 주의: 업로드한 파일(`/api/files`)은 아직 디스크 저장이라 재시작 시 사라져요.

## 데모 페이지
- `/demo.html` 클릭 레이스(실시간 방 + 랭킹) · `/quiz.html` 퀴즈 만들기(만들고 올리면 모두 실시간으로 보고 플레이)

## 내 게임 올리기 (호스팅)
관리자 페이지(`/admin.html`) 맨 위 **🕹 내 게임 올리기**에서 게임 파일(.html·이미지·소리 등, 합쳐서 12MB 이하)을 고르면 `https://서버주소/g/<게임주소>/` 링크가 만들어져요.
- 게임 안에서는 `gb`가 자동으로 생겨요: `gb.signup/login`, `gb.collection('x').add/subscribe`, `gb.submitScore/topScores`, `gb.joinRoom/setState`
- 게임은 격리(sandbox)돼서 콘솔의 관리자 키를 읽을 수 없어요. localStorage는 새로고침하면 사라지는 임시 저장소로 대체돼요(점수 저장은 `gb.submitScore`나 DB를 쓰세요).
- 예시: `examples/tap-game.html` (로그인·랭킹·실시간 접속자)

## 게임 만들기 편집기
`/editor.html` 에서 파일 없이 코드를 쓰고 ▶ 실행해 본 뒤 💾 올리기 한 번으로 게임이 링크가 돼요. 예제 4개(빈 게임·탭·피하기·숫자 맞히기)와 코드 조각 버튼이 있어요.

## 채팅
- 모든 사람은 가입하면 **관리자와 자동으로 친구**예요. `/chat.html` 의 👑 관리자 채팅으로 "이런 게임 만들어 주세요" 하고 말할 수 있어요.
- 사람끼리는 **친구 코드**(6자리)를 입력 → 상대가 수락하면 친구가 돼요. 이름 검색은 없어요 (모르는 사람이 말을 걸 수 없게). 차단도 돼요.
- 관리자 페이지의 💬 채팅 카드에서 답장하고, 📢 **모두에게 공지·광고**를 보낼 수 있어요.

## 관리자 패널
`/admin.html` — 첫 화면은 **관리 메뉴**(칸 12개): 📊 현황, 🕹 게임 관리, 👥 사용자 관리, 💬 채팅·공지, ⚙ 사이트 설정, 🏆 랭킹 관리, 📈 통계, 🔎 검색, 🛡 보안(금지어·IP 차단·모두 로그아웃), 💌 자동 메시지(환영 메시지·빠른 답장), 🧹 정리 도구, 🗄 데이터·백업. 칸마다 그 기능만 들어 있어요. 위의 **← 사이트로 돌아가기** 버튼으로 첫 화면으로 가요.
- 🔥 인기 게임(플레이 수), ⭐ 추천 게임(첫 화면 맨 위), 🚫 사용자 정지/해제, 🔑 임시 비밀번호, 📢 공지 목록·삭제, ⚙ 설정(가입 받기·게임 올리기 켜고 끄기, 첫 화면 배너), 🖥 서버 상태.
- 🔧 점검 모드(관리자 말고는 접속 막기), 📈 서버 한도(게임 수·크기·채팅·업로드·요청 횟수를 패널에서 조절), 🚩 신고 탭, 📜 활동 로그, 💾 백업 다운로드.
- 📎 채팅 파일 보내기: 사진은 채팅 안에서 바로 보이고, 게임 파일(.html·.zip)·글자·소리 파일은 받기 버튼으로 내려받아요. 대화 상대만 받을 수 있고 14일 뒤에 자동으로 지워져요. 크기 제한은 패널 ⚙ 설정에서 바꿔요.
