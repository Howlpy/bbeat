<script lang="ts">
  import { pushBack } from '$lib/backstack.svelte';
  import { coverSrc } from '$lib/cover';
  import { onMount, type Snippet } from 'svelte';
  import { fly, fade } from 'svelte/transition';
  import {
    MoreVertical,
    Pencil,
    Trash2,
    Music2,
    Heart,
    ListPlus,
    CornerDownRight,
    Download,
    CircleCheck,
    Loader2,
    AlertCircle,
    Play,
    ListMusic,
    ListX,
    ChevronLeft,
    Check,
    Plus,
    X
  } from 'lucide-svelte';
  import { player } from '$lib/player.svelte';
  import { offline } from '$lib/offline.svelte';
  import { formatDuration, api, type Track, type Album } from '$lib/api';
  import { genreLabel } from '$lib/genres';
  import EditTrackDialog from './EditTrackDialog.svelte';

  let {
    tracks = $bindable(),
    showAlbum = true,
    showGenre = false,
    numbered = false,
    meta,
    trailing,
    sectionLabel,
    numberFor,
    removeFrom,
    onchanged
  }: {
    tracks: Track[];
    showAlbum?: boolean;
    showGenre?: boolean;
    /** Muestra el número de posición (1, 2, 3…) antes de la carátula. */
    numbered?: boolean;
    /** Texto discreto extra al final del subtítulo de cada pista. */
    meta?: (t: Track) => string | null | undefined;
    /** Contenido extra junto al botón de me gusta (fuera del botón de play). */
    trailing?: Snippet<[Track, number]>;
    /** Si devuelve texto, se pinta como separador antes de esa pista. */
    sectionLabel?: (t: Track, i: number) => string | null | undefined;
    /** Número a mostrar con `numbered`; null deja el hueco vacío. Por defecto i + 1. */
    numberFor?: (t: Track, i: number) => number | null;
    /** Playlist/álbum que se está viendo, si el usuario puede sacar pistas de él. */
    removeFrom?: Album | null;
    onchanged?: () => void;
  } = $props();

  let sheetTrack = $state<Track | null>(null);
  let sheetIndex = $state(0);
  let editing = $state<Track | null>(null);
  let albumsCache = $state<Album[]>([]);
  let poppedId = $state<number | null>(null);

  // El selector de playlist vive dentro del mismo sheet: en móvil, apilar
  // diálogos encima del sheet acaba en una pila que no se sabe cerrar.
  let sheetView = $state<'menu' | 'playlist'>('menu');
  let newPlaylistName = $state('');
  let addingTo = $state<number | null>(null);
  let addError = $state<string | null>(null);
  let toast = $state<string | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  const playlists = $derived(albumsCache.filter((a) => a.kind === 'playlist'));

  function flash(msg: string) {
    toast = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast = null), 2600);
  }

  async function refreshAlbums() {
    try {
      albumsCache = (await api.albums('mine')).items;
    } catch {}
  }

  async function addToPlaylist(playlist: Album, t: Track) {
    if (addingTo !== null) return;
    addingTo = playlist.id;
    addError = null;
    try {
      const r = await api.addTracksToAlbum(playlist.id, [t.id]);
      closeSheet();
      flash(
        r.added > 0
          ? `Añadida a «${playlist.title}»`
          : `«${t.title}» ya estaba en «${playlist.title}»`
      );
      // El contador de pistas de la playlist cambia: que no quede desfasado.
      refreshAlbums();
    } catch (e) {
      addError = e instanceof Error ? e.message : String(e);
    } finally {
      addingTo = null;
    }
  }

  async function createPlaylistWith(t: Track) {
    const title = newPlaylistName.trim();
    if (!title || addingTo !== null) return;
    addingTo = -1;
    addError = null;
    try {
      const album = await api.createAlbum({ title, kind: 'playlist' });
      await api.addTracksToAlbum(album.id, [t.id]);
      newPlaylistName = '';
      closeSheet();
      flash(`Playlist «${title}» creada con «${t.title}»`);
      refreshAlbums();
    } catch (e) {
      addError = e instanceof Error ? e.message : String(e);
    } finally {
      addingTo = null;
    }
  }

  // Solo los álbumes/playlists que puedes mutar (para mover/añadir pistas).
  onMount(refreshAlbums);

  function openSheet(e: MouseEvent, t: Track, i: number) {
    e.stopPropagation();
    sheetTrack = t;
    sheetIndex = i;
    sheetView = 'menu';
    addError = null;
  }
  // Atrás de Android: de la vista de playlist al menú, y luego cierra el sheet.
  $effect(() => {
    if (!sheetTrack) return;
    return pushBack(() => {
      if (sheetView === 'playlist') sheetView = 'menu';
      else closeSheet();
    });
  });

  function closeSheet() {
    sheetTrack = null;
    sheetView = 'menu';
    newPlaylistName = '';
    addError = null;
  }

  function openEdit(track: Track) {
    editing = track;
    closeSheet();
  }

  async function toggleLike(e: MouseEvent, t: Track) {
    e.stopPropagation();
    const next = !t.liked;
    t.liked = next; // optimista
    if (next) {
      poppedId = t.id;
      setTimeout(() => poppedId === t.id && (poppedId = null), 380);
    }
    try {
      if (next) await api.likeTrack(t.id);
      else await api.unlikeTrack(t.id);
    } catch {
      t.liked = !next; // revertir si falla
    }
  }

  function playFromSheet() {
    if (sheetTrack) player.playTracks(tracks, sheetIndex);
    closeSheet();
  }
  function addToQueue(t: Track) {
    player.addToQueue(t);
    closeSheet();
  }
  function playNext(t: Track) {
    player.playNext(t);
    closeSheet();
  }
  function toggleDownload(t: Track) {
    if (offline.has(t.id)) offline.remove(t.id);
    else offline.download(t);
    closeSheet();
  }

  async function removeFromList(t: Track) {
    const list = removeFrom;
    closeSheet();
    if (!list) return;
    try {
      await api.removeTrackFromAlbum(list.id, t.id);
      flash(`«${t.title}» quitada de «${list.title}»`);
      refreshAlbums();
      onchanged?.();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    }
  }

  async function deleteTrack(t: Track) {
    closeSheet();
    if (!confirm(`¿Borrar "${t.title}"? Se eliminará el fichero del disco.`)) return;
    try {
      await api.deleteTrack(t.id);
      onchanged?.();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    }
  }
