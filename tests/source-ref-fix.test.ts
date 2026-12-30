import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import vm from 'node:vm'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../src/ledger/db.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { ingestNasCandidate } from '../src/ai/ingest.js'
import { filePreviewExtJs } from '../src/ui/kit/file-preview-ext.js'
import { contractsDetailJs } from '../src/ui/views/contracts-detail.js'
import { contractsSheetsJs } from '../src/ui/views/contracts-sheets.js'
import { deptCertsJs } from '../src/ui/views/dept-certs.js'
import { deptDesignKbJs } from '../src/ui/views/dept-design-kb.js'
import { deptDesignNasJs } from '../src/ui/views/dept-design-nas.js'
import { deptPrivateLedgerJs } from '../src/ui/views/dept-private-ledger.js'
import { reportsDrawerJs } from '../src/ui/views/reports-drawer.js'
import { reportsFinanceSubJs } from '../src/ui/views/reports-finance-sub.js'
import { renderAppHtml } from '../src/ui/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}
function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeTempDir(full)
      else {
        try {
          unlinkSync(full)
        } catch {
          /* ignore */
        }
      }
    }
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}
afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir)
})

function mockExtractLlm(invoiceNo: string) {
  return {
    chat: vi.fn(async () =>
      JSON.stringify({
        record_type: 'invoice',
        summary: `测试发票 ${invoiceNo}`,
        confidence: 0.92,
        fields: {
          invoice_no: invoiceNo,
          issuer_entity: '测试公司',
          buyer_name: '客户甲',
          amount: 1000,
          issue_date: '2026-06-01',
        },
      }),
    ),
    vision: vi.fn(async () => ''),
    embed: vi.fn(async () => []),
  } as any
}

function createUiSandbox() {
  const esc = (v: unknown) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  const win: any = {
    TV: {
      esc,
      can: () => true,
      state: { spaces: [] },
      api: async () => [],
      toast: () => {},
      modal: () => null,
      closeModal: () => {},
      confirmDialog: async () => false,
    },
  }
  const ctx = vm.createContext({
    window: win,
    TV: win.TV,
    document: { querySelector: () => null, querySelectorAll: () => [] },
    esc,
    money: (v: unknown) => `¥${Number(v || 0).toFixed(2)}`,
    pad2: (n: number) => (n < 10 ? `0${n}` : `${n}`),
    ctState: { msEdit: 0, wb: { summary: [], milestones: [], invoices: [], subcontracts: [], deposits: [] } },
    ctMsLabel: (s: string) => s,
    $: () => null,
    $$: () => [],
    console,
  })
  vm.runInContext(filePreviewExtJs, ctx)
  return { ctx, win }
}

describe('source-ref-fix · scanner 与 ingestNasCandidate 前缀归一化', () => {
  it('scanner.onLedgerCandidate 传递带 nas:<spaceId>: 前缀的 sourceRef', async () => {
    const dir = makeTempDir('tv-sr-scan')
    writeFileSync(join(dir, '2026销售合同.md'), '# 销售合同\n甲方：测试甲\n金额：50000', 'utf8')
    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const info = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
           VALUES ('s_both', '合同空间', ?, '', 'both', 'contract', 1, 1, 0, ?, 'full_rag', 1, 1)`,
        )
        .run(dir, now)
      const spaceId = Number(info.lastInsertRowid)
      const received: any[] = []
      await scanSpace(db, spaceId, {
        onLedgerCandidate: async (candidate) => {
          received.push(candidate)
          return { draftId: 1 }
        },
        nowMs: now,
      })
      expect(received.length).toBe(1)
      expect(received[0].relPath).toBe('2026销售合同.md')
      expect(received[0].sourceRef).toBe(`nas:${spaceId}:2026销售合同.md`)
    } finally {
      db.close()
    }
  })

  it('ingestNasCandidate 对裸路径补齐 nas:<spaceId>:，对已有前缀原样保留', async () => {
    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const info = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('s_ing', '财务空间', '', '', 'both', '', 1, 1, 0, ?)`,
        )
        .run(now)
      const spaceId = Number(info.lastInsertRowid)

      const bare = await ingestNasCandidate(
        db,
        {
          spaceId,
          spaceName: '财务空间',
          relPath: '振邦锦江-开票受票.xlsx',
          sourceRef: '振邦锦江-开票受票.xlsx',
          markdown: '发票号 FP-TEST-001 金额 1000',
          fileHash: 'hash-bare-1',
        },
        { llm: mockExtractLlm('FP-TEST-BARE'), today: '2026-06-01', userName: 'nas_scanner' },
      )
      expect(bare.draft).toBeTruthy()
      expect(bare.draft?.source_ref).toBe(`nas:${spaceId}:振邦锦江-开票受票.xlsx`)

      let seq = 1
      for (const existingRef of [
        `nas:${spaceId}:already.pdf`,
        'blob:abc123',
        'output:out_1',
      ]) {
        const res = await ingestNasCandidate(
          db,
          {
            spaceId,
            spaceName: '财务空间',
            relPath: 'ignored.pdf',
            sourceRef: existingRef,
            markdown: `发票号 FP-TEST-${seq} 金额 2000`,
            fileHash: `hash-${existingRef}`,
          },
          { llm: mockExtractLlm(`FP-TEST-${seq}`), today: '2026-06-01', userName: 'nas_scanner' },
        )
        seq++
        expect(res.draft).toBeTruthy()
        expect(res.draft?.source_ref).toBe(existingRef)
      }
    } finally {
      db.close()
    }
  })
})

