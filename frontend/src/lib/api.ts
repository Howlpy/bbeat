export type Track = {
  id: number;
  title: string;
  artist_id: number;
  artist_name: string;
  album_id: number | null;
  album_title: string | null;
  album_year: number | null;
  genre: string | null;
  cover_url: string | null;
  track_number: number | null;
  disc_number: number | null;
  duration_ms: number | null;
  file_format: string | null;
  stream_url: string;
  source_url: string | null;
  liked?: boolean;
};

/** Una presencia "sonando ahora" en el feed en vivo del server. */
export type NowPlaying = {
  user_id: number;
  username: string;
  source: 'web' | 'subsonic';
  started_at: string;
  track: Track;
};

/** Resumen tipo Wrapped del usuario (GET /me/stats). */
export type MyStats = {
  total_plays: number;
  total_minutes: number;
  unique_tracks: number;
  liked_count: number;
  top_tracks: (Track & { plays: number })[];
  top_artists: { id: number; name: string; plays: number }[];
  clock: number[]; // 24 posiciones, plays por hora del día
  streak_days: number;
  first_play: string | null;
  last_play: string | null;
  prev: { plays: number; minutes: number } | null;
};

export type WrappedPeriod = 'week' | 'month' | 'year' | 'all';

/** Wrapped por periodo (GET /library/me/wrapped). */
export type Wrapped = {
  period: WrappedPeriod;
  total_plays: number;
  total_minutes: number;
  unique_tracks: number;
  unique_artists: number;
  new_tracks: number;
  new_artists: number;
  /** % de usuarios del servidor a los que superas en minutos (null si estás solo). */
  rank_pct: number | null;
  best_streak: number;
  active_days: number;
  hours: number[]; // 24, plays por hora local
  weekdays: number[]; // 7, lunes = 0
  top_tracks: (Track & { plays: number })[];
  top_artists: { id: number; name: string; plays: number }[];
  genres: { genre: string; name: string; plays: number; pct: number }[];
};

/** Género con lista semanal (GET /library/charts). */
export type ChartGenre = {
  genre: string;
  name: string;
  track_count: number;
  plays: number;
  listeners: number;
  covers: string[];
};

/** Lista semanal de un género (GET /library/charts/{genre}). */
export type GenreChart = {
  genre: string;
  name: string;
  days: number;
  track_count: number;
  plays: number;
  listeners: number;
  /** Pistas del ranking (rank) + relleno de periodos más largos (filler). */
  ranked_count: number;
  items: ChartTrack[];
};

export type ChartTrack = Track & {
  rank: number | null;
  plays: number;
  listeners: number;
  listener_users: { username: string; plays: number }[];
  filler: boolean;
  /** Ventana de las cifras: 7/30 días, o null = histórico. */
  window_days: number | null;
};

export type AlbumKind = 'album' | 'playlist';

export type Album = {
  id: number;
  title: string;
  year: number | null;
  artist_id: number;
  artist_name: string;
  track_count: number;
  cover_url: string | null;
  owner_id?: number | null;
  owner_name?: string | null;
  kind?: AlbumKind;
  is_mine?: boolean;
  is_saved?: boolean;
};

export type Artist = {
  id: number;
  name: string;
  album_count: number;
  track_count: number;
};

export type StatsBlock = {
  tracks: number;
  albums: number;
  artists: number;
  total_bytes: number;
};

export type LibraryStats = StatsBlock & {
  mine: StatsBlock;
  global: StatsBlock;
};

export type ScanState = {
  running: boolean;
  started_at: number | null;
  finished_at: number | null;
  total_files: number;
  processed: number;
  added: number;
  updated: number;
  removed: number;
  errors: string[];
};

import { auth } from './auth.svelte';
import { goto } from '$app/navigation';
import { apiUrl } from './config';
import { markOffline, markOnline, net, OfflineError, probe } from './net.svelte';
import { cacheGet, cachePut } from './apicache';

/** Añade ?token=XXX a URLs internas /api/library/cover|stream para que <img> y <audio>
 * (que no pueden mandar Authorization header) puedan acceder. En la app nativa
 * además las hace absolutas contra API_BASE (no hay backend en el mismo origen). */
function tokenizeUrls(node: any): any {
  if (node === null || node === undefined) return node;
  if (typeof node === 'string') {
    if (auth.token && (node.startsWith('/api/library/stream/') || node.startsWith('/api/library/cover/'))) {
      const sep = node.includes('?') ? '&' : '?';
      return `${apiUrl(node)}${sep}token=${encodeURIComponent(auth.token)}`;
    }
    return node;
  }
  if (Array.isArray(node)) return node.map(tokenizeUrls);
  if (typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const k in node) out[k] = tokenizeUrls(node[k]);
    return out;
  }
  return node;
}

