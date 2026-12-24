import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toMarkdownBytes, formatFromExtension } from '@firecrawl/anydoc'
import { createZipBuffer, readZipEntries } from '../src/perf/zip-util.js'
import { openDatabase, initSchema, type Db } from '../src/ledger/db.js'
import {
  fillDocxTemplate,
  findLeftoverPlaceholders,
  scanDocxVariables,
} from '../src/ledger/docx-template.js'
import {
  amountToChineseUpper,
  createDocTemplate,
  deleteDocTemplate,
  draftContractFromPrompt,
  getDocTemplate,
  lintContractValues,
  listDocTemplates,
  renderContractDocx,
  resolveEntityCanonicalName,
  syncContractToDraft,
} from '../src/ledger/contract-drafter.js'
import { registerTemplatesRoutes } from '../src/server/routes/templates.js'
import type { AppContext, Router } from '../src/server/http.js'

// ==================== 临时目录清理（逐文件，无递归删除命令） ====================

const tempDirs: string[] = []
const openDbs: Db[] = []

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
    try {
      rmdirSync(dir)
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore */
  }
}

afterAll(() => {
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

// ==================== 真实最小 .docx 夹具 ====================

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`

const HEADER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:p><w:r><w:t>合同编号：{合同编号}</w:t></w:r></w:p>
</w:hdr>`

const FOOTER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:p><w:r><w:t>{页脚说明}</w:t></w:r></w:p>
</w:ftr>`

// {甲方全称} 被拆到 3 个 <w:t> run 中；含自闭合 <w:p/> 与嵌套段落边界
const DOCUMENT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>
<w:p/>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>{甲方</w:t></w:r><w:r><w:t>全</w:t></w:r><w:r><w:t>称}</w:t></w:r></w:p>
<w:p><w:r><w:t>项目名称：{项目名称}，签约日期：{签约日期}</w:t></w:r></w:p>
<w:p><w:r><w:t>{付款条款}</w:t></w:r></w:p>
<w:p><w:r><w:t>合同金额：{合同金额} 元（{金额大写}）</w:t></w:r></w:p>
<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:footerReference w:type="default" r:id="rId3"/></w:sectPr>
</w:body></w:document>`

function buildDocx(): Buffer {
  return createZipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(ROOT_RELS, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(DOC_RELS, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(STYLES_XML, 'utf8') },
    { name: 'word/header1.xml', data: Buffer.from(HEADER_XML, 'utf8') },
    { name: 'word/footer1.xml', data: Buffer.from(FOOTER_XML, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT_XML, 'utf8') },
  ])
}

const FILLED_VALUES: Record<string, string> = {
  甲方全称: 'A & B 建设 <测试> 有限公司',
  项目名称: '商业改造设计',
  签约日期: '2026-02-28',
  付款条款: '第一期：签约后支付 30%\n第二期：验收后支付 70%',
  合同金额: '450000',
  金额大写: '肆拾伍万元整',
  合同编号: 'TV-2026-001',
  页脚说明: '机密 · 仅限双方留存',
}

const ALL_VARIABLES = ['甲方全称', '项目名称', '签约日期', '付款条款', '合同金额', '金额大写', '合同编号', '页脚说明']

async function buildTemplateDb(): Promise<{ db: Db; dataDir: string }> {
  const dataDir = makeTempDir('tv-templates')
  const db = openDatabase(':memory:')
  openDbs.push(db)
  initSchema(db)
  db.prepare(
    `INSERT INTO entity_aliases (canonical_name, alias_name, entity_type, created_by, created_at)
     VALUES (?, ?, 'customer', 'tester', ?)`,
  ).run('海城市城市建设投资集团有限公司', '城投', Date.now())
  return { db, dataDir }
}

// ==================== 1-4. docx 模板引擎 ====================

describe('docx-template native engine', () => {
  it('scanDocxVariables 跨 document/header/footer 发现全部变量（含拆分 run）', async () => {
    const vars = await scanDocxVariables(buildDocx())
    expect(vars.length).toBe(8)
    expect(new Set(vars)).toEqual(new Set(ALL_VARIABLES))
  })

  it('findLeftoverPlaceholders 能识别被拆散到多个 <w:t> 的占位符', () => {
    const split = `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>{甲方</w:t></w:r><w:r><w:t>全</w:t></w:r><w:r><w:t>称}</w:t></w:r></w:p>`
    expect(findLeftoverPlaceholders([split])).toEqual(['甲方全称'])
    expect(findLeftoverPlaceholders(['<w:p><w:r><w:t>无变量</w:t></w:r></w:p>'])).toEqual([])
  })

  it('fillDocxTemplate 保留样式/格式、正确转义 XML、把换行转成 <w:br/> 且无残留占位符', async () => {
    const filled = await fillDocxTemplate(buildDocx(), FILLED_VALUES)
    expect(filled.leftoverPlaceholders).toEqual([])

    const entries = await readZipEntries(filled.buffer)
    const byName = new Map(entries.map((e) => [e.name, e.data]))
    expect([...byName.keys()].sort()).toEqual(
      [
        '[Content_Types].xml',
        '_rels/.rels',
        'word/_rels/document.xml.rels',
        'word/document.xml',
        'word/footer1.xml',
        'word/header1.xml',
        'word/styles.xml',
      ].sort(),
    )

    // 未修改部件逐字节保留
    expect(byName.get('word/styles.xml')!.equals(Buffer.from(STYLES_XML, 'utf8'))).toBe(true)

    const docXml = byName.get('word/document.xml')!.toString('utf8')
    const headerXml = byName.get('word/header1.xml')!.toString('utf8')
    const footerXml = byName.get('word/footer1.xml')!.toString('utf8')

    // 首个 run 的加粗格式保留，且文本已 XML 转义
    expect(docXml).toMatch(
      /<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">A &amp; B 建设 &lt;测试&gt; 有限公司<\/w:t>/,
    )
    // 其余两个 run 的旧文本被清空（{甲方全称} 跨 3 个 run 完整替换）
    expect(docXml).not.toContain('{甲方')
    expect(docXml).not.toContain('称}')
    // 多行付款条款渲染为 Word 换行
    expect(docXml).toContain('第一期：签约后支付 30%</w:t><w:br/><w:t xml:space="preserve">第二期：验收后支付 70%')
    expect(docXml).toContain('合同金额：450000 元（肆拾伍万元整）')
    expect(docXml).toContain('项目名称：商业改造设计，签约日期：2026-02-28')
    expect(headerXml).toContain('合同编号：TV-2026-001')
    expect(footerXml).toContain('机密 · 仅限双方留存')

    // 无未转义的裸 & / < / >
    const badAmp = /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/
    for (const xml of [docXml, headerXml, footerXml]) {
      expect(badAmp.test(xml)).toBe(false)
    }
    expect(findLeftoverPlaceholders([docXml, headerXml, footerXml])).toEqual([])

    // 用真实解析器 @firecrawl/anydoc 读取生成后的 .docx
    const md = await toMarkdownBytes(filled.buffer, formatFromExtension('docx') ?? null)
    expect(md).toContain('A & B 建设 <测试> 有限公司')
    expect(md).toContain('肆拾伍万元整')
    expect(md).toContain('第二期：验收后支付 70%')
  })

  it('同一段落内多个占位符与相邻未填占位符均能正确处理', async () => {
    const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>甲方：{甲方}，金额：{金额} 元；备注：{备注}</w:t></w:r></w:p>
</w:body></w:document>`
    const buf = createZipBuffer([
      { name: 'word/document.xml', data: Buffer.from(xml, 'utf8') },
      { name: 'word/styles.xml', data: Buffer.from(STYLES_XML, 'utf8') },
    ])
    const res = await fillDocxTemplate(buf, { 甲方: 'A&B', 金额: '100' })
    expect(res.leftoverPlaceholders).toEqual(['备注'])
    const out = (await readZipEntries(res.buffer)).find((e) => e.name === 'word/document.xml')!.data.toString('utf8')
    expect(out).toContain('甲方：A&amp;B，金额：100 元；备注：{备注}')
  })

  it('docx-template.ts 行数 <= 250', () => {
    const content = readFileSync('src/ledger/docx-template.ts', 'utf8')
    const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length
    expect(lines).toBeLessThanOrEqual(250)
  })
})

// ==================== 5. 中文大写金额 ====================

describe('amountToChineseUpper', () => {
  it('覆盖标准财务大写样例', () => {
    expect(amountToChineseUpper(0)).toBe('零元整')
    expect(amountToChineseUpper(450000)).toBe('肆拾伍万元整')
    expect(amountToChineseUpper(1234.56)).toBe('壹仟贰佰叁拾肆元伍角陆分')
    expect(amountToChineseUpper(100500)).toBe('壹拾万零伍佰元整')
    expect(amountToChineseUpper(1000000.05)).toBe('壹佰万元零伍分')
    expect(amountToChineseUpper(100000000)).toBe('壹亿元整')
    expect(amountToChineseUpper(0.5)).toBe('伍角')
    expect(amountToChineseUpper(0.05)).toBe('伍分')
    expect(() => amountToChineseUpper(-1)).toThrow()
  })
})

// ==================== 6. 合规核验 ====================

describe('lintContractValues', () => {
  it('通过合法金额与分期校验', () => {
    const res = lintContractValues(
      ['合同金额', '金额大写'],
      { 合同金额: '450000', 金额大写: '肆拾伍万元整' },
      { milestones: [135000, 315000] },
    )
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })

  it('拦截大小写不一致、残留占位符与分期合计不符', () => {
    const mismatch = lintContractValues(
      ['合同金额', '金额大写', '付款条款'],
      { 合同金额: '1234.56', 金额大写: '壹仟贰佰叁拾肆元伍角', 付款条款: '详见 {补充条款}' },
      { milestones: [500, 500] },
    )
    expect(mismatch.ok).toBe(false)
    expect(mismatch.errors.some((e) => e.includes('金额大小写不一致'))).toBe(true)
    expect(mismatch.errors.some((e) => e.includes('残留占位符'))).toBe(true)
    expect(mismatch.errors.some((e) => e.includes('分期金额合计'))).toBe(true)

    const missing = lintContractValues(['甲方全称', '合同编号'], { 甲方全称: '  ' })
    expect(missing.ok).toBe(false)
    expect(missing.errors.length).toBe(2)
  })
})

// ==================== 7. 模板 CRUD / 一句话写合同 / 同步草稿 ====================

describe('contract-drafter', () => {
  it('模板 CRUD 与安全落盘', async () => {
    const { db, dataDir } = await buildTemplateDb()
    const template = await createDocTemplate(db, dataDir, {
      name: '商业改造设计合同',
      buffer: buildDocx(),
      category: '业务合同',
      createdBy: 'alice',
    })
    expect(template.id).toBeGreaterThan(0)
    expect(template.variables.length).toBe(8)
    expect(template.fileName).toMatch(/^tpl-[\w-]+\.docx$/)
    expect(existsSync(join(dataDir, 'templates', template.fileName))).toBe(true)

    expect(listDocTemplates(db).map((t) => t.id)).toEqual([template.id])
    expect(getDocTemplate(db, template.id)?.name).toBe('商业改造设计合同')

    await expect(
      createDocTemplate(db, dataDir, { name: '坏模板', buffer: Buffer.from('not a zip'), createdBy: 'alice' }),
    ).rejects.toThrow(/docx/i)

    const deleted = deleteDocTemplate(db, dataDir, template.id)
    expect(deleted?.id).toBe(template.id)
    expect(existsSync(join(dataDir, 'templates', template.fileName))).toBe(false)
    expect(getDocTemplate(db, template.id)).toBeNull()
  })

  it('resolveEntityCanonicalName 展开别名', async () => {
    const { db } = await buildTemplateDb()
    expect(resolveEntityCanonicalName(db, '城投')).toBe('海城市城市建设投资集团有限公司')
    expect(resolveEntityCanonicalName(db, '未知公司')).toBe('未知公司')
  })

  it('draftContractFromPrompt 启发式提取并仅追问缺失变量', async () => {
    const { db, dataDir } = await buildTemplateDb()
    const template = await createDocTemplate(db, dataDir, {
      name: '商业改造设计合同',
      buffer: buildDocx(),
      createdBy: 'alice',
    })
    const res = await draftContractFromPrompt(db, dataDir, template.id, {
      prompt: '给城投写一份商业改造设计合同，总价 45 万，分 3 期付',
    })
    expect(res.filledValues['甲方全称']).toBe('海城市城市建设投资集团有限公司')
    expect(res.filledValues['合同金额']).toBe('450000')
    expect(res.filledValues['金额大写']).toBe('肆拾伍万元整')
    expect(res.filledValues['项目名称']).toBe('商业改造设计')
    expect(res.filledValues['签约日期']).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(res.missingVariables).toEqual(expect.arrayContaining(['付款条款', '合同编号', '页脚说明']))
    expect(res.followUpQuestions.length).toBe(res.missingVariables.length)
    expect(res.followUpQuestions.some((q) => q.includes('付款条款'))).toBe(true)
    expect(res.compliance.ok).toBe(false)

    const withValues = await draftContractFromPrompt(db, dataDir, template.id, {
      prompt: '给城投写一份商业改造设计合同，总价 45 万',
      values: { 付款条款: '分 3 期支付', 合同编号: 'TV-1', 页脚说明: '内部留存' },
    })
    expect(withValues.missingVariables).toEqual([])
    expect(withValues.followUpQuestions).toEqual([])
    expect(withValues.compliance.ok).toBe(true)
  })

  it('renderContractDocx 出库并拦截合规失败 / 残留占位符', async () => {
    const { db, dataDir } = await buildTemplateDb()
    const template = await createDocTemplate(db, dataDir, {
      name: '商业改造设计合同',
      buffer: buildDocx(),
      createdBy: 'alice',
    })
    const rendered = await renderContractDocx(db, dataDir, template.id, FILLED_VALUES, {
      milestones: [135000, 315000],
    })
    expect(rendered.lint.ok).toBe(true)
    expect(rendered.filename.endsWith('.docx')).toBe(true)
    expect(rendered.buffer.length).toBeGreaterThan(0)
    const vars = await scanDocxVariables(rendered.buffer)
    expect(vars).toEqual([])

    await expect(
      renderContractDocx(db, dataDir, template.id, {
        ...FILLED_VALUES,
        金额大写: '肆拾伍万元',
      }),
    ).rejects.toThrow(/合规校验未通过/)

    const partial = { ...FILLED_VALUES }
    delete (partial as Record<string, string>)['页脚说明']
    await expect(renderContractDocx(db, dataDir, template.id, partial)).rejects.toThrow(/合规校验未通过/)
  })

  it('syncContractToDraft 只写入 pending_drafts，不直写 contracts', async () => {
    const { db, dataDir } = await buildTemplateDb()
    const template = await createDocTemplate(db, dataDir, {
      name: '商业改造设计合同',
      buffer: buildDocx(),
      createdBy: 'alice',
    })
    const result = syncContractToDraft(db, {
      templateName: template.name,
      templateId: template.id,
      values: FILLED_VALUES,
      username: 'bob',
    })
    expect(result.skipped).toBe(false)
    expect(result.draft).not.toBeNull()
    expect(result.draft?.record_type).toBe('contract')
    expect(result.draft?.source_origin).toBe('chat')
    expect(result.draft?.status).toBe('pending')

    const drafts = db.prepare(`SELECT * FROM pending_drafts`).all() as Array<Record<string, any>>
    expect(drafts.length).toBe(1)
    expect(drafts[0].record_type).toBe('contract')
    const fields = JSON.parse(String(drafts[0].fields_json))
    expect(fields.customer_name).toBe('A & B 建设 <测试> 有限公司')
    expect(fields.total_amount).toBe(450000)

    const contracts = db.prepare(`SELECT COUNT(*) AS c FROM contracts`).get() as { c: number }
    expect(contracts.c).toBe(0)
  })

  it('registerTemplatesRoutes 注册全部 7 条路由', () => {
    const registered: string[] = []
    const router: Router = {
      add: (method, path) => {
        registered.push(`${method} ${path}`)
      },
    }
    registerTemplatesRoutes(router, {} as AppContext)
    expect(registered).toEqual([
      'GET /api/templates',
      'GET /api/templates/:id',
      'POST /api/templates',
      'DELETE /api/templates/:id',
      'POST /api/templates/:id/draft',
      'POST /api/templates/:id/render',
      'POST /api/templates/:id/sync-draft',
    ])
  })
})