</script>

<ul class="divide-y divide-line">
  {#each tracks as t, i (t.id)}
    {@const isCurrent = player.current?.id === t.id}
    {@const section = sectionLabel?.(t, i)}
    {#if section}
      <li class="px-3 pb-1 pt-4 text-[11px] font-medium uppercase tracking-wider text-fg-subtle" aria-hidden="true">{section}</li>
    {/if}
    <li>
      <div
        class="flex w-full items-center gap-1 px-2 py-1.5 text-left hover:bg-surface"
        class:bg-surface={isCurrent}
      >
        <button
          onclick={() => player.playTracks(tracks, i)}
          class="flex min-w-0 flex-1 items-center gap-3 py-1 text-left"
          class:opacity-40={!offline.canPlay(t.id)}
          aria-disabled={!offline.canPlay(t.id)}
        >
          {#if numbered}
            <span class="w-6 flex-none text-center text-xs font-semibold tabular-nums" class:text-accent={isCurrent} class:text-fg-subtle={!isCurrent}>{(numberFor ? numberFor(t, i) : i + 1) ?? ''}</span>
          {/if}
          <span class="relative size-10 flex-none">
            {#if t.cover_url}
              <img loading="lazy" decoding="async" src={coverSrc(t.cover_url, 96)} alt="" class="size-10 rounded-lg object-cover" />
            {:else}
              <div class="grid size-10 place-items-center rounded-lg bg-surface-2 text-fg-subtle">
                <Music2 size={16} />
              </div>
            {/if}
            {#if isCurrent && player.isPlaying}
              <span class="absolute inset-0 grid place-items-center rounded-lg bg-black/45">
                <span class="flex h-3.5 items-end gap-[2px]">
                  <span class="eq-bar"></span>
                  <span class="eq-bar" style="animation-delay:.25s"></span>
                  <span class="eq-bar" style="animation-delay:.45s"></span>
                </span>
              </span>
            {/if}
          </span>
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm" class:text-accent={isCurrent}>{t.title}</div>
            <div class="truncate text-xs text-fg-subtle">
              {t.artist_name}{#if showAlbum && t.album_title} · {t.album_title}{/if}{#if showGenre} · {genreLabel(t.genre)}{/if}
            </div>
            <!-- Meta en su propia línea: en móvil, tras el artista, se cortaba. -->
            {#if meta && meta(t)}
              <div class="truncate text-xs tabular-nums text-fg-muted">{meta(t)}</div>
            {/if}
          </div>
          <!-- Con columna extra (p. ej. oyentes) la duración sobra en móvil: deja sitio al texto. -->
          <span class="flex-none text-xs tabular-nums text-fg-subtle" class:hidden={!!trailing} class:sm:inline={!!trailing}>
            {formatDuration(t.duration_ms)}
          </span>
        </button>
        {@render trailing?.(t, i)}
        {#if offline.downloading.has(t.id)}
          <span class="flex-none text-accent" title="Descargando…"><Loader2 size={14} class="animate-spin" /></span>
        {:else if offline.has(t.id)}
          <span class="flex-none text-accent" title="Descargada"><CircleCheck size={14} /></span>
        {:else if offline.failed.has(t.id)}
          <button onclick={(e) => { e.stopPropagation(); offline.download(t); }} class="flex-none text-danger" title="Falló — reintentar"><AlertCircle size={14} /></button>
        {/if}
        <button
          onclick={(e) => toggleLike(e, t)}
          class="grid size-10 flex-none place-items-center rounded-full transition hover:bg-surface-2"
          class:text-accent={t.liked}
          class:text-fg-subtle={!t.liked}
          class:heart-pop={poppedId === t.id}
          aria-label={t.liked ? 'Quitar de me gusta' : 'Me gusta'}
          title={t.liked ? 'Quitar de me gusta' : 'Me gusta'}
        ><Heart size={16} fill={t.liked ? 'currentColor' : 'none'} /></button>
        <button
          onclick={(e) => openSheet(e, t, i)}
          class="grid size-10 flex-none place-items-center rounded-full text-fg-subtle hover:bg-surface-2 hover:text-fg"
          aria-label="Más opciones"
        ><MoreVertical size={16} /></button>
      </div>
    </li>
  {/each}
</ul>

{#if sheetTrack}
  {@const t = sheetTrack}
  <button
    class="fixed inset-0 z-[60] cursor-default bg-black/60"
    onclick={closeSheet}
    aria-label="Cerrar"
    transition:fade={{ duration: 150 }}
  ></button>
  <div
    class="fixed inset-x-0 bottom-0 z-[61] mx-auto max-w-2xl rounded-t-xl border border-b-0 border-line bg-surface pb-[env(safe-area-inset-bottom)] shadow-2xl shadow-black/50"
    transition:fly={{ y: 420, duration: 280 }}
  >
    <div class="flex justify-center pt-2.5"><span class="h-1 w-10 rounded-full bg-line-strong"></span></div>
    <div class="flex items-center gap-3 px-4 py-3">
      {#if sheetView === 'playlist'}
        <button
          onclick={() => (sheetView = 'menu')}
          class="grid size-10 flex-none place-items-center rounded-full text-fg-muted hover:bg-surface-2"
          aria-label="Volver"
        ><ChevronLeft size={18} /></button>
      {:else if t.cover_url}
        <img loading="lazy" decoding="async" src={coverSrc(t.cover_url, 96)} alt="" class="size-12 flex-none rounded-lg object-cover" />
      {:else}
        <div class="grid size-12 flex-none place-items-center rounded-lg bg-surface-2 text-fg-subtle"><Music2 size={18} /></div>
      {/if}
      <div class="min-w-0 flex-1">
        <div class="truncate text-sm font-medium">{t.title}</div>
        <div class="truncate text-xs text-fg-subtle">{t.artist_name}</div>
      </div>
      <button onclick={closeSheet} class="grid size-10 flex-none place-items-center rounded-full text-fg-muted hover:bg-surface-2" aria-label="Cerrar"><X size={18} /></button>
    </div>
    {#if sheetView === 'menu'}
    <div class="border-t border-line py-1 text-sm">
      <button onclick={playFromSheet} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2"><Play size={17} /> Reproducir</button>
      <button onclick={() => addToQueue(t)} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2"><ListPlus size={17} /> Añadir a la cola</button>
      <button onclick={() => playNext(t)} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2"><CornerDownRight size={17} /> Reproducir a continuación</button>
      <button onclick={() => (sheetView = 'playlist')} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2"><ListMusic size={17} /> Añadir a una playlist</button>
      <button onclick={(e) => { toggleLike(e, t); closeSheet(); }} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2">
        <Heart size={17} class={t.liked ? 'text-accent' : ''} fill={t.liked ? 'currentColor' : 'none'} /> {t.liked ? 'Quitar de me gusta' : 'Me gusta'}
      </button>
      <button onclick={() => toggleDownload(t)} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2">
        {#if offline.downloading.has(t.id)}
          <Loader2 size={17} class="animate-spin" /> Descargando…
        {:else if offline.has(t.id)}
          <CircleCheck size={17} class="text-accent" /> Quitar descarga
        {:else if offline.failed.has(t.id)}
          <AlertCircle size={17} class="text-danger" /> Reintentar descarga
        {:else}
          <Download size={17} /> Descargar
        {/if}
      </button>
      {#if offline.failed.has(t.id) && offline.lastError}
        <p class="px-4 pb-2 text-xs text-danger/80">Error: {offline.lastError}</p>
      {/if}
      <div class="my-1 border-t border-line"></div>
      {#if removeFrom}
        <button onclick={() => removeFromList(t)} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2"><ListX size={17} /> {removeFrom.kind === 'playlist' ? 'Quitar de esta playlist' : 'Quitar de este álbum'}</button>
      {/if}
      <button onclick={() => openEdit(t)} class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2"><Pencil size={17} /> Editar</button>
      <button onclick={() => deleteTrack(t)} class="flex min-h-12 w-full items-center gap-3 px-4 text-left text-danger hover:bg-surface-2"><Trash2 size={17} /> Borrar de la biblioteca</button>
    </div>
    {:else}
    <div class="border-t border-line text-sm">
      <p class="px-4 pt-3 text-xs uppercase tracking-wider text-fg-subtle">Añadir a</p>
      <div class="max-h-64 overflow-y-auto py-1">
        {#each playlists as pl (pl.id)}
          <button
            onclick={() => addToPlaylist(pl, t)}
            disabled={addingTo !== null}
            class="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-surface-2 disabled:opacity-50"
          >
            <span class="grid size-9 flex-none place-items-center overflow-hidden rounded-lg bg-surface-2 text-fg-subtle">
              {#if pl.cover_url}
                <img loading="lazy" decoding="async" src={pl.cover_url} alt="" class="size-9 object-cover" />
              {:else}
                <ListMusic size={16} />
              {/if}
            </span>
            <span class="min-w-0 flex-1">
              <span class="block truncate">{pl.title}</span>
              <span class="block text-xs text-fg-subtle">{pl.track_count} pistas</span>
            </span>
            {#if addingTo === pl.id}
              <Loader2 size={16} class="flex-none animate-spin text-accent" />
            {:else}
              <Check size={16} class="flex-none text-fg-subtle" />
            {/if}
          </button>
        {:else}
          <p class="px-4 py-3 text-xs text-fg-subtle">Todavía no tienes ninguna playlist.</p>
        {/each}
      </div>
      <div class="flex items-center gap-2 border-t border-line px-4 py-3">
        <Plus size={16} class="flex-none text-fg-subtle" />
        <input
          bind:value={newPlaylistName}
          onkeydown={(e) => e.key === 'Enter' && createPlaylistWith(t)}
          placeholder="Crear playlist nueva…"
          class="min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 py-2 text-sm placeholder:text-fg-subtle focus:border-accent focus:outline-none"
        />
        <button
          onclick={() => createPlaylistWith(t)}
          disabled={!newPlaylistName.trim() || addingTo !== null}
          class="flex-none rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-fg disabled:opacity-40 min-h-11 sm:min-h-10"
        >Crear</button>
      </div>
      {#if addError}
        <p class="px-4 pb-3 text-xs text-danger">{addError}</p>
      {/if}
    </div>
    {/if}
  </div>
{/if}

{#if toast}
  <div
    class="fixed inset-x-0 bottom-24 z-[70] mx-auto w-fit max-w-[90vw] rounded-full border border-line-strong bg-surface-2 px-4 py-2.5 text-sm text-fg shadow-xl"
    transition:fade={{ duration: 150 }}
  >{toast}</div>
{/if}

{#if editing}
  <EditTrackDialog
    track={editing}
    albums={albumsCache}
    onclose={() => (editing = null)}
    onsaved={() => onchanged?.()}
  />
{/if}
