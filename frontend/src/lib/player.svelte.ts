import { api, type Track } from './api';
import { offline } from './offline.svelte';
import { streamUrlFor } from './audioSupport';
import { net, onNetChange, probe } from './net.svelte';
import { toast, UNAVAILABLE_MSG } from './toast.svelte';
import { media, watchAudioOutputLoss } from './media';
import { advance, breakContinuity, newListen, type ListenState } from './listen';

const VOLUME_KEY = "bbeat:volume";
const MUTED_KEY = "bbeat:muted";
const SHUFFLE_KEY = "bbeat:shuffle";
const REPEAT_KEY = "bbeat:repeat";
const PAUSE_SETTLE_MS = 750;
/** Sin red, tiempo máximo que aguantamos un stream parado antes de saltarlo. */
const STALL_MS = 8000;

/** Compara URLs ya resueltas: el.src es absoluta y stream_url puede ser relativa (web). */
function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a, location.href).href === new URL(b, location.href).href;
  } catch {
    return a === b;
  }
}

export type RepeatMode = 'off' | 'all' | 'one';


function readPersistedVolume(): number {
  if (typeof localStorage === "undefined") return 1;
  const raw = localStorage.getItem(VOLUME_KEY);
  if (raw === null) return 1;
  const v = parseFloat(raw);
  return isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

function readPersistedMuted(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(MUTED_KEY) === "1";
}

function readPersistedShuffle(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(SHUFFLE_KEY) === "1";
}

function readPersistedRepeat(): RepeatMode {
  if (typeof localStorage === "undefined") return 'off';
  const v = localStorage.getItem(REPEAT_KEY);
  return v === 'all' || v === 'one' ? v : 'off';
}

/** Fisher-Yates sobre una copia. Si `first` se pasa, queda fijado al principio. */
function shuffled(tracks: Track[], first: Track | null): Track[] {
  const rest = tracks.filter((t) => !first || t.id !== first.id);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return first ? [first, ...rest] : rest;
}


class PlayerState {
  queue = $state<Track[]>([]);
  index = $state(0);
  isPlaying = $state(false);
  position = $state(0);
  duration = $state(0);
  volume = $state(readPersistedVolume());
  muted = $state(readPersistedMuted());
  shuffle = $state(readPersistedShuffle());
  repeat = $state<RepeatMode>(readPersistedRepeat());

  current = $derived<Track | null>(this.queue[this.index] ?? null);
  effectiveVolume = $derived(this.muted ? 0 : this.volume);

  // Dos elementos <audio>: uno ACTIVO (sonando) y otro EN ESPERA con la
  // siguiente pista ya precargada. Al terminar una pista intercambiamos y
  // reproducimos el que ya está bufferizado, en vez de hacer src+load+play()
  // sobre un elemento en frío — eso último es justo lo que el SO estrangula
  // con la pantalla bloqueada, cortando el auto-avance en móvil.
  private els: HTMLAudioElement[] = [];
  private activeIdx = 0;
  /** id de la pista precargada en el elemento en espera (null = nada). */
  private preloadedId: number | null = null;

  private get el(): HTMLAudioElement | null {
    return this.els[this.activeIdx] ?? null;
  }
  private get standby(): HTMLAudioElement | null {
    return this.els[1 - this.activeIdx] ?? null;
  }

  /** Orden sin barajar de la cola actual (para poder restaurarlo al quitar shuffle). */
  private baseQueue: Track[] = [];
  /** Pista sobre la que se está acumulando escucha ahora mismo. */
  private listenTrackId: number | null = null;
  /** Contador de escucha continua de esa pista (ver lib/listen.ts). */
  private listen: ListenState = newListen();

  /** Activo durante una transición de pista para suprimir el pause espurio. */
  private switching = false;
  /**
   * `pause` se emite antes de `ended` al finalizar una pista en Chromium.
   * Conservamos la pausa espontánea durante un instante para que `ended`
   * pueda convertirla en auto-avance sin desmontar la sesión nativa.
   */
  private pendingPauseTimer: ReturnType<typeof setTimeout> | null = null;
  /** Elemento cuya pausa procede inequívocamente de un control del usuario/SO. */
  private explicitPauseElement: HTMLAudioElement | null = null;
  /** Heartbeat de 'sonando ahora' mientras hay reproducción. */
  private nowPlayingTimer: ReturnType<typeof setInterval> | null = null;
  /** Vigilante de stream parado (sin red). */
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  /** Fallos seguidos al cargar pistas; corta el bucle si todas fallan. */
  private failStreak = 0;
  /** Pista ya pasada de streaming a local por recoverFromDeadStream (evita doble disparo). */
  private recoveredId: number | null = null;
  /** Vigilancia de salidas de audio (navegador) ya registrada. */
  private outputWatchSet = false;

  private cancelPendingPause() {
    if (this.pendingPauseTimer !== null) {
      clearTimeout(this.pendingPauseTimer);
      this.pendingPauseTimer = null;
    }
  }

  private publishPaused(el: HTMLAudioElement, explicit = false) {
    if (el !== this.el || !el.paused || (this.switching && !explicit)) return;
    this.isPlaying = false;
    this.setPlaybackState('paused');
    this.stopNowPlaying();
  }

  attach(a: HTMLAudioElement, b: HTMLAudioElement) {
    this.els = [a, b];
    // Cascos desconectados: parar antes de que suene por el altavoz.
    if (!this.outputWatchSet) {
      this.outputWatchSet = true;
      watchAudioOutputLoss(() => {
        if (this.isPlaying) this.pauseExplicit();
      });
    }
    for (const el of this.els) {
      el.volume = this.effectiveVolume;
      el.preload = 'auto';

      el.addEventListener('timeupdate', () => {
        if (el !== this.el) return;
        this.accumulateListened(el.currentTime);
        this.position = el.currentTime;
        this.updatePositionState();
      });
      // Cualquier salto (scrubber, mando del SO, ±10s) rompe el "de seguido".
      el.addEventListener('seeking', () => {
        if (el !== this.el) return;
        breakContinuity(this.listen);
      });
      el.addEventListener('loadedmetadata', () => {
        if (el !== this.el) return;
        this.duration = el.duration;
        this.updatePositionState();
      });
      el.addEventListener('ended', () => {
        if (el !== this.el) return;
        this.cancelPendingPause();
        this.explicitPauseElement = null;
        this.next(true);
      });
      // Vigilancia del streaming: si se para y no hay red, no nos quedamos girando.
      el.addEventListener('waiting', () => el === this.el && this.armStall());
      el.addEventListener('stalled', () => el === this.el && this.armStall());
      el.addEventListener('playing', () => {
        if (el !== this.el) return;
        this.clearStall();
        this.failStreak = 0;
      });
      el.addEventListener('canplay', () => el === this.el && this.clearStall());
      el.addEventListener('error', () => el === this.el && this.onAudioError());
      el.addEventListener('play', () => {
        if (el !== this.el) return;
        this.cancelPendingPause();
        this.explicitPauseElement = null;
        this.isPlaying = true;
        this.setPlaybackState('playing');
        this.startNowPlaying();
      });
      el.addEventListener('pause', () => {
        if (el !== this.el) return;
        const explicitlyRequested = this.explicitPauseElement === el;
        this.explicitPauseElement = null;

        if (explicitlyRequested) {
          this.cancelPendingPause();
          this.publishPaused(el, true);
          return;
        }

        // load() y el intercambio de elementos emiten pausas que no reflejan
        // el estado final del reproductor.
        if (this.switching) return;

        const canAutoAdvance = this.repeat === 'one' || this.autoNextIndex() !== null;
        if (canAutoAdvance) {
          // No dependas de `el.ended`: Android WebView puede disparar `pause`
          // antes de actualizarlo. `ended` o el siguiente `play` cancelarán
          // esta confirmación; una pausa real espontánea se publica después.
          this.cancelPendingPause();
          this.pendingPauseTimer = setTimeout(() => {
            this.pendingPauseTimer = null;
            this.publishPaused(el);
          }, PAUSE_SETTLE_MS);
          return;
        }

        this.publishPaused(el);
      });
    }

    // Cambios de red: reajusta la precarga y vigila el stream actual si cae.
    onNetChange((online) => {
      this.preloadNext();
      const cur = this.current;
      if (!online && cur && this.isPlaying && !offline.has(cur.id) && (this.el?.readyState ?? 4) < 3) {
        this.armStall();
      }
    });

    // Nota: NO reanudamos automáticamente al volver a primer plano. Si el
    // usuario (o el SO) paró la reproducción, se queda parada hasta que se
    // pulse play de nuevo. Antes había un "safety net" en visibilitychange que
    // la reactivaba sola al reabrir la app — comportamiento no deseado.
  }

  /** URL de reproducción de una pista: blob/fichero local si está descargada, si no el stream. */
  private srcFor(t: Track): string {
    return offline.audioUrl(t.id) ?? streamUrlFor(t);
  }

  /** ¿Se puede reproducir ahora? Con red todo; sin red, solo lo descargado. */
  private playable(t: Track | undefined): boolean {
    return !!t && (net.online || offline.has(t.id));
  }

  private clearStall() {
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /** Arranca el cronómetro de stream parado (una sola vez) y comprueba la red. */
  private armStall() {
    if (this.stallTimer !== null) return;
    probe(); // si no hay red, net.online pasa a false antes de que venza
    const t0 = this.el?.currentTime ?? 0;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      // Solo si de verdad no hay red Y la pista no ha avanzado (con red nunca se salta).
      const progressed = (this.el?.currentTime ?? 0) - t0 > 0.5;
      if (!net.online && !progressed) this.recoverFromDeadStream();
    }, STALL_MS);
  }

  /** Error del <audio>: sin red recupera; con red, comportamiento de siempre. */
  private async onAudioError() {
    const cur = this.current;
    if (!cur) return;
    // Fichero local roto: no depende de la red; salta a la siguiente reproducible.
    const localUrl = offline.audioUrl(cur.id);
    if (localUrl && this.el && sameUrl(this.el.src, localUrl)) {
      this.skipBroken();
      return;
    }
    await probe();
    if (!net.online && this.current?.id === cur.id) this.recoverFromDeadStream();
  }

  /** Pista que no carga: pasa a la siguiente reproducible, sin entrar en bucle. */
  private skipBroken() {
    this.clearStall();
    const ni = ++this.failStreak > this.queue.length ? null : this.autoNextIndex();
    if (ni === null) return this.stopDead();
    this.index = ni;
    this.loadCurrent(true);
  }

  /** El stream murió por falta de red: usa el fichero local o salta a una descarga. */
  private recoverFromDeadStream() {
    this.clearStall();
    const el = this.el;
    const cur = this.current;
    if (!el || !cur) return;
    // Descargada mientras sonaba en streaming: sigue desde el mismo punto en local.
    const local = offline.audioUrl(cur.id);
    // Ya cambiada a local para esta pista (2º disparo: error tras el cronómetro o al revés): no hagas nada.
    if (local && this.recoveredId === cur.id && sameUrl(el.src, local)) return;
    if (local && !sameUrl(el.src, local)) {
      this.recoveredId = cur.id;
      const pos = el.currentTime;
      const resume = this.isPlaying;
      this.switching = true;
      el.src = local;
      el.addEventListener(
        'loadedmetadata',
        () => {
          // Si el usuario saltó de pista entretanto, no muevas la nueva.
          if (this.current?.id !== cur.id) return;
          try { el.currentTime = pos; } catch { /* ignore */ }
        },
        { once: true }
      );
      el.load();
      const done = () => {
        this.switching = false;
        this.preloadNext();
      };
      if (resume) el.play().then(done, done);
      else done();
      return;
    }
    this.skipBroken();
    if (this.isPlaying) toast.show('Sin conexión: pasando a tus descargas');
  }

  /** Nada más reproducible en la cola: para y avisa. */
  private stopDead() {
    this.failStreak = 0;
    const el = this.el;
    this.cancelPendingPause();
    this.explicitPauseElement = null;
    if (el) {
      el.pause();
      this.publishPaused(el);
    }
    toast.show('No hay más pistas descargadas en la cola', 3500);
  }

  pauseExplicit() {
    const el = this.el;
    if (!el) return;
    this.cancelPendingPause();
    this.explicitPauseElement = el;
    if (el.paused) {
      this.explicitPauseElement = null;
      this.publishPaused(el, true);
      return;
    }
    el.pause();
  }

  /**
   * Registro de escucha: una pista cuenta cuando se ha oído al menos el 70 %
   * de su duración y de seguido. Acumulamos deltas de `currentTime` en vez de
   * mirar el reloj, así una pausa no rompe nada (no llegan timeupdate) pero un
   * salto sí, que es justo lo que "de seguido" significa.
   */
  private accumulateListened(now: number) {
    const cur = this.current;
    if (!cur) return;
    // Red de seguridad: si la pista cambió sin pasar por beginListen(),
    // empezamos de cero igualmente en vez de arrastrar el contador anterior.
    if (this.listenTrackId !== cur.id) this.beginListen();

    if (advance(this.listen, now, this.listenTargetSec(cur))) {
      api.recordPlay(cur.id).catch(() => {});
    }
  }

  /** Empieza a contar de cero la pista actual (y le permite volver a registrarse). */
  private beginListen() {
    this.listenTrackId = this.current?.id ?? null;
    this.listen = newListen();
  }

  /** Duración de referencia: la del elemento si ya cargó, si no la del catálogo. */
  private listenTargetSec(cur: Track): number {
    const d = this.el?.duration ?? 0;
    if (isFinite(d) && d > 0) return d;
    return cur.duration_ms ? cur.duration_ms / 1000 : 0;
  }

  /** Marca 'sonando ahora' la pista actual y mantiene el heartbeat (~25s). */
  private startNowPlaying() {
    const cur = this.current;
    if (!cur) return;
    api.nowPlayingPing(cur.id);
    if (this.nowPlayingTimer) return;
    this.nowPlayingTimer = setInterval(() => {
      const c = this.current;
      if (c && this.isPlaying) api.nowPlayingPing(c.id);
    }, 25_000);
  }

  /** Para el heartbeat y sale del feed en vivo. */
  private stopNowPlaying() {
    if (this.nowPlayingTimer) {
      clearInterval(this.nowPlayingTimer);
      this.nowPlayingTimer = null;
    }
    api.nowPlayingStop();
  }

  playTracks(tracks: Track[], startIndex = 0) {
    // Sin red, arranca en la primera descargada desde el punto pedido (la cola se conserva entera).
    if (!net.online && tracks.length) {
      const from = Math.max(0, Math.min(startIndex, tracks.length - 1));
      let ok = -1;
      for (let k = 0; k < tracks.length; k++) {
        const i = (from + k) % tracks.length;
        if (offline.has(tracks[i].id)) {
          ok = i;
          break;
        }
      }
      if (ok < 0) return void toast.show(UNAVAILABLE_MSG);
      if (ok !== from) toast.show('Saltando a tus descargas');
      startIndex = ok;
    }
    this.baseQueue = tracks;
    const start = Math.max(0, Math.min(startIndex, tracks.length - 1));
    if (this.shuffle && tracks.length > 1) {
      this.queue = shuffled(tracks, tracks[start] ?? null);
      this.index = 0;
    } else {
      this.queue = tracks;
      this.index = start;
    }
    this.loadCurrent(true);
  }

  /** Reproduce el set entero barajado (botón "Reproducir aleatorio"). */
  playShuffled(tracks: Track[]) {
    if (!tracks.length) return;
    if (!this.shuffle) {
      this.shuffle = true;
      this.persistShuffle();
    }
    this.baseQueue = tracks;
    this.queue = shuffled(tracks, null);
    this.index = 0;
    this.loadCurrent(true);
  }

  /** Activa/desactiva aleatorio conservando la pista en curso. */
  toggleShuffle() {
    this.shuffle = !this.shuffle;
    this.persistShuffle();
    const cur = this.current;
    const base = this.baseQueue.length ? this.baseQueue : this.queue;
    if (this.shuffle) {
      this.queue = shuffled(base, cur);
      this.index = cur ? 0 : this.index;
    } else {
      this.queue = [...base];
      this.index = cur ? Math.max(0, this.queue.findIndex((t) => t.id === cur.id)) : this.index;
    }
    this.preloadNext();
  }

  private persistShuffle() {
    if (typeof localStorage === "undefined") return;
    try {
      localStorage.setItem(SHUFFLE_KEY, this.shuffle ? "1" : "0");
    } catch {
      // ignorar quota errors
    }
  }

  enqueue(track: Track) {
    this.queue = [...this.queue, track];
    this.preloadNext();
  }

  private loadCurrent(autoplay: boolean) {
    const el = this.el;
    if (!el || !this.current) return;
    this.clearStall();
    this.cancelPendingPause();
    this.explicitPauseElement = null;
    // Marca que estamos cambiando para suprimir el pause espurio del <audio>.
    this.switching = true;
    this.recoveredId = null;
    // Mantén playbackState='playing' en MediaSession durante la transición
    // para que Android NO descarte la notificación.
    this.setPlaybackState('playing');
    // metadata DEBE ir antes del .play() para que el OS enganche la sesión
    this.updateMediaSession();

    el.src = this.srcFor(this.current);
    el.load();
    // Cada carga es una escucha nueva: vuelve a tener opción de contar.
    this.beginListen();

    const done = () => {
      this.switching = false;
      // Con la pista en marcha, precarga la siguiente en el elemento en espera.
      this.preloadNext();
    };
    if (autoplay) {
      el.play().then(() => {
        done();
      }, (err) => {
        console.warn('[bbeat] autoplay rechazado:', err);
        done();
      });
    } else {
      done();
    }
  }

  /** Índice al que saltaría el auto-avance (o null si no hay siguiente). */
  private autoNextIndex(): number | null {
    // Sin red se saltan las no descargadas (con red, playable() es siempre true).
    for (let i = this.index + 1; i < this.queue.length; i++) {
      if (this.playable(this.queue[i])) return i;
    }
    if (this.repeat === 'all') {
      for (let i = 0; i <= this.index && i < this.queue.length; i++) {
        if (this.playable(this.queue[i])) return i;
      }
    }
    return null;
  }

  /** Precarga la siguiente pista en el elemento en espera (sin reproducirla). */
  private preloadNext() {
    const sb = this.standby;
    if (!sb) return;
    // En repeat-one la "siguiente" es la misma que suena: no hace falta espera.
    if (this.repeat === 'one') return;
    const ni = this.autoNextIndex();
    if (ni === null) return;
    const t = this.queue[ni];
    if (!t) return;
    if (this.preloadedId === t.id && sb.src) return; // ya precargada
    sb.src = this.srcFor(t);
    sb.preload = 'auto';
    sb.load();
    this.preloadedId = t.id;
  }

  toggle() {
    const el = this.el;
    if (!el) return;
    if (el.paused) {
      el.play();
    } else {
      this.pauseExplicit();
    }
  }

  next(auto = false) {
    // Repeat-one: al acabar sola, reproduce de nuevo la misma (manual sí avanza).
    if (auto && this.repeat === 'one') {
      this.loadCurrent(true); // beginListen() ya la deja contar otra vez
      return;
    }
    const ni = this.autoNextIndex();
    if (ni === null) {
      const el = this.el;
      this.cancelPendingPause();
      this.explicitPauseElement = null;
      if (el) {
        el.pause();
        this.publishPaused(el);
      }
      return;
    }
    const target = this.queue[ni];
    const sb = this.standby;
    // Auto-avance con la siguiente ya precargada y lista → intercambia y
    // reproduce el elemento en espera. play() sobre algo bufferizado NO se
    // estrangula con la pantalla bloqueada (a diferencia de un load() en frío).
    if (auto && sb && target && this.preloadedId === target.id && sb.readyState >= 2 && sameUrl(sb.src, this.srcFor(target))) {
      this.advanceBySwap(ni);
    } else {
      this.index = ni;
      this.loadCurrent(true);
    }
  }

  /** Avanza intercambiando al elemento en espera (precargado). */
  private advanceBySwap(ni: number) {
    const old = this.el;
    const nw = this.standby;
    if (!nw) {
      this.index = ni;
      this.loadCurrent(true);
      return;
    }
    this.cancelPendingPause();
    this.explicitPauseElement = null;
    this.switching = true;
    this.setPlaybackState('playing');
    this.index = ni;
    this.activeIdx = 1 - this.activeIdx; // a partir de aquí this.el === nw
    this.recoveredId = null;
    this.preloadedId = null;
    this.updateMediaSession();

    old?.pause();
    if (old) {
      try { old.currentTime = 0; } catch { /* ignore */ }
    }

    nw.volume = this.effectiveVolume;
    this.duration = isFinite(nw.duration) ? nw.duration : 0;
    this.position = nw.currentTime;
    this.updatePositionState();

    this.beginListen();
    nw.play().then(() => {
      this.switching = false;
      this.preloadNext(); // ahora precarga la siguiente en el elemento liberado
    }, (err) => {
      console.warn('[bbeat] play tras swap rechazado, recargo en frío:', err);
      this.switching = false;
      this.loadCurrent(true);
    });
  }

  cycleRepeat() {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(REPEAT_KEY, this.repeat);
      } catch {
        // ignorar
      }
    }
    this.preloadNext();
  }

  // ─── Cola ──────────────────────────────────────────────────────
  /** Añade pista(s) al final de la cola. Si no hay nada sonando, arranca. */
  addToQueue(t: Track | Track[]) {
    const arr = Array.isArray(t) ? t : [t];
    if (!arr.length) return;
    const wasEmpty = this.queue.length === 0;
    this.queue = [...this.queue, ...arr];
    this.baseQueue = [...this.baseQueue, ...arr];
    if (wasEmpty) {
      this.index = 0;
      this.loadCurrent(true);
    } else {
      this.preloadNext();
    }
  }

  /** Inserta una pista justo después de la actual. */
  playNext(t: Track) {
    if (!this.queue.length) {
      this.addToQueue(t);
      return;
    }
    const at = this.index + 1;
    this.queue = [...this.queue.slice(0, at), t, ...this.queue.slice(at)];
    this.baseQueue = [...this.baseQueue, t];
    this.preloadNext();
  }

  /** Salta a una posición concreta de la cola. */
  jumpTo(i: number) {
    if (i >= 0 && i < this.queue.length && !this.playable(this.queue[i])) {
      toast.show(UNAVAILABLE_MSG);
      return;
    }
    if (i >= 0 && i < this.queue.length) {
      this.index = i;
      this.loadCurrent(true);
    }
  }

  /** Quita una pista de la cola por índice. */
  removeFromQueue(i: number) {
    if (i < 0 || i >= this.queue.length) return;
    const removingCurrent = i === this.index;
    this.queue = [...this.queue.slice(0, i), ...this.queue.slice(i + 1)];
    if (removingCurrent) {
      if (this.index >= this.queue.length) this.index = Math.max(0, this.queue.length - 1);
      if (this.queue.length) this.loadCurrent(this.isPlaying);
      else {
        this.pauseExplicit();
      }
    } else {
      if (i < this.index) this.index -= 1;
      this.preloadNext();
    }
  }

  /** Marca/desmarca me gusta la pista actual (optimista). */
  toggleLikeCurrent() {
    const t = this.current;
    if (!t) return;
    const next = !t.liked;
    t.liked = next;
    (next ? api.likeTrack(t.id) : api.unlikeTrack(t.id)).catch(() => {
      t.liked = !next;
    });
  }

  prev() {
    const el = this.el;
    if (el && el.currentTime > 3) {
      el.currentTime = 0;
      return;
    }
    for (let i = this.index - 1; i >= 0; i--) {
      if (!this.playable(this.queue[i])) continue;
      this.index = i;
      this.loadCurrent(true);
      return;
    }
  }

  seek(seconds: number) {
    if (this.el) this.el.currentTime = seconds;
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v));
    this.muted = false;
    this.persistVolume();
    this.applyVolume();
  }

  toggleMute() {
    this.muted = !this.muted;
    this.persistVolume();
    this.applyVolume();
  }

  private applyVolume() {
    // Aplica a ambos elementos para que el que está en espera arranque al volumen correcto.
    for (const el of this.els) el.volume = this.effectiveVolume;
  }

  private persistVolume() {
    if (typeof localStorage === "undefined") return;
    try {
      localStorage.setItem(VOLUME_KEY, this.volume.toFixed(3));
      localStorage.setItem(MUTED_KEY, this.muted ? "1" : "0");
    } catch {
      // ignorar quota errors
    }
  }

  // ─── Media Session (web navigator + notificación nativa) ──────
  private actionHandlersSet = false;

  private updateMediaSession() {
    if (!media.available) return;
    const t = this.current;
    if (!t) return;

    // URL absoluta obligatoria. Si la pista está descargada, usa la carátula
    // local (sigue visible offline); si no, la remota.
    const local = offline.coverUrl(t.id);
    const artwork = local
      ? [{ src: local, sizes: '512x512', type: 'image/jpeg' }]
      : t.cover_url
        ? [{ src: new URL(t.cover_url, window.location.origin).toString(), sizes: '512x512', type: 'image/jpeg' }]
        : [];

    media.setMetadata({
      title: t.title,
      artist: t.artist_name,
      album: t.album_title ?? '',
      artwork
    });
    media.setQueue(
      this.queue.map((item) => ({
        id: item.id,
        title: item.title,
        artist: item.artist_name,
        album: item.album_title ?? '',
        artwork: item.cover_url
          ? [{ src: new URL(item.cover_url, window.location.origin).toString(), sizes: '512x512', type: 'image/jpeg' }]
          : []
      })),
      this.index
    );

    // Los handlers no dependen de la pista; basta registrarlos una vez.
    if (this.actionHandlersSet) return;
    this.actionHandlersSet = true;
    media.setActionHandler('play', () => this.el?.play());
    media.setActionHandler('pause', () => this.pauseExplicit());
    media.setActionHandler('stop', () => this.pauseExplicit());
    media.setActionHandler('nexttrack', () => this.next());
    media.setActionHandler('previoustrack', () => this.prev());
    media.setActionHandler('seekbackward', () => this.seek(Math.max(0, (this.el?.currentTime ?? 0) - 10)));
    media.setActionHandler('seekforward', () =>
      this.seek(Math.min(this.el?.duration ?? 0, (this.el?.currentTime ?? 0) + 10))
    );
    media.setActionHandler('seekto', (d) => {
      if (d.seekTime != null) this.seek(d.seekTime);
    });
    media.setActionHandler('playfrommediaid', (d) => {
      if (d.index != null) this.jumpTo(d.index);
    });
  }

  private setPlaybackState(state: 'none' | 'paused' | 'playing') {
    media.setPlaybackState(state);
  }

  private updatePositionState() {
    const el = this.el;
    if (!el || !isFinite(el.duration) || el.duration <= 0) return;
    media.setPositionState({
      duration: el.duration,
      position: el.currentTime,
      playbackRate: el.playbackRate || 1.0
    });
  }
}

export const player = new PlayerState();
