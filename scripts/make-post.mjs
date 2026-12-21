#!/usr/bin/env node
/**
 * The post maker without the app: the same templates, the same layout code and
 * the same wording rules, run in Node so that a post can be made from a
 * request ("make a post for my next gig") instead of by tapping through the
 * studio. Nothing here is generated: the words come from the calendar event
 * and the picture is the one you hand it.
 *
 *   node scripts/make-post.mjs --event gig.json --photo band.jpg --template full
 *   node scripts/make-post.mjs --act "Sean McKee Band" --venue "Buddy Guy's Legends" \
 *        --start 2027-02-25T21:00:00-06:00 --photo band.jpg --out post.png
 *   node scripts/make-post.mjs --templates        # list every style
 *
 * `--event` takes a Google Calendar event as JSON (an object, or an array for a
 * list post), exactly as the Calendar API or a connector returns it.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const HELP = `Usage: node scripts/make-post.mjs [options]

Gig (either --event, or --act/--venue/--start):
  --event FILE         Google Calendar event JSON (object, or array for a list post)
  --act TEXT           Band / act name (overrides the event)
  --venue TEXT         Venue name (overrides the event)
  --detail TEXT        Line under the venue (overrides the address)
  --start ISO          Start, e.g. 2027-02-25T21:00:00-06:00, or 2027-02-25 for all day
  --address MODE       none | town | street | mail | full   (default town)

Look:
  --template ID        Style id (see --templates). Default: full with a photo, plain without
  --size ID            story (9:16) | post (4:5)   (default story)
  --photo FILE         Picture for a photo style
  --focus 0..1         Which part of the photo survives the crop: 0 top, 1 bottom
  --kicker TEXT        Small line above the name (default: Tonight/Tomorrow/weekday)
  --heading TEXT       Heading for a list post
  --subheading TEXT    Line under a list heading
  --footer TEXT        Bottom line, e.g. your handle or "Tickets at the door"

Output:
  --out FILE           PNG to write (default: the app's own file name)
  --tz ZONE            Time zone for dates, e.g. America/Chicago (default: the machine's)
  --fonts DIR          Extra folder of .ttf/.otf fonts to use
  --contact-sheet      Render every style (or --templates-from list) into one sheet
  --templates          List the styles and exit
`

const { values: args } = parseArgs({
  options: {
    event: { type: 'string' },
    act: { type: 'string' },
    venue: { type: 'string' },
    detail: { type: 'string' },
    start: { type: 'string' },
    address: { type: 'string' },
    template: { type: 'string' },
    size: { type: 'string' },
    photo: { type: 'string' },
    focus: { type: 'string' },
    kicker: { type: 'string' },
    heading: { type: 'string' },
    subheading: { type: 'string' },
    footer: { type: 'string' },
    out: { type: 'string' },
    tz: { type: 'string' },
    fonts: { type: 'string' },
    'contact-sheet': { type: 'boolean' },
    only: { type: 'string' },
    templates: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
})

if (args.help) {
  process.stdout.write(HELP)
  process.exit(0)
}

/**
 * The app formats dates in the phone's own zone. Node settles its zone when it
 * starts, so a different one means starting again with TZ set.
 */
if (args.tz && process.env.TZ !== args.tz) {
  const run = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, TZ: args.tz },
  })
  process.exit(run.status ?? 1)
}

const { createCanvas, loadImage, GlobalFonts } = await import('@napi-rs/canvas')

// The paint code probes fonts and builds pattern tiles with
// document.createElement('canvas'); this is the whole of the browser it needs.
globalThis.document = { createElement: () => createCanvas(1, 1) }
if (args.fonts) GlobalFonts.loadFontsFromDir(args.fonts)

const { templates, templateById } = await import('../src/tools/poster/themes.js')
const { renderPoster, sizeById, SIZES } = await import('../src/tools/poster/render.js')
const posters = await import('../src/tools/poster/posters.js')

if (args.templates) {
  for (const t of templates) {
    process.stdout.write(`${t.id.padEnd(12)} ${t.name.padEnd(14)} ${t.photo ? 'photo' : 'type only'}\n`)
  }
  process.exit(0)
}

function fail(message) {
  process.stderr.write(`make-post: ${message}\n`)
  process.exit(1)
}

/* ------------------------------------------------------------------ the gig */

function startSlot(text) {
  if (!text) return null
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? { date: text } : { dateTime: text }
}

