import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { asAudioFile, cleanName, collectAudio, sniffAudioExt } from './audioFiles';
import { listZipEntries, readZipEntry } from './zipReader';

// Cabeceras reales de cada formato (lo justo para la firma).
const MP3_ID3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
const MP3_FRAME = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0, 0]);
const AAC_ADTS = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0, 0, 0]);
const ascii = (s: string) => new TextEncoder().encode(s);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

type ZipIn = { name: string; data: Uint8Array; deflate?: boolean; descriptor?: boolean; extra?: number };

/** Zip mínimo pero conforme: cabeceras locales, directorio central y EOCD. */
function makeZip(files: ZipIn[], comment = ''): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = ascii(f.name);
    const body = f.deflate ? new Uint8Array(deflateRawSync(f.data)) : f.data;
    const crc = crc32(f.data);
    const method = f.deflate ? 8 : 0;
    const flags = 0x0800 | (f.descriptor ? 0x0008 : 0);
    // La cabecera local puede llevar un "extra" distinto del central.
    const extra = new Uint8Array(f.extra ?? 0);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, flags, true);
    lh.setUint16(8, method, true);
    // Con descriptor, la cabecera local lleva tamaños y CRC a cero.
    lh.setUint32(14, f.descriptor ? 0 : crc, true);
    lh.setUint32(18, f.descriptor ? 0 : body.length, true);
    lh.setUint32(22, f.descriptor ? 0 : f.data.length, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, extra.length, true);
    const parts = [new Uint8Array(lh.buffer), name, extra, body];
    if (f.descriptor) {
      const dd = new DataView(new ArrayBuffer(16));
      dd.setUint32(0, 0x08074b50, true);
      dd.setUint32(4, crc, true);
      dd.setUint32(8, body.length, true);
      dd.setUint32(12, f.data.length, true);
      parts.push(new Uint8Array(dd.buffer));
    }
    const local = cat(...parts);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, flags, true);
    ch.setUint16(10, method, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, body.length, true);
    ch.setUint32(24, f.data.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    centrals.push(cat(new Uint8Array(ch.buffer), name));
    locals.push(local);
    offset += local.length;
  }
  const cd = cat(...centrals);
  const c = ascii(comment);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, files.length, true);
  eocd.setUint16(10, files.length, true);
  eocd.setUint32(12, cd.length, true);
  eocd.setUint32(16, offset, true);
  eocd.setUint16(20, c.length, true);
  return cat(...locals, cd, new Uint8Array(eocd.buffer), c);
}

const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

