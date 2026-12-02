// Database: Postgres. In productie Supabase (DATABASE_URL); lokaal en in tests PGlite (Postgres in het proces).
// Query's gebruiken ?-plaatshouders; die worden omgezet naar $1, $2, … ("?|" en "?&" blijven jsonb-operatoren).
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(here, '..')
export const DATA_DIR = resolve(process.env.FONOS_DATA_DIR ?? join(ROOT, 'data'))

type Rij = Record<string, any>
type Uitvoerder = { query: (sql: string, p: unknown[]) => Promise<{ rows: Rij[]; count: number }> }
type Verbinding = Uitvoerder & { exec: (sql: string) => Promise<void>; transactie: <T>(fn: (u: Uitvoerder) => Promise<T>) => Promise<T>; sluit: () => Promise<void> }

let verbinding: Promise<Verbinding> | null = null
const lopend = new AsyncLocalStorage<Uitvoerder>()

async function maakPostgres(url: string): Promise<Verbinding> {
  const { default: postgres } = await import('postgres')
  const sql = postgres(url, {
    prepare: false, // vereist voor de Supabase-pooler in transactiemodus
    max: Number(process.env.FONOS_DB_MAX ?? 5),
    idle_timeout: 20,
    connect_timeout: 15,
    types: {
      bigint: { to: 20, from: [20], serialize: (x: any) => String(x), parse: (x: string) => Number(x) },
      // JSON gaat als tekst de query in (?::jsonb); niet nogmaals coderen.
      json: { to: 3802, from: [114, 3802], serialize: (x: any) => (typeof x === 'string' ? x : JSON.stringify(x)), parse: (x: string) => JSON.parse(x) },
    } as any,
    onnotice: () => {},
  })
  const uit = (s: any): Uitvoerder => ({ query: async (q, p) => { const r = await s.unsafe(q, p as any[]); return { rows: r as Rij[], count: r.count ?? r.length } } })
  return { ...uit(sql), exec: async (q) => { await sql.unsafe(q) }, transactie: (fn) => sql.begin(async (tx: any) => {
    // Vangnet: blijft een transactie hangen (bijvoorbeeld een bevroren serverless-functie), dan ruimt Postgres hem op
    // en wacht niemand langer dan 15 seconden op het platenspeler-slot.
    await tx.unsafe("SET LOCAL idle_in_transaction_session_timeout = '20s'; SET LOCAL lock_timeout = '15s'")
    return fn(uit(tx))
  }) as any, sluit: () => sql.end() }
}

/** DATABASE_URL mag meerdere adressen bevatten (gescheiden door spaties); het eerste bereikbare wint. */
async function eersteBereikbare(urls: string): Promise<Verbinding> {
  let laatsteFout: unknown
  for (const url of urls.split(/\s+/).filter(Boolean)) {
    const v = await maakPostgres(url)
    try {
      await v.query('SELECT 1', [])
      return v
    } catch (e) {
      laatsteFout = e
      console.error(`[db] ${url.replace(/:[^:@/]+@/, ':***@')} niet bereikbaar: ${(e as Error).message}`)
      await v.sluit().catch(() => {})
    }
  }
  throw laatsteFout ?? new Error('Geen DATABASE_URL')
}

async function maakPglite(): Promise<Verbinding> {
  const { PGlite, types } = await import('@electric-sql/pglite')
  const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm')
  const { fuzzystrmatch } = await import('@electric-sql/pglite/contrib/fuzzystrmatch')
  const map = process.env.FONOS_PGLITE ?? (process.env.NODE_ENV === 'test' ? undefined : join(DATA_DIR, 'pglite'))
  if (map && !map.startsWith('memory:')) mkdirSync(dirname(map), { recursive: true })
  const db = await PGlite.create(map ?? 'memory://', { extensions: { pg_trgm, fuzzystrmatch }, parsers: { [types.INT8]: (v: string) => Number(v) } })
  const uit = (d: any): Uitvoerder => ({ query: async (q, p) => { const r = await d.query(q, p); return { rows: r.rows, count: r.affectedRows ?? r.rows.length } } })
  return { ...uit(db), exec: async (q) => { await db.exec(q) }, transactie: (fn) => db.transaction((tx: any) => fn(uit(tx))), sluit: () => db.close() }
}