let events = []
if (args.event) {
  if (!existsSync(args.event)) fail(`no such file: ${args.event}`)
  const parsed = JSON.parse(readFileSync(args.event, 'utf8'))
  events = (Array.isArray(parsed) ? parsed : parsed.events || parsed.items || [parsed]).map(
    (event, i) => ({ calendarId: 'cli', id: event.id || String(i), ...event })
  )
}
if (!events.length) {
  if (!args.start) fail('give --event FILE, or --act, --venue and --start')
  events = [{ calendarId: 'cli', id: 'gig', summary: args.act || '', location: args.venue || '', start: startSlot(args.start) }]
}
for (const event of events) {
  if (!event.start) fail(`event "${event.summary || event.id}" has no start`)
}
events.sort((a, b) => posters.cardFor(a).start - posters.cardFor(b).start)

const address = posters.addressMode(args.address)
const cards = events.map((event) => {
  const card = posters.cardFor(event, new Date(), address)
  // Typed words win, as they do in the studio's own boxes.
  if (args.act !== undefined) card.act = args.act
  if (args.venue !== undefined) {
    if (args.venue !== card.venue) card.venueDetail = ''
    card.venue = args.venue
  }
  if (args.detail !== undefined) card.venueDetail = args.detail
  return card
})

/* -------------------------------------------------------------------- photo */

const MAX_PHOTO_EDGE = 1800

async function readPhoto(path) {
  if (!existsSync(path)) fail(`no such photo: ${path}`)
  const image = await loadImage(readFileSync(path))
  const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(image.width, image.height))
  const canvas = createCanvas(
    Math.max(Math.round(image.width * scale), 1),
    Math.max(Math.round(image.height * scale), 1)
  )
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas
}

const photo = args.photo ? await readPhoto(args.photo) : null

/* --------------------------------------------------------------------- spec */

const scope = cards.length > 1 ? 'list' : 'one'
const copy = posters.defaultCopy(scope === 'one' ? 'one' : 'week', cards)
if (scope === 'list') copy.heading = 'Upcoming'

const spec = {
  template: args.template || (photo ? 'full' : 'plain'),
  size: sizeById(args.size).id,
  cards,
  photo,
  focus: args.focus !== undefined ? Number(args.focus) : 0.5,
  kicker: args.kicker ?? copy.kicker,
  heading: args.heading ?? copy.heading,
  subheading: args.subheading ?? copy.subheading,
  footer: args.footer ?? '',
}

if (args.template && templateById(args.template).id !== args.template) {
  fail(`unknown template "${args.template}" (run with --templates to list them)`)
}
if (args.size && !SIZES.some((s) => s.id === args.size)) fail(`unknown size "${args.size}"`)
if (templateById(spec.template).photo && !photo) {
  process.stderr.write('make-post: no --photo, so the picture well is a placeholder\n')
}

/* ---------------------------------------------------------------------- out */

if (args['contact-sheet']) {
  // Every style side by side, so one can be chosen from a single image.
  const wanted = args.only ? args.only.split(',').map((s) => s.trim()) : null
  const pool = templates.filter((t) => (wanted ? wanted.includes(t.id) : photo ? true : !t.photo))
  const scale = 0.3
  const size = sizeById(spec.size)
  const cellW = Math.round(size.w * scale)
  const cellH = Math.round(size.h * scale)
  const cols = Math.min(pool.length, 5)
  const rows = Math.ceil(pool.length / cols)
  const label = 44
  const gap = 16
  const sheet = createCanvas(cols * (cellW + gap) + gap, rows * (cellH + label + gap) + gap)
  const ctx = sheet.getContext('2d')
  ctx.fillStyle = '#e9e9ec'
  ctx.fillRect(0, 0, sheet.width, sheet.height)
  pool.forEach((t, i) => {
    const cell = createCanvas(1, 1)
    renderPoster(cell, { ...spec, template: t.id }, scale)
    const x = gap + (i % cols) * (cellW + gap)
    const y = gap + Math.floor(i / cols) * (cellH + label + gap)
    ctx.drawImage(cell, x, y)
    ctx.fillStyle = '#111'
    ctx.font = '600 24px sans-serif'
    ctx.fillText(`${t.name}  (${t.id})`, x, y + cellH + 32)
  })
  const out = args.out || 'contact-sheet.png'
  writeFileSync(out, sheet.toBuffer('image/png'))
  process.stdout.write(`${out}\n`)
  process.exit(0)
}

const canvas = createCanvas(1, 1)
renderPoster(canvas, spec)
const out = args.out || posters.fileName(spec, cards)
writeFileSync(out, canvas.toBuffer('image/png'))
process.stdout.write(
  `${out}\n${cards.map((c) => `  ${c.act} | ${c.venue}${c.venueDetail ? ` (${c.venueDetail})` : ''} | ${c.dateLine}${c.time ? `, ${c.time}` : ''}`).join('\n')}\n  style: ${templateById(spec.template).name}, ${sizeById(spec.size).label}\n`
)
