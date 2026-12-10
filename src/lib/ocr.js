import { createWorker } from 'tesseract.js'

// ---------- Image preprocessing (pure, works on raw RGBA pixels) ----------

// The dashboard is light text on a red/green/dark background, photographed off a
// monitor. Taking the darkest of R/G/B keeps white text bright while every
// colored background turns dark; a light blur removes the screen moiré; the
// result is inverted so Tesseract gets dark text on a light page.
export function preprocessPixels(rgba, width, height) {
  const size = width * height
  let gray = new Float32Array(size)
  for (let i = 0, p = 0; i < size; i++, p += 4) gray[i] = Math.min(rgba[p], rgba[p + 1], rgba[p + 2])
  for (let pass = 0; pass < 2; pass++) gray = boxBlur(gray, width, height)
  const out = new Uint8ClampedArray(size)
  for (let i = 0; i < size; i++) out[i] = 255 - gray[i]
  return out
}

function boxBlur(src, width, height) {
  const tmp = new Float32Array(src.length)
  const dst = new Float32Array(src.length)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      const l = x > 0 ? x - 1 : x
      const r = x < width - 1 ? x + 1 : x
      tmp[row + x] = (src[row + l] + src[row + x] + src[row + r]) / 3
    }
  }
  for (let y = 0; y < height; y++) {
    const up = (y > 0 ? y - 1 : y) * width
    const down = (y < height - 1 ? y + 1 : y) * width
    const row = y * width
    for (let x = 0; x < width; x++) dst[row + x] = (tmp[up + x] + tmp[row + x] + tmp[down + x]) / 3
  }
  return dst
}

// ---------- Text helpers ----------

const norm = (text) => text.toLowerCase().replace(/[^a-z0-9>]/g, '')
const height = (w) => w.bbox.y1 - w.bbox.y0
const centerX = (w) => (w.bbox.x0 + w.bbox.x1) / 2

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const temp = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = temp
    }
  }
  return row[b.length]
}
const like = (word, target, tolerance = 2) => levenshtein(norm(word.text), target) <= tolerance

function flattenWords(data) {
  const words = []
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const lineWords = line.words.filter((w) => w.text.trim())
        lineWords.forEach((word, index) => words.push({ ...word, line: lineWords, index }))
      }
    }
  }
  return words
}

// "16.22K" -> 16220, "976" -> 976, "1.2M" -> 1200000.
// OCR often reads K as x/¢/< and drops the small decimal point ("696x" = 6.96K).
// The dashboard shows K/M values with two decimals, so a missing point is put back.
export function parseCompact(text) {
  const t = text.toLowerCase().replace(/[¢<]/g, 'k').replace(/(\d)\s*[x×]/g, '$1k').replace(/\s+/g, '')
  const match = t.match(/(\d+(?:[.,]\d+)*)(k|m)?/)
  if (!match) return null
  let [, num, suffix] = match
  if (suffix) {
    if (!/[.,]/.test(num) && num.length >= 3) num = `${num.slice(0, -2)}.${num.slice(-2)}`
    const decimal = Number(num.replace(',', '.'))
    return Number.isFinite(decimal) ? Math.round(decimal * (suffix === 'm' ? 1e6 : 1e3)) : null
  }
  const digits = num.replace(/\D/g, '')
  return digits ? Number(digits) : null
}

// ---------- Glyph segmentation for stat values ----------

function otsu(gray) {
  const hist = new Array(256).fill(0)
  for (const v of gray) hist[v]++
  let sum = 0
  for (let i = 0; i < 256; i++) sum += i * hist[i]
  let sumB = 0, wB = 0, best = 0, threshold = 128
  for (let i = 0; i < 256; i++) {
    wB += hist[i]
    if (!wB) continue
    const wF = gray.length - wB
    if (!wF) break
    sumB += i * hist[i]
    const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2
    if (between > best) { best = between; threshold = i }
  }
  return threshold
}

