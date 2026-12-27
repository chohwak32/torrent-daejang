# 토렌트 대장 v9 배포 및 빌드 토큰 해결 가이드

## 1. 핵심 조치
- `torrent-daejang.bluse324.workers.dev`의 `Hello world` 및 Build token 오류는 Cloudflare Worker Builds의 빌드 토큰 갱신 후 재배포로 해결합니다.
- 압축 해제 후 기존 `wrangler.toml`의 D1 `database_id`를 유지한 채 GitHub `main` 브랜치에 업로드하세요.

## 2. 관리자(admin32) 및 시크릿
- 기본 비밀번호(미설정 시): `admin32!@#`
- Worker Secrets 등록: `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET` (예시 64자 hex: `4857d710037ddff448210f702f57ca4e5e66678ba09e440130be0753f9acd92b`)