async function json<T>(url: string, init?: RequestInit & { timeoutMs?: number; skipAuth?: boolean }): Promise<T> {
  const { timeoutMs = 30_000, skipAuth = false, ...fetchInit } = init ?? {};
  const isGet = !fetchInit.method || fetchInit.method.toUpperCase() === 'GET';
  // GET idempotente: hasta 2 reintentos si falla la red o se agota el tiempo,
  // con un timeout por intento más corto para que el total siga siendo razonable.
  // Si ya sabemos que no hay red, no esperamos reintentos: directo a la caché.
  const retries = isGet && net.online ? 2 : 0;
  const attemptMs = isGet ? Math.min(timeoutMs, 15_000) : timeoutMs;
  // Inyecta Authorization si tenemos token y no es un endpoint público
  const headers = new Headers(fetchInit.headers as HeadersInit);
  if (!skipAuth && auth.token) {
    headers.set('Authorization', `Bearer ${auth.token}`);
  }
  try {
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), attemptMs);
      try {
        return await attemptJson<T>(url, isGet, skipAuth, { ...fetchInit, headers, signal: ctrl.signal });
      } catch (e) {
        const transient = e instanceof TypeError || (e instanceof DOMException && e.name === 'AbortError');
        if (!transient || attempt >= retries) throw e;
        await new Promise((r) => setTimeout(r, attempt === 0 ? 500 : 1500));
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') {
      // Timeout en GET: en redes "conectadas sin internet" las peticiones se cuelgan.
      // Si hay caché la usamos y comprobamos la red en segundo plano.
      if (isGet) {
        const cached = await cacheGet(url);
        if (cached !== undefined) {
          probe();
          return tokenizeUrls(cached) as T;
        }
      }
      throw new Error(`Tiempo agotado (${Math.round(attemptMs / 1000)}s) — ${url}`);
    }
    // fetch lanza TypeError cuando no se pudo establecer la conexión (sin red,
    // DNS, etc.). Sin red: si es un GET y lo tenemos cacheado, devolvemos lo
    // último visto (UI tipo Spotify offline); si no, error de offline.
    if (e instanceof TypeError) {
      markOffline();
      if (isGet) {
        const cached = await cacheGet(url);
        if (cached !== undefined) return tokenizeUrls(cached) as T;
      }
      throw new OfflineError();
    }
    throw e;
  }
}

/** Un intento de petición. Deja pasar TypeError/AbortError para que json() decida. */
async function attemptJson<T>(url: string, isGet: boolean, skipAuth: boolean, init: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(url), init);
  markOnline(); // hubo respuesta del servidor → hay red
  if (res.status === 401 && !skipAuth) {
    // Token inválido/expirado → logout y redirect
    auth.logout();
    if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
      goto('/login');
    }
  }
  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.clone().json();
      detail = typeof data?.detail === 'string' ? ` — ${data.detail}` : '';
    } catch {
      try {
        const t = await res.text();
        detail = t ? ` — ${t.slice(0, 200)}` : '';
      } catch {}
    }
    throw new Error(`${res.status} ${res.statusText}${detail}`);
  }
  const data = await res.json();
  // Cachea las respuestas GET para poder mostrarlas luego sin conexión.
  if (isGet) cachePut(url, data);
  return tokenizeUrls(data) as T;
}

export type Job = {
  id: number;
  source_url: string;
  source_kind: 'track' | 'album' | 'playlist';
  spotify_track_id: string;
  title: string;
  artist: string;
  album: string;
  duration_ms: number | null;
  cover_url: string | null;
  status: 'pending' | 'running' | 'done' | 'failed';
  progress: number;          // 0-100
  stage: string | null;      // "descargando", "convirtiendo", "etiquetando"…
  backend_used: 'yt-dlp' | null;
  error: string | null;
  result_track_id: number | null;
  user_id: number | null;
  /** Quién lo lanzó (null en jobs antiguos). */
  username: string | null;
  created_at: string | null;
  started_at: string | null;
  completed_at: string | null;
};

export type DedupItem = {
  spotify_id: string;
  title: string;
  track_id: number;
  added_to_album_id: number | null;
};

export type IngestResult = {
  kind: 'track' | 'album' | 'playlist';
  name: string;
  total_tracks: number;
  created_job_ids: number[];
  deduped: DedupItem[];
  skipped_track_ids: string[];
};