// Bounding boxes of dark blobs (glyphs) in a preprocessed region.
function components({ gray, width, height: h }) {
  const t = otsu(gray)
  const labels = new Int32Array(gray.length)
  const boxes = []
  const stack = []
  for (let start = 0; start < gray.length; start++) {
    if (labels[start] || gray[start] >= t) continue
    const box = { x0: width, y0: h, x1: 0, y1: 0, area: 0 }
    labels[start] = boxes.length + 1
    stack.push(start)
    while (stack.length) {
      const p = stack.pop()
      const x = p % width, y = (p - x) / width
      box.area++
      if (x < box.x0) box.x0 = x
      if (x > box.x1) box.x1 = x
      if (y < box.y0) box.y0 = y
      if (y > box.y1) box.y1 = y
      for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, y > 0 ? p - width : -1, y < h - 1 ? p + width : -1]) {
        if (q >= 0 && !labels[q] && gray[q] < t) { labels[q] = boxes.length + 1; stack.push(q) }
      }
    }
    box.w = box.x1 - box.x0 + 1
    box.h = box.y1 - box.y0 + 1
    boxes.push(box)
  }
  return boxes
}

// Copy a box out of a region, scaled by `scale` (area averaging) with a white margin.
function subRegion(region, box, scale = 1, pad = 12) {
  const bw = box.x1 - box.x0 + 1
  const bh = box.y1 - box.y0 + 1
  const ow = Math.max(1, Math.round(bw * scale))
  const oh = Math.max(1, Math.round(bh * scale))
  const width = ow + pad * 2
  const height_ = oh + pad * 2
  const gray = new Uint8ClampedArray(width * height_).fill(255)
  for (let y = 0; y < oh; y++) {
    const sy0 = box.y0 + Math.floor(y / scale), sy1 = Math.max(sy0 + 1, box.y0 + Math.floor((y + 1) / scale))
    for (let x = 0; x < ow; x++) {
      const sx0 = box.x0 + Math.floor(x / scale), sx1 = Math.max(sx0 + 1, box.x0 + Math.floor((x + 1) / scale))
      let sum = 0, count = 0
      for (let sy = sy0; sy < Math.min(sy1, box.y1 + 1); sy++) {
        for (let sx = sx0; sx < Math.min(sx1, box.x1 + 1); sx++) { sum += region.gray[sy * region.width + sx]; count++ }
      }
      gray[(y + pad) * width + x + pad] = count ? sum / count : 255
    }
  }
  return { gray, width, height: height_ }
}

const union = (list) => ({
  x0: Math.min(...list.map((b) => b.x0)), y0: Math.min(...list.map((b) => b.y0)),
  x1: Math.max(...list.map((b) => b.x1)), y1: Math.max(...list.map((b) => b.y1)),
})

