// ==UserScript==
// @name         Custom Player — lecteurs en streaming (ton interface + OpenSubtitles)
// @namespace    custom-player-embeds
// @version      1.8
// @description  Dans les iframes de ton site : garde uniquement la balise vidéo et la met dans TON lecteur (barre comme ton video_player.html, sous-titres, OpenSubtitles)
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      api.opensubtitles.com
// @connect      opensubtitles.com
// @connect      *.opensubtitles.com
// @connect      *.opensubtitles.org
// @connect      api.themoviedb.org
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  // Windows : injection déclenchée uniquement par le bouton de SERIES.
  if (window.__seriesCustomPlayer) return;
  const unsafeWindow = window;
  const GM_getValue = key => { try { return localStorage.getItem('series_' + key) ?? undefined; } catch { return undefined; } };
  const GM_setValue = (key,value) => { try { localStorage.setItem('series_' + key,value); } catch {} };
  const networkQueue = [], networkPending = new Map();
  function GM_xmlhttpRequest(opts) {
    if (networkPending.size >= 16) { opts.onerror?.(new Error('Trop de requêtes')); return {abort(){}}; }
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { networkPending.delete(id); opts.ontimeout?.(); }, Math.min(opts.timeout || 30000, 30000));
    networkPending.set(id, {opts,timer});
    networkQueue.push({ id, service:opts.service,operation:opts.operation,args:opts.args,url: opts.url, method: opts.method || 'GET', headers: opts.headers || {}, data: opts.data, responseType: opts.responseType || 'text' });
    return { abort() { clearTimeout(timer); networkPending.delete(id); } };
  }
  function completeNetwork(id, result) {
    const item = networkPending.get(id); if (!item) return;
    networkPending.delete(id); clearTimeout(item.timer);
    if (result.error) { item.opts.onerror?.(new Error(result.error)); return; }
    if (item.opts.responseType === 'arraybuffer') result.response = Uint8Array.from(atob(result.base64), c => c.charCodeAt(0)).buffer;
    else { result.responseText = result.text; result.response = result.text; }
    delete result.base64; delete result.text;
    item.opts.onload?.(result);
  }
  const DENY_HOSTS = ['youtube.com', 'youtube-nocookie.com', 'twitch.tv', 'netflix.com', 'disneyplus.com', 'primevideo.com', 'amazon.com'];
  const H = location.hostname;
  if (DENY_HOSTS.some((h) => H === h || H.endsWith('.' + h))) return;

  /* ===================================================================== *
   *  RÉGLAGES  (tes infos OpenSubtitles, reprises de ton video_player.html)
   * ===================================================================== */
  const CFG = {
    OS_API_KEY:  '',
    OS_USERNAME: '',
    OS_PASSWORD: '',
    OS_BASE:     'https://api.opensubtitles.com/api/v1',
    OS_UA:       '',
    TMDB_KEY:    '7934211e6bd22f861d8a2eef95f3aefb'     // la clé TMDB de ton index.html
  };

  // Réglages modifiables dans la roue crantée de la barre (mémorisés)
  const DEFAULT_SETTINGS = {
    rewind: 10,        // bouton ⏪ (secondes)
    forward: 10,       // bouton ⏩ (secondes)
    fine: 1,           // flèches gauche/droite + molette (secondes)
    holdRate: 2,       // vitesse quand tu maintiens Espace / un clic sur la vidéo
    holdMs: 250,       // durée d'appui avant d'activer la vitesse rapide
    hideDelay: 3          // la barre et la souris disparaissent après X secondes sans mouvement
  };

  /* ===================================================================== *
   *  OUTILS
   * ===================================================================== */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // true si l'élément reçoit du texte (on ne doit alors JAMAIS détourner les touches)
  const isTypingEl = (t) => !!t && (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' ||
    (t.tagName === 'INPUT' && /^(text|search|number|password|email|url)$/i.test(t.type || 'text')));

  function insertAtCursor(input, text) {
    const a = input.selectionStart == null ? input.value.length : input.selectionStart;
    const b = input.selectionEnd == null ? input.value.length : input.selectionEnd;
    input.setRangeText(text, a, b, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  const store = {
    get(k, d) {
      try { const r = GM_getValue('cp_' + k); return r === undefined ? d : JSON.parse(r); } catch (e) { return d; }
    },
    set(k, v) { try { GM_setValue('cp_' + k, JSON.stringify(v)); } catch (e) {} }
  };

  function fmtTime(s) {
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
  }

  function hexToRgba(hex, alpha) {
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha + ')';
  }

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: opts.url,service:opts.service,operation:opts.operation,args:opts.args,
        headers: opts.headers || {},
        data: opts.body,
        responseType: opts.responseType || 'text',
        timeout: 30000,
        onload: (r) => resolve(r),
        onerror: (error) => reject(new Error(error?.message || 'Erreur réseau du service de sous-titres')),
        ontimeout: () => reject(new Error('Timeout'))
      });
    });
  }

  function decodeBuffer(buf) {
    const u8 = new Uint8Array(buf);
    let txt;
    try { txt = new TextDecoder('utf-8', { fatal: true }).decode(u8); }
    catch (e) { txt = new TextDecoder('windows-1252').decode(u8); }
    return txt.replace(/^\uFEFF/, '');
  }

  async function fetchSubtitleResource(url) {
    const address = new URL(url, location.href);
    if (!['http:', 'https:', 'blob:', 'data:'].includes(address.protocol)) {
      throw new Error('Adresse de sous-titres non prise en charge.');
    }
    try {
      const response = await unsafeWindow.fetch(address.href, {
        credentials: address.origin === location.origin ? 'same-origin' : 'omit',
        signal: AbortSignal.timeout(8000)
      });
      if (response.ok) {
        const text = decodeBuffer(await response.arrayBuffer());
        if (text.trim() && !/^\s*<(?:!doctype\s+html|html\b)/i.test(text)) {
          return { text, url: response.url || address.href };
        }
      }
    } catch {}
    if (!/^https?:$/.test(address.protocol)) throw new Error('Piste locale indisponible.');
    const referer = new URL(location.href);
    referer.search = '';
    referer.hash = '';
    const result = await gmRequest({
      url: address.href, responseType: 'arraybuffer',
      headers: { Referer: referer.href, Origin: location.origin }
    });
    if (result.status < 200 || result.status >= 300 || !result.response) {
      throw new Error('Sous-titres indisponibles (HTTP ' + result.status + ').');
    }
    return { text: decodeBuffer(result.response), url: result.finalUrl || address.href };
  }

  function resolveSubtitleUri(uri, base) {
    const resolved = new URL(uri, base);
    const parent = new URL(base);
    if (resolved.origin === parent.origin && !resolved.search) {
      for (const name of ['token', 'auth', 'sig', 'signature', 'expires', 'policy', 'key-pair-id']) {
        if (parent.searchParams.has(name)) resolved.searchParams.set(name, parent.searchParams.get(name));
      }
    }
    return resolved.href;
  }

  /* ===================================================================== *
   *  TITRE / SAISON / ÉPISODE retrouvés à partir de l'adresse du lecteur
   *  (videasy, vidsrc, viduki, moviesapi, embed.su, multiembed, smashy, frembed...)
   * ===================================================================== */
  function parseEmbedUrl(href) {
    let u; try { u = new URL(href); } catch (e) { return null; }
    const p = u.pathname, q = u.searchParams;
    let m, tmdb = null, season = null, episode = null, type = null;
    if ((m = /\/(?:tv|serie|series|embedtv)\/(\d+)[\/-](\d+)[\/-](\d+)/i.exec(p))) { type = 'tv'; tmdb = m[1]; season = m[2]; episode = m[3]; }
    else if ((m = /\/(?:tv|serie|series|embedtv)\/(\d+)/i.exec(p))) { type = 'tv'; tmdb = m[1]; }
    else if ((m = /\/movie\/(\d+)/i.exec(p))) { type = 'movie'; tmdb = m[1]; }
    tmdb = tmdb || q.get('video_id') || q.get('tmdb') || null;   // multiembed : tmdb=1 n'est qu'un indicateur, l'id est dans video_id
    season = season || q.get('season') || q.get('s') || q.get('sa') || null;
    episode = episode || q.get('episode') || q.get('e') || q.get('epi') || null;
    if (!tmdb || /^tt/i.test(String(tmdb))) return null;
    if (!type) type = /\/(?:tv|serie|series|embedtv)\b/i.test(p) || (season && episode) ? 'tv' : 'movie';
    if (type === 'tv' && !(season && episode)) return null;
    return { type: type, tmdbId: String(tmdb).replace(/\D/g, ''), season: season ? +season : null, episode: episode ? +episode : null };
  }

  async function tmdbInfo(parsed) {
    const kind = parsed.type === 'tv' ? 'tv' : 'movie';
    const r = await gmRequest({ url: 'https://api.themoviedb.org/3/' + kind + '/' + parsed.tmdbId + '?api_key=' + CFG.TMDB_KEY + '&language=en-US' });
    if (r.status !== 200) return null;
    const d = JSON.parse(r.responseText);
    const title = d.name || d.title || '';
    if (!title) return null;
    return { type: parsed.type, title: title, year: String(d.first_air_date || d.release_date || '').slice(0, 4),
             season: parsed.season, episode: parsed.episode, tmdbId: parsed.tmdbId };
  }

  /* ===================================================================== *
   *  SOUS-TITRES DÉJÀ AFFICHÉS PAR LE SITE (on les copie dans NOTRE affichage)
   * ===================================================================== */
  // conteneurs de sous-titres connus des lecteurs courants (Netflix, Prime, video.js, JW, Plyr, Shaka...)
  const KNOWN_CAPTION_SEL = ['.player-timedtext', '.atvwebplayersdk-captions-overlay', '.vjs-text-track-display', '.jw-captions',
    '.plyr__captions', '.shaka-text-container', '.art-subtitle', '.dplayer-subtitle', '.mejs__captions-text', '.fp-subtitle',
    '.vds-captions'].join(',');
  const CAP_CLASS_RE = /caption|subtitle|timedtext/i;

  function makeCaptionReader(getVideo) {
    let frozen = null;          // références gardées quand la page est vidée (lecteurs "embed")
    let lastAt = 0, lastText = '';

    function textOfKnown(list) {
      for (const el of list) {
        if (el.closest && el.closest('#cp-host')) continue;
        const t = String(el.innerText || el.textContent || '').trim();
        if (t && t.length < 300) return t;
      }
      return '';
    }

    // recherche "intelligente" pour les sites inconnus : petit texte centré dans le bas de la vidéo
    function genericScan() {
      const v = getVideo && getVideo();
      if (!v) return '';
      const vr = v.getBoundingClientRect();
      if (vr.width < 50) return '';
      let best = '', bestBottom = -1;
      const nodes = document.querySelectorAll('[class],[id]');
      const cap = Math.min(nodes.length, 6000);
      for (let i = 0; i < cap; i++) {
        const el = nodes[i];
        const tag = el.tagName;
        if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'A' || tag === 'SCRIPT' || tag === 'STYLE') continue;
        const sig = (typeof el.className === 'string' ? el.className : '') + ' ' + el.id;
        if (!CAP_CLASS_RE.test(sig)) continue;
        if (el.closest('#cp-host,[role="menu"],[role="listbox"],button,a')) continue;
        if (el.querySelector('button,input,select,a,[role="menuitem"],[role="option"]')) continue;
        const t = String(el.innerText || '').trim();
        if (!t || t.length > 160 || t.split('\n').length > 3) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) continue;
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        if (cy < vr.top + vr.height * 0.35 || cy > vr.bottom + 5) continue;        // bas de la vidéo
        if (Math.abs(cx - (vr.left + vr.width / 2)) > vr.width * 0.2) continue;     // centré
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
        if (r.bottom > bestBottom) { best = t; bestBottom = r.bottom; }
      }
      return best;
    }

    return {
      // à appeler juste avant de vider la page : on garde les conteneurs en mémoire
      freeze() { try { frozen = Array.from(document.querySelectorAll(KNOWN_CAPTION_SEL)); } catch (e) { frozen = []; } },
      unfreeze() { frozen = null; },
      read() {
        const now = Date.now();
        if (now - lastAt < 250) return lastText;
        lastAt = now;
        let t = '';
        try {
          if (frozen) t = textOfKnown(frozen);
          else {
            t = textOfKnown(document.querySelectorAll(KNOWN_CAPTION_SEL));
            if (!t) {                                   // sites inconnus : scan plus large, au plus toutes les 600 ms
              if (now - lastGenericAt > 600) { genericText = genericScan(); lastGenericAt = now; }
              t = genericText;
            }
          }
        } catch (e) { t = ''; }
        lastText = t;
        return t;
      }
    };
  }
  let lastGenericAt = 0, genericText = '';

  /* ===================================================================== *
   *  PARSEURS SRT / VTT  (ceux de ton lecteur)
   * ===================================================================== */
  function parseSRT(content) {
    content = content.replace(/\r\n?/g, '\n');
    const cues = [];
    const blocks = content.trim().split(/\n\s*\n/);
    for (const block of blocks) {
      const lines = block.trim().split('\n');
      if (lines.length < 2) continue;
      let ti = 0;
      if (/^\d+$/.test(lines[0].trim())) ti = 1;
      const m = (lines[ti] || '').match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-+>\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
      if (!m) continue;
      const startTime = +m[1] * 3600000 + +m[2] * 60000 + +m[3] * 1000 + +m[4];
      const endTime = +m[5] * 3600000 + +m[6] * 60000 + +m[7] * 1000 + +m[8];
      const text = lines.slice(ti + 1).join('\n').trim();
      if (text) cues.push({ startTime, endTime, text });
    }
    return cues.sort((a, b) => a.startTime - b.startTime);
  }

  function parseVTT(content) {
    content = content.replace(/\r\n?/g, '\n');
    const cues = [];
    const lines = content.split('\n');
    let i = 0;
    while (i < lines.length && !lines[i].includes('-->')) i++;
    while (i < lines.length) {
      const line = lines[i].trim();
      if (line.includes('-->')) {
        const m = line.match(/(?:(\d{2,}):)?(\d{2}):(\d{2})[.](\d{3})\s*-->\s*(?:(\d{2,}):)?(\d{2}):(\d{2})[.](\d{3})/);
        if (m) {
          const startTime = (+m[1] || 0) * 3600000 + +m[2] * 60000 + +m[3] * 1000 + +m[4];
          const endTime = (+m[5] || 0) * 3600000 + +m[6] * 60000 + +m[7] * 1000 + +m[8];
          const tl = [];
          i++;
          while (i < lines.length && lines[i].trim() !== '' && !lines[i].includes('-->')) { tl.push(lines[i].trim()); i++; }
          const text = tl.join('\n');
          if (text) cues.push({ startTime, endTime, text });
          continue;
        }
      }
      i++;
    }
    return cues.sort((a, b) => a.startTime - b.startTime);
  }

  // .ass / .ssa (très courant pour les animes)
  function parseASS(content) {
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    let fmt = null, inEvents = false;
    const cues = [];
    const toMs = (x) => {
      const m = /(\d+):(\d{2}):(\d{2})[.](\d{1,3})/.exec(String(x).trim());
      if (!m) return null;
      const frac = m[4].length === 2 ? +m[4] * 10 : (m[4].length === 1 ? +m[4] * 100 : +m[4]);
      return +m[1] * 3600000 + +m[2] * 60000 + +m[3] * 1000 + frac;
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (/^\[events\]/i.test(line)) { inEvents = true; continue; }
      if (/^\[/.test(line)) { inEvents = false; continue; }
      if (!inEvents) continue;
      if (/^format:/i.test(line)) { fmt = line.slice(7).split(',').map((x) => x.trim().toLowerCase()); continue; }
      if (/^dialogue:/i.test(line) && fmt) {
        let rest = line.slice(9);
        const parts = [];
        for (let i = 0; i < fmt.length - 1; i++) {
          const k = rest.indexOf(',');
          if (k < 0) break;
          parts.push(rest.slice(0, k)); rest = rest.slice(k + 1);
        }
        parts.push(rest);
        const iS = fmt.indexOf('start'), iE = fmt.indexOf('end'), iT = fmt.indexOf('text');
        if (iS < 0 || iE < 0 || iT < 0) continue;
        const st = toMs(parts[iS]), en = toMs(parts[iE]);
        const text = String(parts[iT] || '').replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\n/g, ' ').replace(/\\h/g, ' ').trim();
        if (st != null && en != null && text) cues.push({ startTime: st, endTime: en, text });
      }
    }
    return cues.sort((a, b) => a.startTime - b.startTime);
  }

  // .ttml / .dfxp (basique)
  function parseTTML(content) {
    const cues = [];
    const toMs = (x) => {
      x = String(x).trim();
      let m;
      if ((m = /^(\d+(?:\.\d+)?)s$/.exec(x))) return Math.round(parseFloat(m[1]) * 1000);
      if ((m = /^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?/.exec(x))) return +m[1] * 3600000 + +m[2] * 60000 + +m[3] * 1000 + (m[4] ? Math.round(parseFloat('0.' + m[4]) * 1000) : 0);
      return null;
    };
    const re = /<p\b[^>]*?\bbegin="([^"]+)"[^>]*?\bend="([^"]+)"[^>]*>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = re.exec(content))) {
      const st = toMs(m[1]), en = toMs(m[2]);
      const text = m[3].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
      if (st != null && en != null && text) cues.push({ startTime: st, endTime: en, text });
    }
    return cues.sort((a, b) => a.startTime - b.startTime);
  }

  function createSubtitleTimeline(input) {
    const cues=(input||[]).map(cue=>({startTime:Number(cue.startTime),endTime:Number(cue.endTime),text:String(cue.text||'')}))
      .filter(cue=>Number.isFinite(cue.startTime)&&Number.isFinite(cue.endTime)&&cue.endTime>cue.startTime)
      .sort((a,b)=>a.startTime-b.startTime||a.endTime-b.endTime);
    const ends=[];let end=-Infinity;
    for(const cue of cues){end=Math.max(end,cue.endTime);ends.push(end);}
    return {cues,textAt(time){
      if(!Number.isFinite(time))return '';
      let lo=0,hi=cues.length;
      while(lo<hi){const mid=(lo+hi)>>1;if(cues[mid].startTime<=time)lo=mid+1;else hi=mid;}
      const active=[];
      for(let i=lo-1;i>=0&&ends[i]>time;i--)if(time<cues[i].endTime)active.push(cues[i]);
      const seen=new Set();
      return active.reverse().map(cue=>cue.text.replace(/<[^>]+>/g,'').replace(/\{[^}]+\}/g,''))
        .filter(text=>text&&!seen.has(text)&&seen.add(text)).join('\n');
    }};
  }

  function parseSubtitle(content, filename) {
    const t = content.trim();
    if (/\[Script Info\]|^\s*\[Events\]/im.test(t) || /\.(ass|ssa)(\?|#|$)/i.test(filename || '')) return parseASS(content);
    if (/<tt\b[^>]*>/i.test(t) && /<p\b/i.test(t)) return parseTTML(content);
    return (t.startsWith('WEBVTT') || /\.vtt(\?|#|$)/i.test(filename || '')) ? parseVTT(content) : parseSRT(content);
  }

  /* ===================================================================== *
   *  SOUS-TITRES REPÉRÉS DANS LES REQUÊTES DE LA PAGE
   *  (les lecteurs les téléchargent eux-mêmes : on retrouve les adresses sans rien intercepter)
   * ===================================================================== */
  const SUB_URL_RE = /\.(vtt|srt|ass|ssa|ttml|dfxp)(\?|#|$)/i;
  const LANG_RE = /(?:^|[^a-z])(en|fr|es|de|it|pt|ru|ja|ko|zh|ar|nl|pl|tr|vi|id|th|hi|sv|no|da|fi|cs|el|he|hu|ro|uk)(?:[^a-z]|$)/i;

  function resourceUrls() {
    try { return performance.getEntriesByType('resource').map((e) => e.name); } catch (e) { return []; }
  }

  function subtitleFileUrls() {
    const seen = new Set(), out = [];
    resourceUrls().forEach((u) => {
      if (/^(data|blob):/i.test(u) || !SUB_URL_RE.test(u) || seen.has(u)) return;
      seen.add(u); out.push(u);
    });
    // beaucoup de .vtt dans le même dossier = segments d'une playlist HLS (gérés plus bas) : on les ignore ici
    const perDir = {};
    out.forEach((u) => { const d = u.replace(/[?#].*$/, '').replace(/[^/]*$/, ''); perDir[d] = (perDir[d] || 0) + 1; });
    return out.filter((u) => perDir[u.replace(/[?#].*$/, '').replace(/[^/]*$/, '')] <= 3);
  }

  function labelFromUrl(u) {
    let name = '', lang = '';
    try {
      const url = new URL(u);
      name = decodeURIComponent((url.pathname.split('/').pop() || '')).replace(SUB_URL_RE, '').replace(/\.(vtt|srt|ass|ssa|ttml|dfxp)$/i, '');
      const q = url.searchParams.get('lang') || url.searchParams.get('language') || url.searchParams.get('label');
      if (q) { lang = q; name = q + (name ? ' — ' + name : ''); }
      if (!lang) { const m = LANG_RE.exec(name) || LANG_RE.exec(url.pathname); if (m) lang = m[1].toLowerCase(); }
    } catch (e) {}
    return { label: name || 'Sous-titres', lang: lang };
  }

  function parseM3uAttrs(str) {
    const o = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(str))) o[m[1]] = m[2].replace(/^"|"$/g, '');
    return o;
  }

  const hlsCache = new Map();   // adresse du .m3u8 -> promesse [{name, lang, uri}]
  function hlsSubtitleInfo(url) {
    if (hlsCache.has(url)) return hlsCache.get(url);
    const p = (async () => {
      try {
        const { text: txt, url: finalUrl } = await fetchSubtitleResource(url);
        if (!/#EXT-X-MEDIA:/.test(txt)) return [];
        const out = [];
        txt.split(/\r?\n/).forEach((l) => {
          if (l.startsWith('#EXT-X-MEDIA') && /TYPE=SUBTITLES/i.test(l)) {
            const a = parseM3uAttrs(l.slice(l.indexOf(':') + 1));
            if (a.URI) out.push({ name: a.NAME || a.LANGUAGE || 'Sous-titres', lang: a.LANGUAGE || '', uri: resolveSubtitleUri(a.URI, finalUrl) });
          }
        });
        return out;
      } catch (e) { return []; }
    })();
    hlsCache.set(url, p);
    void p.then(result => { if (!result.length) hlsCache.delete(url); });
    return p;
  }

  async function fetchHlsSubtitles(url, progress, resource) {
    const { text, url: finalUrl } = resource || await fetchSubtitleResource(url);
    if (!/^\s*#EXTM3U/.test(text)) return parseSubtitle(text, finalUrl);
    const segments = [];
    let position = 0, duration = 0;
    for (const line of text.split(/\r?\n/).map(line => line.trim())) {
      if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) || 0;
      if (!line || line.startsWith('#')) continue;
      segments.push({ url: resolveSubtitleUri(line, finalUrl), position });
      position += duration * 1000;
      if (segments.length >= 1500) break;
    }
    let done = 0, next = 0, firstError;
    const results = new Array(segments.length);
    async function worker() {
      while (next < segments.length) {
        const index = next++;
        const segment = segments[index];
        try {
          const resource = await fetchSubtitleResource(segment.url);
          const map = /^X-TIMESTAMP-MAP=(.*)$/mi.exec(resource.text)?.[1] || '';
          const local = /LOCAL:([^,]+)/i.exec(map)?.[1];
          const ticks = /MPEGTS:(\d+)/i.exec(map)?.[1];
          const localParts = local?.split(':').map(Number);
          const localMs = localParts?.reduce((sum, part) => sum * 60 + part, 0) * 1000;
          results[index] = {
            cues: parseSubtitle(resource.text, resource.url), position: segment.position,
            ticks: ticks === undefined ? null : Number(ticks),
            localMs: Number.isFinite(localMs) ? localMs : 0
          };
        } catch (error) { firstError ||= error; }
        if (progress && ++done % 25 === 0) progress(done, segments.length);
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, segments.length) }, worker));
    const anchor = results.find(segment => segment && segment.ticks !== null);
    const wrap = 2 ** 33;
    const cues = results.flatMap(segment => {
      if (!segment) return [];
      if (segment.ticks === null || !anchor) return segment.cues;
      const delta = ((segment.ticks - anchor.ticks + wrap * 1.5) % wrap) - wrap / 2;
      const offset = anchor.position + delta / 90 - segment.localMs;
      return segment.cues.map(cue => ({
        ...cue, startTime: cue.startTime + offset, endTime: cue.endTime + offset
      }));
    });
    if (!cues.length && firstError) throw firstError;
    const seen = new Set(), out = [];
    cues.sort((a, b) => a.startTime - b.startTime).forEach((c) => {
      const k = c.startTime + '|' + c.text;
      if (!seen.has(k)) { seen.add(k); out.push(c); }
    });
    return out;
  }

  /* ===================================================================== *
   *  OPENSUBTITLES  (même API, même compte que ton site)
   * ===================================================================== */
  let osToken=null;
  const osTokenValid=()=>osToken&&(Date.now()-osToken.time)<20*3600*1000;
  async function osOffline(operation,args){
    const result=await gmRequest({service:'opensubtitles',operation,args});
    return JSON.parse(result.responseText);
  }
  async function osLogin(force){osToken=await osOffline('login',[!!force]);return osToken;}
  function osSearch(query,lang,meta){return osOffline('search',[query,lang,meta||null]);}
  function osDownload(fileId){return osOffline('download',[fileId]);}

  /* sous-titres mémorisés par page (même épisode = rechargés tout seuls la prochaine fois) */
  const subKey = () => 'subs:' + location.origin + location.pathname;
  function saveSubsForPage(name, raw, lang) {
    const key = subKey();
    store.set(key, { name: name, raw: raw, lang: lang || '' });
    let idx = store.get('subs_index', []).filter((k) => k !== key);
    idx.push(key);
    while (idx.length > 40) { const old = idx.shift(); store.set(old, null); }
    store.set('subs_index', idx);
  }
  const loadSubsForPage = () => store.get(subKey(), null);

  // décalages par morceaux (un par coupure pub) mémorisés pour l'épisode
  const segsKey = () => 'segs:' + location.origin + location.pathname;
  function saveSegsForPage(segs) {
    const key = segsKey();
    store.set(key, segs);
    let idx = store.get('subs_index', []).filter((k) => k !== key);
    idx.push(key);
    while (idx.length > 40) { const old = idx.shift(); store.set(old, null); }
    store.set('subs_index', idx);
  }
  const loadSegsForPage = () => store.get(segsKey(), null);
  /* ===================================================================== *
   *  ICÔNES (SVG intégrés : pas besoin de Font Awesome)
   * ===================================================================== */
  const ICON = {
    play:  '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
    back:  '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><path d="M11 18V6l-8.5 6zM21 18V6l-8.5 6z"/></svg>',
    fwd:   '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><path d="M13 6v12l8.5-6zM3 6v12l8.5-6z"/></svg>',
    vol:   '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    mute:  '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9z"/><path d="M16 9l5 6M21 9l-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    pip:   '<svg viewBox="0 0 24 24" width="1em" height="1em"><rect x="3" y="5" width="18" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor"/></svg>',
    cc:    '<svg viewBox="0 0 24 24" width="1em" height="1em"><rect x="2.5" y="5" width="19" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><text x="12" y="15.5" font-size="8" font-weight="700" text-anchor="middle" fill="currentColor" font-family="Arial,sans-serif">CC</text></svg>',
    os:    '<svg viewBox="0 0 24 24" width="1em" height="1em"><circle cx="10" cy="10" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15 15l6 6" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
    gear:  '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7.2"/><path d="M12 2v2.8M12 19.2V22M2 12h2.8M19.2 12H22M4.9 4.9l2 2M17.1 17.1l2 2M19.1 4.9l-2 2M6.9 17.1l-2 2"/></svg>',
    arrowL:'<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M11 5l-7 7 7 7"/></svg>',
    exit:  '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 5H5v14h5M14 8l4 4-4 4M18 12H9"/></svg>',
    expand:'<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
    shrink:'<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>'
  };

  /* ===================================================================== *
   *  STYLE (repris de ton video_player.html : mêmes couleurs, même barre)
   * ===================================================================== */
  const PLAYER_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      --accent: #9147ff; --accent-hover: #a970ff; --chat-bg: #18181b; --text: #efeff1; --meta: #adadb8; --hover: #26262c;
      position: absolute; inset: 0; background: #000; color: var(--text);
      font-family: Inter, Roobert, "Helvetica Neue", Helvetica, Arial, sans-serif; overflow: hidden; user-select: none;
    }
    .wrap.idle, .wrap.idle * { cursor: none !important; }
    ::slotted(video) {
      position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important;
      max-width: none !important; max-height: none !important; object-fit: contain !important;
      background: #000 !important; display: block !important; transform: none !important; margin: 0 !important;
    }
    button { font-family: inherit; }

    .subtitle-overlay { position: absolute; left: 0; right: 0; bottom: 80px; z-index: 15; display: none; justify-content: center;
      align-items: flex-end; pointer-events: none; padding: 0 20px; transition: bottom .3s ease; }
    .wrap.show .subtitle-overlay { bottom: 100px; }
    .subtitle-overlay.top { bottom: auto !important; top: 60px; align-items: flex-start; }
    .subtitle-text { display: inline-block; max-width: 90%; text-align: center; padding: 8px 16px; border-radius: 6px; line-height: 1.4;
      word-wrap: break-word; white-space: pre-wrap; font-size: 24px; font-family: Arial, sans-serif; color: #fff;
      background: rgba(0,0,0,.75); text-shadow: 2px 2px 2px rgba(0,0,0,.8); }

    .back-btn { position: absolute; top: 16px; left: 16px; z-index: 12; opacity: 0; pointer-events: none; transition: opacity .4s; }
    .wrap.show .back-btn { opacity: 1; pointer-events: auto; }
    .hold-badge { position: absolute; top: 18px; left: 50%; transform: translateX(-50%); background: rgba(145,71,255,.92); color: #fff;
      border-radius: 20px; padding: 6px 16px; font-size: 14px; font-weight: 700; z-index: 20; display: none; pointer-events: none; }
    .hold-badge.on { display: block; }
    .toast { position: absolute; left: 50%; bottom: 110px; transform: translateX(-50%); background: rgba(24,24,27,.95); color: #fff;
      border: 1px solid rgba(145,71,255,.5); border-radius: 10px; padding: 8px 14px; font-size: 13px; z-index: 40; opacity: 0;
      pointer-events: none; transition: opacity .25s ease; max-width: 80%; text-align: center; }
    .toast.on { opacity: 1; }

    .custom-controls { position: absolute; bottom: 0; left: 0; right: 0;
      background: linear-gradient(to top, rgba(0,0,0,.95) 0%, rgba(0,0,0,.8) 60%, transparent 100%); padding: 24px 20px 20px;
      opacity: 0; transition: opacity .4s cubic-bezier(.4,0,.2,1), transform .4s cubic-bezier(.4,0,.2,1); pointer-events: none; z-index: 10;
      transform: translateY(10px); }
    .wrap.show .custom-controls { opacity: 1; pointer-events: auto; transform: translateY(0); }

    .progress-bar { width: 100%; height: 6px; background: rgba(255,255,255,.15); border-radius: 8px; cursor: pointer; margin-bottom: 18px;
      position: relative; box-shadow: inset 0 1px 3px rgba(0,0,0,.4); transition: height .2s ease; touch-action: none; }
    .progress-bar:hover { height: 8px; }
    .progress-bar::before { content: ''; position: absolute; top: -10px; bottom: -10px; left: 0; right: 0; z-index: 5; }
    .progress-filled { height: 100%; background: linear-gradient(90deg, #9147ff 0%, #00ff88 50%, #ff6b7a 100%); background-size: 200% 100%;
      border-radius: 8px; width: 0%; position: relative; z-index: 6; box-shadow: 0 0 12px rgba(145,71,255,.4); }
    .progress-bar:hover .progress-filled { box-shadow: 0 0 16px rgba(145,71,255,.6); }
    .progress-filled::after { content: ''; position: absolute; right: -6px; top: 50%; transform: translateY(-50%) scale(1); width: 14px; height: 14px;
      background: linear-gradient(135deg, #fff 0%, #e0e0e0 100%); border-radius: 50%;
      box-shadow: 0 2px 8px rgba(0,0,0,.4), 0 0 0 3px rgba(145,71,255,.2); transition: transform .2s ease; }
    .progress-bar:hover .progress-filled::after { transform: translateY(-50%) scale(1.2); }
    .hover-time { position: absolute; bottom: 18px; transform: translateX(-50%); background: rgba(24,24,27,.95); border: 1px solid rgba(255,255,255,.12);
      border-radius: 6px; padding: 3px 8px; font-size: 12px; display: none; z-index: 8; pointer-events: none; font-variant-numeric: tabular-nums; }
    .progress-bar:hover .hover-time { display: block; }

    .controls-row { display: flex; align-items: center; gap: 15px; flex-wrap: wrap; }
    .spacer { flex: 1; }
    .btn-control { background: linear-gradient(135deg, rgba(255,255,255,.15) 0%, rgba(255,255,255,.1) 100%); border: 1px solid rgba(255,255,255,.1);
      color: #fff; width: 44px; height: 44px; border-radius: 50%; cursor: pointer; font-size: 18px; display: flex; align-items: center; justify-content: center;
      transition: all .25s cubic-bezier(.4,0,.2,1); box-shadow: 0 2px 8px rgba(0,0,0,.2); padding: 0; }
    .btn-control:hover { background: linear-gradient(135deg, rgba(145,71,255,.3) 0%, rgba(145,71,255,.2) 100%); border-color: rgba(145,71,255,.4);
      transform: scale(1.1); box-shadow: 0 4px 16px rgba(145,71,255,.3), 0 0 20px rgba(145,71,255,.2); }
    .btn-control:active { transform: scale(.95); }
    .btn-control.on { background: rgba(255,255,255,.12); border-color: rgba(255,255,255,.2); }
    .btn-control.green:hover { background: linear-gradient(135deg, rgba(0,180,120,.3) 0%, rgba(0,180,120,.2) 100%); border-color: rgba(0,180,120,.5);
      box-shadow: 0 4px 16px rgba(0,180,120,.3); }
    .btn-control.muted { color: #ff6b7a; }
    .time-display { font-size: 14px; color: var(--text); font-variant-numeric: tabular-nums; white-space: nowrap; }

    .volume-container { display: flex; align-items: center; gap: 8px; }
    .volume-slider { -webkit-appearance: none; appearance: none; width: 90px; height: 5px; border-radius: 4px; background: rgba(255,255,255,.2); outline: none; cursor: pointer; }
    .volume-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 3px rgba(145,71,255,.3); }
    .volume-slider::-moz-range-thumb { width: 14px; height: 14px; border: 0; border-radius: 50%; background: #fff; }

    .custom-speed-dropdown { position: relative; }
    .speed-select-btn { background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.15); color: #fff; border-radius: 22px; height: 40px;
      padding: 0 14px; cursor: pointer; font-size: 14px; display: flex; align-items: center; gap: 6px; }
    .speed-select-btn:hover { border-color: rgba(145,71,255,.5); background: rgba(145,71,255,.2); }
    .speed-options-menu { position: absolute; bottom: 48px; left: 50%; transform: translateX(-50%); background: var(--chat-bg);
      border: 1px solid rgba(255,255,255,.12); border-radius: 12px; padding: 6px; display: none; min-width: 90px; box-shadow: 0 8px 32px rgba(0,0,0,.5); z-index: 30; }
    .speed-options-menu.open { display: block; }
    #qualityMenu { min-width: 240px; max-width: 80vw; max-height: 50vh; overflow-y: auto; left: auto; right: 0; transform: none; }
    .speed-option { padding: 8px 14px; border-radius: 8px; cursor: pointer; font-size: 14px; text-align: center; }
    .speed-option:hover { background: var(--hover); }
    .speed-option.active { background: rgba(145,71,255,.3); color: #fff; }

    .wrap.compact .controls-row { gap: 8px; }
    .wrap.compact .btn-control { width: 36px; height: 36px; font-size: 16px; }
    .wrap.compact .volume-slider { width: 60px; }
    .wrap.compact .custom-controls { padding: 18px 12px 12px; }

    /* ---- modals ---- */
    .modal-backdrop { position: absolute; inset: 0; background: rgba(0,0,0,.6); z-index: 50; display: none; align-items: center; justify-content: center; user-select: text; }
    .modal-backdrop.open { display: flex; }
    .modal { background: var(--chat-bg); border: 1px solid rgba(255,255,255,.1); border-radius: 16px; width: min(560px, 94%); max-height: 88%;
      overflow: auto; box-shadow: 0 8px 32px rgba(0,0,0,.5); padding: 18px 20px; }
    .modal::-webkit-scrollbar { width: 6px; } .modal::-webkit-scrollbar-thumb { background: rgba(145,71,255,.35); border-radius: 3px; }
    .modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
    .modal-head h2 { margin: 0; font-size: 18px; display: flex; align-items: center; gap: 10px; }
    .modal-close { background: none; border: 0; color: var(--meta); font-size: 26px; cursor: pointer; line-height: 1; }
    .modal-close:hover { color: #fff; }

    .row { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
    .row > label { font-size: 13px; color: var(--meta); min-width: 90px; }
    .row input[type=number] { background: #0e0e10; color: #fff; border: 1px solid rgba(255,255,255,.15); border-radius: 8px; padding: 8px 10px; font-size: 14px; outline: none; }
    .row input[type=range] { flex: 1; min-width: 100px; accent-color: #9147ff; }
    .row input[type=color] { width: 40px; height: 28px; border: 1px solid rgba(255,255,255,.15); border-radius: 6px; background: none; padding: 0; cursor: pointer; }
    .row select, .row input[type=text] { background: #0e0e10; color: #fff; border: 1px solid rgba(255,255,255,.15); border-radius: 8px; padding: 8px 10px; font-size: 14px; outline: none; }
    .row input[type=text]:focus, .row select:focus { border-color: #9147ff; }
    .val { font-size: 13px; color: #fff; min-width: 46px; text-align: right; font-variant-numeric: tabular-nums; }
    .pill { background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.15); color: #fff; border-radius: 8px; padding: 8px 12px; cursor: pointer; font-size: 13px; }
    .pill:hover { background: rgba(145,71,255,.25); border-color: rgba(145,71,255,.5); }
    .pill.active { background: #9147ff; border-color: #9147ff; }
    .pill:disabled { opacity: .5; cursor: default; }
    .file-info { display: none; align-items: center; justify-content: space-between; gap: 10px; background: rgba(255,255,255,.05); border-radius: 8px; padding: 8px 12px; margin-bottom: 12px; font-size: 13px; }
    .file-info span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .file-info button { background: none; border: 0; color: #ff6b7a; cursor: pointer; font-size: 16px; }
    .track-list { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 12px; }
    .track-hint { font-size: 12px; color: var(--meta); }
    .preview { text-align: center; padding: 12px; background: #000; border-radius: 8px; margin-top: 4px; }
    .preview span { display: inline-block; padding: 6px 12px; border-radius: 6px; }

    .os-auth { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--meta); margin-bottom: 12px; }
    .os-dot { width: 9px; height: 9px; border-radius: 50%; background: #666; }
    .os-dot.ok { background: #00b478; box-shadow: 0 0 5px rgba(0,180,120,.6); } .os-dot.err { background: #ff6b7a; }
    .os-search { display: flex; gap: 8px; margin-bottom: 10px; }
    .os-search input { flex: 1; min-width: 0; }
    .os-btn { background: linear-gradient(135deg, #00b478 0%, #008a5c 100%); border: 0; color: #fff; border-radius: 8px; padding: 8px 16px; cursor: pointer; font-weight: 600; font-size: 14px; }
    .os-btn:disabled { opacity: .5; cursor: default; }
    .os-status { font-size: 13px; min-height: 18px; margin-bottom: 8px; color: var(--meta); }
    .os-status.error { color: #ff6b7a; } .os-status.success { color: #00b478; } .os-status.loading { color: #9147ff; }
    .os-results { display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow: auto; }
    .os-item { display: flex; align-items: center; gap: 10px; background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.06); border-radius: 10px; padding: 8px 10px; }
    .os-item:hover { background: rgba(0,180,120,.1); border-color: rgba(0,180,120,.3); }
    .os-info { flex: 1; min-width: 0; }
    .os-name { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .os-meta { display: flex; gap: 10px; font-size: 12px; color: var(--meta); margin-top: 2px; }
    .os-lang { background: rgba(0,180,120,.25); color: #00e0a0; border-radius: 4px; padding: 0 6px; font-weight: 600; }
  `;

  const PLAYER_HTML = `
    <div class="wrap" id="wrap">
      <slot></slot>
      <div class="subtitle-overlay" id="subOverlay"><div class="subtitle-text" id="subText"></div></div>
      <div class="toast" id="toast"></div>
      <button class="btn-control back-btn" id="backBtn" title="Retour" style="display:none">${ICON.arrowL}</button>
      <div class="hold-badge" id="holdBadge">⏩ 2x</div>

      <div class="custom-controls" id="controls">
        <div class="progress-bar" id="bar">
          <div class="progress-filled" id="filled"></div>
          <div class="hover-time" id="hoverTime">0:00</div>
        </div>
        <div class="controls-row">
          <button class="btn-control" id="playBtn" title="Lecture / Pause (Espace)">${ICON.play}</button>
          <button class="btn-control" id="rwBtn" title="-10 s">${ICON.back}</button>
          <button class="btn-control" id="ffBtn" title="+10 s">${ICON.fwd}</button>
          <span class="time-display" id="time">0:00 / 0:00</span>
          <span class="spacer"></span>
          <div class="volume-container">
            <button class="btn-control" id="muteBtn" title="Muet (M)">${ICON.vol}</button>
            <input type="range" class="volume-slider" id="vol" min="0" max="100" value="100">
          </div>
          <div class="custom-speed-dropdown" id="qualityControl">
            <button class="speed-select-btn" id="qualityBtn" aria-haspopup="menu" aria-expanded="false">Qualité · Auto</button>
            <div class="speed-options-menu" id="qualityMenu" role="menu" aria-label="Qualité vidéo"></div>
          </div>
          <div class="custom-speed-dropdown">
            <button class="speed-select-btn" id="speedBtn"><span id="speedVal">1x</span><span>▾</span></button>
            <div class="speed-options-menu" id="speedMenu">
              <div class="speed-option" data-speed="0.5">0.5x</div><div class="speed-option" data-speed="0.75">0.75x</div>
              <div class="speed-option active" data-speed="1">1x</div><div class="speed-option" data-speed="1.25">1.25x</div>
              <div class="speed-option" data-speed="1.5">1.5x</div><div class="speed-option" data-speed="2">2x</div>
            </div>
          </div>
          <button class="btn-control" id="pipBtn" title="Picture-in-Picture">${ICON.pip}</button>
          <button class="btn-control" id="ccBtn" title="Sous-titres (C : afficher / masquer)">${ICON.cc}</button>
          <button class="btn-control green" id="osBtn" title="OpenSubtitles">${ICON.os}</button>
          <button class="btn-control" id="setBtn" title="Paramètres">${ICON.gear}</button>
          <button class="btn-control" id="exitBtn" title="Revenir au lecteur d'origine (Alt+Maj+U)" style="display:none">${ICON.exit}</button>
          <button class="btn-control" id="fsBtn" title="Plein écran (F)">${ICON.expand}</button>
        </div>
      </div>

      <!-- MODAL : SOUS-TITRES -->
      <div class="modal-backdrop" id="subModal">
        <div class="modal">
          <div class="modal-head"><h2>${ICON.cc} Sous-titres</h2><button class="modal-close" data-close="subModal">×</button></div>
          <div class="row">
            <label class="pill" style="cursor:pointer">Charger un fichier SRT / VTT<input type="file" id="subFile" accept=".srt,.vtt" style="display:none"></label>
            <button class="pill" id="subToggle">CC</button>
          </div>
          <div class="file-info" id="subInfo"><span id="subName">Aucun fichier</span><button id="subRemove" title="Retirer">✕</button></div>
          <div id="trackBlock">
            <div class="row"><label>Pistes de la vidéo</label><span class="track-hint" id="trackHint">Recherche…</span></div>
            <div class="track-list" id="trackSubs"></div>
            <div id="audioBlock" style="display:none">
              <div class="row"><label>Langue audio</label></div>
              <div class="track-list" id="trackAudios"></div>
            </div>
            <div class="row"><button class="pill" id="mirrorBtn">Copier les sous-titres du site : On</button></div>
          </div>
          <div class="row"><label>Décalage</label>
            <button class="pill" data-delay="-500">-0.5</button><button class="pill" data-delay="-100">-0.1</button>
            <span class="val" id="delayVal">0.0s</span>
            <button class="pill" data-delay="100">+0.1</button><button class="pill" data-delay="500">+0.5</button>
            <button class="pill" data-delay="reset">Reset</button></div>
          <div class="row"><button class="pill active" id="syncBtn">Synchro auto (audio) : On</button>
            <button class="pill" id="syncNow">Resynchroniser</button>
            <button class="pill" id="syncClear">Effacer les corrections auto</button></div>
          <div class="track-hint" id="syncStatus" style="margin:-4px 0 12px"></div>
          <div class="row"><label>Taille</label><input type="range" id="sFont" min="12" max="72" value="24"><span class="val" id="sFontVal">24px</span></div>
          <div class="row"><label>Police</label>
            <select id="sFamily"><option value="Arial, sans-serif">Arial</option><option value="'Segoe UI', sans-serif">Segoe UI</option>
              <option value="Verdana, sans-serif">Verdana</option><option value="'Times New Roman', serif">Times New Roman</option>
              <option value="'Courier New', monospace">Courier New</option></select></div>
          <div class="row"><label>Couleur texte</label><input type="color" id="sColor" value="#ffffff">
            <label style="min-width:auto">Fond</label><input type="color" id="sBg" value="#000000"></div>
          <div class="row"><label>Opacité fond</label><input type="range" id="sOp" min="0" max="100" value="75"><span class="val" id="sOpVal">75%</span></div>
          <div class="row"><label>Position</label><select id="sPos"><option value="bottom">Bas</option><option value="top">Haut</option></select>
            <button class="pill" id="sShadow">Ombre : On</button></div>
          <div class="preview"><span id="sPreview">Exemple de sous-titre</span></div>
        </div>
      </div>

      <!-- MODAL : PARAMÈTRES -->
      <div class="modal-backdrop" id="setModal">
        <div class="modal">
          <div class="modal-head"><h2>${ICON.gear} Paramètres</h2><button class="modal-close" data-close="setModal">×</button></div>
          <div class="row"><label>Bouton ⏪ (secondes)</label><input type="number" id="stRewind" min="1" max="600" step="1" style="width:90px"></div>
          <div class="row"><label>Bouton ⏩ (secondes)</label><input type="number" id="stForward" min="1" max="600" step="1" style="width:90px"></div>
          <div class="row"><label>Flèches / molette (secondes)</label><input type="number" id="stFine" min="1" max="60" step="1" style="width:90px"></div>
          <div class="row"><label>Vitesse en maintenant Espace / clic</label>
            <select id="stHold"><option value="1.5">1.5x</option><option value="2">2x</option><option value="3">3x</option><option value="4">4x</option></select></div>
          <div class="row"><label>Appui long après (ms)</label><input type="number" id="stHoldMs" min="100" max="1500" step="50" style="width:90px"></div>
          <div class="row"><label>Masquer la barre après (s)</label><input type="number" id="stHide" min="1" max="15" step="1" style="width:90px"></div>
          <div class="row"><button class="pill" id="stReset">Valeurs par défaut</button></div>
        </div>
      </div>

      <!-- MODAL : OPENSUBTITLES -->
      <div class="modal-backdrop" id="osModal">
        <div class="modal">
          <div class="modal-head"><h2>${ICON.os} OpenSubtitles</h2><button class="modal-close" data-close="osModal">×</button></div>
          <div class="os-auth"><div class="os-dot" id="osDot"></div><span id="osLabel">Non connecté</span></div>
          <div class="os-search">
            <input type="text" id="osQuery" placeholder="Titre du film ou de la série…">
            <select id="osLang">
              <option value="en">English</option><option value="fr">Français</option><option value="es">Español</option><option value="de">Deutsch</option>
              <option value="it">Italiano</option><option value="pt">Português</option><option value="ru">Русский</option><option value="ar">العربية</option>
              <option value="zh-CN">中文</option><option value="ja">日本語</option><option value="ko">한국어</option><option value="nl">Nederlands</option>
              <option value="pl">Polski</option><option value="tr">Türkçe</option>
            </select>
            <button class="os-btn" id="osGo">Chercher</button>
          </div>
          <div class="os-status" id="osStatus"></div>
          <div class="os-results" id="osResults"></div>
        </div>
      </div>
    </div>
  `;
  /* ===================================================================== *
   *  SYNCHRO AUTOMATIQUE DES SOUS-TITRES PAR L'AUDIO
   *  Principe (comme ffsubsync) : on compare "où l'on parle" dans l'audio avec "où il y a un
   *  sous-titre" dans le fichier, et on cherche le décalage où les deux se superposent le mieux.
   *  Ce moteur ne touche pas au navigateur : il reçoit des mesures d'énergie et rend des décisions.
   * ===================================================================== */
  function createSyncEngine() {
    const BIN = 0.1;                       // 1 case = 100 ms
    const CAP = 360000;                    // 10 h de lecture mémorisées
    const GUARD = 3;                       // on ignore les dernières cases (pas encore complètes)
    const VALID_MIN = 0.06;                // durée d'audio minimale pour qu'une case compte

    // --- réglages (très prudents : mieux vaut ne rien corriger que corriger à tort) ---
    const ACQ_MIN = 600, ACQ_WIN = 1800, ACQ_STEP = 200, M_ACQ = 1200;      // verrouillage initial : dès 60 s d'audio, fenêtre qui grandit jusqu'à 180 s, ±120 s
    const TRK_WIN = 300, TRK_MIN = 200, TRK_STEP = 50, M_TRK = 200;         // suivi : fenêtre 30 s, ±20 s autour du décalage actuel
    const ACQ_Z = 5.0, ACQ_R = 0.15;                                         // significativité du pic (en "écarts-types" du bruit des autres décalages)
    const TRK_Z = 3.5, WIDE_Z = 4.5, BETTER = 0.25;                         // z du pic de remplacement ; il doit aussi battre la synchro actuelle d'au moins BETTER
    const MIN_SPEECH = 0.10, MIN_CUE = 0.08;
    const HEALTHY = 0.6;                                                     // la synchro actuelle est "saine" tant que sa corrélation reste >= 60 % de sa valeur habituelle
    const AGREE = 2, CHANGE = 4;                                             // en cases : <= 0,2 s = identique, >= 0,4 s = différent
    const CONFIRM_GAP = 60, CONFIRM_N = 3;                                   // 3 confirmations espacées d'au moins 6 s
    const DEGRADED_BEFORE_WIDE = 10;                                         // ~50 s de synchro dégradée sans piste nette => scan large

    const powSum = new Float64Array(CAP), powN = new Float64Array(CAP);
    let S = new Uint8Array(0), Spre = new Int32Array(1), hasCues = false;
    let maxBin = -1;
    let phase = 'idle';                    // idle | acquire | track
    let acquireAsSegment = false;
    let pending = null, cand = null, lastEval = -1e9, lastGoodBin = 0, degraded = 0, lastWide = -1e9, wideCand = null;
    let healthyR = [];                     // corrélations récentes de la synchro actuelle (quand elle est saine)
    let status = { code: 'idle', text: '', conf: 0 };

    const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
    const valid = (i) => i >= 0 && i < CAP && powN[i] >= VALID_MIN;
    const eDb = (i) => 10 * Math.log10(powSum[i] / powN[i] + 1e-12);

    function setStatus(code, text, conf) { status = { code: code, text: text, conf: conf || 0 }; }

    /* ---------- données ---------- */
    function setCues(cues, knownOffsets) {
      hasCues = !!(cues && cues.length);
      if (!hasCues) { S = new Uint8Array(0); Spre = new Int32Array(1); phase = 'idle'; setStatus('idle', ''); return; }
      let maxEnd = 0;
      cues.forEach((c) => { if (c.endTime > maxEnd) maxEnd = c.endTime; });
      const nb = Math.ceil(maxEnd / 100) + 400;
      S = new Uint8Array(nb);
      cues.forEach((c) => {
        const a = Math.max(0, Math.floor(c.startTime / 100)), b = Math.min(nb, Math.ceil(c.endTime / 100));
        for (let i = a; i < b; i++) S[i] = 1;
      });
      Spre = new Int32Array(nb + 1);
      for (let i = 0; i < nb; i++) Spre[i + 1] = Spre[i] + S[i];
      phase = knownOffsets ? 'track' : 'acquire';
      acquireAsSegment = false; pending = null; cand = null; degraded = 0; wideCand = null; lastEval = -1e9; healthyR = [];
      setStatus('listening', 'Écoute de l’audio…');
    }

    function pushBlock(tCenter, rms, dur) {
      const idx = Math.floor(tCenter * 10 + 1e-9);
      if (idx < 0 || idx >= CAP) return;
      powSum[idx] += rms * rms * dur; powN[idx] += dur;
      if (idx > maxBin) maxBin = idx;
    }

    const Sat = (i) => (i >= 0 && i < S.length ? S[i] : 0);
    const SpreAt = (i) => Spre[clamp(i, 0, S.length)];

    /* ---------- énergie -> probabilité de parole ---------- */
    function energyStats(endBin) {
      const arr = [];
      for (let i = Math.max(0, endBin - 1200); i <= endBin; i++) if (valid(i)) { const e = eDb(i); if (e > -90) arr.push(e); }
      if (arr.length < 200) return null;
      arr.sort((a, b) => a - b);
      return { floor: arr[Math.floor(arr.length * 0.10)], peak: arr[Math.floor(arr.length * 0.90)] };
    }

    // renvoie { p: Float32Array, ok: Uint8Array } pour les cases [k0, k1)
    function speechProb(k0, k1, st) {
      const K = k1 - k0, range = st.peak - st.floor;
      if (K <= 0 || range < 6) return null;
      const th = st.floor + 0.4 * range;
      const e = new Float32Array(K), ok = new Uint8Array(K), p = new Float32Array(K);
      for (let i = 0; i < K; i++) {
        if (valid(k0 + i)) { ok[i] = 1; e[i] = eDb(k0 + i); p[i] = clamp((e[i] - (th - 3)) / 6, 0, 1); }
      }
      // petits trous (<= 0,3 s) entre deux zones actives : on les comble
      for (let i = 1; i < K - 1; i++) {
        if (p[i] < 0.5 && ok[i]) {
          let j = i; while (j < K && p[j] < 0.5 && j - i < 4) j++;
          if (j < K && j - i <= 3 && p[j] >= 0.5 && p[i - 1] >= 0.5) { for (let q = i; q < j; q++) p[q] = 0.8; i = j; }
        }
      }
      // la parole fluctue beaucoup (syllabes), la musique tenue beaucoup moins : on pondère
      for (let i = 0; i < K; i++) {
        if (!ok[i]) continue;
        let n = 0, m = 0, m2 = 0;
        for (let q = Math.max(0, i - 10); q <= Math.min(K - 1, i + 10); q++) if (ok[q]) { n++; m += e[q]; m2 += e[q] * e[q]; }
        if (n < 5) continue;
        const sd = Math.sqrt(Math.max(0, m2 / n - (m / n) * (m / n)));
        p[i] *= 0.12 + 0.88 * clamp((sd - 2.5) / 5, 0, 1);
      }
      return { p: p, ok: ok };
    }

    /* ---------- corrélation fenêtre audio / activité des sous-titres ---------- */
    // décalage m (en cases) : l'audio de la case k correspond au sous-titre de la case k + m
    function corrScan(k0, k1, mMin, mMax, st, probeM) {
      const K = k1 - k0;
      const sp = speechProb(k0, k1, st);
      if (!sp) return null;
      const p = sp.p, ok = sp.ok;
      let nOk = 0, sum = 0, act = 0;
      for (let i = 0; i < K; i++) if (ok[i]) { nOk++; sum += p[i]; if (p[i] > 0.5) act++; }
      if (nOk < K * 0.85) return null;
      const speechFrac = act / nOk, mean = sum / nOk;
      if (speechFrac < MIN_SPEECH) return null;
      const pc = new Float32Array(K);
      let norm2 = 0;
      for (let i = 0; i < K; i++) if (ok[i]) { pc[i] = p[i] - mean; norm2 += pc[i] * pc[i]; }
      const normP = Math.sqrt(norm2);
      if (normP < 1e-6) return null;

      let best = -2, bm = 0;
      const size = mMax - mMin + 1, rs = new Float32Array(size);
      for (let m = mMin; m <= mMax; m++) {
        let dot = 0;
        const base = k0 + m;
        for (let i = 0; i < K; i++) { const pv = pc[i]; if (pv !== 0) dot += pv * Sat(base + i); }
        const sumS = SpreAt(base + K) - SpreAt(base);
        const varS = sumS - (sumS * sumS) / K;
        const r = varS > 1e-9 ? dot / (normP * Math.sqrt(varS)) : -2;
        rs[m - mMin] = r;
        if (r > best) { best = r; bm = m; }
      }
      if (best < -1) return null;
      let second = -2, n = 0, mu = 0, m2 = 0;
      for (let m = mMin; m <= mMax; m++) {
        const r = rs[m - mMin];
        if (Math.abs(m - bm) >= 15) { if (r > second) second = r; if (r > -1) { n++; mu += r; m2 += r * r; } }
      }
      const cueFrac = (SpreAt(k0 + bm + K) - SpreAt(k0 + bm)) / K;
      if (cueFrac < MIN_CUE) return null;
      // z : à quel point le meilleur décalage dépasse le "bruit" de tous les autres décalages essayés
      mu = n ? mu / n : 0;
      const sd = n > 10 ? Math.sqrt(Math.max(1e-8, m2 / n - mu * mu)) : 1;
      let rProbe = null;
      if (probeM !== undefined) { rProbe = -2; for (let m = probeM - 2; m <= probeM + 2; m++) if (m >= mMin && m <= mMax && rs[m - mMin] > rProbe) rProbe = rs[m - mMin]; }
      const res = { m: bm, r1: best, margin: best - (second < -1 ? 0 : second), z: (best - mu) / sd, speechFrac: speechFrac, cueFrac: cueFrac, rProbe: rProbe };
      if (api.debug) api.debug.push(Object.assign({ bin: k1, win: K }, res));
      return res;
    }

    // plus longue plage de cases valides qui se termine en `end` (au plus `maxLen`)
    function runStart(end, maxLen) {
      let s = end;
      while (s > 0 && end - s < maxLen && valid(s - 1)) s--;
      return s;
    }

    /* ---------- où commence exactement le nouveau décalage ? ---------- */
    function refineBoundary(oldM, newM, loBin, hiBin) {
      const r0 = Math.max(0, loBin - 150), r1 = hiBin + 150, K = r1 - r0;
      const st = energyStats(Math.min(maxBin, r1));
      const sp = st ? speechProb(r0, r1, st) : null;
      if (!sp || hiBin <= loBin) return (loBin + hiBin) / 2;
      let sum = 0, n = 0;
      for (let i = 0; i < K; i++) if (sp.ok[i]) { sum += sp.p[i]; n++; }
      const mean = n ? sum / n : 0;
      const mk = (m) => { let s = 0; for (let i = 0; i < K; i++) s += Sat(r0 + i + m); return s / K; };
      const mOld = mk(oldM), mNew = mk(newM);
      const pre = (m, mS) => { const a = new Float64Array(K + 1); for (let i = 0; i < K; i++) a[i + 1] = a[i] + (sp.ok[i] ? (sp.p[i] - mean) * (Sat(r0 + i + m) - mS) : 0); return a; };
      const aOld = pre(oldM, mOld), aNew = pre(newM, mNew);
      let best = -1e18, first = loBin, last = loBin;
      for (let B = loBin; B <= hiBin; B++) {
        const i = B - r0, sc = aOld[i] + (aNew[K] - aNew[i]);
        if (sc > best + 1e-9) { best = sc; first = B; last = B; } else if (Math.abs(sc - best) <= 1e-9) last = B;
      }
      return (first + last) / 2;     // plateau : on prend le milieu
    }

    /* ---------- cœur : appelé environ chaque seconde pendant la lecture normale ---------- */
    function tick(mediaTime, delayAt) {
      if (!hasCues) return null;
      const curBin = Math.min(Math.floor(mediaTime * 10) - GUARD, maxBin - GUARD);
      if (curBin < 0) return null;
      if (curBin < lastEval - 20) lastEval = curBin - 1;             // on a reculé dans la vidéo
      if (phase === 'acquire') return acquire(curBin);
      if (phase === 'track') return track(curBin, delayAt);
      return null;
    }

    function acquire(curBin) {
      if (curBin - lastEval < ACQ_STEP) return null;
      const k1 = curBin, k0 = runStart(k1, ACQ_WIN);
      const have = k1 - k0;
      if (have < ACQ_MIN) { setStatus('listening', 'Écoute de l’audio… ' + Math.round(have / 10) + ' s / ' + Math.round(ACQ_MIN / 10) + ' s'); return null; }
      lastEval = curBin;
      const st = energyStats(k1);
      if (!st) { setStatus('listening', 'Écoute de l’audio…'); return null; }
      if (st.peak - st.floor < 6) { setStatus('weak', 'Audio trop plat pour être analysé'); return null; }
      const res = corrScan(k0, k1, -M_ACQ, M_ACQ, st);
      if (!res) { setStatus('weak', 'Pas assez de dialogues pour l’instant'); return null; }
      if (res.r1 >= ACQ_R && res.z >= ACQ_Z) {
        pending = (pending && Math.abs(pending.m - res.m) <= 3) ? { m: res.m, n: pending.n + 1, r: res.r1 } : { m: res.m, n: 1, r: res.r1 };
        if (pending.n >= 2) {
          phase = 'track'; lastGoodBin = k1; degraded = 0; cand = null; healthyR = [res.r1];
          const d = res.m * 100, conf = Math.round(clamp(40 + (res.z - ACQ_Z) * 8, 40, 99));
          setStatus('locked', 'Synchronisé avec l’audio', conf);
          const out = acquireAsSegment ? { kind: 'segment', t: k0 * BIN, d: d, conf: conf } : { kind: 'base', d: d, conf: conf };
          acquireAsSegment = false; pending = null;
          return out;
        }
        setStatus('listening', 'Vérification…', Math.round(res.r1 * 100));
      } else { pending = null; setStatus('weak', 'Aucune correspondance nette pour l’instant'); }
      return null;
    }

    const median = (a) => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 0; };

    function track(curBin, delayAt) {
      if (curBin - lastEval < TRK_STEP) return null;
      const k1 = curBin, k0 = runStart(k1, TRK_WIN);
      if (k1 - k0 < TRK_MIN) return null;
      lastEval = curBin;
      const st = energyStats(k1);
      if (!st || st.peak - st.floor < 6) { setStatus('weak', 'Audio trop plat pour être analysé'); return null; }
      const curM = Math.round(delayAt(((k0 + k1) / 2) * BIN) / 100);
      const res = corrScan(k0, k1, curM - M_TRK, curM + M_TRK, st, curM);
      if (!res) return null;                                         // pas assez de dialogues : on ne conclut rien
      const base = healthyR.length ? median(healthyR) : 0.4;
      const healthy = res.rProbe >= HEALTHY * base && res.rProbe >= 0.12;
      if (healthy) {                                                 // la synchro actuelle tient toujours : on ne touche à rien
        lastGoodBin = k1; cand = null; degraded = 0; wideCand = null;
        healthyR.push(res.rProbe); if (healthyR.length > 15) healthyR.shift();
        setStatus('locked', 'Synchronisé avec l’audio', Math.round(clamp(40 + (res.z - 3) * 8, 40, 99)));
        return null;
      }
      // la synchro actuelle s'est dégradée : y a-t-il un autre décalage nettement meilleur, confirmé plusieurs fois ?
      degraded++;
      const diff = Math.abs(res.m - curM);
      if (res.z >= TRK_Z && res.r1 >= HEALTHY * base && res.r1 - res.rProbe >= BETTER && diff >= CHANGE) {
        if (cand && Math.abs(cand.m - res.m) <= 3) {
          if (k1 - cand.lastBin >= CONFIRM_GAP) { cand.n++; cand.lastBin = k1; }
        } else cand = { m: res.m, n: 1, lastBin: k1, firstStart: k0, oldM: curM };
        if (cand.n >= CONFIRM_N) return commit(cand, res, curBin);
        setStatus('checking', 'Décalage détecté, vérification… (' + cand.n + '/' + CONFIRM_N + ')', Math.round(res.r1 * 100));
        return null;
      }
      if (degraded >= DEGRADED_BEFORE_WIDE && curBin - lastWide >= 600) {   // rien de net près de l'ancien décalage : scan large
        lastWide = curBin;
        const w0 = runStart(k1, ACQ_WIN);
        if (k1 - w0 >= ACQ_MIN) {
          const wres = corrScan(w0, k1, -M_ACQ, M_ACQ, st, curM);
          if (wres && wres.z >= WIDE_Z && wres.r1 >= HEALTHY * base && wres.r1 - wres.rProbe >= BETTER && Math.abs(wres.m - curM) >= 10) {
            if (wideCand && Math.abs(wideCand.m - wres.m) <= 3) wideCand.n++; else wideCand = { m: wres.m, n: 1, lastBin: k1, firstStart: w0, oldM: curM };
            if (wideCand.n >= 2) return commit(wideCand, wres, curBin);
          }
        }
      }
      setStatus('weak', 'Synchro douteuse, analyse en cours…');
      return null;
    }

    function commit(c, res, curBin) {
      const lo = Math.max(0, lastGoodBin - 20), hi = Math.max(lo + 1, Math.min(curBin, c.firstStart + 150));
      const Bbin = refineBoundary(c.oldM, c.m, lo, hi);
      cand = null; wideCand = null; degraded = 0; lastGoodBin = curBin; healthyR = [res.r1];
      const conf = Math.round(clamp(40 + (res.z - TRK_Z) * 8, 40, 99));
      setStatus('locked', 'Recalé sur l’audio', conf);
      return { kind: 'segment', t: Bbin * BIN, d: c.m * 100, conf: conf };
    }

    const api = {
      debug: null,
      setCues: setCues, pushBlock: pushBlock, tick: tick,
      forceAcquire() { phase = hasCues ? 'acquire' : 'idle'; acquireAsSegment = true; pending = null; cand = null; healthyR = []; lastEval = -1e9; setStatus('listening', 'Nouvelle analyse…'); },
      markTrack() { if (hasCues && phase === 'acquire') { phase = 'track'; } },
      noteManual() { cand = null; wideCand = null; pending = null; degraded = 0; healthyR = []; },
      setStatus: setStatus,
      status() { return status; },
      phase() { return phase; }
    };
    return api;
  }

  /* ===================================================================== *
   *  MESURE DE L'AUDIO (sans toucher à la lecture : captureStream, rien n'est réémis)
   * ===================================================================== */
  function createAudioProbe(v, onBlock, onState) {
    const SAFE = typeof v.captureStream === 'function' && /Chrome|Edg\//.test(navigator.userAgent);
    const LATENCY = 0.15;                                    // retard moyen du circuit de capture (secondes)
    let ctx = null, proc = null, running = false, unreadable = false, everSignal = false, playedNoSignal = 0;
    let lastCT = null, lastWall = 0, retry = null, graph = [];

    function cleanup() {
      graph.forEach((n) => { try { n.disconnect(); } catch (e) {} });
      graph = [];
      if (proc) { try { proc.onaudioprocess = null; } catch (e) {} }
      if (ctx) { try { ctx.close(); } catch (e) {} }
      ctx = null; proc = null; running = false; lastCT = null;
    }

    function start() {
      if (running || unreadable) return;
      if (!SAFE) { onState('unsupported'); return; }
      try {
        const stream = v.captureStream();
        const tracks = stream.getAudioTracks();
        if (!tracks.length) { onState('waiting'); if (!retry) retry = setTimeout(() => { retry = null; start(); }, 2000); return; }
        const AC = window.AudioContext || window.webkitAudioContext;
        ctx = new AC();
        const src = ctx.createMediaStreamSource(new MediaStream(tracks));
        const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 300; hp.Q.value = 0.707;
        const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3400; lp.Q.value = 0.707;
        proc = ctx.createScriptProcessor(2048, 1, 1);
        const mute = ctx.createGain(); mute.gain.value = 0;        // la branche d'analyse ne fait aucun bruit
        src.connect(hp); hp.connect(lp); lp.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
        graph = [src, hp, lp, proc, mute];
        proc.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0), n = input.length, dur = n / ctx.sampleRate;
          let sum = 0;
          for (let i = 0; i < n; i++) sum += input[i] * input[i];
          const rms = Math.sqrt(sum / n), now = performance.now(), ct = v.currentTime;
          // saut / coupure : la mesure de ce bloc n'est pas fiable
          let jump = false;
          if (lastCT !== null && Math.abs((ct - lastCT) - (now - lastWall) / 1000) > 0.35) jump = true;
          lastCT = ct; lastWall = now;
          if (jump || v.paused || v.seeking || v.ended || v.playbackRate !== 1 || v.readyState < 3) return;
          if (rms > 1e-7) everSignal = true;
          else if (!everSignal && !v.muted && v.volume > 0) { playedNoSignal += dur; if (playedNoSignal > 15) { unreadable = true; onState('unreadable'); cleanup(); return; } }
          onBlock(ct - LATENCY - dur / 2, rms, dur);
        };
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        running = true;
        onState('listening');
      } catch (e) { cleanup(); onState('error'); }
    }

    return { start: start, stop() { if (retry) { clearTimeout(retry); retry = null; } cleanup(); }, state() { return unreadable ? 'unreadable' : (running ? 'listening' : 'idle'); } };
  }
  /* ===================================================================== *
   *  LE LECTEUR
   *  createPlayer(video, { seek: fn(t) })  ->  { host, destroy }
   * ===================================================================== */
  function installSeriesTimelineExtras(v,bar,hoverTime,opts,on,disposers) {
  const root=bar.getRootNode(),style=document.createElement('style');
  style.textContent=`
  .series-gap-band{position:absolute;top:0;height:100%;min-width:3px;background:#ff303c;z-index:7;pointer-events:none}
  .series-gap-marker{position:absolute;top:-12px;transform:translateX(-50%);width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:9px solid #ff303c;z-index:9;pointer-events:none}
  .series-seek-preview{position:absolute;bottom:24px;width:184px;transform:translateX(-50%);padding:4px;background:#111;border:1px solid #777;border-radius:7px;box-shadow:0 3px 15px #0009;z-index:12;pointer-events:none;text-align:center;font-size:12px;color:#fff}
  .series-seek-preview[hidden]{display:none!important}.series-seek-preview video{position:static!important;width:174px!important;height:98px!important;min-width:0!important;min-height:0!important;object-fit:contain;background:#000;display:block;margin:0 auto 3px;transform:none!important}
  .series-seek-preview video[hidden]{display:none!important}.series-seek-preview .series-preview-note{display:block;color:#ff6971;font-size:11px}
  `;
  root.append(style);
  const ranges=(opts.missingRanges||[]).filter(r=>Number.isFinite(r.start)&&r.end>r.start).sort((a,b)=>a.start-b.start);
  let markers=[],destroyed=false,previewHls=null,source='',timer=0,wanted=0,visible=false,loaded=false,tailStopped=false;
  const duration=()=>Number.isFinite(v.duration)&&v.duration>0?v.duration:Number(opts.duration)||0;
  const fmt=t=>{const n=Math.max(0,Math.floor(t));return Math.floor(n/60)+':'+String(n%60).padStart(2,'0');};
  const gapAt=t=>ranges.find(r=>t>=r.start-0.02&&t<r.end-0.02);
  function renderMarkers(){
    markers.forEach(e=>e.remove());markers=[];const d=duration();if(!d)return;
    for(const range of ranges){
      const band=document.createElement('span'),marker=document.createElement('span');
      band.className='series-gap-band';band.style.left=Math.min(100,range.start/d*100)+'%';band.style.width=Math.max(0,Math.min(d,range.end)-range.start)/d*100+'%';
      marker.className='series-gap-marker';marker.style.left=Math.min(100,range.start/d*100)+'%';marker.title='Passage manquant : '+fmt(range.start)+' – '+fmt(range.end);marker.setAttribute('aria-label',marker.title);
      bar.append(band,marker);markers.push(band,marker);
    }
  }
  on(v,'loadedmetadata',renderMarkers);on(v,'durationchange',renderMarkers);renderMarkers();
  function skipMissing(event){
    const gap=gapAt(v.currentTime)||(['waiting','stalled'].includes(event?.type)?ranges.find(r=>v.currentTime>=r.start-0.35&&v.currentTime<r.end):null);if(!gap)return;
    if(gap.end>=duration()-0.1){if(tailStopped)return;tailStopped=true;v.pause();v.currentTime=Math.max(0,gap.start-0.03);}
    else {tailStopped=false;v.currentTime=gap.end+0.03;}
  }
  if(ranges.length){on(v,'timeupdate',skipMissing);on(v,'waiting',skipMissing);on(v,'stalled',skipMissing);on(v,'seeking',()=>{if(!gapAt(v.currentTime))tailStopped=false;});}
  const box=document.createElement('div'),preview=document.createElement('video'),label=document.createElement('div'),note=document.createElement('span');
  box.className='series-seek-preview';box.hidden=true;note.className='series-preview-note';preview.muted=true;preview.defaultMuted=true;preview.playsInline=true;preview.preload='none';preview.controls=false;preview.setAttribute('aria-hidden','true');
  box.append(preview,label,note);bar.append(box);hoverTime.style.display='none';
  function fail(){preview.hidden=true;note.textContent='Aperçu indisponible';}
  function seekPreview(){
    if(!visible||destroyed||gapAt(wanted))return;
    try{if(preview.readyState){previewHls?.startLoad(wanted);preview.currentTime=wanted;}else loaded=false;}catch{fail();}
  }
  on(preview,'loadedmetadata',()=>{loaded=true;seekPreview();});
  on(preview,'seeked',()=>{if(visible&&!gapAt(wanted)){preview.hidden=false;note.textContent='';}});
  on(preview,'error',fail);
  async function showPreview(){
    if(!visible||destroyed)return;
    if(gapAt(wanted)){preview.hidden=true;note.textContent='Passage manquant';previewHls?.stopLoad();return;}
    let next=opts.playlist||opts.getPreviewSource?.()||v.currentSrc||v.src;
    if(!next||next.startsWith('blob:')){fail();return;}
    if(next!==source){
      previewHls?.destroy();previewHls=null;source=next;loaded=false;preview.hidden=true;note.textContent='Chargement…';
      if(/\.m3u8(?:[?#]|$)/i.test(next)&&window.Hls?.isSupported()){
        previewHls=new window.Hls({enableWorker:false,startLevel:0,maxBufferLength:4,maxMaxBufferLength:6,backBufferLength:0,startPosition:wanted});
        const current=previewHls;current.on(window.Hls.Events.ERROR,(_e,data)=>{if(data.fatal&&current===previewHls)fail();});current.loadSource(next);current.attachMedia(preview);
      }else if(!/\.m3u8(?:[?#]|$)/i.test(next)||preview.canPlayType('application/vnd.apple.mpegurl')){preview.preload='metadata';preview.src=next;preview.load();}
      else {fail();return;}
    }
    if(loaded||preview.readyState)seekPreview();
  }
  on(bar,'pointermove',event=>{
    const rect=bar.getBoundingClientRect(),d=duration();if(!d||!rect.width)return;
    visible=true;box.hidden=false;wanted=Math.min(Math.max(0,d-0.05),Math.max(0,(event.clientX-rect.left)/rect.width*d));
    box.style.left=Math.max(Math.min(96,rect.width/2),Math.min(rect.width-Math.min(96,rect.width/2),event.clientX-rect.left))+'px';
    label.textContent=fmt(wanted);clearTimeout(timer);
    if(gapAt(wanted)){preview.hidden=true;note.textContent='Passage manquant';previewHls?.stopLoad();}
    else {preview.hidden=true;note.textContent='Chargement…';timer=setTimeout(showPreview,160);}
  });
  on(bar,'pointerleave',()=>{visible=false;box.hidden=true;clearTimeout(timer);previewHls?.stopLoad();});
  disposers.push(()=>{destroyed=true;clearTimeout(timer);previewHls?.destroy();preview.pause();preview.removeAttribute('src');preview.load();box.remove();style.remove();markers.forEach(e=>e.remove());});
}


function qualityAttributes(line){
 const attrs={};for(const match of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g))attrs[match[1]]=match[2].replace(/^"|"$/g,'');return attrs;
}
function qualityUrl(value,base){
 const source=new URL(base),target=new URL(value,source);
 if(!['http:','https:'].includes(target.protocol))throw Error('Adresse HLS invalide.');
 if(target.origin===source.origin&&!target.searchParams.has('token')&&!target.searchParams.has('cast_token')){
  for(const name of ['cast_token','token'])if(source.searchParams.has(name)){target.searchParams.set(name,source.searchParams.get(name));break;}
 }
 return target.href;
}
function parseQualityMaster(text,url){
 if(!text.trimStart().startsWith('#EXTM3U'))throw Error('Cette adresse ne renvoie pas de playlist HLS.');
 const lines=text.trimStart().split(/\r?\n/),variants=[];
 for(let i=0;i<lines.length;i++)if(lines[i].trim().startsWith('#EXT-X-STREAM-INF:')){
  let next=i+1;while(next<lines.length&&!lines[next].trim())next++;
  if(!lines[next]||lines[next].trim().startsWith('#'))continue;
  const attrs=qualityAttributes(lines[i]),size=(attrs.RESOLUTION||'').match(/^(\d+)x(\d+)$/i),width=Number(size?.[1])||0,height=Number(size?.[2])||0,bw=Number(attrs['AVERAGE-BANDWIDTH']||attrs.BANDWIDTH)||0;
  const tier=width>=3800||height>=2000?2160:width>=2500||height>=1400?1440:width>=1900||height>=1050?1080:width>=1250||height>=700?720:height>=470?480:height>=350?360:height;
  variants.push({id:String(variants.length),line:i,uriLine:next,url:qualityUrl(lines[next].trim(),url),width,height,bw,label:(tier?tier+'p':attrs.NAME||'Qualité '+(variants.length+1))+(width?' · '+width+' × '+height:'')+(bw?' · '+(bw/1000000).toFixed(2)+' Mb/s':'')});
 }
 return {url,lines,variants};
}
function qualityManifest(master,selected){
 const keep=selected?master.variants.find(v=>v.id===selected.id):null;
 if(selected&&!keep)throw Error('Qualité non disponible.');
 const remove=new Set();if(keep)for(const variant of master.variants)if(variant.id!==keep.id){remove.add(variant.line);remove.add(variant.uriLine);}
 return master.lines.filter((line,index)=>!remove.has(index)&&!line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')).map(line=>{
  if(!line.trim())return line;
  if(!line.trim().startsWith('#'))return qualityUrl(line.trim(),master.url);
  return line.replace(/\bURI="([^"]+)"/g,(_match,uri)=>'URI="'+qualityUrl(uri,master.url)+'"');
 }).join('\n');
}
function createQualityController(video,options){
 let master=null,loading=null,engine=null,selected=null,destroyed=false,hasTakenOver=false,expectedSrc='',generation=0,guardTimer=0;
 const listeners=new Set(),emit=()=>{for(const fn of listeners)fn();};
 async function refresh(){
  if(master)return master.variants;if(loading)return loading;
  loading=(async()=>{const urls=[...new Set(options.candidates().filter(Boolean))].slice(0,12);let lastError;
   for(const url of urls){try{const result=await options.read(url),candidate=parseQualityMaster(result.text,result.url||url);if(candidate.variants.length){master=candidate;emit();return candidate.variants;}}catch(error){lastError=error;}}
   throw Error(lastError?'Impossible de lire les qualités de cette source.':'La playlist principale avec les qualités n’a pas encore été détectée. Laisse jouer la vidéo puis réessaie.');
  })().finally(()=>{loading=null;});return loading;
 }
 function loaderFor(Hls,text,base){const Default=Hls.DefaultConfig.loader;
  return class extends Default{
   load(context,config,callbacks){this.virtual=context.type==='manifest';this.qualityAborted=false;
    if(!this.virtual){context.url=qualityUrl(context.url,base);return super.load(context,config,callbacks);}
    this.context=context;const now=performance.now(),bytes=new TextEncoder().encode(text).length;
    Object.assign(this.stats,{loaded:bytes,total:bytes,chunkCount:1,aborted:false});Object.assign(this.stats.loading,{start:now,first:now,end:now});
    queueMicrotask(()=>{if(!this.qualityAborted)callbacks.onSuccess({url:base,data:text},this.stats,context,null);});
   }
   abort(){this.qualityAborted=true;if(this.virtual){this.stats.aborted=true;return;}return super.abort();}
  };
 }
 async function select(id){
  await refresh();if(destroyed)return;
  const choice=id==='auto'?null:master.variants.find(v=>v.id===id);if(id!=='auto'&&!choice)throw Error('Qualité non disponible.');
  if(!choice&&!hasTakenOver)return;
  const Hls=options.Hls();if(!Hls?.isSupported())throw Error('Le moteur HLS nécessaire au verrouillage n’est pas disponible.');
  let time=video.currentTime||0,playing=!video.paused&&!video.ended;const volume=video.volume,muted=video.muted,rate=video.playbackRate,seq=++generation;
  try{
  if(!hasTakenOver){options.takeOver();hasTakenOver=true;}
  engine?.destroy();selected=choice;expectedSrc='';
  const singleText=qualityManifest(master,choice);
  engine=new Hls({enableWorker:false,loader:loaderFor(Hls,singleText,master.url),startPosition:time,startLevel:0,capLevelToPlayerSize:false,abrEwmaDefaultEstimate:choice?.bw||5000000});
  const current=engine;
  current.on(Hls.Events.MEDIA_ATTACHED,()=>{if(seq!==generation)return;expectedSrc=video.src;current.loadSource(master.url);});
  current.on(Hls.Events.MANIFEST_PARSED,()=>{
   if(seq!==generation)return;
   if(choice){current.autoLevelCapping=0;current.currentLevel=0;current.loadLevel=0;current.nextLevel=0;}
   else{current.autoLevelCapping=-1;current.currentLevel=-1;}
   current.subtitleDisplay=false;video.volume=volume;video.muted=muted;video.playbackRate=rate;
   if(playing)video.play().catch(()=>{});emit();
  });
  current.on(Hls.Events.ERROR,(_event,error)=>{if(seq===generation&&error.fatal)options.message(choice?'Le flux '+choice.label.split(' · ')[0]+' est indisponible. Aucune qualité inférieure n’est chargée.':'Le flux HLS est indisponible.');});
  current.attachMedia(video);clearInterval(guardTimer);
  guardTimer=setInterval(()=>{
   if(destroyed||!engine||!selected||!expectedSrc)return;
   if(video.src===expectedSrc){time=video.currentTime||0;playing=!video.paused&&!video.ended;return;}
   expectedSrc='';options.message('Qualité verrouillée : reprise du flux choisi.');
   engine.config.startPosition=time;
   engine.detachMedia();engine.attachMedia(video);
  },1000);
  emit();options.message(choice?choice.label+' · verrouillée':'Qualité automatique');
  }catch(error){clearInterval(guardTimer);engine?.destroy();engine=null;selected=null;expectedSrc='';if(hasTakenOver){options.restore(time,playing);hasTakenOver=false;}emit();throw error;}
 }
 return {refresh,select,get engine(){return engine;},get selected(){return selected;},get label(){return selected?(selected.label.split(' · ')[0]+' 🔒'):'Auto';},subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},get previewSource(){return selected?.url||master?.url;},destroy(){const time=video.currentTime||0,playing=!video.paused;destroyed=true;++generation;clearInterval(guardTimer);engine?.destroy();engine=null;listeners.clear();if(hasTakenOver)options.restore(time,playing);}};
}


  function createPlayer(v, opts) {
    const origParent = v.parentNode, origNext = v.nextSibling;
    try {
      return buildPlayer(v, opts);
    } catch (err) {
      // quelque chose a planté : on remet la vidéo où elle était et on retire notre conteneur
      try { const h = document.getElementById('cp-host'); if (h) h.remove(); } catch (e) {}
      try { document.documentElement.removeAttribute('data-cp-active'); } catch (e) {}
      try { if (origParent) origParent.insertBefore(v, origNext && origNext.parentNode === origParent ? origNext : null); } catch (e) {}
      throw err;
    }
  }

  // Si le site (Disney+...) est en plein écran sur SON élément, notre lecteur serait invisible :
  // on sort de son plein écran et on remet le plein écran sur notre lecteur.
  function adoptFullscreen(host) {
    try {
      const fs = document.fullscreenElement;
      if (fs && fs !== host) document.exitFullscreen().then(() => host.requestFullscreen()).catch(() => {});
    } catch (e) {}
  }

  function buildPlayer(v, opts) {
    opts = opts || {};
    const settings = Object.assign({}, DEFAULT_SETTINGS, store.get('settings', {}));
    const saveSettings = () => store.set('settings', settings);
    const seekTo = opts.seek || ((t) => { v.currentTime = t; });
    const wasPlaying = !v.paused;

    /* ---------- conteneur + shadow DOM ---------- */
    const host = document.createElement('div');
    host.id = 'cp-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#000;margin:0;padding:0;border:0;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + PLAYER_CSS + '</style>' + PLAYER_HTML;
    const $ = (id) => shadow.getElementById(id);
    const wrap = $('wrap');

    document.documentElement.appendChild(host);
    // dit aux autres userscripts (molette / flèches ±1 s...) de se mettre en retrait : c'est ce lecteur qui gère
    document.documentElement.setAttribute('data-cp-active', '1');
    if (host.moveBefore && v.isConnected) host.moveBefore(v, null); else host.appendChild(v);                         // la vidéo passe dans le <slot> (reste dans le document)
    try { v.controls = false; v.removeAttribute('controls'); v.setAttribute('playsinline', ''); } catch (e) {}
    ['width', 'height', 'max-width', 'max-height'].forEach((p) => {});
    if (wasPlaying) setTimeout(() => { if (v.paused) v.play().catch(() => {}); }, 60);

    const disposers = [];
    const on = (target, ev, fn, o) => { target.addEventListener(ev, fn, o); disposers.push(() => target.removeEventListener(ev, fn, o)); };
    const every = (fn, ms) => { const id = setInterval(fn, ms); disposers.push(() => clearInterval(id)); return id; };

    /* ---------- petit message ---------- */
    let toastTimer = null;
    function toast(msg) {
      const t = $('toast');
      t.textContent = msg;
      t.classList.add('on');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
    }

    /* ---------- lecture / temps / volume ---------- */
    let dragging = false;
    const playBtn = $('playBtn'), muteBtn = $('muteBtn'), vol = $('vol'), timeEl = $('time'), filled = $('filled'), bar = $('bar');

    function togglePlay() { if (v.paused) v.play().catch(() => {}); else v.pause(); }
    function seekBy(d) {
      if (!isFinite(v.duration) || v.duration <= 0) return;
      seekTo(Math.max(0, Math.min(v.duration, v.currentTime + d)));
    }

    function updatePlayIcon() { playBtn.innerHTML = v.paused ? ICON.play : ICON.pause; }
    function updateTime() {
      const d = v.duration;
      timeEl.textContent = fmtTime(v.currentTime) + ' / ' + (isFinite(d) ? fmtTime(d) : 'LIVE');
      if (!dragging) filled.style.width = (isFinite(d) && d > 0 ? (v.currentTime / d) * 100 : 0) + '%';
    }
    function updateVolume() {
      muteBtn.innerHTML = (v.muted || v.volume === 0) ? ICON.mute : ICON.vol;
      muteBtn.classList.toggle('muted', v.muted || v.volume === 0);
      vol.value = v.muted ? 0 : Math.round(v.volume * 100);
    }

    on(playBtn, 'click', togglePlay);
    on($('rwBtn'), 'click', () => seekBy(-settings.rewind));
    on($('ffBtn'), 'click', () => seekBy(settings.forward));
    function refreshSeekTitles() { $('rwBtn').title = '-' + settings.rewind + ' s'; $('ffBtn').title = '+' + settings.forward + ' s'; }
    refreshSeekTitles();
    on(muteBtn, 'click', () => { v.muted = !v.muted; if (!v.muted && v.volume === 0) v.volume = 0.5; });
    on(vol, 'input', () => { v.volume = vol.value / 100; v.muted = vol.value == 0; store.set('volume', v.volume); });
    ['play', 'pause', 'ended'].forEach((e) => on(v, e, updatePlayIcon));
    ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked'].forEach((e) => on(v, e, updateTime));
    on(v, 'volumechange', updateVolume);
    const savedVol = store.get('volume', null);
    if (savedVol !== null) { try { v.volume = savedVol; } catch (e) {} }
    updatePlayIcon(); updateTime(); updateVolume();

    /* ---------- barre de progression (clic + glisser) ---------- */
    const ratioFromEvent = (e) => { const r = bar.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); };
    on(bar, 'pointerdown', (e) => {
      if (!isFinite(v.duration)) return;
      dragging = true;
      try { bar.setPointerCapture(e.pointerId); } catch (x) {}
      filled.style.width = ratioFromEvent(e) * 100 + '%';
    });
    on(bar, 'pointermove', (e) => {
      const r = ratioFromEvent(e);
      const ht = $('hoverTime');
      ht.textContent = fmtTime(r * (v.duration || 0));
      ht.style.left = r * 100 + '%';
      if (dragging) filled.style.width = r * 100 + '%';
    });
    on(bar, 'pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      if (isFinite(v.duration)) seekTo(ratioFromEvent(e) * v.duration);
    });

    installSeriesTimelineExtras(v,bar,$('hoverTime'),opts,on,disposers);
    const qualityMenu=$('qualityMenu'),qualityButton=$('qualityBtn');
    if(opts.quality){
      const paintQuality=()=>{qualityButton.textContent='Qualité · '+opts.quality.label;};
      disposers.push(opts.quality.subscribe(paintQuality));disposers.push(()=>opts.quality.destroy());paintQuality();
      on(qualityButton,'click',async event=>{
        event.stopPropagation();const open=qualityMenu.classList.toggle('open');qualityButton.setAttribute('aria-expanded',String(open));if(!open)return;
        qualityMenu.textContent='Recherche des qualités…';
        try{const qualities=await opts.quality.refresh();qualityMenu.textContent='';
          for(const item of [{id:'auto',label:'Auto'},...qualities.slice().sort((a,b)=>b.height-a.height||b.width-a.width||b.bw-a.bw)]){
            const button=document.createElement('button');button.type='button';button.className='speed-option';button.textContent=item.label;
            button.style.cssText='display:block;width:100%;border:0;background:transparent;color:inherit;text-align:left;font:inherit';button.setAttribute('role','menuitemradio');
            const selected=opts.quality.selected?.id||'auto';button.setAttribute('aria-checked',String(item.id===selected));button.classList.toggle('active',item.id===selected);
            button.onclick=async e=>{e.stopPropagation();qualityButton.disabled=true;try{await opts.quality.select(item.id);qualityMenu.classList.remove('open');qualityButton.setAttribute('aria-expanded','false');paintQuality();}catch(error){toast(error.message);}finally{qualityButton.disabled=false;}};qualityMenu.append(button);
          }
        }catch(error){qualityMenu.textContent=error.message;}
      });
      on(wrap,'click',()=>{qualityMenu.classList.remove('open');qualityButton.setAttribute('aria-expanded','false');});
    }else $('qualityControl').hidden=true;
    /* ---------- vitesse ---------- */
    const speedMenu = $('speedMenu');
    on($('speedBtn'), 'click', (e) => { e.stopPropagation(); speedMenu.classList.toggle('open'); });
    speedMenu.querySelectorAll('.speed-option').forEach((o) => on(o, 'click', () => {
      v.playbackRate = parseFloat(o.dataset.speed);
      speedMenu.classList.remove('open');
    }));
    on(v, 'ratechange', () => {
      $('speedVal').textContent = v.playbackRate + 'x';
      speedMenu.querySelectorAll('.speed-option').forEach((o) => o.classList.toggle('active', parseFloat(o.dataset.speed) === v.playbackRate));
    });
    on(wrap, 'click', () => speedMenu.classList.remove('open'));

    /* ---------- PiP / plein écran ---------- */
    on($('pipBtn'), 'click', async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else await v.requestPictureInPicture();
      } catch (e) { toast('Picture-in-Picture indisponible ici'); }
    });
    function toggleFullscreen() {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else host.requestFullscreen().catch(() => toast('Plein écran refusé par cette page'));
    }
    on($('fsBtn'), 'click', toggleFullscreen);
    on(document, 'fullscreenchange', () => { $('fsBtn').innerHTML = document.fullscreenElement ? ICON.shrink : ICON.expand; });

    /* ---------- barre + souris qui disparaissent ---------- */
    let hideTimer = null;
    const modalOpen = () => !!shadow.querySelector('.modal-backdrop.open');
    function poke() {
      wrap.classList.add('show');
      wrap.classList.remove('idle');
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (v.paused || modalOpen() || speedMenu.classList.contains('open') || qualityMenu.classList.contains('open')) { poke(); return; }
        wrap.classList.remove('show');
        wrap.classList.add('idle');
      }, settings.hideDelay * 1000);
    }
    ['mousemove', 'mousedown', 'touchstart', 'keydown'].forEach((e) => on(wrap, e, poke, { passive: true }));
    on(wrap, 'mouseleave', () => { if (!v.paused && !modalOpen()) { wrap.classList.remove('show'); } });
    poke();

    /* ---------- maintien Espace / maintien du clic sur la vidéo = vitesse rapide ---------- */
    const holdBadge = $('holdBadge');
    let holdTimer = null, holding = false, prevRate = 1, spaceDown = false, suppressClick = false;
    function startHold() {
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (v.paused) return;                         // en pause : pas de vitesse rapide (relâcher = lecture)
        holding = true; prevRate = v.playbackRate; v.playbackRate = settings.holdRate;
        holdBadge.textContent = '⏩ ' + settings.holdRate + 'x'; holdBadge.classList.add('on');
      }, settings.holdMs);
    }
    function endHold() {
      clearTimeout(holdTimer);
      const was = holding;
      if (holding) { v.playbackRate = prevRate; holding = false; holdBadge.classList.remove('on'); }
      return was;
    }

    // clic sur la vidéo = lecture/pause ; maintenir = x2 ; double-clic = plein écran
    const isUiTarget = (e) => e.composedPath().some((n) => n && n.classList &&
      (n.classList.contains('custom-controls') || n.classList.contains('modal-backdrop') || n.classList.contains('back-btn')));
    // Ces écouteurs sont en phase de CAPTURE sur notre conteneur : ils passent avant ceux du lecteur d'origine
    // (qui font eux aussi lecture/pause au clic -> les deux s'annulaient). On bloque ensuite le clic pour lui.
    on(wrap, 'pointerdown', (e) => { if (e.button !== 0 || isUiTarget(e)) return; e.stopPropagation(); startHold(); }, true);
    const releasePtr = () => { if (endHold()) { suppressClick = true; setTimeout(() => { suppressClick = false; }, 400); } };
    on(wrap, 'pointerup', releasePtr, true); on(wrap, 'pointercancel', releasePtr, true); on(wrap, 'pointerleave', releasePtr, true);
    on(wrap, 'click', (e) => {
      if (isUiTarget(e)) return;
      e.stopPropagation();
      speedMenu.classList.remove('open');
      if (suppressClick) { suppressClick = false; return; }
      togglePlay();
    }, true);
    on(wrap, 'dblclick', (e) => { if (isUiTarget(e)) return; e.stopPropagation(); toggleFullscreen(); }, true);
    ['mousedown', 'mouseup', 'touchstart', 'touchend'].forEach((ev) =>
      on(wrap, ev, (e) => { if (!isUiTarget(e)) e.stopPropagation(); }, true));

    // petite taille (iframe) : boutons plus petits
    function checkSize() { wrap.classList.toggle('compact', host.clientWidth < 760); }
    on(window, 'resize', checkSize); checkSize();

    /* ---------- molette = ±1 s (sur la vidéo, pas dans les fenêtres) ---------- */
    let wheelAcc = 0, wheelLast = 0;
    on(wrap, 'wheel', (e) => {
      const p = e.composedPath();
      if (p.some((n) => n && n.classList && (n.classList.contains('modal-backdrop') || n.classList.contains('speed-options-menu')))) return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (!isFinite(v.duration) || v.duration <= 0) return;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 40; else if (e.deltaMode === 2) dy *= 800;
      if (!dy) return;
      e.preventDefault();
      const now = Date.now();
      if (now - wheelLast > 300) wheelAcc = 0;
      wheelLast = now;
      wheelAcc += dy;
      const steps = Math.trunc(wheelAcc / 100);
      if (!steps) return;
      wheelAcc -= steps * 100;
      seekBy(-Math.sign(steps) * Math.abs(steps) * settings.fine);   // molette vers le haut = avance
      // volontairement PAS de poke() : avancer / reculer ne doit pas faire apparaître la barre
    }, { passive: false });

    /* ---------- clavier ---------- */
    // Comme dans ton video_player.html : U = -0,1 s · O = +0,1 s · I = remise à zéro du décalage des sous-titres
    function nudgeDelay(d) {
      const sec = v.currentTime, i = segIndexAt(sec);
      subs.segs[i].d = d === null ? 0 : subs.segs[i].d + d;
      autoHoldUntil = Date.now() + 30000; syncEngine.noteManual();     // ta correction a la priorité : l'auto attend 30 s
      updateDelay(); renderSub(); persistSegs();                       // mémorisé pour cet épisode
      toast('Décalage des sous-titres : ' + fmtDelay(subs.segs[i].d));
    }

    function onKey(e) {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const t = e.composedPath()[0];
      const closedSubtitleField=/^[uio]$/i.test(e.key)&&t?.getRootNode?.()===shadow&&t.closest?.('.modal-backdrop')&&!t.closest('.modal-backdrop').classList.contains('open');
      if (isTypingEl(t)&&!closedSubtitleField) { if (e.key === 'Escape') closeModals(); return; }   // on écrit : on ne touche à rien

      if (e.key === ' ') {                          // appui court = lecture/pause ; maintenu = vitesse rapide
        e.preventDefault(); e.stopImmediatePropagation(); poke();
        if (!e.repeat && !spaceDown) { spaceDown = true; startHold(); }
        return;
      }
      let handled = true, quiet = false;     // quiet = ne pas faire apparaître la barre
      switch (e.key) {
        case 'k': case 'K': togglePlay(); break;
        case 'u': case 'U': nudgeDelay(-100); quiet = true; break;
        case 'o': case 'O': nudgeDelay(100); quiet = true; break;
        case 'i': case 'I': nudgeDelay(null); quiet = true; break;
        case 'ArrowRight': if (e.shiftKey) { handled = false; break; } seekBy(settings.fine); quiet = true; break;
        case 'ArrowLeft':  if (e.shiftKey) { handled = false; break; } seekBy(-settings.fine); quiet = true; break;
        case 'ArrowUp':   v.volume = Math.min(1, v.volume + 0.05); v.muted = false; break;
        case 'ArrowDown': v.volume = Math.max(0, v.volume - 0.05); break;
        case 'f': case 'F': toggleFullscreen(); break;
        case 'm': case 'M': v.muted = !v.muted; break;
        case 'c': case 'C': subs.enabled = !subs.enabled; store.set('sub_enabled', subs.enabled); renderSub(); toast(subs.enabled ? 'Sous-titres : activés' : 'Sous-titres : masqués'); break;
        case 'Escape': if (modalOpen()) closeModals(); else handled = false; break;
        default: handled = false;
      }
      if (handled) { e.preventDefault(); e.stopImmediatePropagation(); if (!quiet) poke(); }
    }
    function onKeyUp(e) {
      if (e.key !== ' ') return;
      if (isTypingEl(e.composedPath()[0])) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (!spaceDown) return;
      spaceDown = false;
      if (!endHold()) togglePlay();                 // relâché vite = simple pause / lecture
    }
    on(window, 'keydown', onKey, true);
    on(window, 'keyup', onKeyUp, true);
    on(window, 'blur', () => { if (spaceDown) { spaceDown = false; endHold(); } });

    // Quand tu écris dans nos champs, le site / le lecteur d'origine ne doit pas voir les touches
    // (sinon il détourne l'espace, les lettres, etc. et on ne peut plus taper)
    ['keydown', 'keyup', 'keypress'].forEach((ev) =>
      on(host, ev, (e) => { if (isTypingEl(e.composedPath()[0])) e.stopPropagation(); }));

    /* ====================================================================
     *  SOUS-TITRES  (même moteur que ton site)
     * ==================================================================== */
    const subs = {
      cues: [], enabled: store.get('sub_enabled', true), segs: [{ t: 0, d: 0 }], name: '',
      style: Object.assign({ fontSize: 24, fontFamily: 'Arial, sans-serif', color: '#ffffff', bgColor: '#000000',
        bgOpacity: 75, position: 'bottom', dropShadow: true, dropShadowStrength: 3 }, store.get('sub_style', {}))
    };
    const subOverlay = $('subOverlay'), subText = $('subText');

    // Décalage par morceaux : un décalage à partir du début, puis un nouveau après chaque coupure (pub...)
    function segIndexAt(sec) {
      const a = subs.segs; let lo = 0, hi = a.length - 1, r = 0;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (a[mid].t <= sec) { r = mid; lo = mid + 1; } else hi = mid - 1; }
      return r;
    }
    const delayAt = (sec) => subs.segs[segIndexAt(sec)].d;
    const persistSegs = () => saveSegsForPage(subs.segs);
    const fmtDelay = (d) => (d >= 0 ? '+' : '') + (d / 1000).toFixed(1) + ' s';
    const syncEngine = createSyncEngine();
    let syncOn = store.get('sync_on', true), autoHoldUntil = 0, probe = null, probeState = '';

    function applySubStyle() {
      const s = subs.style, bg = hexToRgba(s.bgColor, s.bgOpacity / 100);
      const shadowCss = s.dropShadow
        ? s.dropShadowStrength + 'px ' + s.dropShadowStrength + 'px ' + s.dropShadowStrength + 'px rgba(0,0,0,.9), -1px -1px ' + s.dropShadowStrength + 'px rgba(0,0,0,.5), 1px 1px ' + s.dropShadowStrength + 'px rgba(0,0,0,.5)'
        : 'none';
      [subText, $('sPreview')].forEach((el) => {
        el.style.fontFamily = s.fontFamily; el.style.color = s.color; el.style.background = bg; el.style.textShadow = shadowCss;
      });
      subText.style.fontSize = s.fontSize + 'px';
      $('sPreview').style.fontSize = Math.min(s.fontSize, 20) + 'px';
      subOverlay.classList.toggle('top', s.position === 'top');
    }

    // sous-titres "copiés" : texte que le lecteur d'origine du site est en train d'afficher
    let mirrorOn = store.get('mirror_on', true);

    function renderSub() {
      if (!subs.enabled) { subOverlay.style.display = 'none'; subText.textContent = ''; return; }
      let text = '';
      if (subs.cues.length) {
        const tNow = v.currentTime, t = Math.round(tNow * 1000) + delayAt(tNow);
        text = subs.timeline.textAt(t);
      } else if (mirrorOn && opts.liveCaption) {
        try { text = opts.liveCaption() || ''; } catch (e) { text = ''; }
      }
      if (text) { subText.textContent = text; subOverlay.style.display = 'flex'; }
      else { subText.textContent = ''; subOverlay.style.display = 'none'; }
    }
    every(renderSub, 100);
    ['seeking','seeked','timeupdate','loadedmetadata'].forEach(event=>on(v,event,()=>{updateDelay();renderSub();}));

    function setSubs(cues, name, raw, lang, persist) {
      subs.timeline=createSubtitleTimeline(cues);subs.cues=subs.timeline.cues;subs.name=name;subs.segs=[{t:0,d:0}];subs.enabled=true;
      syncEngine.setCues(subs.cues, false); autoHoldUntil = 0;
      store.set('sub_enabled', true);
      $('subInfo').style.display = 'flex';
      $('subName').textContent = name + ' (' + cues.length + ' lignes)';
      updateDelay(); renderSub();
      if (persist && raw) saveSubsForPage(name, raw, lang);
    }

    function updateDelay() { const d = delayAt(v.currentTime); $('delayVal').textContent = (d >= 0 ? '+' : '') + (d / 1000).toFixed(1) + 's'; }

    // fenêtres
    const openModal = (id) => { shadow.getElementById(id).classList.add('open'); poke(); };
    function closeModals() { shadow.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.remove('open')); }
    shadow.querySelectorAll('[data-close]').forEach((b) => on(b, 'click', () => shadow.getElementById(b.dataset.close).classList.remove('open')));
    shadow.querySelectorAll('.modal-backdrop').forEach((m) => on(m, 'click', (e) => { if (e.target === m) m.classList.remove('open'); }));
    on($('ccBtn'), 'click', () => openModal('subModal'));

    // paramètres (saut des boutons, flèches/molette, vitesse maintenue, délai de la barre)
    const stMap = [['stRewind', 'rewind'], ['stForward', 'forward'], ['stFine', 'fine'], ['stHoldMs', 'holdMs'], ['stHide', 'hideDelay']];
    function refreshSettingsUI() {
      stMap.forEach((p) => { $(p[0]).value = settings[p[1]]; });
      $('stHold').value = String(settings.holdRate);
      refreshSeekTitles();
    }
    stMap.forEach((p) => on($(p[0]), 'input', () => {
      const n = parseFloat($(p[0]).value);
      if (isFinite(n) && n > 0) { settings[p[1]] = n; saveSettings(); refreshSeekTitles(); }
    }));
    on($('stHold'), 'change', () => { settings.holdRate = parseFloat($('stHold').value); saveSettings(); });
    on($('stReset'), 'click', () => { Object.assign(settings, DEFAULT_SETTINGS); saveSettings(); refreshSettingsUI(); });
    on($('setBtn'), 'click', () => openModal('setModal'));
    refreshSettingsUI();

    /* ---------- pistes déjà présentes dans la vidéo d'origine : sous-titres + langues audio ---------- */
    let activeTrackId = null;
    const trackCtx = {
      toast: toast,
      clearCues: () => { subs.cues = []; subs.name = ''; $('subInfo').style.display = 'none'; syncEngine.setCues([], false); renderSub(); }
    };

    async function loadFromTextTrack(tt) {
      const initialMode = tt.mode;
      try {
        if (tt.mode === 'disabled') tt.mode = 'hidden';
        for (let i = 0; i < 24; i++) {
          if (tt.cues?.length) break;
          // Some HLS players request captions only when the track is set to showing.
          if (i === 2 && !tt.cues?.length) tt.mode = 'showing';
          await sleep(250);
        }
        const cues = Array.from(tt.cues || []).filter(cue => typeof cue.text === 'string')
          .map(cue => ({ startTime: cue.startTime * 1000, endTime: cue.endTime * 1000, text: cue.text }))
          .sort((a, b) => a.startTime - b.startTime);
        if (!cues.length) return false;
        setSubs(cues, tt.label || tt.language || 'Sous-titres', null, tt.language, false);
        return true;
      } finally {
        tt.mode = initialMode === 'showing' ? 'hidden' : initialMode;
      }
    }

    async function loadFromTrackEl(el) {
      if (el.src) {
        try { return await loadSubFile(el.src, el.label || el.srclang || 'Sous-titres', el.srclang); }
        catch (error) {
          if (el.track && await loadFromTextTrack(el.track)) return true;
          throw error;
        }
      }
      return el.track ? loadFromTextTrack(el.track) : false;
    }

    function nativeTracks() {
      const subsOut = [], audiosOut = [];
      const seen = new Set();
      try {
        Array.from(v.querySelectorAll('track')).forEach((el, i) => {
          if (!/^(subtitles|captions)$/i.test(el.kind || 'subtitles')) return;
          seen.add(el.track);
          subsOut.push({ id: 'el' + i, label: el.label || el.srclang || ('Sous-titres ' + (i + 1)), lang: el.srclang || '', select: () => loadFromTrackEl(el) });
        });
        Array.from(v.textTracks || []).forEach((tt, i) => {
          if (!/^(subtitles|captions)$/i.test(tt.kind) || seen.has(tt)) return;
          subsOut.push({ id: 'tt' + i, label: tt.label || tt.language || ('Sous-titres ' + (i + 1)), lang: tt.language || '', select: () => loadFromTextTrack(tt) });
        });
      } catch (e) {}
      try {
        if (v.audioTracks && v.audioTracks.length) {
          Array.from(v.audioTracks).forEach((a, i) => audiosOut.push({
            id: 'at' + i, label: a.label || a.language || ('Audio ' + (i + 1)), lang: a.language || '', active: !!a.enabled,
            select: () => { Array.from(v.audioTracks).forEach((x, j) => { x.enabled = (j === i); }); }
          }));
        }
      } catch (e) {}
      return { subs: subsOut, audios: audiosOut };
    }

    async function loadSubFile(url, label, lang) {
      const resource = await fetchSubtitleResource(url);
      const cues = /^\s*#EXTM3U/.test(resource.text)
        ? await fetchHlsSubtitles(resource.url, null, resource)
        : parseSubtitle(resource.text, resource.url);
      if (!cues.length) throw new Error('Fichier de sous-titres illisible.');
      setSubs(cues, label, null, lang, false);
      return true;
    }

    async function networkTracks() {
      const out = [];
      try {
        subtitleFileUrls().forEach((u, i) => {
          const info = labelFromUrl(u);
          out.push({ id: 'net' + i + '|' + u, label: info.label, lang: info.lang, select: () => loadSubFile(u, info.label, info.lang) });
        });
      } catch (e) {}
      try {
        const masters = resourceUrls().filter((u) => /\.m3u8(\?|#|$)/i.test(u)).slice(0, 10);
        for (const m of masters) {
          const list = await hlsSubtitleInfo(m);
          list.forEach((t) => out.push({
            id: 'hls|' + t.uri, label: t.name, lang: t.lang,
            select: async () => {
              toast('Chargement des sous-titres…');
              const cues = await fetchHlsSubtitles(t.uri, (d, n) => toast('Sous-titres : ' + d + ' / ' + n));
              if (!cues.length) { toast('Sous-titres illisibles'); return false; }
              setSubs(cues, t.name, null, t.lang, false);
              return true;
            }
          }));
        }
      } catch (e) {}
      return out;
    }

    async function collectTracks() {
      const n = nativeTracks();
      let extra = null;
      if (opts.getTracks) { try { extra = await opts.getTracks(); } catch (e) { extra = null; } }
      let net = [];
      try { net = await networkTracks(); } catch (e) {}
      const grouped = new Map();
      for (const track of net.concat((extra && extra.subs) || [], n.subs)) {
        const key = (track.label || '').toLowerCase() + '|' + (track.lang || '').toLowerCase();
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(track);
      }
      const subsAll = [...grouped.values()].map(tracks => ({
        ...tracks[0],
        select: async ctx => {
          let failure;
          for (const track of tracks) {
            try { if (await track.select(ctx) !== false) return true; }
            catch (error) { failure = error; }
          }
          throw failure || new Error('Cette piste n’a pas pu être lue.');
        }
      }));
      return { subs: subsAll, audios: extra?.audios?.length ? extra.audios : n.audios };
    }

    function trackLabel(t) { return t.label + (t.lang && !new RegExp(t.lang, 'i').test(t.label) ? ' (' + t.lang + ')' : ''); }

    function fillTrackList(container, list, kind) {
      container.innerHTML = '';
      list.forEach((t) => {
        const b = document.createElement('button');
        b.className = 'pill' + ((kind === 'sub' ? activeTrackId === t.id : t.active) ? ' active' : '');
        b.textContent = trackLabel(t);
        b.addEventListener('click', async () => {
          b.disabled = true;
          try {
            if (kind === 'sub') {
              toast('Chargement : ' + t.label + '…');
              const ok = await t.select(trackCtx);
              if (ok !== false) { activeTrackId = t.id; subs.enabled = true; store.set('sub_enabled', true); toast('Sous-titres : ' + t.label); }
            } else {
              await t.select(trackCtx);
              toast('Langue audio : ' + t.label);
            }
          } catch (e) { toast(e.message || 'Impossible de changer de piste'); }
          b.disabled = false;
          refreshTracks();
        });
        container.appendChild(b);
      });
    }

    async function refreshTracks() {
      const { subs: sl, audios: al } = await collectTracks();
      fillTrackList($('trackSubs'), sl, 'sub');
      $('trackHint').textContent = sl.length ? '' : 'aucune piste intégrée détectée (le site affiche peut-être les siens : ils seront copiés)';
      $('audioBlock').style.display = al.length ? '' : 'none';
      fillTrackList($('trackAudios'), al, 'audio');
    }

    const refreshMirrorBtn = () => { $('mirrorBtn').textContent = 'Copier les sous-titres du site : ' + (mirrorOn ? 'On' : 'Off'); $('mirrorBtn').classList.toggle('active', mirrorOn); };
    on($('mirrorBtn'), 'click', () => { mirrorOn = !mirrorOn; store.set('mirror_on', mirrorOn); refreshMirrorBtn(); renderSub(); });
    refreshMirrorBtn();
    on($('ccBtn'), 'click', () => { refreshTracks(); });
    every(() => { if ($('subModal').classList.contains('open')) refreshTracks(); }, 4000);   // les lecteurs ajoutent souvent leurs pistes plus tard

    // si le lecteur d'origine avait déjà des sous-titres affichés et qu'on n'en a pas de mémorisés : on les garde
    setTimeout(async () => {
      if (subs.cues.length) return;
      try {
        const n = nativeTracks().subs;
        const tracks = Array.from(v.textTracks || []);
        const showing = tracks.findIndex((tt) => tt.mode === 'showing' && /^(subtitles|captions)$/i.test(tt.kind));
        if (showing >= 0 && n.length) {
          const match = n.find((x) => x.id === 'tt' + showing) || n[showing];
          if (match) { const ok = await match.select(trackCtx); if (ok !== false) activeTrackId = match.id; }
        }
      } catch (e) {}
    }, 1500);

    // bouton "revenir au lecteur d'origine"
    if (opts.onExit) {
      const exitBtn = $('exitBtn');
      exitBtn.style.display = 'flex';
      on(exitBtn, 'click', (e) => {
        e.stopPropagation();
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        opts.onExit();
      });
    }

    // bouton retour (haut gauche)
    if (opts.onBack) {
      const backBtn = $('backBtn');
      backBtn.style.display = 'flex';
      on(backBtn, 'click', (e) => {
        e.stopPropagation();
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        opts.onBack();
      });
    }

    // contrôles de la fenêtre "Sous-titres"
    on($('subFile'), 'change', async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const raw = decodeBuffer(await f.arrayBuffer());
      const cues = parseSubtitle(raw, f.name);
      if (!cues.length) { toast('Fichier de sous-titres illisible'); return; }
      setSubs(cues, f.name, raw, '', true);
      toast('Sous-titres chargés : ' + f.name);
    });
    on($('subToggle'), 'click', () => { subs.enabled = !subs.enabled; store.set('sub_enabled', subs.enabled); renderSub(); });
    on($('subRemove'), 'click', () => { subs.cues = []; subs.name = ''; $('subInfo').style.display = 'none'; store.set(subKey(), null); renderSub(); });
    shadow.querySelectorAll('[data-delay]').forEach((b) => on(b, 'click', () => {
      nudgeDelay(b.dataset.delay==='reset'?null:parseInt(b.dataset.delay,10));
    }));

    const bindStyle = (id, key, num, suffix, valId) => {
      const el = $(id);
      el.value = subs.style[key];
      if (valId) $(valId).textContent = subs.style[key] + suffix;
      on(el, 'input', () => {
        subs.style[key] = num ? parseFloat(el.value) : el.value;
        if (valId) $(valId).textContent = subs.style[key] + suffix;
        store.set('sub_style', subs.style); applySubStyle();
      });
    };
    bindStyle('sFont', 'fontSize', true, 'px', 'sFontVal');
    bindStyle('sFamily', 'fontFamily', false);
    bindStyle('sColor', 'color', false);
    bindStyle('sBg', 'bgColor', false);
    bindStyle('sOp', 'bgOpacity', true, '%', 'sOpVal');
    bindStyle('sPos', 'position', false);
    const shBtn = $('sShadow');
    const refreshShadowBtn = () => { shBtn.textContent = 'Ombre : ' + (subs.style.dropShadow ? 'On' : 'Off'); shBtn.classList.toggle('active', subs.style.dropShadow); };
    on(shBtn, 'click', () => { subs.style.dropShadow = !subs.style.dropShadow; store.set('sub_style', subs.style); refreshShadowBtn(); applySubStyle(); });
    refreshShadowBtn(); applySubStyle();

    /* ====================================================================
     *  SYNCHRO AUTOMATIQUE PAR L'AUDIO
     * ==================================================================== */
    function applyProposal(p) {
      const before = delayAt(p.kind === 'base' ? 0 : p.t);
      if (p.kind === 'base') subs.segs = [{ t: 0, d: p.d }];
      else {
        const at = Math.max(0, p.t);
        subs.segs = subs.segs.filter((x) => Math.abs(x.t - at) > 3);
        subs.segs.push({ t: at, d: p.d });
        subs.segs.sort((a, b) => a.t - b.t);
      }
      persistSegs(); updateDelay(); renderSub();
      if (Math.abs(p.d - before) >= 250) {
        toast(p.kind === 'base'
          ? 'Sous-titres synchronisés avec l’audio : ' + fmtDelay(p.d)
          : 'Sous-titres recalés sur l’audio : ' + fmtDelay(p.d) + ' (à partir de ' + fmtTime(p.t) + ')');
      }
      try { console.debug('[CP-Sync]', p); } catch (e) {}
    }

    function syncStatusText() {
      if (!syncOn) return 'Synchro auto désactivée (réglage manuel : U / O / I).';
      if (!subs.cues.length) return 'Charge d’abord des sous-titres (fichier ou OpenSubtitles) : la synchro auto s’en occupera.';
      if (probeState === 'unsupported') return 'Synchro auto indisponible dans ce navigateur (il faut Chrome ou Edge). Réglage manuel : U / O / I.';
      if (probeState === 'unreadable') return 'Audio illisible sur cette source (protégée ou coupée) : synchro auto impossible. Réglage manuel : U / O / I.';
      if (probeState === 'error') return 'Impossible d’écouter l’audio de cette source. Réglage manuel : U / O / I.';
      if (v.paused) return 'En pause. ' + (syncEngine.status().text || '');
      if (Date.now() < autoHoldUntil) return 'Ta correction manuelle est prise en compte ; la synchro auto reprend dans quelques secondes.';
      const st = syncEngine.status();
      return (st.text || 'Écoute de l’audio…') + (st.conf ? ' (fiabilité ' + st.conf + ' %)' : '');
    }
    function refreshSyncUI() {
      $('syncBtn').textContent = 'Synchro auto (audio) : ' + (syncOn ? 'On' : 'Off');
      $('syncBtn').classList.toggle('active', syncOn);
      if ($('subModal').classList.contains('open')) { $('syncStatus').textContent = syncStatusText(); updateDelay(); }
    }

    every(() => {
      refreshSyncUI();
      if (!syncOn || !subs.enabled || !subs.cues.length) return;
      if (v.paused || v.seeking || v.ended || v.playbackRate !== 1) return;
      if (!probe) probe = createAudioProbe(v, (tm, rms, dur) => syncEngine.pushBlock(tm, rms, dur), (st) => { probeState = st; });
      probe.start();                                                   // sans effet s'il tourne déjà
      if (probeState === 'unreadable' || probeState === 'unsupported' || probeState === 'error') return;
      if (Date.now() < autoHoldUntil) return;
      const prop = syncEngine.tick(v.currentTime, delayAt);
      if (prop) applyProposal(prop);
    }, 1000);

    on($('syncBtn'), 'click', () => {
      syncOn = !syncOn; store.set('sync_on', syncOn);
      if (!syncOn && probe) { probe.stop(); probe = null; probeState = ''; }
      refreshSyncUI(); toast('Synchro auto : ' + (syncOn ? 'activée' : 'désactivée'));
    });
    on($('syncNow'), 'click', () => {
      if (!subs.cues.length) { toast('Charge d’abord des sous-titres'); return; }
      if (!syncOn) { syncOn = true; store.set('sync_on', true); }
      autoHoldUntil = 0; syncEngine.forceAcquire(); refreshSyncUI(); toast('Nouvelle analyse de l’audio…');
    });
    on($('syncClear'), 'click', () => {
      subs.segs = [{ t: 0, d: 0 }]; persistSegs(); syncEngine.setCues(subs.cues, false);
      updateDelay(); renderSub(); toast('Corrections automatiques effacées');
    });

    /* ====================================================================
     *  OPENSUBTITLES (fenêtre)
     * ==================================================================== */
    const osStatus = $('osStatus'), osResults = $('osResults'), osGo = $('osGo'), osQuery = $('osQuery'), osLang = $('osLang');
    const setOsStatus = (msg, type) => { osStatus.textContent = msg; osStatus.className = 'os-status' + (type ? ' ' + type : ''); };

    function guessQuery() {
      let t = (document.title || '').replace(/\s*[-|•·–—]\s*.*$/, '').replace(/\b(watch|free|online|hd|1080p|720p|stream(ing)?)\b/ig, '').trim();
      return t.length > 2 ? t : '';
    }
    osLang.value = store.get('os_lang', 'en');
    osQuery.value = store.get('os_query', '') || guessQuery();

    // vrai titre de la série + saison + épisode (donné par ton site, ou lu sur la page Netflix/Disney+/Prime)
    let osMeta = null, osAutoText = '', osTouched = false;
    function buildQueryText(info) {
      if (info.type === 'tv' && info.season && info.episode) return info.title + ' season ' + info.season + ' episode ' + info.episode;
      return info.title + (info.year ? ' ' + info.year : '');
    }
    async function loadInfo() {
      if (!opts.getInfo) return null;
      try { return await opts.getInfo(); } catch (e) { return null; }
    }
    async function prefillFromInfo() {
      const info = await loadInfo();
      if (!info || !info.title) return;
      osMeta = info;
      osAutoText = buildQueryText(info);
      if (!osTouched) { osQuery.value = osAutoText; store.set('os_query', osAutoText); }
    }
    prefillFromInfo();      // dès le départ, pour que ce soit déjà prêt à l'ouverture

    async function osConnect() {
      $('osDot').className = 'os-dot'; $('osLabel').textContent = 'Connexion…';
      try {
        const tk = await osLogin(false);
        $('osDot').className = 'os-dot ok'; $('osLabel').textContent = 'Connecté : ' + tk.name;
        return true;
      } catch (err) {
        $('osDot').className = 'os-dot err'; $('osLabel').textContent = 'Connexion échouée';
        setOsStatus('Erreur de connexion : ' + err.message, 'error');
        return false;
      }
    }
    on($('osBtn'), 'click', () => { openModal('osModal'); osConnect(); prefillFromInfo(); setTimeout(() => osQuery.focus(), 50); });

    async function doSearch() {
      const q = osQuery.value.trim();
      if (!q) { setOsStatus('Entre un titre à chercher.', 'error'); return; }
      store.set('os_query', q); store.set('os_lang', osLang.value);
      osGo.disabled = true; osResults.innerHTML = '';
      setOsStatus('Recherche…', 'loading');
      try {
        if (!(await osConnect())) { osGo.disabled = false; return; }
        const data = await osSearch(q, osLang.value, (osMeta && q === osAutoText) ? osMeta : null);
        if (!data.data || !data.data.length) { setOsStatus('Aucun sous-titre trouvé. Essaie un autre titre ou une autre langue.', 'error'); osGo.disabled = false; return; }
        setOsStatus(data.data.length + ' sous-titre(s) trouvé(s)', 'success');
        renderResults(data.data.slice(0, 20));
      } catch (err) { setOsStatus('Erreur de recherche : ' + err.message, 'error'); }
      osGo.disabled = false;
    }
    on(osGo, 'click', doSearch);
    on(osQuery, 'keydown', (e) => {
      osTouched = true;
      if (e.key === 'Enter') { doSearch(); return; }
      // un autre script / le site a bloqué la touche (ex. la barre d'espace) : on l'écrit nous-mêmes
      if (e.defaultPrevented && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) insertAtCursor(osQuery, e.key);
    });
    on(osQuery, 'input', () => { osTouched = true; });

    function renderResults(items) {
      osResults.innerHTML = '';
      items.forEach((it) => {
        const a = it.attributes || {}, f = a.files && a.files[0];
        if (!f || !f.file_id) return;
        const row = document.createElement('div'); row.className = 'os-item';
        const info = document.createElement('div'); info.className = 'os-info';
        const name = document.createElement('div'); name.className = 'os-name';
        name.textContent = a.release || f.file_name || 'Unknown'; name.title = name.textContent;
        const meta = document.createElement('div'); meta.className = 'os-meta';
        const lang = document.createElement('span'); lang.className = 'os-lang'; lang.textContent = (a.language || '?').toUpperCase();
        const dl = document.createElement('span'); dl.textContent = '↓ ' + (a.download_count || 0).toLocaleString();
        meta.append(lang, dl);
        if (a.ratings) { const r = document.createElement('span'); r.textContent = '★ ' + parseFloat(a.ratings).toFixed(1); meta.append(r); }
        info.append(name, meta);
        const btn = document.createElement('button'); btn.className = 'os-btn'; btn.textContent = '⬇ Charger';
        btn.addEventListener('click', async () => {
          btn.disabled = true; btn.textContent = '…';
          setOsStatus('Téléchargement du sous-titre…', 'loading');
          try {
            const res = await osDownload(f.file_id);
            const cues = parseSubtitle(res.text, res.name);
            if (!cues.length) throw new Error('Fichier illisible');
            setSubs(cues, res.name, res.text, a.language, true);
            btn.textContent = '✓ Chargé';
            setOsStatus('✓ Sous-titres chargés (ils se rechargeront tout seuls sur cet épisode)', 'success');
            toast('Sous-titres chargés : ' + res.name);
            setTimeout(() => shadow.getElementById('osModal').classList.remove('open'), 700);
          } catch (err) { setOsStatus('Erreur de téléchargement : ' + err.message, 'error'); btn.textContent = '⬇ Charger'; }
          btn.disabled = false;
        });
        row.append(info, btn); osResults.appendChild(row);
      });
    }

    // sous-titres déjà choisis pour cette page ? on les remet
    const remembered = loadSubsForPage();
    if (remembered && remembered.raw) {
      const cues = parseSubtitle(remembered.raw, remembered.name);
      if (cues.length) {
        setSubs(cues, remembered.name, null, remembered.lang, false);
        let segs = loadSegsForPage();
        if (!Array.isArray(segs) || !segs.length) {                     // ancien format : un seul décalage
          const old = Number(store.get('subdelay:' + subKey(), 0)) || 0;
          segs = [{ t: 0, d: old }];
        }
        subs.segs = segs.filter((x) => x && isFinite(x.t) && isFinite(x.d)).sort((a, b) => a.t - b.t);
        if (!subs.segs.length || subs.segs[0].t > 0) subs.segs.unshift({ t: 0, d: 0 });
        syncEngine.setCues(cues, subs.segs.length > 1 || subs.segs[0].d !== 0);
        updateDelay();
      }
    }

    /* ---------- nettoyage ---------- */
    function destroy() {
      try { if (probe) probe.stop(); } catch (e) {}
      disposers.forEach((d) => { try { d(); } catch (e) {} });
      try { host.remove(); } catch (e) {}
      try { document.documentElement.removeAttribute('data-cp-active'); } catch (e) {}
    }
    toast('Mon lecteur activé — Espace : lecture · C : sous-titres · molette / flèches : ±1 s');
    return { host: host, destroy: destroy, video: v, toast: toast };
  }
  /* ===================================================================== *
   *  BOUTON "MON LECTEUR"  (petit onglet sur le bord droit : on ne remplace
   *  l'interface d'origine QUE quand tu cliques dessus)
   * ===================================================================== */
  function createLauncher(onClick) {
    const host = document.createElement('div');
    host.id = 'cp-launcher';
    host.style.cssText = 'position:fixed;top:38%;right:0;z-index:2147483646;margin:0;padding:0;border:0;';
    const sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML = `
      <style>
        .tab { all: initial; font-family: Inter, Arial, sans-serif; display: flex; align-items: center; gap: 8px;
          background: linear-gradient(135deg, #9147ff, #6a2fd1); color: #fff; border: 1px solid rgba(255,255,255,.25); border-right: 0;
          border-radius: 12px 0 0 12px; padding: 10px 14px 10px 12px; font-size: 13px; font-weight: 600; cursor: pointer;
          box-shadow: 0 4px 16px rgba(0,0,0,.5); opacity: 0; transform: translateX(8px);
          transition: opacity .3s, transform .3s; pointer-events: none; }
        .tab.show { opacity: 1; transform: none; pointer-events: auto; }
        .tab:hover { background: linear-gradient(135deg, #a970ff, #7c3ce6); }
        .dot { width: 9px; height: 9px; border-radius: 50%; background: #f5a623; flex: none; }
        .dot.ok { background: #00e08a; box-shadow: 0 0 6px #00e08a; }
        .dot.err { background: #ff6b7a; }
      </style>
      <button class="tab" id="tab" title="Remplacer l'interface par la tienne (Alt+Maj+U)"><span class="dot" id="dot"></span><span id="lbl">Mon lecteur</span></button>`;
    const tab = sh.getElementById('tab'), dot = sh.getElementById('dot'), lbl = sh.getElementById('lbl');
    document.documentElement.appendChild(host);

    let hideTimer = null, hovering = false;
    function show() {
      tab.classList.add('show');
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { if (!hovering) tab.classList.remove('show'); }, 3500);
    }
    const onMove = () => show();
    document.addEventListener('mousemove', onMove, true);
    tab.addEventListener('mouseenter', () => { hovering = true; show(); });
    tab.addEventListener('mouseleave', () => { hovering = false; show(); });
    tab.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
    // Si le site passe en plein écran sur SON élément (Disney+...), tout ce qui est en dehors disparaît :
    // le bouton doit alors vivre à l'intérieur de cet élément pour rester visible.
    function placeInFullscreen() {
      let fs = document.fullscreenElement;
      while (fs && fs.shadowRoot && fs.shadowRoot.fullscreenElement) fs = fs.shadowRoot.fullscreenElement;
      const target = (fs && fs !== host && fs.tagName !== 'VIDEO') ? fs : document.documentElement;
      if (host.parentNode !== target) { try { target.appendChild(host); } catch (e) {} }
    }
    const onFs = () => { placeInFullscreen(); show(); };
    document.addEventListener('fullscreenchange', onFs);
    placeInFullscreen();
    show();   // visible dès l'apparition pour que tu le remarques

    return {
      setReady(ready) {
        if (dot.classList.contains('err')) return;
        dot.classList.toggle('ok', !!ready);
        lbl.textContent = ready ? 'Mon lecteur ✓' : 'Mon lecteur (chargement…)';
      },
      setError(msg) { dot.className = 'dot err'; lbl.textContent = msg; show(); },
      click() { onClick(); },
      remove() {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('fullscreenchange', onFs);
        clearTimeout(hideTimer);
        try { host.remove(); } catch (e) {}
      }
    };
  }

  /* ===================================================================== *
   *  MODE "SCALP" : au clic sur le bouton, on garde la <video> et on supprime
   *  tout le reste de la page.
   * ===================================================================== */
  let player = null, launcher = null, observer = null, candidate = null;
  let removedNodes = [];                 // tout ce qu'on a retiré de la page (pour pouvoir la remettre)
  let savedStyles = null;                // styles <html>/<body> d'origine
  let activeVideo = null, vParent = null, vNext = null;

  // titre / saison / épisode : c'est ton site (index.html) qui les connaît, on les lui demande
  function getInfoFromParent() {
    return new Promise((resolve) => {
      let done = false;
      const h = (e) => {
        const d = e.data;
        if (d && d.source === 'cp-info') { done = true; window.removeEventListener('message', h); resolve(d.title ? d : null); }
      };
      window.addEventListener('message', h);
      try { window.top.postMessage({ source: 'cp-need-info' }, '*'); } catch (e) {}
      setTimeout(() => { if (!done) { window.removeEventListener('message', h); resolve(null); } }, 1500);
    });
  }

  // titre / saison / épisode : d'abord à partir de l'adresse du lecteur (rien à modifier dans ton site),
  // sinon on demande à ta page (si elle répond)
  let infoCache = null;
  async function getInfo() {
    if (infoCache) return infoCache;
    for (const href of [location.href, document.referrer]) {
      const parsed = href ? parseEmbedUrl(href) : null;
      if (parsed) {
        try { const info = await tmdbInfo(parsed); if (info) { infoCache = info; return info; } } catch (e) {}
      }
    }
    const fromParent = await getInfoFromParent();
    if (fromParent) infoCache = fromParent;
    return fromParent;
  }

  // sous-titres que le lecteur d'origine affiche lui-même : on les copie dans NOTRE affichage
  const captions = makeCaptionReader(() => pickVideo() || candidate);

  // bouton retour : demande à ton site de fermer le lecteur
  function goBack() { try { window.top.postMessage({ source: 'cp-back' }, '*'); } catch (e) {} }

  function pickVideo() {
    let best = null, bestArea = 0;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      const playing = !v.paused && !v.ended && v.readyState >= 2;
      const score = area + (playing ? 1e9 : 0);
      if ((area >= 200 * 120 || playing) && score > bestArea && (v.currentSrc || v.src || v.srcObject || v.readyState > 0)) { best = v; bestArea = score; }
    });
    return best;
  }

  function strip(host, v) {
    const killable = (n) => n !== host && !/^(SCRIPT|STYLE|LINK|NOSCRIPT|HEAD|BODY)$/.test(n.nodeName) && n.id !== 'cp-launcher';
    const take = (n) => {
      if (removedNodes.length < 4000) removedNodes.push({ node: n, parent: n.parentNode, next: n.nextSibling });
      n.remove();
    };
    document.querySelectorAll('body > *, html > *').forEach((n) => { if (killable(n)) take(n); });
    document.querySelectorAll('video').forEach((x) => { if (x !== v) take(x); });
    try {
      if (!savedStyles) savedStyles = { html: document.documentElement.style.cssText, body: document.body ? document.body.style.cssText : '' };
      document.documentElement.style.cssText += ';background:#000 !important;overflow:hidden !important;';
      if (document.body) document.body.style.cssText += ';margin:0 !important;background:#000 !important;overflow:hidden !important;';
    } catch (e) {}
  }

  let originalVideoAttributes = [];
  let qualityController=null;
  function qualityEngines(video){
    const engines=new Set();for(const name of ['hls','hlsPlayer','hlsInstance','player','__seriesMediaTracks'])try{const item=unsafeWindow[name];for(const value of [item,item?.hls,item?.hlsInstance,item?.engine])if(value?.media===video&&typeof value.stopLoad==='function')engines.add(value);}catch{}return [...engines];
  }
  async function readQualityPlaylist(url){
    const cached=window.__seriesCapturedHls?.().find(item=>item.url===url&&item.text);if(cached)return {text:cached.text,url};
    let error;try{const response=await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(8000)});if(response.ok){const text=await response.text();if(text.length<=2*1024*1024&&text.trimStart().startsWith('#EXTM3U'))return {text,url:response.url||url};}}catch(e){error=e;}
    const response=await gmRequest({url,headers:{Referer:location.href,Origin:location.origin}});
    if(response.status<200||response.status>=300||!response.responseText?.trimStart().startsWith('#EXTM3U'))throw error||Error('Playlist HLS indisponible.');
    return {text:response.responseText,url:response.finalUrl||url};
  }
  function setupQualityController(video){
    const originals=qualityEngines(video).map(engine=>({engine,url:engine.url})),adapters=sourceTrackAdapters.map(adapter=>({adapter,item:adapter.getPlaylistItem?.()})),originalSrc=video.currentSrc||video.src;
    return createQualityController(video,{
      Hls:()=>window.__seriesQualityHls||window.Hls,
      candidates:()=>{
        const captured=(window.__seriesCapturedHls?.()||[]).sort((a,b)=>Number(b.master)-Number(a.master)||b.at-a.at).map(item=>item.url);
        return [...originals.map(item=>item.url),...captured,...resourceUrls().filter(url=>/\.m3u8(?:[?#]|$)/i.test(url)).reverse(),originalSrc].filter(url=>/^https?:/i.test(url));
      },
      read:readQualityPlaylist,
      message:text=>player?.toast(text),
      takeOver:()=>{for(const {engine} of originals){try{engine.stopLoad();engine.detachMedia();}catch{}}for(const {adapter} of adapters)try{adapter.pause?.(true);adapter.stop?.();}catch{}},
      restore:(time,playing)=>{
        let restored=false;
        for(const {engine,url} of originals)try{engine.attachMedia(video);if(url)engine.loadSource(url);engine.startLoad(time);restored=true;}catch{}
        if(!restored)for(const {adapter,item} of adapters)try{if(item&&adapter.load){adapter.once?.('firstFrame',()=>adapter.seek?.(time));adapter.load(item);adapter.play?.(playing);restored=true;break;}}catch{}
        if(!restored&&originalSrc)try{video.src=originalSrc;video.currentTime=time;}catch{}
        if(playing)video.play().catch(()=>{});
      }
    });
  }
  function engage() {
    if (player) return;
    const v = pickVideo() || candidate;
    if (!v) { if (launcher) launcher.setError('Aucune vidéo trouvée'); return; }
    activeVideo = v; vParent = v.parentNode; vNext = v.nextSibling;
    sourceTrackAdapters = captureSourceTracks(v);
    qualityController=setupQualityController(v);
    originalVideoAttributes = ['controls', 'playsinline'].map(name => [name, v.getAttribute(name)]);
    removedNodes = []; savedStyles = null;
    try {
      player = createPlayer(v, { quality:qualityController,getPreviewSource: () => qualityController?.previewSource || resourceUrls().find(u => /\.m3u8(?:[?#]|$)/i.test(u)), getInfo: getInfo, onBack: goBack, onExit: exitToOriginal, getTracks: getTracks, liveCaption: captions.read });
    } catch (err) {
      console.error('[Custom Player]', err);
      qualityController?.destroy();qualityController=null;player = null; activeVideo = null;
      if (launcher) launcher.setError('Erreur : ' + ((err && err.message) || err));
      return;
    }
    if (launcher) { launcher.remove(); launcher = null; }
    const host = player.host;
    adoptFullscreen(host);
    captions.freeze();      // on garde en mémoire les conteneurs de sous-titres avant de vider la page
    strip(host, v);

    let timer = null;
    observer = new MutationObserver(() => {
      if (timer) return;
      timer = setTimeout(() => {          // au plus une passe toutes les 400 ms (évite de ralentir la vidéo)
        timer = null;
        if (!host.isConnected) document.documentElement.appendChild(host);   // la page a remplacé son contenu
        if (v.parentNode !== host) host.appendChild(v);                      // le lecteur d'origine a repris sa vidéo
        strip(host, v);
      }, 400);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Revenir au lecteur d'origine : on remet la page telle qu'elle était, la pastille réapparaît ensuite toute seule
  function exitToOriginal() {
    if (!player) return;
    try { if (observer) observer.disconnect(); } catch (e) {}
    observer = null;
    const list = removedNodes.splice(0).reverse();          // on remet dans l'ordre inverse du retrait
    list.forEach((r) => { try { if (r.parent) r.parent.insertBefore(r.node, r.next && r.next.parentNode === r.parent ? r.next : null); } catch (e) {} });
    try {                                                    // la vidéo retrouve sa place d'origine (déplacement d'un seul coup : pas de pause)
      const p = (vParent && vParent.isConnected) ? vParent : (document.body || document.documentElement);
      const next = vNext && vNext.parentNode === p ? vNext : null;
      if (p.moveBefore && activeVideo.isConnected) p.moveBefore(activeVideo, next); else p.insertBefore(activeVideo, next);
      for (const [name,value] of originalVideoAttributes) { if (value === null) activeVideo.removeAttribute(name); else activeVideo.setAttribute(name,value); }
    } catch (e) {}
    try { player.destroy(); } catch (e) {}
    player = null;qualityController=null;
    try {
      if (savedStyles) {
        document.documentElement.style.cssText = savedStyles.html;
        if (document.body) document.body.style.cssText = savedStyles.body;
      }
    } catch (e) {}
    captions.unfreeze();
    activeVideo = null; vParent = null; vNext = null; savedStyles = null;
  }

  // Capture les moteurs avant que leur conteneur soit retiré de la page.
  let sourceTrackAdapters = [];
  function captureSourceTracks(video) {
    const adapters = [];
    const bridge = unsafeWindow.__seriesMediaTracks;
    if (bridge?.video === video) adapters.push(bridge);
    try {
      if (typeof unsafeWindow.jwplayer === 'function') {
        const jw = unsafeWindow.jwplayer();
        const container = jw?.getContainer?.();
        if (jw && (!container || container.contains(video))) adapters.push(jw);
      }
    } catch {}
    const engines = new Set();
    for (const name of ['hls', 'hlsPlayer', 'hlsInstance', 'player']) {
      try {
        const value = unsafeWindow[name];
        for (const engine of [value, value?.hls, value?.hlsInstance]) {
          if (engine?.media === video && Array.isArray(engine.audioTracks)) engines.add(engine);
        }
      } catch {}
    }
    if (!adapters.length) for (const engine of engines) adapters.push({
      getAudioTracks: () => engine.audioTracks,
      getCurrentAudioTrack: () => engine.audioTrack,
      setCurrentAudioTrack: index => { engine.audioTrack = index; }
    });
    return adapters;
  }
  async function getTracks() {
    const out = { subs: [], audios: [] };
    if(qualityController?.engine){const engine=qualityController.engine;
      out.audios=engine.audioTracks.map((track,index)=>({id:'locked-audio-'+index,label:track.name||track.lang||'Audio '+(index+1),lang:track.lang||'',active:engine.audioTrack===index,select:()=>{engine.audioTrack=index;}}));
    }
    for (let adapterIndex = 0; adapterIndex < sourceTrackAdapters.length; adapterIndex++) {
      const engine = sourceTrackAdapters[adapterIndex];
      try {
        if (typeof engine.getCaptionsList === 'function') {
          (engine.getCaptionsList() || []).forEach((track, index) => out.subs.push({
            id: 'source-sub-' + adapterIndex + '-' + index, label: track.label || track.name || ('Sous-titres ' + index), lang: track.language || track.lang || '',
            select: ctx => { ctx.clearCues(); engine.setCurrentCaptions(index); }
          }));
        }
      } catch {}
      try {
        if (!out.audios.length && typeof engine.getAudioTracks === 'function' && typeof engine.setCurrentAudioTrack === 'function') {
          const current = engine.getCurrentAudioTrack?.() ?? -1;
          (engine.getAudioTracks() || []).forEach((track, index) => out.audios.push({
            id: 'source-audio-' + adapterIndex + '-' + index,
            label: track.name || track.label || track.language || track.lang || ('Audio ' + (index + 1)),
            lang: track.language || track.lang || '', active: index === current,
            select: () => engine.setCurrentAudioTrack(index)
          }));
        }
      } catch {}
    }
    return out;
  }

  /* ---- souris cachée pendant la lecture, même avec le lecteur d'origine de la source ---- */
  (function idleCursor() {
    const IDLE_MS = 3000, CLS = 'cp-idle-cursor', root = document.documentElement;
    const st = document.createElement('style');
    st.textContent = 'html.' + CLS + ', html.' + CLS + ' * { cursor: none !important; }';
    (document.head || root).appendChild(st);
    let t = null;
    const playing = () => { try { return Array.from(document.querySelectorAll('video')).some((x) => !x.paused && !x.ended && x.readyState > 2); } catch (e) { return false; } };
    const arm = () => {
      clearTimeout(t);
      root.classList.remove(CLS);
      t = setTimeout(() => { if (player) return; if (playing()) root.classList.add(CLS); else arm(); }, IDLE_MS);
    };
    ['mousemove', 'mousedown', 'wheel', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, arm, { passive: true, capture: true }));
    arm();
  })();

  window.__seriesCustomPlayer = Object.freeze({
    active: () => !!player,
    subtitleSources: () => sourceTrackAdapters.flatMap(engine => { try { return [...(engine.getPlaylistItem?.()?.tracks || []), ...(engine.getCaptionsList?.() || [])]; } catch { return []; } }),
    drainRequests: (limit = 4) => ({active: !!player, requests: networkQueue.splice(0, Math.max(0, Math.min(4, Number(limit) || 0)))}),
    completeRequest: completeNetwork,
    toggle() {
      if (player) exitToOriginal();
      else { candidate = pickVideo(); if (!candidate) return { active: false, found: false }; engage(); }
      return { active: !!player, found: true };
    }
  });

  // Alt + Maj + U = même chose que cliquer sur le bouton
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && (e.key === 'U' || e.key === 'u')) {
      if (player) { e.preventDefault(); e.stopImmediatePropagation(); exitToOriginal(); }
      else if (launcher) { e.preventDefault(); e.stopImmediatePropagation(); engage(); }
    }
  }, true);
})();
