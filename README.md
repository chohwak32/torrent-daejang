# 토렌트 대장 (포털 UI + D1/R2 데이터베이스 + GitHub Actions 자동 배포)

## 포함 파일
- `.github/workflows/deploy.yml` : GitHub `main` 푸시 시 D1 스키마 적용 및 `wrangler deploy`
- `wrangler.toml` : Worker, `[assets]`, D1(`DB`), R2(`BUCKET`) 바인딩 설정
- `schema.sql` : D1 `items` 테이블 및 인덱스 정의
- `src/worker.js` : `/api/health`, `/api/items`, `/api/upload`, `/api/download/:id`, `/api/image/:id`, `/api/items/:id`
- `public/index.html` : 포털형 UI + 클라우드(D1+R2) / 로컬(IndexedDB) 자동 전환

## 설정 순서
1. Cloudflare에서 D1 생성 후 `database_id`를 `wrangler.toml`에 입력
2. R2 버킷 `torrent-daejang-files` 생성
3. GitHub Secrets에 `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` 등록 (Variables에 `D1_DATABASE_NAME` 선택 등록)
4. `main` 브랜치에 푸시