/** Zet ?-plaatshouders om naar $n, buiten tekst tussen enkele aanhalingstekens. */
export function plaatshouders(sql: string): string {
  let n = 0, uit = '', inTekst = false
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (c === "'") inTekst = !inTekst
    if (c === '?' && !inTekst && sql[i + 1] !== '|' && sql[i + 1] !== '&') { uit += `$${++n}`; continue }
    uit += c
  }
  return uit
}

/** Alleen voor bulkladen vanaf een machine zonder Postgres-verbinding (alleen HTTPS): elke query gaat als POST naar
 *  een tijdelijke Supabase Edge Function (supabase/functions/sql-relay) die hem uitvoert. Geen echte transacties. */
function maakRelay(url: string, sleutel: string): Verbinding {
  const stuur = async (body: object) => {
    for (let poging = 1; ; poging++) {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-Sleutel': sleutel }, body: JSON.stringify(body) })
      const d = await r.json().catch(() => ({ fout: `HTTP ${r.status}` })) as any
      if (r.ok) return d
      // Tijdelijke fouten (time-out, 5xx zonder databasefout) een paar keer opnieuw; databasefouten direct door.
      if (d.code || poging >= 4 || r.status < 500) throw Object.assign(new Error(`relay: ${d.fout ?? r.status}`), { code: d.code })
      await new Promise((ok) => setTimeout(ok, 2000 * poging))
    }
  }
  const uit: Uitvoerder = { query: async (q, p) => { const d = await stuur({ q, p }); return { rows: d.rows, count: d.count } } }
  return { ...uit, exec: async (q) => { await stuur({ q, exec: true }) }, transactie: (fn) => fn(uit), sluit: async () => {} }
}

export function db(): Promise<Verbinding> {
  if (!verbinding) {
    verbinding = (async () => {
      if (process.env.FONOS_DB_RELAY) return maakRelay(process.env.FONOS_DB_RELAY, process.env.FONOS_DB_RELAY_SLEUTEL ?? '')
      if (!process.env.DATABASE_URL && process.env.VERCEL) throw new Error('DATABASE_URL ontbreekt in de omgevingsvariabelen van Vercel')
      const v = process.env.DATABASE_URL ? await eersteBereikbare(process.env.DATABASE_URL) : await maakPglite()
      await zorgVoorSchema(v)
      return v
    })()
    verbinding.catch(() => { verbinding = null })
  }
  return verbinding
}

/** Alleen voor tests: een verse database in het geheugen. */
export async function useMemoryDb() {
  process.env.FONOS_PGLITE = 'memory://'
  if (verbinding) await (await verbinding).sluit().catch(() => {})
  verbinding = null
  return db()
}

const voer = async (sql: string, p: unknown[]) => {
  const u = lopend.getStore() ?? (await db())
  return u.query(plaatshouders(sql), p.map((x) => (x === undefined ? null : typeof x === 'boolean' ? (x ? 1 : 0) : x)))
}
export const all = async <T = any>(sql: string, ...p: unknown[]): Promise<T[]> => (await voer(sql, p)).rows as T[]
export const get = async <T = any>(sql: string, ...p: unknown[]): Promise<T | undefined> => (await voer(sql, p)).rows[0] as T | undefined
export const run = async (sql: string, ...p: unknown[]) => { const r = await voer(sql, p); return { changes: r.count, rows: r.rows } }
/** INSERT … en geeft de nieuwe id terug. */
export const insert = async (sql: string, ...p: unknown[]): Promise<number> => Number((await voer(`${sql} RETURNING id`, p)).rows[0]?.id)

