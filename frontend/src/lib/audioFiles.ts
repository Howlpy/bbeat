// Qué ficheros elegidos por el usuario son audio subible, y con qué extensión.
//
// El backend decide el formato por la extensión del nombre. En Android, al
// elegir desde la categoría "Audio" del selector, el WebView entrega el título
// de la canción como nombre, sin extensión ("Mi canción"), y antes esos
// ficheros se descartaban en silencio. Aquí se mira la extensión, luego el
// tipo MIME y, si nada de eso sirve, los primeros bytes del fichero.

import { isJunkEntry, listZipEntries, readZipEntry, ZipError } from './zipReader';

export const AUDIO_EXTS = ['.mp3', '.flac', '.ogg', '.opus', '.m4a', '.aac', '.wav'] as const;

const MIME_EXT: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/ogg': '.ogg',
  'audio/vorbis': '.ogg',
  'audio/opus': '.opus',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/x-aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/vnd.wave': '.wav'
};

const ZIP_MIMES = new Set(['application/zip', 'application/x-zip-compressed', 'application/x-zip']);

export function extOf(name: string): string {
  const m = /\.[^./\\]+$/.exec(name);
  return m ? m[0].toLowerCase() : '';
}

export function isAudioExt(ext: string): boolean {
  return (AUDIO_EXTS as readonly string[]).includes(ext);
}

export function extFromMime(type: string): string | null {
  return MIME_EXT[type.split(';')[0].trim().toLowerCase()] ?? null;
}

/** Extensión según la firma del contenido (primeros bytes), o null. */
export function sniffAudioExt(b: Uint8Array): string | null {
  const ascii = (off: number, s: string) =>
    b.length >= off + s.length && [...s].every((c, i) => b[off + i] === c.charCodeAt(0));
  if (ascii(0, 'ID3')) return '.mp3';
  if (ascii(0, 'fLaC')) return '.flac';
  if (ascii(0, 'OggS')) return ascii(28, 'OpusHead') ? '.opus' : '.ogg';
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return '.wav';
  if (ascii(4, 'ftyp')) return '.m4a';
  if (b.length >= 2 && b[0] === 0xff) {
    // Cabecera de trama MPEG: 11 bits de sincronía. layer 00 = ADTS (AAC).
    if ((b[1] & 0xe0) === 0xe0) return (b[1] & 0x06) === 0 ? '.aac' : '.mp3';
  }
  return null;
}

export function isZip(file: File): boolean {
  return extOf(file.name) === '.zip' || ZIP_MIMES.has(file.type);
}

/** Nombre limpio para el título por defecto: sin extensión ni guiones bajos. */
export function cleanName(name: string): string {
  const ext = extOf(name);
  const base = ext && (isAudioExt(ext) || ext === '.zip') ? name.slice(0, -ext.length) : name;
  return base.replace(/_/g, ' ').trim();
}

/**
 * Devuelve el fichero con una extensión de audio que el backend acepte, o
 * null si no es audio. Si el nombre ya la trae, es el mismo objeto.
 */
export async function asAudioFile(file: Blob, name: string): Promise<File | null> {
  const ext = extOf(name);
  if (isAudioExt(ext)) return file instanceof File && file.name === name ? file : new File([file], name);
  let detected = file.type ? extFromMime(file.type) : null;
  if (!detected) {
    const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    detected = sniffAudioExt(head);
  }
  if (!detected) return null;
  return new File([file], `${name}${detected}`, { type: file.type });
}

export type Picked = { files: File[]; ignored: string[]; errors: string[] };

/**
 * Convierte lo que eligió o soltó el usuario en ficheros de audio subibles:
 * los zips se abren y se toman sus pistas (en el orden del zip), y lo que no
 * es audio se devuelve aparte para avisar en vez de descartarlo en silencio.
 */
export async function collectAudio(list: Iterable<File>): Promise<Picked> {
  const out: Picked = { files: [], ignored: [], errors: [] };
  for (const f of list) {
    if (isZip(f)) {
      try {
        const entries = (await listZipEntries(f)).filter((e) => !isJunkEntry(e));
        let found = 0;
        const errorsBefore = out.errors.length;
        for (const e of entries) {
          const ext = extOf(e.name);
          // Dentro de un zip solo cuentan los audios con extensión: las
          // portadas, .cue, .log, .txt, etc. son normales y no se avisan.
          if (!isAudioExt(ext)) continue;
          try {
            out.files.push(new File([await readZipEntry(f, e)], e.name));
            found++;
          } catch (err) {
            out.errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        if (!found && out.errors.length === errorsBefore) out.errors.push(`${f.name}: no tiene pistas de audio`);
      } catch (err) {
        const msg = err instanceof ZipError ? err.message : String(err);
        out.errors.push(`${f.name}: ${msg}`);
      }
      continue;
    }
    const audio = await asAudioFile(f, f.name);
    if (audio) out.files.push(audio);
    else out.ignored.push(f.name);
  }
  return out;
}
