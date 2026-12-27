# 토렌트 대장 통합 설정 및 배포 가이드 (전체 요약)

## 1. GitHub Actions Secrets & Cloudflare 바인딩
- GitHub 저장소 **Settings -> Secrets and variables -> Actions**에 `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` 등록
- `wrangler.toml`의 `database_id`를 실제 D1 UUID로 교체하고 R2 버킷명(`torrent-daejang-files`) 일치 확인
- 기존 API 토큰 값이 목록에서 `cfut...cb9d`처럼 가려지면 **+ Create token**으로 새로 발급 후 교체
- `CLOUDFLARE_ACCOUNT_ID`는 대시보드 URL(`https://dash.cloudflare.com/<32자리_ID>/...`) 또는 `npx wrangler whoami`에서 확인

## 2. 관리자 페이지 (admin32) 및 시크릿
- 접속 경로: `/admin` (또는 `/admin.html`)
- 관리자 ID: `admin32`
- 기본 비밀번호(미설정 시): `admin32!@#`
- `ADMIN_SESSION_SECRET`: HMAC-SHA256 토큰 서명용 비밀 문자열 (예시 64자 hex: `fd67df6499a9e16696243bf7274ec9df39261d155475a2bf58f209e0df4198f5`)
- Cloudflare Worker Secrets 등록:
  ```bash
  npx wrangler secret put ADMIN_SESSION_SECRET
  npx wrangler secret put ADMIN_PASSWORD
  ```

## 3. 자동화 가능 범위
- 최초 API 토큰 발급과 GitHub Secrets 암호화 저장은 보안상 수동 1회 필요
- 이후 D1/R2 생성, 스키마 적용, Worker/Assets 배포, `main` 푸시 연동은 CLI 및 GitHub Actions로 자동화

## 4. 포함된 파일
- `.github/workflows/deploy.yml`
- `wrangler.toml`
- `schema.sql`
- `src/worker.js`
- `public/index.html`
- `public/admin.html`
- `SETUP_GUIDE.md`
