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