// The dashboard writes thousands as big integer digits followed by small
// decimals and a small "K" ("6" + ".96" + "K" = 6,960). Tesseract tends to drop
// the small part, so split the glyphs by height and read each part on its own.
export async function readStatValue(region, io, { integerOnly = false } = {}) {
  const t = otsu(region.gray)
  const blobs = components(region).filter((b) => b.area >= 8 && b.h < region.height * 0.95 && b.w < region.width * 0.5)
  if (!blobs.length) return null
  const maxH = Math.max(...blobs.map((b) => b.h))
  const tall = blobs.filter((b) => b.h >= maxH * 0.75)
  const top = Math.min(...tall.map((b) => b.y0))
  const first = tall.filter((b) => b.y0 - top < maxH * 0.18).sort((a, b) => a.x0 - b.x0)[0]
  const bottom = first.y1
  // Glyphs of the value: chained left to right on the same baseline
  const chain = [first]
  let edge = first.x1
  for (const b of blobs.filter((b) => b !== first && b.x0 > first.x0 && b.h >= maxH * 0.1
    && Math.abs(b.y1 - bottom) < maxH * 0.2).sort((a, b) => a.x0 - b.x0)) {
    if (b.x0 - edge > maxH * 0.8) break
    chain.push(b)
    edge = Math.max(edge, b.x1)
  }
  const extent = union(chain)
  // Column profile against the first (big) digit: big digits reach its top,
  // decimals, the dot and "K" don't. A suffix of short columns at the right end
  // means a "K" value; this also works when blur glues ".96K" into one blob.
  const refTop = first.y0
  const refH = first.h
  const colTop = (x) => {
    for (let y = Math.max(0, refTop - 2); y <= extent.y1; y++) if (region.gray[y * region.width + x] < t) return y
    return null
  }
  let lastTall = null
  for (let x = extent.x0; x <= extent.x1; x++) {
    const c = colTop(x)
    if (c != null && c - refTop < refH * 0.22) lastTall = x
  }
  const split = lastTall != null && extent.x1 - lastTall > refH * 0.5 ? lastTall + 1 : null

  // Tesseract reads these bold digits best at roughly 25 px tall
  const read = async (box, glyphH, single = false) => {
    const sub = subRegion(region, box, Math.min(1.5, 25 / glyphH))
    return (await (single ? io.ocrChar(sub) : io.ocrLine(sub))).text.trim()
  }
  const whole = await read(extent, refH)
  const wholeDigits = whole.replace(/\D/g, '')
  if (split == null) return wholeDigits ? Number(wholeDigits) : null
  if (integerOnly) return null

  // Big digits are about 0.6 x their height wide ("1" is narrower, so round)
  const intCount = Math.max(1, Math.round((split - extent.x0) / (refH * 0.62)))
  const left = { ...extent, x1: split - 1 }
  const right = { ...extent, x0: split }
  const readInt = async () => (await read(left, refH, split - extent.x0 < refH * 0.75)).replace(/\D/g, '')
  const readDecimals = async () => (await read(right, refH * 0.65)).replace(/[^\dK]/gi, '').replace(/K.*$/i, '')
  let intPart
  let decimals
  const dotted = whole.match(/(\d+)[.,](\d+)/)
  if (dotted) [, intPart, decimals] = dotted
  else if (wholeDigits.length === intCount) {
    intPart = wholeDigits
    decimals = await readDecimals()
  } else if (wholeDigits.length > intCount) {
    intPart = wholeDigits.slice(0, intCount)
    decimals = wholeDigits.slice(intCount)
  } else {
    intPart = (await readInt()) || wholeDigits
    decimals = await readDecimals()
  }
  if (!intPart) return null
  return Math.round(Number(`${intPart}.${decimals.slice(0, 2) || 0}`) * 1000)
}

// Words in the first text row under a label, left-aligned with it.
function valueBelow(label, words) {
  const h = height(label)
  const candidates = words.filter((w) => w !== label
    && /\d/.test(w.text)
    && w.bbox.y0 > label.bbox.y1 - h * 0.3
    && w.bbox.y0 < label.bbox.y1 + h * 3
    && w.bbox.x1 > label.bbox.x0 - h
    && w.bbox.x0 < label.bbox.x1 + h)
  if (!candidates.length) return null
  const top = Math.min(...candidates.map((w) => w.bbox.y0))
  const row = candidates.filter((w) => w.bbox.y0 < top + h).sort((a, b) => a.bbox.x0 - b.bbox.x0)
  const parts = row.map((w) => w.text)
  const joined = parts.length === 2 && !/[.,]/.test(parts.join('')) ? parts.join('.') : parts.join('')
  return parseCompact(joined)
}

// "Perolehan GMV (Rp)" title of the stats card; the table header in the side
// panel also says "Perolehan GMV", so prefer the one followed by "(Rp)".
function findGmvLabel(words) {
  const labels = words.filter((w) => /perol|olehan/.test(norm(w.text)))
  const score = (w) => w.line.slice(w.index + 1, w.index + 4).some((n) => /rp/.test(norm(n.text))) ? 1 : 0
  return labels.sort((a, b) => score(b) - score(a) || height(b) - height(a))[0] || null
}

function findSku(words) {
  for (const word of words) {
    if (!/produk|terj|rjual|terual|terval/.test(norm(word.text))) continue
    for (const next of word.line.slice(word.index + 1)) {
      if (/penon|saat/.test(norm(next.text))) break
      if (/^[\d.,]{1,7}$/.test(next.text.trim())) return Number(next.text.replace(/\D/g, ''))
    }
    const glued = word.line.slice(word.index).map((w) => w.text).join(' ').match(/live\s*(\d{1,6})\b/i)
    if (glued) return Number(glued[1])
  }
  return null
}

function isViewsLabel(w) {
  if (!like(w, 'tayangan')) return false
  const next = w.line[w.index + 1]
  const prev = w.line[w.index - 1]
  // Skip "Tayangan >1 mnt" and the tooltip sentence "Total tayangan LIVE dibagi ..."
  if (prev && /total/.test(norm(prev.text))) return false
  return !(next && (next.text.includes('>') || next.text.includes('»') || /^1$|mn|live/.test(norm(next.text))))
}

