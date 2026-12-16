// Lector de .zip en el navegador, sin dependencias.
//
// Lee el directorio central (al final del fichero) con File.slice, así que no
// carga el zip entero en memoria: un álbum de 500 MB en el WebView de Android
// cabe igual. Cada entrada se extrae al subirla: las guardadas (STORE) son un
// slice del propio fichero y las comprimidas (DEFLATE) se descomprimen en
// streaming con DecompressionStream('deflate-raw').
//
// Se extrae en el cliente y no en el servidor porque bbeat.howl.wtf va detrás
// de Cloudflare, que corta los cuerpos de más de 100 MB: un zip de un álbum
// suele pasar de eso, cada pista por separado no.

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

export type ZipEntry = {
  /** Ruta dentro del zip, con '/' como separador. */
  path: string;
  /** Nombre del fichero sin carpetas. */
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  encrypted: boolean;
  isDir: boolean;
  localHeaderOffset: number;
};

export class ZipError extends Error {}

async function readBytes(blob: Blob, start: number, end: number): Promise<DataView> {
  const buf = await blob.slice(start, end).arrayBuffer();
  return new DataView(buf);
}

function decodeName(bytes: Uint8Array): string {
  // UTF-8 (flag 11) o CP437. TextDecoder no trae CP437, pero los nombres solo
  // se usan para el título por defecto y la extensión, que son ASCII casi
  // siempre; un carácter raro sale como '�' sin romper nada.
  return new TextDecoder('utf-8').decode(bytes);
}

/** Lista las entradas del zip a partir del directorio central. */
export async function listZipEntries(zip: Blob): Promise<ZipEntry[]> {
  // El registro EOCD mide 22 bytes + un comentario de hasta 65535.
  const tailStart = Math.max(0, zip.size - (22 + 0xffff));
  const tail = await readBytes(zip, tailStart, zip.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('no es un .zip válido');

  const count = tail.getUint16(eocd + 10, true);
  const cdSize = tail.getUint32(eocd + 12, true);
  const cdOffset = tail.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('zip de más de 4 GB (ZIP64): no está soportado, sube las pistas sueltas');
  }
  if (cdOffset + cdSize > zip.size) throw new ZipError('el .zip está incompleto o dañado');

  const cd = await readBytes(zip, cdOffset, cdOffset + cdSize);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== SIG_CEN) {
      throw new ZipError('el .zip está dañado (directorio central)');
    }
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    const compressedSize = cd.getUint32(p + 20, true);
    const size = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    const localHeaderOffset = cd.getUint32(p + 42, true);
    const nameBytes = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen);
    const path = decodeName(nameBytes).replace(/\\/g, '/');
    const isDir = path.endsWith('/');
    entries.push({
      path,
      name: path.split('/').filter(Boolean).pop() ?? '',
      method,
      compressedSize,
      size,
      encrypted: (flags & 1) === 1,
      isDir,
      localHeaderOffset
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Entradas que no son ficheros de usuario: carpetas, basura de macOS, ocultos. */
export function isJunkEntry(e: ZipEntry): boolean {
  if (e.isDir || !e.name) return true;
  if (e.path.startsWith('__MACOSX/') || e.path.includes('/__MACOSX/')) return true;
  return e.name.startsWith('.');
}

/** Contenido descomprimido de una entrada. */
export async function readZipEntry(zip: Blob, e: ZipEntry): Promise<Blob> {
  if (e.encrypted) throw new ZipError(`${e.name}: está cifrado con contraseña`);
  // La cabecera local repite nombre y "extra" con longitudes que pueden no
  // coincidir con las del directorio central: hay que leerla.
  const loc = await readBytes(zip, e.localHeaderOffset, e.localHeaderOffset + 30);
  if (loc.byteLength < 30 || loc.getUint32(0, true) !== SIG_LOC) {
    throw new ZipError(`${e.name}: cabecera dañada`);
  }
  const start = e.localHeaderOffset + 30 + loc.getUint16(26, true) + loc.getUint16(28, true);
  const raw = zip.slice(start, start + e.compressedSize);
  if (e.method === METHOD_STORE) return raw;
  if (e.method !== METHOD_DEFLATE) {
    throw new ZipError(`${e.name}: compresión no soportada (método ${e.method})`);
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new ZipError('este navegador no puede descomprimir .zip; actualízalo o sube las pistas sueltas');
  }
  const out = await new Response(
    raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))
  ).blob();
  if (out.size !== e.size) throw new ZipError(`${e.name}: el contenido no cuadra, el .zip está dañado`);
  return out;
}
