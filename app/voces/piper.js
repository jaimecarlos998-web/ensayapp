/* EnsayApp · voces propias (Piper, código abierto, MIT): se bajan una vez y se generan en el teléfono */
import * as ort from './ort.wasm.min.mjs';
import { createPiperPhonemize } from './piper_phonemize.mjs';

const HERE = new URL('./', import.meta.url).href;
ort.env.wasm.wasmPaths = HERE;
ort.env.wasm.numThreads = 1;
const CACHE = 'ensayapp-voces-v1';
let BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
export const setBase = b => { BASE = b; };

export const VOCES = [
  {id:'es_AR-daniela-high',    path:'es/es_AR/daniela/high/es_AR-daniela-high',      pais:'Argentina', mb:114, hablantes:[{n:'Daniela', g:'f', sid:0}]},
  {id:'es_ES-sharvard-medium', path:'es/es_ES/sharvard/medium/es_ES-sharvard-medium', pais:'España',    mb:77,  hablantes:[{n:'Sharvard hombre', g:'m', sid:0}, {n:'Sharvard mujer', g:'f', sid:1}]},
  {id:'es_MX-ald-medium',      path:'es/es_MX/ald/medium/es_MX-ald-medium',            pais:'México',    mb:63,  hablantes:[{n:'Ald', g:'m', sid:0}]},
  {id:'es_ES-davefx-medium',   path:'es/es_ES/davefx/medium/es_ES-davefx-medium',      pais:'España',    mb:63,  hablantes:[{n:'Davefx', g:'m', sid:0}]},
  {id:'es_MX-claude-high',     path:'es/es_MX/claude/high/es_MX-claude-high',          pais:'México',    mb:63,  hablantes:[{n:'Claude', g:'f', sid:0}]},
];
const voz = id => VOCES.find(v => v.id === id);
const urlOf = (id, ext) => BASE + voz(id).path + ext;

async function cached(url, onProg){
  const c = await caches.open(CACHE);
  const hit = await c.match(url);
  if(hit) return hit;
  const r = await fetch(url);
  if(!r.ok) throw new Error('No se pudo bajar (' + r.status + ')');
  const total = +(r.headers.get('Content-Length') || 0), parts = []; let got = 0;
  const rd = r.body.getReader();
  for(;;){ const {done, value} = await rd.read(); if(done) break; parts.push(value); got += value.length; onProg && onProg(got, total); }
  const blob = new Blob(parts);
  await c.put(url, new Response(blob, {headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(blob.size)}}));
  return c.match(url);
}
export async function bajada(id){ const c = await caches.open(CACHE); return !!(await c.match(urlOf(id, '.onnx'))) && !!(await c.match(urlOf(id, '.onnx.json'))); }
export async function bajar(id, onProg){ await cached(urlOf(id, '.onnx.json')); await cached(urlOf(id, '.onnx'), onProg); }
export async function borrar(id){ const c = await caches.open(CACHE); await c.delete(urlOf(id, '.onnx')); await c.delete(urlOf(id, '.onnx.json')); delete SES[id]; }

const SES = {};
async function sesion(id){
  if(!SES[id]) SES[id] = (async () => {
    const cfg = await (await cached(urlOf(id, '.onnx.json'))).json();
    const buf = await (await cached(urlOf(id, '.onnx'))).arrayBuffer();
    const s = await ort.InferenceSession.create(buf, {executionProviders: ['wasm']});
    return {cfg, s};
  })().catch(e => { delete SES[id]; throw e; });
  return SES[id];
}
export const cargar = id => sesion(id).then(() => true);

// texto -> fonemas (espeak), una instancia nueva por llamada (así viene armado el módulo)
let WASM = null, DATA = null;
async function fonemas(text, lang){
  if(!WASM) WASM = fetch(HERE + 'piper_phonemize.wasm').then(r => r.arrayBuffer());
  if(!DATA) DATA = fetch(HERE + 'piper_phonemize.data').then(r => r.arrayBuffer());
  const [wasmBinary, data] = await Promise.all([WASM, DATA]);
  return new Promise((res, rej) => {
    let out = '';
    createPiperPhonemize({
      wasmBinary, getPreloadedPackage: () => data.slice(0),
      print: d => { out = d; try { res(JSON.parse(d)); } catch(e){ rej(e); } },
      printErr: m => console.warn('fonemas:', m),
      locateFile: u => HERE + (u.endsWith('.wasm') ? 'piper_phonemize.wasm' : 'piper_phonemize.data'),
    }).then(m => m.callMain(['-l', lang, '--input', JSON.stringify([{text}]), '--espeak_data', '/espeak-ng-data'])).catch(rej);
  });
}

// devuelve {wav: Blob, seg: duración del audio, ms: lo que tardó}
export async function generar(id, sid, text, {ritmo = 1} = {}){
  const t0 = performance.now();
  const {cfg, s} = await sesion(id);
  const ph = await fonemas(text.trim(), cfg.espeak.voice);
  // armar los ids con el mapa de la voz (cada voz trae el suyo); una pasada por oración
  const M = cfg.phoneme_id_map, pad = M['_'][0], inf = cfg.inference, rate = cfg.audio.sample_rate;
  // fonemas en una sola lista: cortar en frases después de . ! ? (como hace Piper)
  let frases = null;
  if(ph.phonemes){
    const flat = [].concat(...ph.phonemes.map(x => Array.isArray(x) ? x : [x])).flatMap(c => Array.from(c));
    frases = [[]]; flat.forEach(c => { frases[frases.length - 1].push(c); if('.!?'.includes(c)) frases.push([]); });
    frases = frases.filter(f => f.some(c => !' .!?,'.includes(c)));
  }
  const lotes = frases ? frases.map(f => { const ids = [...M['^'], pad]; f.forEach(p => { if(M[p]) ids.push(...M[p], pad); }); ids.push(...M['$']); return ids; }) : [ph.phoneme_ids];
  const trozos = [];
  for(const ids of lotes){
    if(ids.length < 4) continue;
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale, inf.length_scale / ritmo, inf.noise_w]), [3]),
    };
    if(cfg.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(sid || 0)]), [1]);
    const out = await s.run(feeds);
    trozos.push(out.output.data, new Float32Array(Math.round(rate * 0.18)));
  }
  const n = trozos.reduce((a, t) => a + t.length, 0), pcm = new Float32Array(n); let o = 0;
  trozos.forEach(t => { pcm.set(t, o); o += t.length; });
  return {wav: toWav(pcm, rate), seg: pcm.length / rate, ms: performance.now() - t0};
}
function toWav(f, rate){
  const v = new DataView(new ArrayBuffer(44 + f.length * 2));
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + f.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, f.length * 2, true);
  for(let i = 0; i < f.length; i++){ const x = Math.max(-1, Math.min(1, f[i])); v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true); }
  return new Blob([v.buffer], {type: 'audio/wav'});
}