function isCommentLabel(w) {
  if (!like(w, 'komentar')) return false
  const prev = w.line[w.index - 1]
  // Skip "Persentase komentar"
  return !(prev && levenshtein(norm(prev.text), 'persentase') <= 4 && w.bbox.x0 - prev.bbox.x1 < height(w) * 2)
}

// Re-read the value under the label from a tight crop, then fall back to the
// value found in the full-page OCR.
async function findLabeled(words, card, matcher, io) {
  const inCard = (w) => !card || (centerX(w) > card.x0 && centerX(w) < card.x1 && w.bbox.y0 > card.y0)
  for (const label of words.filter((w) => inCard(w) && matcher(w))) {
    const h = height(label)
    const rect = clampRect({ x: label.bbox.x0 - h * 1.5, y: label.bbox.y1 - h * 0.2, w: h * 8, h: h * 2.8 }, io)
    const value = (rect && await readStatValue(await io.region(rect, 140), io)) ?? valueBelow(label, words)
    if (value != null) return value
  }
  return null
}

// ---------- Main analysis ----------

/**
 * io.width / io.height: original photo size
 * io.recognizeFull(scale): OCR data (with blocks) of the preprocessed photo scaled by `scale`
 * io.region(rect, outHeight): preprocessed grayscale { gray, width, height } of a region of the original photo
 * io.ocrLine(region): single-line OCR data of such a region, limited to digits, separators and K
 * io.ocrChar(region): same, for a region holding one character
 */
export async function analyzeDashboard(io) {
  const scale = Math.min(2, Math.max(1, 2400 / io.width))
  const data = await io.recognizeFull(scale)
  const words = flattenWords(data).map((w) => ({
    ...w,
    bbox: { x0: w.bbox.x0 / scale, x1: w.bbox.x1 / scale, y0: w.bbox.y0 / scale, y1: w.bbox.y1 / scale },
  }))
  // `line` arrays must point at the rescaled words too
  const byLine = new Map()
  for (const w of words) {
    if (!byLine.has(w.line)) byLine.set(w.line, [])
    byLine.get(w.line).push(w)
  }
  for (const [, list] of byLine) list.forEach((w) => { w.line = list })

  const label = findGmvLabel(words)
  let gmv = null
  let card = null
  let crop = null
  let sku = findSku(words)
  if (label) {
    const h = height(label)
    card = { x0: label.bbox.x0 - h * 19, x1: label.bbox.x0 + h * 26, y0: label.bbox.y0 - h }
    const rect = clampRect({ x: label.bbox.x0 - h * 8, y: label.bbox.y1 + h * 0.2, w: h * 30, h: h * 4.1 }, io)
    const text = rect ? (await io.ocrLine(await io.region(rect, 80))).text : ''
    const grouped = text.match(/\d{1,3}(?:[.,]\d{3})+/)
    const digits = (grouped ? grouped[0] : text).replace(/\D/g, '')
    if (digits) gmv = Number(digits)

    if (sku == null) {
      // "Produk terjual di LIVE 137" sits right under the GMV amount; its number
      // is the first big glyph run on that line (the label text is smaller).
      const skuRect = clampRect({ x: label.bbox.x0 - h * 6, y: label.bbox.y1 + h * 4.2, w: h * 14, h: h * 3 }, io)
      // Products sold is a plain count, so a "K"-style read there is a misread
      if (skuRect) sku = await readStatValue(await io.region(skuRect, 140), io, { integerOnly: true })
    }

    const last = words.filter((w) => centerX(w) > card.x0 && centerX(w) < card.x1 && w.bbox.y0 > label.bbox.y1 + h * 8
      && (isCommentLabel(w) || like(w, 'biaya', 1) || like(w, 'iklan', 1) || /^roi/.test(norm(w.text))))
    const bottom = last.length ? Math.max(...last.map((w) => w.bbox.y1)) + h * 3.2 : label.bbox.y1 + h * 22
    crop = clampRect({ x: card.x0, y: label.bbox.y0 - h * 1.5, w: card.x1 - card.x0, h: bottom - (label.bbox.y0 - h * 1.5) }, io)
  }
  if (gmv == null) {
    // Largest "12,345,678"-style amount that is not a product row ("Rp1.234.567")
    const amounts = [...(data.text || '').matchAll(/(?<!rp\s?)\b\d{1,3}(?:[.,]\d{3}){2,}\b/gi)].map((m) => Number(m[0].replace(/\D/g, '')))
    if (amounts.length) gmv = Math.max(...amounts)
  }

  return {
    values: {
      gmv,
      sku,
      views: await findLabeled(words, card, isViewsLabel, io),
      comments: await findLabeled(words, card, isCommentLabel, io),
    },
    crop,
  }
}

