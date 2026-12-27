export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
      });

    const hasCloudBindings = Boolean(env.DB && env.BUCKET);

    try {
      if (url.pathname === '/api/health' && request.method === 'GET') {
        return json({ ok: true, cloudBindings: hasCloudBindings });
      }

      if (url.pathname === '/api/items' && request.method === 'GET') {
        if (!hasCloudBindings) {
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

        return json({ mode: 'cloud', items: filtered, stats: statsRow });
      }

      if (url.pathname === '/api/upload' && request.method === 'POST') {
        if (!hasCloudBindings) {
          return json({ error: 'D1/R2 바인딩이 아직 연결되지 않았습니다.' }, 503);
        }

        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function') {
          return json({ error: 'file is required' }, 400);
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
        await env.BUCKET.put(r2Key, await file.arrayBuffer(), {
          httpMetadata: { contentType: file.type || 'application/octet-stream' },
        });

        let imageKey = '';
        const image = form.get('image');
        if (image && typeof image.arrayBuffer === 'function' && image.size > 0) {
          imageKey = `images/${id}-${sanitizeName(image.name)}`;
          await env.BUCKET.put(imageKey, await image.arrayBuffer(), {
            httpMetadata: { contentType: image.type || 'image/jpeg' },
          });
        }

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

        return json({ ok: true, id }, 201);
      }

      const dlMatch = url.pathname.match(/^\/api\/download\/(\d+)$/);
      if (dlMatch && request.method === 'GET') {
        if (!hasCloudBindings) return json({ error: 'Cloud storage unavailable' }, 503);
        const id = Number(dlMatch[1]);
        const row = await env.DB.prepare('SELECT file_name, r2_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        const obj = await env.BUCKET.get(row.r2_key);
        if (!obj) return json({ error: 'File missing in R2' }, 404);

        await env.DB.prepare('UPDATE items SET downloads = downloads + 1 WHERE id = ?').bind(id).run();

        const headers = new Headers(corsHeaders);
        headers.set('Content-Type', obj.httpMetadata?.contentType || 'application/octet-stream');
        headers.set(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(row.file_name)}`
        );
        return new Response(obj.body, { headers });
      }

      const imgMatch = url.pathname.match(/^\/api\/image\/(\d+)$/);
      if (imgMatch && request.method === 'GET') {
        if (!hasCloudBindings) return new Response(null, { status: 404, headers: corsHeaders });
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
        if (!hasCloudBindings) return json({ error: 'Cloud storage unavailable' }, 503);
        const id = Number(delMatch[1]);
        const row = await env.DB.prepare('SELECT r2_key, image_key FROM items WHERE id = ?').bind(id).first();
        if (!row) return json({ error: 'Not found' }, 404);

        if (row.r2_key) await env.BUCKET.delete(row.r2_key);
        if (row.image_key) await env.BUCKET.delete(row.image_key);
        await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run();

        return json({ ok: true });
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