describe('sniffAudioExt', () => {
  it('reconoce los formatos que acepta el backend', () => {
    expect(sniffAudioExt(MP3_ID3)).toBe('.mp3');
    expect(sniffAudioExt(MP3_FRAME)).toBe('.mp3');
    expect(sniffAudioExt(AAC_ADTS)).toBe('.aac');
    expect(sniffAudioExt(ascii('fLaC\0\0\0"'))).toBe('.flac');
    expect(sniffAudioExt(cat(ascii('RIFF'), new Uint8Array(4), ascii('WAVEfmt ')))).toBe('.wav');
    expect(sniffAudioExt(cat(new Uint8Array([0, 0, 0, 0x20]), ascii('ftypM4A ')))).toBe('.m4a');
    const ogg = cat(ascii('OggS'), new Uint8Array(24));
    expect(sniffAudioExt(ogg)).toBe('.ogg');
    expect(sniffAudioExt(cat(ogg, ascii('OpusHead')))).toBe('.opus');
  });

  it('no confunde otros ficheros con audio', () => {
    expect(sniffAudioExt(ascii('PK\x03\x04'))).toBeNull();
    expect(sniffAudioExt(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBeNull(); // JPEG
    expect(sniffAudioExt(ascii('hola'))).toBeNull();
    expect(sniffAudioExt(new Uint8Array())).toBeNull();
  });
});

describe('asAudioFile', () => {
  it('deja tal cual un fichero con extensión de audio, sin importar mayúsculas', async () => {
    const f = new File([MP3_ID3], 'Tema.MP3');
    expect(await asAudioFile(f, f.name)).toBe(f);
  });

  it('añade la extensión por el MIME cuando el nombre no la trae (selector de Android)', async () => {
    const f = new File([MP3_ID3], 'Mi canción', { type: 'audio/mpeg' });
    expect((await asAudioFile(f, f.name))?.name).toBe('Mi canción.mp3');
  });

  it('añade la extensión por el contenido si tampoco hay MIME', async () => {
    const f = new File([ascii('fLaC\0\0\0"')], 'Mr. Brightside');
    expect((await asAudioFile(f, f.name))?.name).toBe('Mr. Brightside.flac');
  });

  it('rechaza lo que no es audio', async () => {
    const f = new File([ascii('hola')], 'notas.txt', { type: 'text/plain' });
    expect(await asAudioFile(f, f.name)).toBeNull();
  });
});

describe('cleanName', () => {
  it('quita la extensión de audio y los guiones bajos', () => {
    expect(cleanName('01_Mi_tema.mp3')).toBe('01 Mi tema');
    expect(cleanName('Mr. Brightside')).toBe('Mr. Brightside');
  });
});

describe('zipReader', () => {
  it('lee entradas guardadas y comprimidas, con descriptor y extra local distinto', async () => {
    const a = cat(MP3_ID3, new Uint8Array(5000).fill(7));
    const b = cat(ascii('fLaC'), new Uint8Array(9000).fill(3));
    const c = cat(MP3_FRAME, new Uint8Array(3000).fill(1));
    const zip = new Blob([
      makeZip(
        [
          { name: 'Disco/01 - Uno.mp3', data: a },
          { name: 'Disco/02 - Dos.flac', data: b, deflate: true, descriptor: true },
          { name: 'Disco/03 - Tres.mp3', data: c, deflate: true, extra: 9 }
        ],
        'comentario del zip'
      )
    ]);
    const entries = await listZipEntries(zip);
    expect(entries.map((e) => e.name)).toEqual(['01 - Uno.mp3', '02 - Dos.flac', '03 - Tres.mp3']);
    expect(await bytes(await readZipEntry(zip, entries[0]))).toEqual(a);
    expect(await bytes(await readZipEntry(zip, entries[1]))).toEqual(b);
    expect(await bytes(await readZipEntry(zip, entries[2]))).toEqual(c);
  });

  it('falla con un mensaje claro si no es un zip', async () => {
    await expect(listZipEntries(new Blob([ascii('no soy un zip')]))).rejects.toThrow('no es un .zip');
  });
});

describe('collectAudio', () => {
  it('saca las pistas de un zip, ignora portadas y basura de macOS, y avisa de lo que no es audio', async () => {
    const zip = new File(
      [
        makeZip([
          { name: 'Disco/', data: new Uint8Array() },
          { name: 'Disco/01 - Uno.mp3', data: MP3_ID3, deflate: true },
          { name: 'Disco/cover.jpg', data: new Uint8Array([0xff, 0xd8, 0xff]) },
          { name: '__MACOSX/Disco/._01 - Uno.mp3', data: ascii('basura') },
          { name: 'Disco/.DS_Store', data: ascii('basura') },
          { name: 'Disco/02 - Dos.ogg', data: cat(ascii('OggS'), new Uint8Array(30)) }
        ])
      ],
      'disco.zip',
      { type: 'application/zip' }
    );
    const sueltoAndroid = new File([MP3_FRAME], 'Canción suelta', { type: 'audio/mpeg' });
    const texto = new File([ascii('hola')], 'leeme.txt', { type: 'text/plain' });

    const r = await collectAudio([zip, sueltoAndroid, texto]);
    expect(r.files.map((f) => f.name)).toEqual(['01 - Uno.mp3', '02 - Dos.ogg', 'Canción suelta.mp3']);
    expect(await bytes(r.files[0])).toEqual(MP3_ID3);
    expect(r.ignored).toEqual(['leeme.txt']);
    expect(r.errors).toEqual([]);
  });

  it('avisa si el zip no trae audio o está roto, sin tumbar el resto', async () => {
    const vacio = new File([makeZip([{ name: 'cover.jpg', data: new Uint8Array([0xff, 0xd8]) }])], 'vacio.zip');
    const roto = new File([ascii('PK\x03\x04 cortado')], 'roto.zip');
    const bueno = new File([MP3_ID3], 'bueno.mp3');
    const r = await collectAudio([vacio, roto, bueno]);
    expect(r.files.map((f) => f.name)).toEqual(['bueno.mp3']);
    expect(r.errors).toEqual(['vacio.zip: no tiene pistas de audio', 'roto.zip: no es un .zip válido']);
  });
});