/** Transactie; geneste aanroepen lopen mee in de buitenste. */
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  if (lopend.getStore()) return fn()
  const v = await db()
  return v.transactie((u) => lopend.run(u, fn))
}

export const json = <T = any>(s: string | null | undefined, fallback: T): T => {
  if (s == null || s === '') return fallback
  try { return JSON.parse(s) } catch { return fallback }
}

// ------------------------------------------------------------------ instellingen (10.10)

export const STANDAARD_INSTELLINGEN = {
  aantal_platenspelers: 5, // 4 platenspelers en 1 cd-speler op de luisterbar
  cd_spelers: '5', // nummers van de cd-spelers, gescheiden door komma's; de rest zijn platenspelers
  max_titels: 3, // open punt O-5
  inactiviteit_sec: 90,
  speler_inactief_min: 20, // zonder aanraking: "Ben je er nog?" met vasthouden of vrijgeven
  speler_reactie_min: 3, // geen reactie: platenspeler automatisch vrijgeven
  wachtlijst_reserveer_min: 3, // wachtlijst: zo lang blijft een vrijgekomen speler voor de eerste wachtende vastgehouden
  waarschuwing_sec: 15,
  bevestiging_sec: 8,
  sluitingstijd: '17:00', // invullen met de openingstijden van Fonos
  // Afwijkende sluitingstijd per weekdag; leeg = de algemene sluitingstijd.
  sluitingstijd_ma: '', sluitingstijd_di: '', sluitingstijd_wo: '', sluitingstijd_do: '', sluitingstijd_vr: '', sluitingstijd_za: '', sluitingstijd_zo: '',
  markering_min: 10,
  fonos_paginas: [
    { naam: 'Agenda', url: 'https://www.fonos.nl/agenda' },
    { naam: 'Verhalen', url: 'https://www.fonos.nl/verhalen' },
  ],
  vaak_periode_dagen: 90,
  privacy_tekst: 'We gebruiken je naam en e-mailadres alleen om je aan te melden voor de nieuwsbrief van Fonos en verwijderen ze daarna uit deze app. Je kunt je altijd weer afmelden.',
  privacy_tekst_en: 'We only use your name and email address to sign you up for the Fonos newsletter and then delete them from this app. You can unsubscribe at any time.',
  privacy_url: 'https://www.beeldengeluid.nl/privacy',
  nl_weergave: 'knop', // open punt O-7: 'knop' of 'schakelaar'
  vindcode_bron: 'titelnummer', // O-1: het Muziekweb-catalogusnummer (bv. JK278045) volstaat om de plaat in het archief te vinden
  nieuwsbrief_koppeling: 'geen', // O-4: 'beheer' (bewaren in de beheeromgeving), 'webhook' of 'geen'; vooralsnog geen Fonos-nieuwsbrief
  nieuwsbrief_url: '',
  nieuwsbrief_bron: 'Luisterbar',
  melding_email_aan: false, // open punt O-9
  melding_email_adres: '',
  backup_tijd: '03:00',
  backup_bewaar_dagelijks: 30, // open punt O-8
  backup_bewaar_maandelijks: 12,
  backup_bewaar_handmatig_dagen: 90, // handmatige back-ups en back-ups vóór terugzetten
  spotify_aan: false, // Spotify-speler en QR-code op de albumpagina (en het beheer ervan); voorlopig uit
  spotify_generieke_artiesten: ['Reggae', 'Geluidseffecten', 'Disco Samba', 'Diverse artiesten', 'Various Artists'], // nooit automatisch koppelen
  nieuwsbrief_bewaar_dagen: 30, // aanmeldingen zoveel dagen na export automatisch verwijderen (0 = nooit)
  bumper_video_url: '', // rustscherm: de bumper (B&G-logo wordt Fonos-logo)
  instagram_url: '', // homepagina van de kiosk: QR-code naar het Instagram-account van Fonos (leeg = niet tonen)
  // Redactioneel blok bovenaan de homepagina van de kiosk (concepttekst; aan te passen in Beheer → Instellingen).
  redactie_titel: 'Welkom in de Luisterbar',
  redactie_tekst: 'Hier vind je het unieke deel van de collectie van Beeld & Geluid dat je op aanvraag kunt beluisteren: tienduizenden lp’s, van Nederlandstalige parels tot klassieke opnames. Zoek een plaat, vraag hem aan en een medewerker brengt hem naar je speler.',
  redactie_titel_en: 'Welcome to the Luisterbar',
  redactie_tekst_en: 'This is the unique part of the Beeld & Geluid collection that you can listen to on request: tens of thousands of LPs, from Dutch gems to classical recordings. Find a record, request it and a staff member will bring it to your player.',
  geluid_aan: true,
  dubbelen_samenvoegen: false, // verbetering 15: dubbele titels (zelfde titel en artiest) in de zoekresultaten als één album tonen
  // IT-beleid (operationeel IT-beleid B&G v3.3)
  tweestaps: 'iedereen', // 6.1: 'iedereen', 'beheerders' of 'uit'; inloggen via Google telt al als tweestaps
  wachtwoord_inloggen: true, // uit = alleen inloggen via Google (de IDP), als die is ingesteld
  // Securityreview R1: alleen gekoppelde kiosktablets mogen spelers kiezen en aanvragen. Tijdelijk uit te zetten
  // (bijvoorbeeld om de app te testen); vóór de opening weer aan.
  kiosk_koppeling_verplicht: true,
  beheer_meldingen_adres: '', // 6.2: extra adressen voor storingsmeldingen (bv. Topdesk), naast de beheerders
  aanmeldingen_bewaar_dagen: 365, // 6.3: log van aanmeldingen
  account_herinnering_dagen: 14, // 8.4: zoveel dagen vóór de einddatum een herinnering (verlenging via HR)
  beheer_uitloggen_min: 15, // 8.5 clear screen: beheer na zoveel minuten zonder gebruik uitloggen (0 = nooit)
  medewerker_vergrendel_min: 30, // 8.5: medewerkersscherm na zoveel minuten vergrendelen; ontgrendelen met de code (0 = nooit)
}
export type Instellingen = typeof STANDAARD_INSTELLINGEN

