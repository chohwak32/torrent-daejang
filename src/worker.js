const DEFAULT_ADMIN_ID = 'admin32';
const DEFAULT_ADMIN_PW = 'admin32!@#';
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24; // 24h

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
      });

    const hasDB = Boolean(env.DB);
    const hasBucket = Boolean(env.BUCKET);
    const hasCloudBindings = hasDB && hasBucket;
    const adminId = String(env.ADMIN_ID || DEFAULT_ADMIN_ID);
    const adminPw = String(env.ADMIN_PASSWORD || DEFAULT_ADMIN_PW);
    const sessionSecret = String(env.ADMIN_SESSION_SECRET || 'torrent-daejang-secret-change-me');

    try {
      if (url.pathname === '/api/health' && request.method === 'GET') {
        return json({
          ok: true,
          version: 'v21',
          cloudBindings: hasCloudBindings,
          bindings: { db: hasDB, bucket: hasBucket },
          adminId,
        });
      }

      if (url.pathname === '/api/admin/login' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const id = String(body.id || '').trim();
        const password = String(body.password || '');
        if (id !== adminId || password !== adminPw) {
          return json({ error: '관리자 ID 또는 비밀번호가 올바르지 않습니다.' }, 401);
        }
        const token = await issueSessionToken(id, sessionSecret);
        return json({ ok: true, adminId: id, token, expiresInMs: TOKEN_TTL_MS });
      }

      if (url.pathname === '/api/admin/verify' && request.method === 'GET') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) return json({ ok: false, error: auth.error }, 401);
        return json({ ok: true, adminId: auth.adminId });
      }

      if (url.pathname === '/api/items' && request.method === 'GET') {
        if (!hasDB) {
          return json({
            mode: 'local-fallback',
            items: [],
            stats: { count: 0, total_bytes: 0, total_downloads: 0 },
          });
        }

        const category = url.searchParams.get('category') || '전체';
        const scope = url.searchParams.get('scope') || 'all';
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const sort = url.searchParams.get('sort') || 'latest';

        let sql =
          'SELECT id, title, file_name, category, tags_json, description, size_bytes, downloads, image_key, r2_key, created_at FROM items';
        const binds = [];
        if (category !== '전체') {
          sql += ' WHERE category = ?';
          binds.push(category);
        }

        if (sort === 'popular') sql += ' ORDER BY downloads DESC, id DESC';
        else if (sort === 'size') sql += ' ORDER BY size_bytes DESC, id DESC';
        else sql += ' ORDER BY id DESC';

        const stmt = binds.length ? env.DB.prepare(sql).bind(...binds) : env.DB.prepare(sql);
        const { results } = await stmt.all();

        const filtered = (results || []).filter((row) => {
          const scopeOk =
            scope === 'all' ||
            String(row.category || '').toLowerCase().includes(scope.toLowerCase());
          if (!scopeOk) return false;
          if (!q) return true;
          const hay = `${row.title} ${row.file_name} ${row.category} ${row.description || ''} ${row.tags_json || ''}`.toLowerCase();
          return hay.includes(q);
        });

        const statsRow = await env.DB.prepare(
          'SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS total_bytes, COALESCE(SUM(downloads), 0) AS total_downloads FROM items'
        ).first();

        return json({
          mode: hasBucket ? 'cloud' : 'db-only',
          items: filtered,
          stats: statsRow,
        });
      }

      if (url.pathname === '/api/upload' && request.method === 'POST') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) {
          return json({ error: `인증 실패: ${auth.error} (다시 로그인해 주세요.)` }, 401);
        }
        if (!hasDB || !hasBucket) {
          const missing = [!hasDB ? 'DB (D1)' : null, !hasBucket ? 'BUCKET (R2)' : null].filter(Boolean).join(', ');
          return json({ error: `바인딩 누락: ${missing} 설정을 확인해 주세요.` }, 503);
        }

        const form = await request.formData().catch(() => null);
        if (!form) {
          return json({ error: 'multipart/form-data 요청 파싱에 실패했습니다.' }, 400);
        }

        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function') {
          return json({ error: '업로드할 파일(file)이 필요합니다.' }, 400);
        }

        const id = Date.now();
        const title = String(form.get('title') || '').trim() || file.name;
        const category = String(form.get('category') || '기타').trim();
        const tags = String(form.get('tags') || '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const description = String(form.get('description') || '').trim();
        const createdAt = new Date().toISOString().slice(0, 10);

        const r2Key = `files/${id}-${sanitizeName(file.name)}`;
        try {
          await env.BUCKET.put(r2Key, await file.arrayBuffer(), {
            httpMetadata: { contentType: file.type || 'application/octet-stream' },
          });
        } catch (e) {
          return json({ error: `R2 파일 저장 실패: ${e.message || e}` }, 500);
        }

        let imageKey = '';
        const image = form.get('image');
        if (image && typeof image.arrayBuffer === 'function' && image.size > 0) {
          imageKey = `images/${id}-${sanitizeName(image.name)}`;
          try {
            await env.BUCKET.put(imageKey, await image.arrayBuffer(), {
              httpMetadata: { contentType: image.type || 'image/jpeg' },
            });
          } catch (e) {
            return json({ error: `R2 이미지 저장 실패: ${e.message || e}` }, 500);
          }
        }

        try {
          await env.DB.prepare(
            `INSERT INTO items (id, title, file_name, category, tags_json, description, size_bytes, downloads, image_key, r2_key, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
          )
            .bind(
              id,
              title,
              file.name,
              category,
              JSON.stringify(tags),
              description,
              file.size,
              imageKey,
              r2Key,
              createdAt
            )
            .run();
        } catch (e) {
          // D1 저장 실패 시 R2에 올린 객체 정리 시도
          await env.BUCKET.delete(r2Key).catch(() => {});
          if (imageKey) await env.BUCKET.delete(imageKey).catch(() => {});
          const msg = String(e.message || e);
          const hint = msg.includes('no such table') ? ' (D1에 schema.sql 테이블이 아직 생성되지 않았습니다.)' : '';
          return json({ error: `D1 저장 실패: ${msg}${hint}` }, 500);
        }

        return json({ ok: true, id }, 201);
      }

      const dlMatch = url.pathname.match(/^\/api\/download\/(\d+)$/);
      if (dlMatch && request.method === 'GET') {
        if (!hasCloudBindings) return json({ error: 'Cloud storage unavailable' }, 503);
        const id = Number(dlMatch[1]);
        const row = await env.DB.prepare('SELECT file_name, r2_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        let obj = row.r2_key ? await env.BUCKET.get(row.r2_key) : null;
        if ((!obj || !obj.body) && row.r2_key) {
          // Fallback candidates for mismatched keys across redeployments/uploads
          const candidates = [
            row.r2_key.replace(/^files\//, ''),
            `files/${id}-${sanitizeName(row.file_name)}`,
            `${id}-${sanitizeName(row.file_name)}`,
          ];
          for (const key of candidates) {
            if (!key) continue;
            const tryObj = await env.BUCKET.get(key);
            if (tryObj && tryObj.body) {
              obj = tryObj;
              await env.DB.prepare('UPDATE items SET r2_key = ? WHERE id = ?').bind(key, id).run().catch(() => {});
              break;
            }
          }
        }
        if (!obj || !obj.body) {
          return json({
            error: 'R2에 원본 파일이 없습니다. 관리자 페이지(/admin)에서 해당 자료를 삭제 후 다시 업로드해 주세요.',
            code: 'FILE_MISSING_IN_R2',
            id,
            r2_key: row.r2_key || '',
          }, 404);
        }

        await env.DB.prepare('UPDATE items SET downloads = downloads + 1 WHERE id = ?').bind(id).run();

        const safeFileName = String(row.file_name || 'download').replace(/[\r\n"]/g, '_');
        const asciiFallback = safeFileName.replace(/[^\x20-\x7E]/g, '_') || 'download';
        const headers = new Headers(corsHeaders);
        const isTorrent = safeFileName.toLowerCase().endsWith('.torrent');
        headers.set(
          'Content-Type',
          isTorrent ? 'application/x-bittorrent' : (obj.httpMetadata?.contentType || 'application/octet-stream')
        );
        headers.set(
          'Content-Disposition',
          `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`
        );
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Cache-Control', 'no-store');
        if (obj.size) headers.set('Content-Length', String(obj.size));
        return new Response(obj.body, { headers });
      }

      const imgMatch = url.pathname.match(/^\/api\/image\/(\d+)$/);
      if (imgMatch && request.method === 'GET') {
        if (!hasDB || !hasBucket) return new Response(null, { status: 404, headers: corsHeaders });
        const id = Number(imgMatch[1]);
        const row = await env.DB.prepare('SELECT image_key FROM items WHERE id = ?').bind(id).first();
        if (!row || !row.image_key) return new Response(null, { status: 404, headers: corsHeaders });

        const obj = await env.BUCKET.get(row.image_key);
        if (!obj) return new Response(null, { status: 404, headers: corsHeaders });

        const headers = new Headers(corsHeaders);
        headers.set('Content-Type', obj.httpMetadata?.contentType || 'image/jpeg');
        headers.set('Cache-Control', 'public, max-age=86400');
        return new Response(obj.body, { headers });
      }

      const delMatch = url.pathname.match(/^\/api\/items\/(\d+)$/);
      if (delMatch && request.method === 'DELETE') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) {
          return json({ error: '관리자(admin32) 로그인 후 삭제할 수 있습니다.' }, 401);
        }
        if (!hasDB || !hasBucket) return json({ error: 'Cloud storage unavailable' }, 503);
        const id = Number(delMatch[1]);
        const row = await env.DB.prepare('SELECT r2_key, image_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        if (row.r2_key) await env.BUCKET.delete(row.r2_key);
        if (row.image_key) await env.BUCKET.delete(row.image_key);
        await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run();

        return json({ ok: true });
      }

      if (url.pathname === '/admin' || url.pathname === '/admin/') {
        const adminUrl = new URL('/admin.html', request.url);
        return env.ASSETS ? env.ASSETS.fetch(new Request(adminUrl.toString(), request)) : new Response('Not found', { status: 404 });
      }

      if (url.pathname.startsWith('/category/')) {
        const indexUrl = new URL('/index.html', request.url);
        return env.ASSETS ? env.ASSETS.fetch(new Request(indexUrl.toString(), request)) : new Response('Not found', { status: 404 });
      }

      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    } catch (err) {
      return json({ error: err.message || 'Internal Server Error' }, 500);
    }
  },
};

function sanitizeName(name) {
  return String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function issueSessionToken(adminId, secret) {
  const payload = btoa(JSON.stringify({ sub: adminId, exp: Date.now() + TOKEN_TTL_MS }));
  const sig = await signHmac(payload, secret);
  return `${payload}.${sig}`;
}

async function verifyRequestAdmin(request, expectedAdminId, secret) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !token.includes('.')) return { ok: false, error: '인증 토큰이 없습니다.' };

  const [payload, sig] = token.split('.');
  const expectedSig = await signHmac(payload, secret);
  if (sig !== expectedSig) return { ok: false, error: '유효하지 않은 토큰입니다.' };

  try {
    const data = JSON.parse(atob(payload));
    if (data.sub !== expectedAdminId) return { ok: false, error: '관리자 계정이 일치하지 않습니다.' };
    if (!data.exp || Date.now() > Number(data.exp)) return { ok: false, error: '세션이 만료되었습니다.' };
    return { ok: true, adminId: data.sub };
  } catch (_) {
    return { ok: false, error: '토큰 파싱 실패' };
  }
}

async function signHmac(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const buf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
