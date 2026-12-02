// ============================================================
// 絵文字の「片割れ」で Workers AI に弾かれる問題 — 回帰テスト
// ============================================================
//
// 2026-11 の週報で、Instacart・Temu・Facebook の窓が毎回
//   AiError: 8006: Invalid data for body - reason must be valid JSON
// で失敗していた。レビュー本文を substring(0, 300) で切ったとき、
// 切り口にあった絵文字が割れて前半の部品（ペアのないサロゲート）だけが残り、
// 送った中身が「正しい JSON」ではなくなっていた。
// 失敗した窓は次回も同じ50件を読むので、何度やっても同じ所で落ちていた。
//
// ここでは偽物の Workers AI に「片割れが入っていたら 8006 で弾く」という
// 本物と同じ振る舞いをさせて、生成全体を本物の SQLite で通す。
//
// 実行: npm test
// ============================================================

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  generatePainPoints,
  truncateText,
  stripLoneSurrogates,
  errorMessage,
  parseLlamaResponse,
  extractPainPointsWithLlama,
} from '../src/cron/generate-pain-points'
import { createTestDb, type TestDb } from './helpers/sqlite-d1'

// /g を付けない（test() が前回の位置を覚えてしまうため）
const HAS_LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const SMILE = '\u{1F600}'   // 😀 — 部品2つでできた文字

// ちょうど300番目（0始まりで299〜300）に絵文字がまたがる本文
const BODY_SPLIT_AT_300 = 'a'.repeat(299) + SMILE + ' and the rest of the review'

// ------------------------------------------------------------
// 1. 切り方と安全網
// ------------------------------------------------------------
describe('truncateText: 絵文字を割らずに切る', () => {
  it('短い文はそのまま', () => {
    expect(truncateText('short', 300)).toBe('short')
  })

  it('切り口に絵文字がまたがる → その手前で切る（片割れを残さない）', () => {
    const out = truncateText(BODY_SPLIT_AT_300, 300)
    expect(out).toBe('a'.repeat(299))
    expect(HAS_LONE.test(out)).toBe(false)
  })

  it('絵文字がちょうど収まる → 絵文字ごと残す', () => {
    const body = 'a'.repeat(298) + SMILE + 'b'
    expect(truncateText(body, 300)).toBe('a'.repeat(298) + SMILE)
  })

  it('ふつうの文は max ちょうどで切る', () => {
    expect(truncateText('x'.repeat(500), 300)).toHaveLength(300)
  })
})

describe('stripLoneSurrogates: 片割れだけを \uFFFD にする', () => {
  it('前半だけ・後半だけ → \uFFFD', () => {
    expect(stripLoneSurrogates('x\uD83D')).toBe('x\uFFFD')
    expect(stripLoneSurrogates('\uDE00x')).toBe('\uFFFDx')
  })

  it('そろった絵文字や日本語はそのまま', () => {
    expect(stripLoneSurrogates(`ok ${SMILE} 日本語`)).toBe(`ok ${SMILE} 日本語`)
  })
})

describe('errorMessage: 300文字で切っても片割れを残さない', () => {
  it('切り口に絵文字があるエラー文', () => {
    // "Error: " が7文字なので、本文の292文字目から絵文字が始まると300で割れる
    const msg = errorMessage(new Error('m'.repeat(292) + SMILE + ' tail'))
    expect(HAS_LONE.test(msg)).toBe(false)
    expect(msg.length).toBeLessThanOrEqual(300)
  })
})

// ------------------------------------------------------------
// 2. 生成全体 — 偽物の Workers AI は、本物と同じく片割れを弾く
// ------------------------------------------------------------
function seed(db: TestDb) {
  db.raw.exec(`INSERT INTO tracked_apps (id, apple_id, app_name, category) VALUES (7, '777', 'Test Shop', 'Shopping');`)
  db.raw.exec(`INSERT INTO app_stats_cache (app_id, negative_count, pain_point_count) VALUES (7, 10, 0);`)
  const ins = db.raw.prepare(`
    INSERT INTO reviews (tracked_app_id, review_id, rating, title, body, region, sentiment_score, sentiment_label)
    VALUES (7, ?, 1, ?, ?, 'us', ?, 'NEGATIVE')`)
  for (let i = 0; i < 10; i++) {
    // いちばんネガティブな1件に、切り口で割れる絵文字を入れる
    const body = i === 0 ? BODY_SPLIT_AT_300 : `Generic complaint number ${i}`
    ins.run(`r${i}`, `Review ${i}`, body, -0.9 + i * 0.01)
  }
}