function clampRect(rect, { width, height: imageHeight }) {
  const x = Math.max(0, Math.round(rect.x))
  const y = Math.max(0, Math.round(rect.y))
  const w = Math.min(width - x, Math.round(rect.w + Math.min(0, rect.x)))
  const h = Math.min(imageHeight - y, Math.round(rect.h + Math.min(0, rect.y)))
  return w > 0 && h > 0 ? { x, y, w, h } : null
}

// ---------- Browser adapter ----------

let fullWorker = null
let digitWorker = null
function getFullWorker() {
  if (!fullWorker) fullWorker = createWorker('eng')
  return fullWorker
}
function getDigitWorker() {
  if (!digitWorker) {
    digitWorker = createWorker('eng').then(async (worker) => {
      await worker.setParameters({ tessedit_char_whitelist: '0123456789,.K', tessedit_pageseg_mode: '7' })
      return worker
    })
  }
  return digitWorker
}

let charWorker = null
function getCharWorker() {
  if (!charWorker) {
    charWorker = createWorker('eng').then(async (worker) => {
      await worker.setParameters({ tessedit_char_whitelist: '0123456789', tessedit_pageseg_mode: '10' })
      return worker
    })
  }
  return charWorker
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => { URL.revokeObjectURL(url); resolve(image) }
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Foto tidak dapat dibaca.')) }
    image.src = url
  })
}

function regionOf(image, src, outWidth, outHeight) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(outWidth))
  canvas.height = Math.max(1, Math.round(outHeight))
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, src.x, src.y, src.w, src.h, 0, 0, canvas.width, canvas.height)
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return { gray: preprocessPixels(data, canvas.width, canvas.height), width: canvas.width, height: canvas.height }
}

function canvasOf({ gray, width, height: h }) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = h
  const ctx = canvas.getContext('2d')
  const pixels = ctx.createImageData(width, h)
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    pixels.data[p] = pixels.data[p + 1] = pixels.data[p + 2] = gray[i]
    pixels.data[p + 3] = 255
  }
  ctx.putImageData(pixels, 0, 0)
  return canvas
}

export async function readDashboardPhoto(file) {
  const image = await loadImage(file)
  const width = image.naturalWidth
  const height_ = image.naturalHeight
  return analyzeDashboard({
    width,
    height: height_,
    async recognizeFull(scale) {
      const region = regionOf(image, { x: 0, y: 0, w: width, h: height_ }, width * scale, height_ * scale)
      const { data } = await (await getFullWorker()).recognize(canvasOf(region), {}, { blocks: true, text: true })
      return data
    },
    region: (rect, outHeight) => regionOf(image, rect, (rect.w * outHeight) / rect.h, outHeight),
    async ocrLine(region) {
      const { data } = await (await getDigitWorker()).recognize(canvasOf(region))
      return data
    },
    async ocrChar(region) {
      const { data } = await (await getCharWorker()).recognize(canvasOf(region))
      return data
    },
  })
}

// Stack the stats area of each photo vertically into one JPEG blob.
export async function buildCollage(items, width = 1200) {
  const parts = []
  for (const { file, crop } of items) {
    if (!file) continue
    const image = await loadImage(file)
    const src = crop || { x: 0, y: 0, w: image.naturalWidth, h: image.naturalHeight }
    parts.push({ image, src, h: Math.round((src.h * width) / src.w) })
  }
  if (!parts.length) return null
  const gap = 12
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = parts.reduce((sum, p) => sum + p.h, 0) + gap * (parts.length - 1)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  let y = 0
  for (const p of parts) {
    ctx.drawImage(p.image, p.src.x, p.src.y, p.src.w, p.src.h, 0, y, width, p.h)
    y += p.h + gap
  }
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9))
}