let instCache: { tijd: number; data: Instellingen } | null = null

export async function instellingen(): Promise<Instellingen> {
  if (instCache && Date.now() - instCache.tijd < 5000 && !lopend.getStore()) return instCache.data
  const rows = await all<{ sleutel: string; waarde: string }>('SELECT sleutel, waarde FROM instellingen')
  const out: any = { ...STANDAARD_INSTELLINGEN }
  for (const r of rows) if (r.sleutel in out) out[r.sleutel] = json(r.waarde, out[r.sleutel])
  instCache = { tijd: Date.now(), data: out }
  return out
}

export async function zetInstelling(sleutel: string, waarde: unknown) {
  instCache = null
  await run('INSERT INTO instellingen (sleutel, waarde) VALUES (?, ?) ON CONFLICT (sleutel) DO UPDATE SET waarde = excluded.waarde',
    sleutel, JSON.stringify(waarde))
}

/** Zorgt dat er precies N platenspelers zijn; bestaande houden hun actief-status. */
export async function syncPlatenspelers(n: number) {
  for (let i = 1; i <= n; i++) await run('INSERT INTO platenspelers (nummer, actief) VALUES (?, 1) ON CONFLICT DO NOTHING', i)
  await run('DELETE FROM platenspelers WHERE nummer > ?', n)
}

// ------------------------------------------------------------------ schema en startvulling