describe('source-ref-fix · UI 预览按钮前缀守卫', () => {
  it('TV.fpExt.isPreviewableRef 仅放行 nas: / blob: / output:', () => {
    const { win } = createUiSandbox()
    expect(win.TV.fpExt.isPreviewableRef('nas:2:a.xlsx')).toBe(true)
    expect(win.TV.fpExt.isPreviewableRef('blob:deadbeef')).toBe(true)
    expect(win.TV.fpExt.isPreviewableRef('output:12')).toBe(true)
    expect(win.TV.fpExt.isPreviewableRef('chat:7')).toBe(false)
    expect(win.TV.fpExt.isPreviewableRef('振邦锦江-开票受票.xlsx')).toBe(false)
    expect(win.TV.fpExt.isPreviewableRef('')).toBe(false)
  })

  it('contracts-detail / contracts-sheets 对 chat:7 和裸路径不渲染预览按钮，对 nas:/blob:/output: 正常渲染', () => {
    const { ctx } = createUiSandbox()
    vm.runInContext(`${contractsDetailJs}\n${contractsSheetsJs}`, ctx)

    const invBad = vm.runInContext(
      `ctInvoiceHtml({id:1,invoice_no:'FP1',amount:100,source_ref:'chat:7'})`,
      ctx,
    )
    expect(invBad).not.toContain('data-preview-open')
    const invBare = vm.runInContext(
      `ctInvoiceHtml({id:2,invoice_no:'FP2',amount:100,source_ref:'bare.pdf'})`,
      ctx,
    )
    expect(invBare).not.toContain('data-preview-open')
    const invGood = vm.runInContext(
      `ctInvoiceHtml({id:3,invoice_no:'FP3',amount:100,source_ref:'nas:2:ok.pdf'})`,
      ctx,
    )
    expect(invGood).toContain('data-preview-open="nas:2:ok.pdf"')

    const payBad = vm.runInContext(`ctPaymentHtml({id:1,amount:50,source_ref:'chat:7'})`, ctx)
    expect(payBad).not.toContain('data-preview-open')
    const payGood = vm.runInContext(`ctPaymentHtml({id:2,amount:50,source_ref:'blob:xyz'})`, ctx)
    expect(payGood).toContain('data-preview-open="blob:xyz"')

    expect(vm.runInContext(`ctRefBtn('chat:7','引用')`, ctx)).not.toContain('data-preview-open')
    expect(vm.runInContext(`ctRefBtn('nas:2:a.xlsx','原件')`, ctx)).toContain('data-preview-open="nas:2:a.xlsx"')
    expect(vm.runInContext(`ctRefBtn('output:9','报告')`, ctx)).toContain('data-preview-open="output:9"')
  })

  it('dept-certs / dept-private-ledger / dept-design-* / reports-drawer / reports-finance-sub 均包含前缀守卫且完整页面脚本合法', () => {
    expect(deptCertsJs).toContain('isPreviewableRef')
    expect(deptPrivateLedgerJs).toContain('isPreviewableRef')
    expect(deptDesignKbJs).toContain('isPreviewableRef')
    expect(deptDesignNasJs).toContain('isPreviewableRef')
    expect(reportsDrawerJs).toContain('isPreviewableRef')
    expect(reportsFinanceSubJs).toContain('isPreviewableRef')
    expect(renderAppHtml()).toContain('isPreviewableRef')

    const { ctx } = createUiSandbox()
    vm.runInContext(reportsFinanceSubJs, ctx)
    expect(vm.runInContext(`rpRefLink('chat:7','引用')`, ctx)).not.toContain('data-preview-open')
    expect(vm.runInContext(`rpRefLink('bare.pdf','原件')`, ctx)).not.toContain('data-preview-open')
    expect(vm.runInContext(`rpRefLink('nas:2:a.pdf','原件')`, ctx)).toContain('data-preview-open="nas:2:a.pdf"')
  })
})

