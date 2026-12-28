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
      if (url.pathname === '/favicon.ico') {
        return new Response(FAVICON_SVG, {
          headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
        });
      }

      if (url.pathname === '/api/health' && request.method === 'GET') {
        return json({
          ok: true,
          version: 'v29',
          cloudBindings: hasCloudBindings,
          bindings: { db: hasDB, bucket: hasBucket },
          adminId,
        });
      }

      if (url.pathname === '/api/admin/login' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const id = String(body.id || '').trim();
        const password = String(body.password || '');
        if (id !== adminId) {
          return json({ error: '관리자 ID 또는 비밀번호가 올바르지 않습니다.' }, 401);
        }
        const valid = await verifyAdminPassword(env, hasDB, id, password, adminPw, sessionSecret);
        if (!valid) {
          return json({ error: '관리자 ID 또는 비밀번호가 올바르지 않습니다.' }, 401);
        }
        const token = await issueSessionToken(id, sessionSecret);
        return json({ ok: true, adminId: id, token, expiresInMs: TOKEN_TTL_MS });
      }

      if (url.pathname === '/api/admin/password' && request.method === 'POST') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) {
          return json({ error: '관리자(admin32) 로그인 후 비밀번호를 변경할 수 있습니다.' }, 401);
        }
        if (!hasDB) {
          return json({ error: 'D1 데이터베이스 바인딩이 없습니다.' }, 503);
        }
        const body = await request.json().catch(() => ({}));
        const currentPassword = String(body.currentPassword || '');
        const newPassword = String(body.newPassword || '');
        if (newPassword.length < 6) {
          return json({ error: '새 비밀번호는 6자 이상이어야 합니다.' }, 400);
        }
        const currentValid = await verifyAdminPassword(env, hasDB, auth.adminId, currentPassword, adminPw, sessionSecret);
        if (!currentValid) {
          return json({ error: '현재 비밀번호가 올바르지 않습니다.' }, 400);
        }
        await saveAdminPasswordToD1(env, auth.adminId, newPassword, sessionSecret);
        return json({ ok: true, message: 'D1에 관리자 비밀번호가 변경되었습니다.' });
      }

      if (url.pathname === '/api/admin/verify' && request.method === 'GET') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) return json({ ok: false, error: auth.error }, 401);
        return json({ ok: true, adminId: auth.adminId });
      }

      if (url.pathname === '/api/banners' && request.method === 'GET') {
        const defaults = { '1': '', '2': '', '3': '', right: '' };
        if (!hasDB) return json({ ok: true, banners: defaults, source: 'default' });
        try {
          await env.DB.prepare(
            'CREATE TABLE IF NOT EXISTS site_banners (slot TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT "", updated_at TEXT NOT NULL DEFAULT "")'
          ).run();
          const { results } = await env.DB.prepare('SELECT slot, content FROM site_banners').all();
          const banners = { ...defaults };
          for (const r of (results || [])) {
            if (Object.prototype.hasOwnProperty.call(banners, r.slot)) {
              banners[r.slot] = String(r.content || '');
            }
          }
          return json({ ok: true, banners, source: 'd1' });
        } catch (e) {
          return json({ ok: true, banners: defaults, source: 'fallback', warning: e.message || String(e) });
        }
      }

      if (url.pathname === '/api/banners' && request.method === 'PUT') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) {
          return json({ error: '관리자(admin32) 로그인 후 배너를 수정할 수 있습니다.' }, 401);
        }
        if (!hasDB) return json({ error: 'D1 데이터베이스 바인딩이 없습니다.' }, 503);
        const body = await request.json().catch(() => ({}));
        const incoming = body.banners && typeof body.banners === 'object' ? body.banners : body;
        const slots = ['1', '2', '3', 'right'];
        const now = new Date().toISOString();
        await env.DB.prepare(
          'CREATE TABLE IF NOT EXISTS site_banners (slot TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT "", updated_at TEXT NOT NULL DEFAULT "")'
        ).run();
        for (const s of slots) {
          const val = String(incoming[s] ?? '').trim();
          await env.DB.prepare(
            `INSERT INTO site_banners (slot, content, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(slot) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
          ).bind(s, val, now).run();
        }
        return json({ ok: true });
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
          'SELECT id, title, file_name, category, tags_json, description, size_bytes, downloads, image_key, subtitle_key, r2_key, created_at FROM items';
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

        let subtitleKey = '';
        const subtitle = form.get('subtitle');
        if (subtitle && typeof subtitle.arrayBuffer === 'function' && subtitle.size > 0) {
          subtitleKey = `subtitles/${id}-${sanitizeName(subtitle.name)}`;
          try {
            await env.BUCKET.put(subtitleKey, await subtitle.arrayBuffer(), {
              httpMetadata: { contentType: subtitle.type || 'application/octet-stream' },
            });
          } catch (e) {
            return json({ error: `R2 자막 저장 실패: ${e.message || e}` }, 500);
          }
        }

        try {
          await ensureItemsSubtitleColumn(env);
          await env.DB.prepare(
            `INSERT INTO items (id, title, file_name, category, tags_json, description, size_bytes, downloads, image_key, subtitle_key, r2_key, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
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
              subtitleKey,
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
        await ensureItemsSubtitleColumn(env);
        const row = await env.DB.prepare('SELECT file_name, r2_key, subtitle_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        const dlType = url.searchParams.get('type') || 'file';
        if (dlType === 'subtitle') {
          if (!row.subtitle_key) return json({ error: '등록된 자막 파일이 없습니다.' }, 404);
          const subObj = await env.BUCKET.get(row.subtitle_key);
          if (!subObj || !subObj.body) return json({ error: 'R2에 자막 파일이 없습니다.' }, 404);
          const subName = String(row.subtitle_key.split('/').pop() || 'subtitle.srt').replace(/^[0-9]+-/, '');
          const safeSub = subName.replace(/[\r\n"]/g, '_');
          const asciiSub = safeSub.replace(/[^\x20-\x7E]/g, '_') || 'subtitle.srt';
          const headers = new Headers(corsHeaders);
          headers.set('Content-Type', subObj.httpMetadata?.contentType || 'application/octet-stream');
          headers.set('Content-Disposition', `attachment; filename="${asciiSub}"; filename*=UTF-8''${encodeURIComponent(safeSub)}`);
          headers.set('X-Content-Type-Options', 'nosniff');
          headers.set('Cache-Control', 'no-store');
          return new Response(subObj.body, { headers });
        }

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

      const itemMatch = url.pathname.match(/^\/api\/items\/(\d+)$/);
      if (itemMatch && request.method === 'PUT') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) {
          return json({ error: '관리자(admin32) 로그인 후 수정할 수 있습니다.' }, 401);
        }
        if (!hasDB || !hasBucket) return json({ error: 'Cloud storage unavailable' }, 503);
        await ensureItemsSubtitleColumn(env);
        const id = Number(itemMatch[1]);
        const row = await env.DB.prepare('SELECT id, title, file_name, category, tags_json, description, size_bytes, image_key, subtitle_key, r2_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        const ct = request.headers.get('Content-Type') || '';
        let title = row.title;
        let category = row.category;
        let tagsJson = row.tags_json || '[]';
        let description = row.description || '';
        let fileName = row.file_name;
        let sizeBytes = row.size_bytes;
        let r2Key = row.r2_key;
        let imageKey = row.image_key || '';
        let subtitleKey = row.subtitle_key || '';

        if (ct.includes('multipart/form-data')) {
          const form = await request.formData().catch(() => null);
          if (!form) return json({ error: 'multipart/form-data 파싱 실패' }, 400);
          title = String(form.get('title') ?? title).trim() || row.title;
          category = String(form.get('category') ?? category).trim() || row.category;
          const tagsRaw = String(form.get('tags') ?? '');
          tagsJson = JSON.stringify(tagsRaw.split(',').map((t) => t.trim()).filter(Boolean));
          description = String(form.get('description') ?? description).trim();

          const newFile = form.get('file');
          if (newFile && typeof newFile.arrayBuffer === 'function' && newFile.size > 0) {
            const nextKey = `files/${id}-${sanitizeName(newFile.name)}`;
            await env.BUCKET.put(nextKey, await newFile.arrayBuffer(), {
              httpMetadata: { contentType: newFile.type || 'application/octet-stream' },
            });
            if (r2Key && r2Key !== nextKey) await env.BUCKET.delete(r2Key).catch(() => {});
            r2Key = nextKey;
            fileName = newFile.name;
            sizeBytes = newFile.size;
          }

          const newImg = form.get('image');
          if (newImg && typeof newImg.arrayBuffer === 'function' && newImg.size > 0) {
            const nextImgKey = `images/${id}-${sanitizeName(newImg.name)}`;
            await env.BUCKET.put(nextImgKey, await newImg.arrayBuffer(), {
              httpMetadata: { contentType: newImg.type || 'image/jpeg' },
            });
            if (imageKey && imageKey !== nextImgKey) await env.BUCKET.delete(imageKey).catch(() => {});
            imageKey = nextImgKey;
          }

          const newSub = form.get('subtitle');
          if (newSub && typeof newSub.arrayBuffer === 'function' && newSub.size > 0) {
            const nextSubKey = `subtitles/${id}-${sanitizeName(newSub.name)}`;
            await env.BUCKET.put(nextSubKey, await newSub.arrayBuffer(), {
              httpMetadata: { contentType: newSub.type || 'application/octet-stream' },
            });
            if (subtitleKey && subtitleKey !== nextSubKey) await env.BUCKET.delete(subtitleKey).catch(() => {});
            subtitleKey = nextSubKey;
          }
        } else {
          const body = await request.json().catch(() => ({}));
          title = String(body.title ?? title).trim() || row.title;
          category = String(body.category ?? category).trim() || row.category;
          if (Array.isArray(body.tags)) tagsJson = JSON.stringify(body.tags);
          else if (typeof body.tags === 'string') tagsJson = JSON.stringify(body.tags.split(',').map((t) => t.trim()).filter(Boolean));
          description = String(body.description ?? description).trim();
        }

        await env.DB.prepare(
          'UPDATE items SET title = ?, file_name = ?, category = ?, tags_json = ?, description = ?, size_bytes = ?, image_key = ?, subtitle_key = ?, r2_key = ? WHERE id = ?'
        ).bind(title, fileName, category, tagsJson, description, sizeBytes, imageKey, subtitleKey, r2Key, id).run();

        return json({ ok: true, id });
      }

      if (itemMatch && request.method === 'DELETE') {
        const auth = await verifyRequestAdmin(request, adminId, sessionSecret);
        if (!auth.ok) {
          return json({ error: '관리자(admin32) 로그인 후 삭제할 수 있습니다.' }, 401);
        }
        if (!hasDB || !hasBucket) return json({ error: 'Cloud storage unavailable' }, 503);
        await ensureItemsSubtitleColumn(env);
        const id = Number(itemMatch[1]);
        const row = await env.DB.prepare('SELECT r2_key, image_key, subtitle_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        if (row.r2_key) await env.BUCKET.delete(row.r2_key);
        if (row.image_key) await env.BUCKET.delete(row.image_key);
        if (row.subtitle_key) await env.BUCKET.delete(row.subtitle_key);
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

async function ensureAdminConfigTable(env) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS admin_config (admin_id TEXT PRIMARY KEY, password_hash TEXT NOT NULL, salt TEXT NOT NULL, updated_at TEXT NOT NULL)'
  ).run();
}

async function sha256Hex(text) {
  const enc = new TextEncoder();
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function saveAdminPasswordToD1(env, adminId, plainPassword, secret) {
  await ensureAdminConfigTable(env);
  const salt = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const hash = await sha256Hex(`${salt}:${secret}:${plainPassword}`);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO admin_config (admin_id, password_hash, salt, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(admin_id) DO UPDATE SET password_hash = excluded.password_hash, salt = excluded.salt, updated_at = excluded.updated_at`
  ).bind(adminId, hash, salt, now).run();
}

async function verifyAdminPassword(env, hasDB, adminId, plainPassword, fallbackPw, secret) {
  if (hasDB) {
    try {
      await ensureAdminConfigTable(env);
      const row = await env.DB.prepare(
        'SELECT password_hash, salt FROM admin_config WHERE admin_id = ?'
      ).bind(adminId).first();
      if (row && row.password_hash && row.salt) {
        const calc = await sha256Hex(`${row.salt}:${secret}:${plainPassword}`);
        return calc === row.password_hash;
      }
    } catch (_) {}
  }
  return plainPassword === fallbackPw;
}

async function ensureItemsSubtitleColumn(env) {
  try {
    await env.DB.prepare('ALTER TABLE items ADD COLUMN subtitle_key TEXT NOT NULL DEFAULT ""').run();
  } catch (_) {}
}

const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="14" fill="#fbbf24" stroke="#111827" stroke-width="4"/><path d="M20 20h24v8h-8v20h-8V28h-8z" fill="#111827"/><circle cx="48" cy="46" r="6" fill="#0284c7" stroke="#111827" stroke-width="2.5"/></svg>';