/** Zoekt een meegeleverd bestand naast deze module (lokaal) of in de functiemap (Vercel). */
function bestand(...kandidaten: string[]) {
  for (const k of kandidaten) for (const basis of [here, ROOT, process.cwd()]) {
    const p = join(basis, k)
    if (existsSync(p)) return p
  }
  throw new Error(`Bestand niet gevonden: ${kandidaten[0]}`)
}

async function zorgVoorSchema(v: Verbinding) {
  // Het schema is idempotent; het draait opnieuw zodra het bestand veranderd is (versie = hash in de tabel planner).
  const sql = readFileSync(bestand('schema.sql', 'server/schema.sql'), 'utf8')
  const versie = `schema:${createHash('sha1').update(sql).digest('hex').slice(0, 12)}`
  const heeft = await v.query("SELECT to_regclass('public.planner') AS t", [])
  const bekend = heeft.rows[0]?.t ? (await v.query('SELECT 1 FROM planner WHERE taak = $1', [versie])).rows.length > 0 : false
  if (!bekend) {
    // Meerdere statements in één keer: zonder parameters.
    await v.exec(sql)
    await v.query("DELETE FROM planner WHERE taak LIKE 'schema:%'", [])
    await v.query('INSERT INTO planner (taak, datum) VALUES ($1, $2)', [versie, new Date().toISOString().slice(0, 10)])
  }
  await seed(v)
}

async function seed(v: Uitvoerder) {
  const n = async (sql: string) => Number((await v.query(sql, [])).rows[0]?.n ?? 0)
  if (!(await n('SELECT COUNT(*) n FROM platenspelers'))) {
    for (let i = 1; i <= 8; i++) await v.query('INSERT INTO platenspelers (nummer, actief) VALUES ($1, 1) ON CONFLICT DO NOTHING', [i])
  }
  if (!(await n('SELECT COUNT(*) n FROM genreknoppen'))) {
    // Startvulling uit bijlage A van het functioneel ontwerp (open punt O-13).
    const knoppen = JSON.parse(readFileSync(bestand('shared/genres-startvulling.json'), 'utf8'))
    for (const [i, k] of knoppen.entries()) {
      const id = (await v.query('INSERT INTO genreknoppen (naam, volgorde, kleur, nederlands) VALUES ($1, $2, $3, $4) RETURNING id', [k.naam, i + 1, k.kleur, k.nederlands])).rows[0].id
      const waarden = k.koppelingen.map((_: any, j: number) => `($1, $${j * 2 + 2}, $${j * 2 + 3})`).join(',')
      if (k.koppelingen.length) await v.query(`INSERT INTO genre_koppelingen (knop_id, mw_genre, weergavenaam) VALUES ${waarden} ON CONFLICT DO NOTHING`,
        [id, ...k.koppelingen.flatMap((g: any) => [g.mw_genre, g.weergavenaam])])
    }
  }
  if (!(await n('SELECT COUNT(*) n FROM selecties'))) {
    const s = [
      ['Uitgelicht door Fonos', 'uitgelicht', 1, null, null, null],
      ['Nieuwe aanwinsten', 'nieuw', 2, null, null, null],
      ['Vaak aangevraagd', 'vaak', 3, null, null, null],
      ['Populaire klassiekers', 'handmatig', 4, null, null, null],
      ['Kerst', 'seizoen', 5, '12-01', '12-31', 'Kerst'],
      ['Sinterklaas', 'seizoen', 6, '11-10', '12-05', 'Sinterklaas'],
      ['Carnaval', 'seizoen', 7, '02-01', '03-05', 'Carnaval/Vastelaovend'],
    ]
    for (const r of s) await v.query('INSERT INTO selecties (naam, soort, volgorde, begin, eind, mw_genre) VALUES ($1, $2, $3, $4, $5, $6)', r)
  }
  await v.query("INSERT INTO versies (naam, waarde) VALUES ('aanvragen', 0), ('beschikbaarheid', 0), ('catalogus', 0) ON CONFLICT DO NOTHING", [])
}