describe('source-ref-fix · backfill-source-refs.mjs 回填脚本', () => {
  it('按 file_hash 消歧同名 rel_path，保护 chat:*，支持 --dry-run 且幂等', () => {
    const dir = makeTempDir('tv-sr-bf')
    const dbPath = join(dir, 'teamvault.sqlite')
    const scriptPath = resolve(dirname(import.meta.url.replace(/^file:\/\/\/?/, process.platform === 'win32' ? '' : '/')), '..', 'scripts', 'backfill-source-refs.mjs')
    const db = openDatabase(dbPath)
    const now = Date.now()
    const dupHashA = '865cec8e86d16a5a747b652fb3d43bdf974e52f3a1b01129f01ce39194de1258'
    const dupHashB = '1111111111111111111111111111111111111111111111111111111111111111'
    try {
      const s2 = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('sp2', '空间2', '', '', 'both', '', 1, 1, 0, ?)`,
          )
          .run(now).lastInsertRowid,
      )
      const s16 = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('sp16', '空间16', '', '', 'both', '', 1, 1, 0, ?)`,
          )
          .run(now).lastInsertRowid,
      )
      db.prepare(
        `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, status, updated_at)
         VALUES (?, '振邦锦江-开票受票.xlsx', '', 'xlsx', ?, 100, ?, 'indexed', ?)`,
      ).run(s2, now, dupHashA, now)
      db.prepare(
        `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, status, updated_at)
         VALUES (?, '振邦锦江-开票受票.xlsx', '', 'xlsx', ?, 200, ?, 'indexed', ?)`,
      ).run(s16, now, dupHashB, now)
      db.prepare(
        `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, status, updated_at)
         VALUES (?, '唯一合同.pdf', '', 'pdf', ?, 300, 'hash-unique', 'indexed', ?)`,
      ).run(s16, now, now)

      db.prepare(
        `INSERT INTO invoices (invoice_no, amount, issue_date, source_ref, file_hash, created_by, created_at)
         VALUES ('26512000005807266531', 1000, '2026-06-01', '振邦锦江-开票受票.xlsx', ?, 'nas_scanner', ?)`,
      ).run(dupHashA, now)
      db.prepare(
        `INSERT INTO invoices (invoice_no, amount, issue_date, source_ref, file_hash, created_by, created_at)
         VALUES ('CHAT-KEEP', 500, '2026-06-01', 'chat:7', '', 'user', ?)`,
      ).run(now)
      db.prepare(
        `INSERT INTO invoices (invoice_no, amount, issue_date, source_ref, file_hash, created_by, created_at)
         VALUES ('AMBIG-SKIP', 600, '2026-06-01', '振邦锦江-开票受票.xlsx', '', 'user', ?)`,
      ).run(now)
      db.prepare(
        `INSERT INTO contracts (contract_no, customer_name, project_name, total_amount, source_ref, file_hash, created_by, created_at)
         VALUES ('HT-1', '客户A', '项目A', 9000, '唯一合同.pdf', '', 'nas_scanner', ?)`,
      ).run(now)
      db.prepare(
        `INSERT INTO pending_drafts (source_origin, space_id, source_ref, file_hash, record_type, summary, fields_json, created_by, created_at)
         VALUES ('nas_auto', ?, '振邦锦江-开票受票.xlsx', ?, 'invoice', '草稿', '{}', 'nas_scanner', ?)`,
      ).run(s2, dupHashA, now)
      db.prepare(
        `INSERT INTO pending_drafts (source_origin, space_id, source_ref, file_hash, record_type, summary, fields_json, created_by, created_at)
         VALUES ('chat', NULL, 'chat:7', '', 'quote', '对话报价', '{}', 'user', ?)`,
      ).run(now)
      db.close()

      // 1) dry-run 不修改数据库
      const dryOut = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--dry-run', '--db', dbPath], {
          encoding: 'utf8',
        }),
      )
      expect(dryOut.dryRun).toBe(true)
      expect(dryOut.tables.invoices.updatedByHash).toBe(1)
      expect(dryOut.tables.invoices.ambiguous).toBe(1)
      expect(dryOut.tables.contracts.updatedByPath).toBe(1)
      expect(dryOut.tables.pending_drafts.updatedByHash).toBe(1)

      const checkDry = openDatabase(dbPath)
      expect(
        (checkDry.prepare(`SELECT source_ref FROM invoices WHERE invoice_no = '26512000005807266531'`).get() as any)
          .source_ref,
      ).toBe('振邦锦江-开票受票.xlsx')
      checkDry.close()

      // 2) 正式执行
      const runOut = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--db', dbPath], {
          encoding: 'utf8',
        }),
      )
      expect(runOut.dryRun).toBe(false)
      expect(runOut.tables.invoices.updatedByHash).toBe(1)
      expect(runOut.tables.contracts.updatedByPath).toBe(1)
      expect(runOut.tables.pending_drafts.updatedByHash).toBe(1)

      const checkAfter = openDatabase(dbPath)
      expect(
        (checkAfter.prepare(`SELECT source_ref FROM invoices WHERE invoice_no = '26512000005807266531'`).get() as any)
          .source_ref,
      ).toBe(`nas:${s2}:振邦锦江-开票受票.xlsx`)
      expect(
        (checkAfter.prepare(`SELECT source_ref FROM invoices WHERE invoice_no = 'CHAT-KEEP'`).get() as any)
          .source_ref,
      ).toBe('chat:7')
      expect(
        (checkAfter.prepare(`SELECT source_ref FROM invoices WHERE invoice_no = 'AMBIG-SKIP'`).get() as any)
          .source_ref,
      ).toBe('振邦锦江-开票受票.xlsx')
      expect(
        (checkAfter.prepare(`SELECT source_ref FROM contracts WHERE contract_no = 'HT-1'`).get() as any)
          .source_ref,
      ).toBe(`nas:${s16}:唯一合同.pdf`)
      expect(
        (checkAfter.prepare(`SELECT source_ref FROM pending_drafts WHERE summary = '草稿'`).get() as any)
          .source_ref,
      ).toBe(`nas:${s2}:振邦锦江-开票受票.xlsx`)
      expect(
        (checkAfter.prepare(`SELECT source_ref FROM pending_drafts WHERE summary = '对话报价'`).get() as any)
          .source_ref,
      ).toBe('chat:7')
      checkAfter.close()

      // 3) 第二次执行幂等：0 更新
      const rerunOut = JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--db', dbPath], {
          encoding: 'utf8',
        }),
      )
      expect(rerunOut.tables.invoices.updatedByHash + rerunOut.tables.invoices.updatedByPath).toBe(0)
      expect(rerunOut.tables.contracts.updatedByHash + rerunOut.tables.contracts.updatedByPath).toBe(0)
      expect(rerunOut.tables.pending_drafts.updatedByHash + rerunOut.tables.pending_drafts.updatedByPath).toBe(0)
    } finally {
      try {
        db.close()
      } catch {
        /* already closed */
      }
    }
  })
})