export type Source = 'spotify' | 'youtube' | 'soundcloud' | 'unknown';

export type IngestPreview = {
  source: Source;
  kind: 'track' | 'album' | 'playlist';
  name: string;
  total_tracks: number;
  tracks: {
    spotify_id: string;
    title: string;
    artists: string[];
    album: string;
    duration_ms: number;
    cover_url: string | null;
    track_number: number;
  }[];
};

export type IngestOverrides = {
  album?: string;
  artist?: string;
  album_artist?: string;
  year?: number;
  cover_url?: string;
  target_album_id?: number;
};

export type JobStats = {
  pending: number;
  running: number;
  done: number;
  failed: number;
  total: number;
};

export const api = {
  health: () => json<{ status: string; version: string; setup_complete: boolean }>('/api/health', { skipAuth: true }),

  // ── Auth ──
  register: (username: string, email: string, password: string) =>
    json<{ token?: string; user: import('./auth.svelte').AuthUser; pending?: boolean }>('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, email, password }),
      skipAuth: true
    }),
  login: (login: string, password: string) =>
    json<{ token: string; user: import('./auth.svelte').AuthUser }>('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login, password }),
      skipAuth: true
    }),
  me: () => json<import('./auth.svelte').AuthUser>('/api/auth/me'),
  // ── Token Subsonic (acceso desde clientes externos: iPhone, etc.) ──
  generateSubsonicToken: () =>
    json<{ subsonic_token: string }>('/api/auth/subsonic-token', { method: 'POST' }),
  revokeSubsonicToken: () =>
    json<{ subsonic_token: null }>('/api/auth/subsonic-token', { method: 'DELETE' }),
  listUsers: () =>
    json<{ total: number; items: import('./auth.svelte').AuthUser[] }>('/api/admin/users'),
  updateUser: (id: number, body: { is_active?: boolean; is_admin?: boolean; is_approved?: boolean }) =>
    json<import('./auth.svelte').AuthUser>(`/api/admin/users/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  deleteUser: (id: number) =>
    json<{ ok: boolean }>(`/api/admin/users/${id}`, { method: 'DELETE' }),
  stats: () => json<LibraryStats>('/api/library/stats'),

  // ── Preferencias de UI por usuario (orden de listas, …) ──
  genres: () =>
    json<{
      items: { genre: string; count: number }[];
      total: number;
      with_genre: number;
      without_genre: number;
    }>('/api/library/genres'),
  prefs: () => json<{ items: Record<string, string> }>('/api/library/me/prefs'),
  setPref: (key: string, value: string) =>
    json<{ ok: boolean; key: string; value: string }>('/api/library/me/prefs', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, value })
    }),

  tracks: (
    params: {
      limit?: number;
      offset?: number;
      artist_id?: number;
      album_id?: number;
      genre?: string;
    } = {}
  ) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    return json<{ total: number; limit: number; offset: number; items: Track[] }>(
      `/api/library/tracks?${q.toString()}`
    );
  },
  albums: (
    scope: 'saved' | 'all' | 'mine' = 'saved',
    opts: { q?: string; kind?: AlbumKind } = {}
  ) => {
    const p = new URLSearchParams({ scope });
    if (opts.q) p.set('q', opts.q);
    if (opts.kind) p.set('kind', opts.kind);
    return json<{ total: number; items: Album[] }>(`/api/library/albums?${p.toString()}`);
  },
  album: (id: number) => json<Album>(`/api/library/albums/${id}`),
  saveAlbum: (id: number) =>
    json<{ saved: boolean }>(`/api/library/albums/${id}/save`, { method: 'PUT' }),
  unsaveAlbum: (id: number) =>
    json<{ saved: boolean }>(`/api/library/albums/${id}/save`, { method: 'DELETE' }),
  artists: () => json<{ total: number; items: Artist[] }>('/api/library/artists'),
  recent: (limit = 12) =>
    json<{ tracks: Track[]; albums: Album[] }>(`/api/library/recent?limit=${limit}`),

  startScan: () => json<{ started: boolean; reason?: string; state: ScanState }>(
    '/api/library/scan',
    { method: 'POST' }
  ),
  scanStatus: () => json<ScanState>('/api/library/scan/status'),

  // ── Géneros con IA (admin) ──
  aiGenresStatus: () => json<import('./aiGenres').AiGenresStatus>('/api/admin/ai-genres/status'),
  aiGenresRun: (limit: number, onlyMissing = false) =>
    json<{ started: boolean; run: import('./aiGenres').AiRunState }>('/api/admin/ai-genres/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit, only_missing: onlyMissing })
    }),
  aiGenresStop: () => json<{ ok: boolean }>('/api/admin/ai-genres/stop', { method: 'POST' }),
  aiSuggestions: () =>
    json<{ items: import('./aiGenres').AiSuggestion[] }>('/api/admin/ai-genres/suggestions'),
  aiAccept: (id: number, genre?: string) =>
    json<{ ok: boolean; changed: number }>(`/api/admin/ai-genres/suggestions/${id}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ genre: genre ?? null })
    }),
  aiReject: (id: number) =>
    json<{ ok: boolean }>(`/api/admin/ai-genres/suggestions/${id}/reject`, { method: 'POST' }),
  setArtistGenre: (artistId: number, genre: string) =>
    json<{ genre: string; tracks: number; changed: number; failed: number }>(
      `/api/admin/artists/${artistId}/genre`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ genre })
      }
    ),

  // ── Ingesta (Spotify / YouTube / SoundCloud) ──
  previewIngest: (url: string) =>
    json<IngestPreview>('/api/ingest/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      timeoutMs: 60_000  // playlists grandes pueden tardar
    }),
  ingest: (url: string, overrides?: IngestOverrides, onlyIds?: string[]) =>
    json<IngestResult & { source?: Source }>('/api/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, overrides, only_ids: onlyIds }),
      timeoutMs: 60_000
    }),
  addTracksToAlbum: (albumId: number, trackIds: number[]) =>
    json<{ added: number; already: number; denied: number }>(
      `/api/library/albums/${albumId}/tracks`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ track_ids: trackIds })
      }
    ),

  /** Saca la pista de la playlist/álbum; la canción sigue en la biblioteca. */
  removeTrackFromAlbum: (albumId: number, trackId: number) =>
    json<{ ok: boolean }>(`/api/library/albums/${albumId}/tracks/${trackId}`, {
      method: 'DELETE'
    }),

  uploadAlbumCover: async (albumId: number, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return json<{ ok: boolean; cover_url: string; tracks_updated: number }>(
      `/api/library/albums/${albumId}/cover`,
      { method: 'POST', body: fd }
    );
  },

  // ── Edición / borrado ──
  deleteTrack: (id: number) =>
    json<{ ok: boolean }>(`/api/library/tracks/${id}`, { method: 'DELETE' }),
  editTrack: (
    id: number,
    body: {
      title?: string;
      artist?: string;
      album?: string;
      track_number?: number;
      disc_number?: number;
      year?: number;
      genre?: string;
      target_album_id?: number;
    }
  ) =>
    json<{ ok: boolean }>(`/api/library/tracks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  deleteAlbum: (id: number) =>
    json<{ deleted: boolean; tracks_deleted: number }>(`/api/library/albums/${id}`, {
      method: 'DELETE'
    }),
  createAlbum: (body: { title: string; artist?: string; year?: number; kind?: AlbumKind }) =>
    json<Album>('/api/library/albums', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  editAlbum: (id: number, body: { title?: string; year?: number }) =>
    json<{ ok: boolean }>(`/api/library/albums/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),

  // ── Búsqueda ──
  search: (q: string, limit = 50) =>
    json<{ query: string; total: number; items: Track[] }>(
      `/api/library/search?q=${encodeURIComponent(q)}&limit=${limit}`
    ),

  // ── Letras ──
  lyrics: (trackId: number, refresh = false) =>
    json<{
      found: boolean;
      instrumental?: boolean;
      cached?: boolean;
      error?: string;
      plain: string | null;
      synced: string | null;
      source: string;
      track_name?: string;
      artist_name?: string;
    }>(`/api/library/tracks/${trackId}/lyrics${refresh ? '?refresh=1' : ''}`, {
      timeoutMs: 25_000
    }),

  // ── Me gusta / historial ──
  likeTrack: (id: number) =>
    json<{ liked: boolean }>(`/api/library/tracks/${id}/like`, { method: 'PUT' }),
  unlikeTrack: (id: number) =>
    json<{ liked: boolean }>(`/api/library/tracks/${id}/like`, { method: 'DELETE' }),
  likedTracks: () => json<{ total: number; items: Track[] }>('/api/library/liked'),
  recordPlay: (id: number) =>
    json<{ ok: boolean }>(`/api/library/tracks/${id}/play`, { method: 'POST' }),
  // ── Sonando ahora (presencia en vivo) ──
  nowPlayingPing: (trackId: number) =>
    json<{ ok: boolean }>('/api/library/now-playing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track_id: trackId })
    }).catch(() => null),
  nowPlayingStop: () =>
    json<{ ok: boolean }>('/api/library/now-playing', { method: 'DELETE' }).catch(() => null),
  nowPlayingSnapshot: () =>
    json<{ items: NowPlaying[] }>('/api/library/now-playing'),
  /** Abre el stream SSE de 'sonando ahora'. Devuelve el EventSource (ciérralo con .close()). */
  nowPlayingStream: (onItems: (items: NowPlaying[]) => void): EventSource => {
    const url = apiUrl(
      `/api/library/now-playing/stream?token=${encodeURIComponent(auth.token ?? '')}`
    );
    const es = new EventSource(url);
    es.onmessage = (ev) => {
      try {
        // tokenizeUrls añade ?token= a cover_url/stream_url (las <img>/<audio>
        // no pueden mandar Authorization). El SSE no pasa por json(), así que
        // hay que aplicarlo aquí también.
        onItems(tokenizeUrls(JSON.parse(ev.data)) as NowPlaying[]);
      } catch {
        /* keepalive u otro frame no-JSON: ignorar */
      }
    };
    return es;
  },
  topTracks: (opts: { limit?: number; days?: number; scope?: 'me' | 'server' } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set('limit', String(opts.limit));
    if (opts.days !== undefined) q.set('days', String(opts.days));
    if (opts.scope !== undefined) q.set('scope', opts.scope);
    const s = q.toString();
    return json<{ items: (Track & { plays: number })[] }>(`/api/library/top${s ? '?' + s : ''}`);
  },
  charts: (days = 7) =>
    json<{ days: number; items: ChartGenre[] }>(`/api/library/charts?days=${days}`),
  chart: (genre: string, limit = 30, days = 7) =>
    json<GenreChart>(
      `/api/library/charts/${encodeURIComponent(genre)}?limit=${limit}&days=${days}`
    ),
  history: (limit = 50) =>
    json<{ items: (Track & { last_played: string | null })[] }>(
      `/api/library/history?limit=${limit}`
    ),
  myStats: (days?: number) =>
    json<MyStats>(`/api/library/me/stats${days ? '?days=' + days : ''}`),
  wrapped: (period: WrappedPeriod) =>
    json<Wrapped>(
      `/api/library/me/wrapped?period=${period}&tz=${-new Date().getTimezoneOffset()}`
    ),
  activity: (limit = 30) =>
    json<{ items: (Track & { username: string; played_at: string | null })[] }>(
      `/api/library/activity?limit=${limit}`
    ),

  // ── Upload local ──
  uploadTrack: async (
    file: File,
    opts: {
      title?: string;
      album?: string;
      artist?: string;
      year?: number;
      target_album_id?: number;
      as_single?: boolean;
    } = {}
  ) => {
    const fd = new FormData();
    fd.append('file', file);
    if (opts.title) fd.append('title', opts.title);
    if (opts.album) fd.append('album', opts.album);
    if (opts.artist) fd.append('artist', opts.artist);
    if (opts.year !== undefined) fd.append('year', String(opts.year));
    if (opts.target_album_id !== undefined) fd.append('target_album_id', String(opts.target_album_id));
    if (opts.as_single) fd.append('as_single', 'true');
    return json<{ ok: boolean; track_id: number; title: string; artist: string; album: string }>(
      '/api/library/upload',
      // 2 min de base más 1 s por cada 50 KB: con un tope fijo, un FLAC
      // grande desde una conexión de subida lenta se cortaba a medias.
      { method: 'POST', body: fd, timeoutMs: 120_000 + Math.ceil(file.size / 50_000) * 1000 }
    );
  },
  listJobs: (limit = 100) =>
    json<{ total: number; items: Job[]; stats: JobStats; stats_all?: JobStats }>(`/api/jobs?limit=${limit}`),
  jobStats: () => json<JobStats>('/api/jobs/stats'),
  retryJob: (id: number) => json<{ ok: boolean }>(`/api/jobs/${id}/retry`, { method: 'POST' }),
  retryFailed: () => json<{ retried: number }>('/api/jobs/retry-failed', { method: 'POST' }),
  deleteJob: (id: number) => json<{ ok: boolean }>(`/api/jobs/${id}`, { method: 'DELETE' }),
  clearJobs: (status?: 'failed' | 'done' | 'pending') => {
    const q = status ? `?status=${status}` : '';
    return json<{ deleted: number }>(`/api/jobs${q}`, { method: 'DELETE' });
  }
};

export function formatDuration(ms: number | null): string {
  if (!ms) return '—';
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}
