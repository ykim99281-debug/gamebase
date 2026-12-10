# GameBase — 게임용 미니 Firebase
실행: `npm install && npm start` → http://localhost:3000 (콘솔), /demo.html (데모 게임). Admin Key는 시작 시 출력됩니다.
기능: 이메일 인증(scrypt+서명 토큰) · 실시간 문서 DB(WebSocket 구독) · 보안 규칙(public/auth/owner/none) · 리더보드 · 멀티플레이 방 · 관리 콘솔 · JS SDK(public/gamebase.js)
테스트: `npm test`
SDK 예시:
  const gb = new GameBase(); await gb.signup(email, pw, name);
  gb.collection('notes').subscribe(docs => ...); gb.joinRoom('lobby', {score:0}); gb.setState({score:1});
  gb.submitScore('race', 12.3, 'asc'); gb.topScores('race');
