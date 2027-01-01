// data/videos.json にジャンルを付けて、サイト用の public/data/archives.js を生成します。
// あわせて確認画面（review.html）用の public/data/review-data.js と public/data/desc/*.js（概要欄）も作ります。
// 使い方:  node scripts/build.mjs
// 優先順位: 確認画面での修正（config/site-edits.json） ＞ 土台（config/base-tags.json） ＞ 自動判定
// 手動ジャンル:
//   - config/overrides.csv（ローカル）
//   - 環境変数 SHEET_CSV_URL があれば、Googleスプレッドシートの「ウェブに公開」CSVも読み込み（こちらが優先）
// CSVの列: videoId,genres,mode,memo
//   genres … 「|」か「、」区切りで複数可
//   mode   … replace（自動判定を置き換え）/ add（自動判定に追加）。空なら replace

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (p) => JSON.parse(await readFile(path.join(ROOT, p), 'utf8'));

// 表記ゆれ吸収: 全角半角・大文字小文字・カタカナ→ひらがな
export function normalize(s = '') {
  return s.normalize('NFKC').toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [header, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  const h = header.map((x) => x.trim().replace(/^﻿/, ''));
  return body.map((r) => Object.fromEntries(h.map((k, i) => [k, (r[i] ?? '').trim()])));
}

async function loadOverrides() {
  const map = new Map();
  const add = (rows, src) => {
    for (const r of rows) {
      if (!r.videoId) continue;
      const genres = r.genres.split(/[|、,]/).map((g) => g.trim()).filter(Boolean);
      map.set(r.videoId, { genres, mode: r.mode === 'add' ? 'add' : 'replace' });
    }
    console.log(`手動ジャンル（${src}）: ${rows.length} 行`);
  };
  const local = path.join(ROOT, 'config/overrides.csv');
  if (existsSync(local)) add(parseCsv(await readFile(local, 'utf8')), 'overrides.csv');
  if (process.env.SHEET_CSV_URL) {
    const res = await fetch(process.env.SHEET_CSV_URL);
    if (!res.ok) throw new Error(`スプレッドシート取得失敗: ${res.status}`);
    add(parseCsv(await res.text()), 'スプレッドシート');
  }
  return map;
}

// config/base-tags.json（土台のジャンル・出演者・ユニット・種類。2026-12-05 に genres.xlsx から移したもの）を読み込む
// 1動画1行: { "genres": [...], "cast": ["クララ", ...], "units": [...], "type": "配信", "reviewed": "..." }（書かれた項目だけ有効）
// 返り値: { map: 動画ID → ジャンル配列, cast: 動画ID → { names, units }, types, reviewed, order: 土台のジャンルの並び順 }
async function loadBase() {
  const file = path.join(ROOT, 'config/base-tags.json');
  const map = new Map(), cast = new Map(), types = new Map(), reviewed = new Set();
  if (!existsSync(file)) return { map, reviewed, cast, types, order: [] };
  const d = JSON.parse(await readFile(file, 'utf8'));
  const TYPE_OF = { '配信': 'live', '動画': 'video', 'ショート': 'short' };
  for (const [id, e] of Object.entries(d.videos || {})) {
    if (TYPE_OF[e.type]) types.set(id, TYPE_OF[e.type]);
    if (e.reviewed) reviewed.add(id);
    if (Array.isArray(e.genres) && e.genres.length) map.set(id, e.genres); // ジャンルが無い動画は自動判定に任せる
    // 出演者・ユニットが書かれていれば、その動画の出演者・ユニットはこのとおりにする
    if (Array.isArray(e.cast) || Array.isArray(e.units)) cast.set(id, { names: e.cast || [], units: e.units || [] });
  }
  console.log(`土台（base-tags.json）: ジャンル指定 ${map.size} 件 / 出演・ユニット指定 ${cast.size} 件 / 種類指定 ${types.size} 件`);
  return { map, reviewed, cast, types, order: d.genres || [] };
}

// 確認画面での修正（config/site-edits.json）
// { "newGenres": [{ "name": "料理", "keywords": ["料理", "クッキング"] }],
//   "videos": { "動画ID": { "reviewed": "2026-11-23", "type": "動画", "genres": [...], "cast": [...], "units": [...] } } }
// 書かれている項目だけを上書きする（書かれていない項目は土台・自動判定のまま）
async function loadSiteEdits() {
  const file = path.join(ROOT, 'config/site-edits.json');
  const empty = { newGenres: [], videos: {}, genreOrder: [], genreMap: {}, genreGroup: {} };
  if (!existsSync(file)) return empty;
  const txt = (await readFile(file, 'utf8')).trim();
  if (!txt) return empty;
  const d = JSON.parse(txt);
  // genreOrder: 確認モードの「並び替え」で決めたジャンル・衣装の並び順（土台の並び順より優先）
  // genreMap: 確認モードの「ジャンルの管理」での名前の変更・統合・削除 { 旧名: 新名（"" は削除） }
  // genreGroup: 同じくジャンル⇔衣装の移動 { 名前: "衣装" | "" }
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const out = { newGenres: Array.isArray(d.newGenres) ? d.newGenres : [], videos: d.videos || {}, genreOrder: Array.isArray(d.genreOrder) ? d.genreOrder : [],
    genreMap: obj(d.genreMap), genreGroup: obj(d.genreGroup) };
  if (Object.keys(out.genreMap).length) console.log(`ジャンルの変更: ${Object.entries(out.genreMap).map(([k, v]) => (v ? `${k}→${v}` : `${k}を削除`)).join('、')}`);
  console.log(`確認画面の修正: ${Object.keys(out.videos).length} 件 / 追加ジャンル ${out.newGenres.length} 個`);
  return out;
}

// 出演者・ユニットの自動判定（config/cast.json）
// カタカナとひらがなは区別する（「ことはない」→コトハ のような誤判定を防ぐため）
const castNorm = (s = '') => s.normalize('NFKC').toLowerCase();
export async function loadCastRules(channels) {
  const file = path.join(ROOT, 'config/cast.json');
  if (!existsSync(file)) return null;
  const c = JSON.parse(await readFile(file, 'utf8'));
  // 「_」で始まるキーは説明書きなので飛ばす
  const entries = Object.entries(c.members).filter(([key, m]) => !key.startsWith('_') && m && typeof m === 'object');
  const fullName = (key) => channels.find((ch) => ch.key === key)?.name || c.members[key]?.name || key;
  const shortName = (key) => fullName(key).replace(SURNAME, '');
  // 卒業メンバー（チャンネルなし。検索サイトでは「卒業メンバー」として表示）
  const graduates = entries.filter(([key]) => !channels.some((ch) => ch.key === key))
    .map(([key, m]) => ({ key, name: m.name || key, color: m.color || '#9e9e9e', from: m.debut || '', to: m.graduated || '' }));
  const members = entries.map(([key, m]) => ({
    key, debut: m.debut || '0000', graduated: m.graduated || '9999',
    names: (m.names || []).map(castNorm),
    aliases: (m.aliases || []).map(castNorm),
    excludes: (m.excludes || []).map(castNorm),
  }));
  const units = (c.units || []).map((u) => ({ ...u, kws: u.keywords.map(castNorm) }));
  const combos = (c.combos || []).map((u) => ({ ...u, kws: [castNorm(u.name), ...(u.keywords || []).map(castNorm)] }));
  const all = c.allMembers ? { kws: c.allMembers.keywords.map(castNorm), channels: c.allMembers.channels || null } : null;
  // 「クララ」などの短い表記（土台・確認モードの cast）⇔ メンバーキー
  const nameOf = Object.fromEntries(members.map((m) => [m.key, shortName(m.key)]));
  const keyOf = Object.fromEntries(Object.entries(nameOf).map(([k, n]) => [n, k]));
  return { members, units, combos, all, nameOf, keyOf, graduates };
}
const SURNAME = /^(暁月|七海|常磐|藤宮|江波|鬼多見|香鳴|夏渚|遠坂|神菜|雨ヶ崎)/;
export function detectCast(rules, v) {
  const t = castNorm(v.title);
  const day = new Date(Date.parse(v.startAt) + 9 * 3600e3).toISOString().slice(0, 10);
  // 在籍中か（全員回・ユニットで使う。卒業メンバーは debut〜graduated の間だけ）
  const inPeriod = Object.fromEntries(rules.members.map((m) => [m.key, m.debut <= day && day <= m.graduated]));
  const p = new Set();
  const strong = new Set(); // 名前（フルネーム・名字・名前）で見つかったメンバー
  const u = [];
  let weak = false, all = false;
  if (v.channel !== 'official' && rules.nameOf[v.channel]) { p.add(v.channel); strong.add(v.channel); }
  for (const m of rules.members) {
    let s = t;
    for (const x of m.excludes) s = s.split(x).join('');
    if (m.names.some((k) => s.includes(k))) { p.add(m.key); strong.add(m.key); }
    else if (m.aliases.some((k) => s.includes(k))) { p.add(m.key); weak = true; } // 愛称だけで判定
  }
  // ユニット名 → メンバー全員（卒業メンバーは在籍中の動画だけ）
  for (const un of rules.units) if (un.kws.some((k) => t.includes(k))) { u.push(un.name); un.members.forEach((k) => { if (inPeriod[k] || !rules.graduates.some((g) => g.key === k)) p.add(k); }); }
  for (const co of rules.combos) if (co.kws.some((k) => t.includes(k))) co.members.forEach((k) => { if (!strong.has(k)) weak = true; p.add(k); });
  if (rules.all && (!rules.all.channels || rules.all.channels.includes(v.channel)) && rules.all.kws.some((k) => t.includes(k))) {
    for (const m of rules.members) if (inPeriod[m.key]) p.add(m.key);
    all = true;
  }
  const order = rules.members.map((m) => m.key);
  return { p: order.filter((k) => p.has(k)), u, weak, all };
}

// シリーズ名: タイトル先頭付近の【】の中身から日付・回数・数字を除いたもの（チャンネルごとに分ける）
// メンバー名やグループ名だけの【】（例:【藤宮コトハ / パレプロ】）は内容が分からないのでシリーズにしない
const NAME_ONLY = /(暁月|クララ|七海|ロナ|常磐|カナメ|藤宮|コトハ|江波|キョウカ|鬼多見|アユム|香鳴|ハノン|夏渚|まはろ|パレプロ|palette ?project|vtuber|新人vtuber|#|\/|\||¦|｜|・|×|x|\s|【|】|\(|\)|（|）)/gi;
function seriesKey(title) {
  let t = title.normalize('NFKC').toLowerCase();
  t = t.replace(/\d+[/月]\d+日?/g, '').replace(/#\d+|第\d+[回話弾]|vol\.?\d+|part\.?\d+|\d+/g, '');
  const m = [...t.matchAll(/[【\[]([^】\]]{1,25})[】\]]/g)].map((x) => x[1].replace(/^[\s!！?？]+|[\s!！?？]+$/g, '').trim())
    .filter((x) => x && x !== 'live');
  const k = m.find((x) => x.replace(NAME_ONLY, '').length >= 2);
  return k || null;
}
// 概要欄の分割ファイル番号（動画IDから0〜15）
const descChunk = (id) => { let h = 0; for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h % 16; };

async function main() {
  const { channels } = await readJson('config/channels.json');
  const { rules, fallback, groups: ruleGroups = {} } = await readJson('config/genre-rules.json');
  const db = await readJson('data/videos.json');
  const overrides = await loadOverrides();
  const base = await loadBase();
  const edits = await loadSiteEdits();
  const castRules = await loadCastRules(channels);
  // ジャンルの管理（改名・統合・削除）を、土台・自動判定ルール・追加ジャンル・確認モードの修正のすべてに当てはめる
  const gm = edits.genreMap;
  const mapG = (g) => (g === fallback ? g : Object.prototype.hasOwnProperty.call(gm, g) ? gm[g] : g);
  const mapL = (list) => [...new Set(list.map(mapG).filter(Boolean))];
  if (Object.keys(gm).length) {
    for (const [id, list] of base.map) base.map.set(id, mapL(list));
    base.order = mapL(base.order);
    for (const r of rules) r.genre = mapG(r.genre);
    for (let i = rules.length - 1; i >= 0; i--) if (!rules[i].genre) rules.splice(i, 1);
    for (const ov of overrides.values()) ov.genres = mapL(ov.genres);
    for (const e of Object.values(edits.videos)) if (Array.isArray(e.genres)) e.genres = mapL(e.genres);
    edits.genreOrder = mapL(edits.genreOrder);
    for (const k of Object.keys(ruleGroups)) if (!k.startsWith('_')) ruleGroups[k] = mapL(ruleGroups[k]);
    // 追加ジャンル: 名前を変え、削除したものは外し、統合で同じ名前になったものはキーワードをまとめる
    const ng = new Map();
    for (const g of edits.newGenres) {
      const name = mapG(g.name); if (!name) continue;
      const prev = ng.get(name);
      if (prev) prev.keywords = [...new Set([...(prev.keywords || []), ...(g.keywords || [])])];
      else ng.set(name, { ...g, name, keywords: [...(g.keywords || [])] });
    }
    edits.newGenres = [...ng.values()];
  }
  // 確認画面で追加したジャンルも自動判定に使う（キーワードがあれば）
  const allRules = [...rules, ...edits.newGenres.filter((g) => g.name && (g.keywords || []).length).map((g) => ({ genre: g.name, keywords: g.keywords }))];
  const normRules = allRules.map((r) => ({
    genre: r.genre,
    kws: r.keywords.map(normalize),
    excludes: (r.excludes || []).map(normalize),
    types: r.types || null,
  }));
  // 種類: YouTube のタブ（v.tab。fetch.mjs が付ける）があればそれ。
  // ない動画（メンバー限定など）は live=配信アーカイブ / short=ショート（3分以内の動画 or #shorts）/ video=動画
  const typeOf = (v) => v.tab || (v.type === 'video' && (v.durationSec <= 180 || /#shorts/i.test(v.title)) ? 'short' : v.type);

  let typeChanged = 0;
  const TYPE_CODE = { '配信': 'live', '動画': 'video', 'ショート': 'short' };
  const review = { base: {}, info: {}, series: [], reviewed: [] };
  const seriesIndex = new Map();
  const seriesCount = new Map();
  for (const v of Object.values(db.videos)) {
    const k = seriesKey(v.title);
    if (k) seriesCount.set(`${v.channel}|${k}`, (seriesCount.get(`${v.channel}|${k}`) || 0) + 1);
  }
  const descs = Array.from({ length: 16 }, () => ({}));
  const videos = Object.values(db.videos)
    .sort((a, b) => b.startAt.localeCompare(a.startAt))
    .map((v) => {
      const t = normalize(v.title);
      // 種類: 確認モードの修正 ＞ YouTube のタブ ＞ 土台 ＞ 自動判定（確認モードの分は下で上書き）
      const autoTy = typeOf(v);
      const ty = v.tab || base.types.get(v.id) || autoTy;
      if (ty !== autoTy) typeChanged++;
      let auto = [...new Set(normRules
        .filter((r) => (!r.types || r.types.includes(ty)) && !r.excludes.some((x) => t.includes(x)) && r.kws.some((k) => t.includes(k)))
        .map((r) => r.genre))];
      if (!auto.length) auto = [fallback];
      // 土台にジャンルがある動画は、それをそのままジャンルにする（自動判定より優先）
      const fromBase = base.map.get(v.id);
      if (fromBase) auto = fromBase.length ? fromBase : [fallback]; // ジャンルの管理で全部消えたら「その他」
      const ov = overrides.get(v.id);
      const manual = ov ? ov.genres : [];
      const finalAuto = ov?.mode === 'replace' ? [] : auto.filter((g) => !manual.includes(g));
      // 出演者(p)・ユニット(u): 土台に指定があればそれを、なければ自動判定
      let p = [], u = [], det = { weak: false, all: false, u: [] };
      if (castRules) {
        det = detectCast(castRules, v);
        const ex = base.cast.get(v.id);
        if (ex) {
          p = ex.names.map((n) => castRules.keyOf[n]).filter(Boolean);
          u = ex.units;
        } else ({ p, u } = det);
      }
      // 確認画面での修正（書かれている項目だけ上書き）
      const e = edits.videos[v.id];
      let rec = { id: v.id, c: v.channel, t: v.title, s: v.startAt, d: v.durationSec, ty, th: v.thumbnail, g: finalAuto, m: manual, p, u };
      if (e) {
        review.base[v.id] = { ty: rec.ty, g: [...rec.m, ...rec.g].filter((x) => x !== fallback), p: rec.p, u: rec.u };
        if (e.type && TYPE_CODE[e.type]) rec.ty = TYPE_CODE[e.type];
        if (Array.isArray(e.genres)) { rec.g = e.genres.length ? e.genres : [fallback]; rec.m = []; }
        if (Array.isArray(e.cast) && castRules) rec.p = castRules.members.map((m) => m.key).filter((k) => e.cast.includes(castRules.nameOf[k]));
        if (Array.isArray(e.units)) rec.u = e.units;
      }
      // 確認画面用の情報: 要確認の理由・シリーズ・概要欄
      const gs = [...rec.m, ...rec.g].filter((x) => x !== fallback);
      const reasons = [];
      if (!gs.length) reasons.push('noGenre');
      if (rec.c === 'official' && !rec.p.length) reasons.push('officialNoCast');
      if (rec.c !== 'official' && det.u.length && !base.cast.has(v.id)) reasons.push('unitSolo');
      if (det.weak && !base.cast.has(v.id)) reasons.push('weakCast');
      if (det.all && !base.cast.has(v.id)) reasons.push('allMembers');
      if (!v.tab && v.type === 'video' && v.durationSec <= 180 && !/#shorts/i.test(v.title)) reasons.push('typeCheck');
      const sk = seriesKey(v.title);
      let si = -1;
      if (sk && seriesCount.get(`${v.channel}|${sk}`) >= 3) {
        const key = `${v.channel}|${sk}`;
        if (!seriesIndex.has(key)) { seriesIndex.set(key, review.series.length); review.series.push([v.channel, sk]); }
        si = seriesIndex.get(key);
      }
      if (reasons.length || si >= 0) review.info[v.id] = [reasons, si];
      if (base.reviewed.has(v.id) || e?.reviewed) review.reviewed.push(v.id);
      if (v.desc) descs[descChunk(v.id)][v.id] = v.desc;
      // 出力はファイルサイズを抑えるため短いキー名
      return rec;
    });

  // ジャンルの並び順: 土台の並び順 → 自動判定ルールにしかないジャンル → その他
  const genreOrder = [...new Set([...base.order, ...edits.newGenres.map((g) => g.name).filter(Boolean), ...rules.map((r) => r.genre), fallback])];
  for (const v of videos) for (const g of v.m) if (!genreOrder.includes(g)) genreOrder.push(g);
  // 枠（例：衣装）: 確認モードで追加したジャンルのうち group が付いたものは、ジャンル欄ではなく別の欄に出す
  // 動画のジャンル配列（g/m）には今までどおり入れておき、サイト側で欄を分ける
  // 枠の中身は genre-rules.json の groupsと、site-edits.json の newGenres[].group を合わせたもの
  const groups = [];
  const addToGroup = (group, name) => {
    let gr = groups.find((x) => x.name === group);
    if (!gr) groups.push(gr = { name: group, genres: [] });
    if (!gr.genres.includes(name)) gr.genres.push(name);
  };
  for (const [group, names] of Object.entries(ruleGroups)) if (!group.startsWith('_')) for (const n of names) addToGroup(group, n);
  for (const g of edits.newGenres) if (g.name && g.group) addToGroup(g.group, g.name);
  // ジャンルの管理での移動（衣装へ／ジャンルへ）
  for (const [name0, grp] of Object.entries(edits.genreGroup)) {
    const name = mapG(name0); if (!name) continue;
    for (const gr of groups) gr.genres = gr.genres.filter((x) => x !== name);
    if (grp) addToGroup(grp, name);
    if (!genreOrder.includes(name)) genreOrder.splice(genreOrder.length - 1, 0, name);
  }
  const grouped = new Set(groups.flatMap((x) => x.genres));
  // 確認モードで並び替えていれば、その順に並べる（一覧にないジャンルは元の順のまま後ろへ。「その他」は常に最後）
  if (edits.genreOrder.length) {
    const rank = (g) => { const i = edits.genreOrder.indexOf(g); return i < 0 ? Infinity : i; };
    const byRank = (list) => list.map((g, i) => [g, i]).sort((a, b) => (rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map(([g]) => g);
    const rest = byRank(genreOrder.filter((g) => g !== fallback));
    genreOrder.length = 0; genreOrder.push(...rest, fallback);
    for (const gr of groups) gr.genres = byRank(gr.genres);
  }

  const out = {
    updatedAt: db.updatedAt,
    channels: channels.map(({ key, name, color, gradient, ring }) => ({ key, name, color, ...(gradient ? { gradient } : {}), ...(ring ? { ring } : {}) })),
    genres: genreOrder.filter((g) => !grouped.has(g)),
    groups,                                   // [{ name: '衣装', genres: ['水着', ...] }]
    genreMap: gm,                             // ジャンルの変更（古い URL の genre= を読み替える）
    units: castRules ? castRules.units.map((x) => x.name) : [],
    graduates: castRules ? castRules.graduates : [],
    videos,
  };
  await mkdir(path.join(ROOT, 'public/data'), { recursive: true });
  // file:// で直接開いても動くよう、JSONではなく JS として書き出す
  await writeFile(path.join(ROOT, 'public/data/archives.js'), `window.PALEPRO_DATA = ${JSON.stringify(out)};\n`);
  // 確認画面用データ（公開サイトでは読み込まない）
  const reviewOut = {
    builtAt: new Date().toISOString(),
    excelGenres: base.order,                  // 土台のジャンルの並び順（確認画面のボタンの並び順。名前は互換のため）
    genreOrder: edits.genreOrder,             // 確認モードで決めた並び順（あれば優先）
    newGenres: edits.newGenres,
    genreMap: gm,                             // ジャンルの管理（改名・統合・削除）
    genreGroup: edits.genreGroup,             // ジャンルの管理（衣装⇔ジャンルの移動）
    groups,                                   // 枠（衣装など）。確認モードで別の欄に出す
    reviewed: review.reviewed,                // ビルド時点で確認済みの動画（土台の reviewed＋確認画面）
    base: review.base,                        // 確認画面で修正した動画の、修正前の状態（「元に戻す」用）
    series: review.series,                    // [チャンネル, シリーズ名]
    info: review.info,                        // 動画ID → [要確認の理由, シリーズ番号]
  };
  await writeFile(path.join(ROOT, 'public/data/review-data.js'), `window.PALEPRO_REVIEW = ${JSON.stringify(reviewOut)};\n`);
  await rm(path.join(ROOT, 'public/data/desc'), { recursive: true, force: true });
  await mkdir(path.join(ROOT, 'public/data/desc'), { recursive: true });
  for (let i = 0; i < 16; i++) {
    await writeFile(path.join(ROOT, `public/data/desc/d${i}.js`),
      `window.PALEPRO_DESC = window.PALEPRO_DESC || {}; Object.assign(window.PALEPRO_DESC, ${JSON.stringify(descs[i])});\n`);
  }
  const descCount = descs.reduce((n, d) => n + Object.keys(d).length, 0);
  console.log(`確認画面用データ: 確認済 ${review.reviewed.length} 件 / 要確認・シリーズ情報 ${Object.keys(review.info).length} 件 / シリーズ ${review.series.length} 個 / 概要欄 ${descCount} 件`);
  if (typeChanged) console.log(`種類を土台の指定で変更: ${typeChanged} 件`);
  console.log(`public/data/archives.js を生成（${videos.length} 件）`);
}

// 直接実行したときだけ動かす（ほかのスクリプトから detectCast などを使えるように）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