// Workers AI の代わり。送られた中身を覚えておき、片割れがあれば 8006 で落とす。
function strictAi() {
  const prompts: string[] = []
  const ai = {
    run: vi.fn(async (_model: string, input: { messages: { role: string; content: string }[] }) => {
      const user = input.messages.find(m => m.role === 'user')?.content ?? ''
      prompts.push(user)
      if (input.messages.some(m => HAS_LONE.test(m.content))) {
        const e = new Error('8006: Invalid data for body - reason must be valid JSON')
        e.name = 'AiError'
        throw e
      }
      return { response: '{"pain_points": []}' }
    }),
  }
  return { ai, prompts }
}

async function run(db: TestDb, ai: unknown) {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    const p = generatePainPoints(db as any, ai as any, 1)
    await vi.runAllTimersAsync()
    return await p
  } finally {
    vi.useRealTimers()
  }
}

describe('generatePainPoints: 絵文字入りのレビューでも Workers AI に弾かれない', () => {
  let db: TestDb
  afterEach(() => { vi.useRealTimers() })

  it('切り口で割れる絵文字 → 手前できれいに切って送る（8006 にならない）', async () => {
    db = createTestDb(); seed(db)
    const { ai, prompts } = strictAi()
    const r = await run(db, ai)

    expect(r.errors).toBe(0)
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM generation_errors').get()).toEqual({ n: 0 })
    expect(prompts.length).toBeGreaterThan(0)
    for (const p of prompts) {
      expect(HAS_LONE.test(p)).toBe(false)
      // 安全網（\uFFFD）に頼らず、切る段階で正しく切れている
      expect(p).not.toContain('\uFFFD')
      expect(p).toContain('a'.repeat(299) + '\n')
    }
  })

})

// D1（SQLite）は片割れを保存できない（書いた時点で \uFFFD に変わる）ので、
// DB 経由では安全網を試せない。モデルを呼ぶ関数に直接渡して確かめる。
describe('extractPainPointsWithLlama: 送る直前の安全網', () => {
  it('アプリ名・既知タイトル・レビューのどこに片割れがあっても \uFFFD にして送る', async () => {
    const { ai, prompts } = strictAi()
    const app = { app_id: 7, app_name: 'Shop \uD83D', category: 'Shopping', tags: '[]' }
    const out = await extractPainPointsWithLlama(ai as any, app, '[1] (1★) Bad: broken \uDE00', ['Known \uD83D title'])

    expect(out).toEqual([])
    expect(prompts).toHaveLength(1)
    expect(HAS_LONE.test(prompts[0])).toBe(false)
    expect(prompts[0]).toContain('App: "Shop \uFFFD"')
    expect(prompts[0]).toContain('- Known \uFFFD title')
    expect(prompts[0]).toContain('broken \uFFFD')
  })
})

// ------------------------------------------------------------
// 3. 読めなかった返答は「頭・お尻・長さ」を残す
// ------------------------------------------------------------
describe('parseLlamaResponse: 読めない返答の記録に、お尻と長さが入る', () => {
  it('同じ語を繰り返して閉じなかった返答 → お尻の繰り返しと長さが見える', () => {
    const looping = '{\n  "pain_points": [\n    {\n      "title": "Unexpected subscription charge",\n      "keywords": ['
      + '"charge", '.repeat(400)
    let message = ''
    try { parseLlamaResponse(looping) } catch (e) { message = errorMessage(e) }

    // 頭は今までと同じ（週報は先頭60文字で理由をまとめる）
    expect(message.startsWith('Error: Unparseable model response: {\n  "pain_points": [')).toBe(true)
    expect(message).toContain(' … ')
    expect(message).toContain('"charge", "charge", "charge"')
    expect(message.endsWith(`[len=${looping.trim().length}]`)).toBe(true)
    expect(message.length).toBeLessThanOrEqual(300)
  })

  it('短い返答 → お尻は付けず、長さだけ', () => {
    let message = ''
    try { parseLlamaResponse('Sure! Here are') } catch (e) { message = errorMessage(e) }
    expect(message).toBe('Error: Unparseable model response: Sure! Here are [len=14]')
  })
})
