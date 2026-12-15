'use server'

import { after } from 'next/server'
import type { Prisma, DeliverablePhase } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { ensureTrdrProgramFolder } from '@/lib/trdr/cdn-folder'
import { requirePermission } from '@/lib/rbac-server'
import { bunnyUploadPrivate } from '@/lib/bunny-storage'
import { revalidatePath } from 'next/cache'
import { extractProgramFromText } from '@/lib/programs/extract'
import { persistExtractedProgram } from '@/lib/programs/persist'
import type { ExtractedProgram } from '@/lib/programs/types'
import { generateProgramCms, getProgramCms, saveProgramCms, type ProgramCms } from '@/lib/programs/cms'
import { suggestCategory } from '@/lib/programs/categorize'
import { expenseCatInput } from '@/lib/programs/expense-prep'
import { buildOcrCostViewForSession, type OcrCostView } from '@/lib/ingestion/ocr-cost'
import { logActivity } from '@/lib/activity/log'
import { propagateRequiredFormObligation, removeFormObligations } from '@/lib/pm/form-obligations'
import { normalizeTypeName } from '@/lib/programs/persist'
import { matchDocumentType } from '@/lib/documents/type-match'

/**
 * Server orchestration για τη διαχείριση Προγραμμάτων Χρηματοδότησης
 * (Task 10): list/create/update/delete Program + upload του πηγαίου PDF
 * στο ιδιωτικό BunnyCDN + AI εξαγωγή δομημένων δεδομένων (extractProgram).
 * Κάθε exported action ΞΕΚΙΝΑΕΙ με requirePermission('programs.manage')
 * (ΠΟΤΕ render-time gating — δες node_modules/next/dist/docs/01-app/02-guides/
 * server-actions.md#security).
 *
 * Task 11 (applications/expenses/AI category suggestion) προστίθεται στο
 * τέλος αυτού του ίδιου module.
 */

export type ProgramListItem = {
  id: string
  title: string
  referenceCode: string | null
  totalBudget: number | null
  fundingRate: number | null
  submissionEnd: string | null
  status: string
  extractStatus: string
  /** Κρυφό από το website με επιλογή χρήστη. */
  hiddenFromSite: boolean
  /** Φαίνεται τώρα στο website (ΕΝΕΡΓΟ + όχι κρυφό + υποβολή ανοιχτή ή χωρίς λήξη). */
  onSite: boolean
  publicOrder: number | null
}

export async function listPrograms(): Promise<ProgramListItem[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.program.findMany({ orderBy: { updatedAt: 'desc' } })
  return rows.map(r => ({
    id: r.id,
    title: r.title,
    referenceCode: r.referenceCode,
    totalBudget: r.totalBudget != null ? Number(r.totalBudget) : null,
    fundingRate: r.fundingRate != null ? Number(r.fundingRate) : null,
    submissionEnd: r.submissionEnd ? r.submissionEnd.toISOString() : null,
    status: r.status,
    extractStatus: r.extractStatus,
    hiddenFromSite: r.hiddenFromSite,
    onSite: (r.status === 'ACTIVE' || r.status === 'UPCOMING') && !r.hiddenFromSite && (!r.submissionEnd || r.submissionEnd >= new Date(new Date().toISOString().slice(0, 10))),
    publicOrder: r.publicOrder,
  }))
}

/** Εμφάνιση/απόκρυψη προγράμματος στο δημόσιο website (χωρίς αλλαγή κατάστασης — το ΕΝΕΡΓΟ μένει για τη διαχείριση). */
export async function setProgramOnSite(id: string, visible: boolean): Promise<{ ok: boolean; message?: string }> {
  const session = await requirePermission('programs.manage')
  const p = await prisma.program.findUnique({ where: { id }, select: { status: true, title: true, publicSlug: true } })
  if (!p) return { ok: false, message: 'Το πρόγραμμα δεν βρέθηκε.' }
  if (visible && p.status !== 'ACTIVE' && p.status !== 'UPCOMING') return { ok: false, message: 'Βάλτε πρώτα κατάσταση «Ενεργό» ή «Αναμενόμενο» από τη σελίδα του προγράμματος.' }
  // Απευθείας SQL: η ορατότητα δεν είναι αλλαγή περιεχομένου (δεν αγγίζει updatedAt/sitemap lastmod).
  await prisma.$executeRaw`UPDATE "Program" SET "hiddenFromSite" = ${!visible} WHERE "id" = ${id}`
  await logActivity('program.public_order', { userId: session.user.id, entityType: 'program', entityId: id, summary: `${visible ? 'Εμφάνιση' : 'Απόκρυψη'} στο website: ${p.title.slice(0, 80)}` })
  revalidatePath('/programs')
  revalidatePath('/', 'layout')
  return { ok: true }
}

export async function createProgram(input: {
  title: string
  sourceFileName?: string
  pdfBase64?: string
  mimeType?: string
  /** Ήδη ανεβασμένο PDF (POST /api/programs/source) — για μεγάλους οδηγούς. */
  uploadedKey?: string
  uploadedSize?: number
}): Promise<{ id: string }> {
  const session = await requirePermission('programs.manage')
  const id = crypto.randomUUID()

  let storageKey: string | null = null
  let mimeType: string | null = null
  let size: number | null = null

  if (input.pdfBase64) {
    const body = Buffer.from(input.pdfBase64, 'base64')
    mimeType = input.mimeType ?? 'application/pdf'
    storageKey = `programs/${id}/source.pdf`
    await bunnyUploadPrivate({ key: storageKey, body, contentType: mimeType })
    size = body.length
  } else if (input.uploadedKey) {
    if (!/^programs\/uploads\/[0-9a-f-]{36}\.pdf$/.test(input.uploadedKey)) throw new Error('Μη έγκυρο αρχείο.')
    storageKey = input.uploadedKey
    mimeType = 'application/pdf'
    size = input.uploadedSize ?? null
  }

  await prisma.program.create({
    data: {
      id,
      title: input.title.trim(),
      sourceFileName: input.sourceFileName ?? null,
      storageKey,
      mimeType,
      size,
      status: 'DRAFT',
      extractStatus: 'PENDING',
      createdById: session.user.id,
    },
  })
  await logActivity('program.create', { entityType: 'program', entityId: id, summary: input.title })
  revalidatePath('/programs')
  return { id }
}

function parseDateOrNull(v: string | null | undefined): Date | null | undefined {
  if (v === undefined) return undefined
  if (v === null) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

export async function updateProgramMeta(
  id: string,
  input: {
    title?: string
    summary?: string | null
    referenceCode?: string | null
    totalBudget?: number | null
    fundingRate?: number | null
    durationMonths?: number | null
    submissionStart?: string | null
    submissionEnd?: string | null
    publicationDate?: string | null
    minEmployeesFte?: number | null
    minOperationalYears?: number | null
    eligibilityNote?: string | null
    status?: 'DRAFT' | 'UPCOMING' | 'ACTIVE' | 'CLOSED'
    notes?: string | null
  },
): Promise<void> {
  await requirePermission('programs.manage')
  const before = await prisma.program.findUnique({ where: { id }, select: { status: true } })
  await prisma.program.update({
    where: { id },
    data: {
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.referenceCode !== undefined ? { referenceCode: input.referenceCode } : {}),
      ...(input.totalBudget !== undefined ? { totalBudget: input.totalBudget } : {}),
      ...(input.fundingRate !== undefined ? { fundingRate: input.fundingRate } : {}),
      ...(input.durationMonths !== undefined ? { durationMonths: input.durationMonths } : {}),
      ...(input.submissionStart !== undefined ? { submissionStart: parseDateOrNull(input.submissionStart) } : {}),
      ...(input.submissionEnd !== undefined ? { submissionEnd: parseDateOrNull(input.submissionEnd) } : {}),
      ...(input.publicationDate !== undefined ? { publicationDate: parseDateOrNull(input.publicationDate) } : {}),
      ...(input.minEmployeesFte !== undefined ? { minEmployeesFte: input.minEmployeesFte } : {}),
      ...(input.minOperationalYears !== undefined ? { minOperationalYears: input.minOperationalYears } : {}),
      ...(input.eligibilityNote !== undefined ? { eligibilityNote: input.eligibilityNote } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
  })
  revalidatePath(`/programs/${id}`)
  revalidatePath('/', 'layout') // δημόσιο site: προγράμματα/κόμβοι/προθεσμίες
  // Δυνητικά προγράμματα: έλεγχος όλων των πελατών για αυτό το πρόγραμμα (στο παρασκήνιο, μετά την απάντηση).
  const live = (st: string | null | undefined) => st === 'ACTIVE' || st === 'UPCOMING'
  if (live(input.status) || (input.status === undefined && live(before?.status))) {
    const announce = input.status === 'ACTIVE' && before?.status !== 'ACTIVE'
    after(async () => {
      const { matchProgramForAllCustomers } = await import('@/lib/pm/potential-matching')
      await matchProgramForAllCustomers(id, announce).catch(err => console.error('[potential-matching]', err))
    })
  }
}

/** CMS tab — παραγωγή public περιεχομένου (SEO/GEO/AEO) μέσω DeepSeek. */
export async function generateProgramCmsAction(programId: string): Promise<{ ok: boolean; cms?: ProgramCms; error?: string }> {
  const session = await requirePermission('programs.manage')
  try {
    const cms = await generateProgramCms(programId, { userId: session.user.id })
    await logActivity('program.extract', { entityType: 'program', entityId: programId, userId: session.user.id, meta: { cms: true } })
    revalidatePath(`/programs/${programId}`)
    return { ok: true, cms }
  } catch (err) {
    console.error(`generateProgramCmsAction: ${programId}`, err)
    return { ok: false, error: 'Η δημιουργία περιεχομένου απέτυχε. Ελέγξτε τη σύνδεση DeepSeek στις Ρυθμίσεις.' }
  }
}

export async function getProgramCmsAction(programId: string): Promise<{ cms: ProgramCms | null; generatedAt: string | null; model: string | null }> {
  await requirePermission('programs.manage')
  return getProgramCms(programId)
}

export async function saveProgramCmsAction(programId: string, cms: ProgramCms): Promise<{ ok: boolean }> {
  await requirePermission('programs.manage')
  await saveProgramCms(programId, cms)
  revalidatePath(`/programs/${programId}`)
  revalidatePath('/', 'layout') // δημόσιο site: προγράμματα/κόμβοι/προθεσμίες
  return { ok: true }
}

export async function deleteProgram(id: string): Promise<void> {
  await requirePermission('programs.manage')
  await prisma.program.delete({ where: { id } })
  await logActivity('program.delete', { entityType: 'program', entityId: id })
  revalidatePath('/programs')
  revalidatePath('/', 'layout') // δημόσιο site: προγράμματα/κόμβοι/προθεσμίες
}

/**
 * Αποδελτίωση οδηγού. `mode: 'merge'` = ΕΠΟΜΕΝΟΣ οδηγός (παράρτημα, τροποποίηση, λίστα ΚΑΔ…): τα στοιχεία του
 * ΣΥΝΔΥΑΖΟΝΤΑΙ με την προηγούμενη αποδελτίωση (ένωση λιστών, νεότερες τιμές όπου υπάρχουν)· 'replace' = από την αρχή.
 */
export async function extractProgram(programId: string, text: string, opts: { mode?: 'replace' | 'merge' } = {}): Promise<{ ok: boolean; cost: OcrCostView | null; error?: string }> {
  const session = await requirePermission('programs.manage')
  const before = await prisma.program.update({ where: { id: programId }, data: { extractStatus: 'RUNNING' }, select: { extractedData: true } })

  try {
    const r = await extractProgramFromText(text, { refId: programId, userId: session.user.id })
    const { mergeExtractedPrograms } = await import('@/lib/programs/merge-extracted')
    let data = opts.mode === 'merge' ? mergeExtractedPrograms(before.extractedData as unknown as ExtractedProgram | null, r.data) : r.data
    // Παράρτημα «Επιλέξιμοι ΚΑΔ» από ΟΛΟ το PDF του οδηγού (το κείμενο της αποδελτίωσης κόβεται στους ~360k χαρακτήρες
    // και οι λίστες χιλιάδων ΚΑΔ στο τέλος του οδηγού χάνονταν — π.χ. 33 αντί για 1.848).
    const { applyKadAnnex } = await import('@/lib/programs/kad-extract')
    data = await applyKadAnnex(programId, data)
    await persistExtractedProgram(programId, data)
    await prisma.program.update({
      where: { id: programId },
      data: { model: r.model, extractedData: data as Prisma.InputJsonValue },
    })
    // Νέα στοιχεία (ΚΑΔ/περιφέρειες/νομικές μορφές) → δυνητικοί πελάτες αμέσως (και για πρόχειρα προγράμματα).
    after(async () => {
      const { matchProgramForAllCustomers } = await import('@/lib/pm/potential-matching')
      await matchProgramForAllCustomers(programId).catch(err => console.error('[potential-matching]', err))
    })
    const cost = await buildOcrCostViewForSession(session.user.role, r.model, r.tokensUsed)
    await logActivity('program.extract', { entityType: 'program', entityId: programId, userId: session.user.id, meta: { model: r.model } })

    // Αυτόματη παραγωγή public CMS περιεχομένου (SEO/GEO/AEO) από την αποδελτίωση.
    // Best-effort — αποτυχία CMS ΔΕΝ ρίχνει την αποδελτίωση.
    try {
      await generateProgramCms(programId, { userId: session.user.id })
    } catch (cmsErr) {
      console.error(`extractProgram: CMS generation failed for ${programId}`, cmsErr)
    }

    revalidatePath(`/programs/${programId}`)
    return { ok: true, cost }
  } catch (err) {
    console.error(`extractProgram: αποτυχία εξαγωγής για program ${programId}`, err)
    const message = 'Η αποδελτίωση απέτυχε. Δοκίμασε ξανά ή έλεγξε το PDF.'
    await prisma.program.update({
      where: { id: programId },
      data: { extractStatus: 'FAILED', errorMessage: message },
    })
    revalidatePath(`/programs/${programId}`)
    return { ok: false, cost: null, error: message }
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * Task 11 — applications + expenses + AI category suggest/confirm.
 * ═══════════════════════════════════════════════════════════════════════ */

export async function createApplication(input: { trdrId: string; programId: string }): Promise<{ id: string }> {
  const session = await requirePermission('programs.manage')
  const app = await prisma.programApplication.upsert({
    where: { trdrId_programId: { trdrId: input.trdrId, programId: input.programId } },
    create: { trdrId: input.trdrId, programId: input.programId, createdById: session.user.id },
    update: {},
  })

  // Αυτόματος φάκελος προγράμματος στο CDN μέσα στον φάκελο του πελάτη (idempotent).
  await ensureTrdrProgramFolder(input.trdrId, input.programId)

  // C2e: materialize per-stage task templates onto the new/linked application.
  // Generation failure must NOT roll back enrollment — the manager can re-run
  // via «Ανανέωση βημάτων».
  try {
    const { generateObligations } = await import('@/lib/pm/actions')
    await generateObligations(app.id)
  } catch (err) {
    console.error('[createApplication] task generation failed', err)
  }

  // C2g (Task 4): materialize APPLICATION-level deliverable groups right
  // away (e.g. ASSESSMENT-phase tasks) — EXPENSE-level groups materialize
  // per-expense once createExpense/replaceExpense runs below. Non-fatal,
  // same idiom as generateObligations above — enrollment must never roll
  // back because deliverable generation failed.
  try {
    const { generateExpenseDeliverables } = await import('@/lib/pm/actions')
    await generateExpenseDeliverables(app.id)
  } catch (err) {
    console.error('[createApplication] deliverable generation failed', err)
  }

  await logActivity('application.create', { entityType: 'application', entityId: app.id, userId: session.user.id })
  return { id: app.id }
}

export type ProgramExpenseItem = {
  id: string
  description: string
  amount: number
  vatAmount: number | null
  date: string | null
  vendor: string | null
  docNumber: string | null
  suggestedCategoryId: string | null
  suggestionReason: string | null
  suggestionConfidence: number | null
  categoryId: string | null
  confirmed: boolean
  status: 'ACTIVE' | 'REPLACED'
  replacesExpenseId: string | null
}

export async function listApplicationExpenses(applicationId: string): Promise<ProgramExpenseItem[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.programExpense.findMany({
    where: { applicationId },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map(r => ({
    id: r.id,
    description: r.description,
    amount: Number(r.amount),
    vatAmount: r.vatAmount != null ? Number(r.vatAmount) : null,
    date: r.date ? r.date.toISOString() : null,
    vendor: r.vendor,
    docNumber: r.docNumber,
    suggestedCategoryId: r.suggestedCategoryId,
    suggestionReason: r.suggestionReason,
    suggestionConfidence: r.suggestionConfidence,
    categoryId: r.categoryId,
    confirmed: r.confirmed,
    status: r.status,
    replacesExpenseId: r.replacesExpenseId,
  }))
}

/** Γραμμή δαπάνης όπως στην προσφορά (lineTotal = καθαρό μερικό σύνολο, χωρίς ΦΠΑ). */
export type ExpenseLineInput = {
  product: string
  description?: string | null
  quantity?: number | null
  unit?: string | null
  unitPrice?: number | null
  vatPct?: number | null
  lineTotal: number
}

function cleanLines(lines: ExpenseLineInput[] | undefined) {
  return (lines ?? [])
    .map(l => ({ ...l, product: (l.product ?? '').trim(), lineTotal: Math.round((Number(l.lineTotal) || 0) * 100) / 100 }))
    .filter(l => l.product && l.lineTotal > 0)
}

export async function createExpense(
  applicationId: string,
  input: {
    /** Γραμμές όπως στην προσφορά — αν δοθούν, το ποσό = άθροισμα μερικών συνόλων. */
    lines?: ExpenseLineInput[]
    description: string
    amount: number
    vatAmount?: number | null
    date?: string | null
    vendor?: string | null
    vendorAfm?: string | null
    docNumber?: string | null
    categoryId?: string | null
    supplierTrdrId?: string | null
  },
): Promise<{ id: string }> {
  await requirePermission('programs.manage')
  // Αν δόθηκε προμηθευτής, γράψε και vendor/vendorAfm από τον συναλλασσόμενο.
  let vendor = input.vendor ?? null, vendorAfm = input.vendorAfm ?? null
  if (input.supplierTrdrId) {
    const s = await prisma.trdr.findUnique({ where: { id: input.supplierTrdrId }, select: { NAME: true, AFM: true } })
    if (s) { vendor = s.NAME; vendorAfm = s.AFM }
  }
  const lines = cleanLines(input.lines)
  const amount = lines.length ? Math.round(lines.reduce((a, l) => a + l.lineTotal, 0) * 100) / 100 : input.amount
  const row = await prisma.programExpense.create({
    data: {
      applicationId,
      description: input.description.trim() || lines.map(l => l.product).join(', ').slice(0, 480),
      amount,
      lines: lines.length
        ? { create: lines.map((l, i) => ({ order: i, product: l.product, description: l.description?.trim() || null, quantity: l.quantity ?? null, unit: l.unit?.trim() || null, unitPrice: l.unitPrice ?? null, vatPct: l.vatPct ?? null, lineTotal: l.lineTotal })) }
        : undefined,
      vatAmount: input.vatAmount ?? null,
      date: parseDateOrNull(input.date) ?? null,
      vendor,
      vendorAfm,
      docNumber: input.docNumber ?? null,
      categoryId: input.categoryId ?? null,
      confirmed: input.categoryId ? true : false,
      supplierTrdrId: input.supplierTrdrId ?? null,
    },
  })

  // Χωρίς ενυπόγραφη προσφορά → δημιούργησε εκκρεμότητα «Λείπει προσφορά».
  try {
    const { ensureExpenseQuoteObligation } = await import('@/lib/programs/expense-proposal')
    await ensureExpenseQuoteObligation(row.id)
  } catch (err) {
    console.error('[createExpense] quote-obligation sync failed', err)
  }

  // C2g (Task 4): materialize per-expense deliverable groups onto the new
  // expense. Non-fatal — mirrors the generateObligations idiom in
  // createApplication: the expense must exist even if deliverable
  // generation fails; the manager can retry via the UI.
  try {
    const { generateExpenseDeliverables } = await import('@/lib/pm/actions')
    await generateExpenseDeliverables(applicationId)
  } catch (err) {
    console.error('[createExpense] deliverable generation failed', err)
  }

  return { id: row.id }
}

/**
 * Φορτώνει τη δαπάνη → application → program (με τις eligible expense
 * categories του), τη μετατρέπει σε CatInput (expenseCatInput — Decimal→
 * Number ΕΔΩ, πριν φύγει προς το prompt) και ζητά AI πρόταση κατηγορίας.
 * Δεν θέτει confirmed=true — αυτό γίνεται ρητά από τον χρήστη μέσω
 * confirmExpenseCategory.
 */
export async function suggestExpenseCategory(expenseId: string) {
  const session = await requirePermission('programs.manage')
  const expense = await prisma.programExpense.findUniqueOrThrow({
    where: { id: expenseId },
    include: { application: { include: { program: { include: { expenseCats: true } } } } },
  })

  const catInput = expenseCatInput(
    {
      expenseCats: expense.application.program.expenseCats.map(c => ({
        id: c.id,
        name: c.name,
        minPercentage: c.minPercentage != null ? Number(c.minPercentage) : null,
        maxPercentage: c.maxPercentage != null ? Number(c.maxPercentage) : null,
        mandatory: c.mandatory,
        notes: c.notes,
      })),
    },
    {
      description: expense.description,
      amount: Number(expense.amount),
      vendor: expense.vendor,
    },
  )

  const s = await suggestCategory(catInput, { refId: expenseId, userId: session.user.id })

  await prisma.programExpense.update({
    where: { id: expenseId },
    data: {
      suggestedCategoryId: s.categoryId,
      suggestionReason: s.reason,
      suggestionConfidence: s.confidence,
      suggestionSource: 'AI',
    },
  })

  return s
}

export async function confirmExpenseCategory(expenseId: string, categoryId: string): Promise<{ ok: boolean }> {
  await requirePermission('programs.manage')
  await prisma.programExpense.update({
    where: { id: expenseId },
    data: { categoryId, confirmed: true },
  })
  return { ok: true }
}

/** Τρέχει suggestExpenseCategory σε σειρά για κάθε ΜΗ-επιβεβαιωμένη δαπάνη
 * της αίτησης (τα ήδη confirmed δεν ξαναπροτείνονται — ο χρήστης έχει ήδη
 * κλειδώσει την κατηγορία τους). Κάθε δαπάνη είναι απομονωμένη — μία
 * αποτυχία (π.χ. DeepSeek error) δεν σταματά το batch, μετριέται ως failed
 * και το loop συνεχίζει στην επόμενη δαπάνη. */
export async function suggestAllExpenses(applicationId: string): Promise<{ suggested: number; failed: number }> {
  await requirePermission('programs.manage')
  const pending = await prisma.programExpense.findMany({
    where: { applicationId, confirmed: false },
    select: { id: true },
  })
  let suggested = 0
  let failed = 0
  for (const e of pending) {
    try {
      await suggestExpenseCategory(e.id)
      suggested += 1
    } catch (err) {
      console.error(`suggestAllExpenses: αποτυχία πρότασης για expense ${e.id}`, err)
      failed += 1
    }
  }
  return { suggested, failed }
}

/* ═══════════════════════════════════════════════════════════════════════
 * Task 15 — read helpers για το UI (Σύνδεση εταιρείας / λίστα εφαρμογών /
 * confirm <select> επιλογές κατηγορίας). Μικρά, gated read actions —
 * καμία απαιτεί side-effect πέρα από query.
 * ═══════════════════════════════════════════════════════════════════════ */

export type ProgramApplicationItem = {
  id: string
  trdrId: string
  trdrName: string
  status: string
  expenseCount: number
  confirmedCount: number
}

/** Οι αιτήσεις (συνδεδεμένες εταιρείες) ενός προγράμματος, με μετρητές
 * δαπανών/επιβεβαιωμένων ώστε το ApplicationsPanel να δείχνει πρόοδο χωρίς
 * να χρειάζεται ξεχωριστό round-trip ανά γραμμή. */
export async function listApplications(programId: string): Promise<ProgramApplicationItem[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.programApplication.findMany({
    where: { programId },
    include: { trdr: { select: { NAME: true } }, expenses: { select: { confirmed: true } } },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map(r => ({
    id: r.id,
    trdrId: r.trdrId,
    trdrName: r.trdr.NAME,
    status: r.status,
    expenseCount: r.expenses.length,
    confirmedCount: r.expenses.filter(e => e.confirmed).length,
  }))
}

export type ExpenseCategoryOption = { id: string; name: string }

/** id+name λίστα των κατηγοριών δαπανών ενός προγράμματος — για το confirm
 * `<select>` στο ExpenseList (χωρίς τα ποσοστώσεις/όρια που ήδη κρύβονται
 * πίσω από το AI suggestion). */
export async function getProgramExpenseCategories(programId: string): Promise<ExpenseCategoryOption[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.programExpenseCategory.findMany({
    where: { programId },
    orderBy: { order: 'asc' },
    select: { id: true, name: true },
  })
  return rows
}

export type TrdrOption = { id: string; name: string; afm: string | null }

/** Ελαφριά αναζήτηση συναλλασσόμενων (μέχρι 20, μόνο ενεργές καρτέλες) για
 * το «Σύνδεση εταιρείας» dialog — δεν υπάρχει ήδη κάποιο γενικό Trdr search
 * action στο /partners (μόνο πλήρης λίστα σε server component), οπότε
 * προστίθεται εδώ, gated ίδια με τα υπόλοιπα programs actions. */
export async function listTrdrOptions(query?: string): Promise<TrdrOption[]> {
  await requirePermission('programs.manage')
  const q = (query ?? '').trim()
  const rows = await prisma.trdr.findMany({
    where: {
      ISACTIVE: 1,
      ...(q ? { OR: [{ NAME: { contains: q, mode: 'insensitive' } }, { AFM: { contains: q, mode: 'insensitive' } }] } : {}),
    },
    orderBy: { NAME: 'asc' },
    take: 20,
    select: { id: true, NAME: true, AFM: true },
  })
  return rows.map(r => ({ id: r.id, name: r.NAME, afm: r.AFM }))
}

/* ═══════════════════════════════════════════════════════════════════════
 * ProgramRequiredForm — «Έντυπα που χρειάζονται» tab: required supporting
 * documents/forms (extracted from the PDF or added manually), each
 * optionally LINKED by the user to a «Οδηγός Εντύπου» (TaxFormTemplate).
 * Extraction never sets templateId (see persist.ts) — linking is a
 * deliberate user action via updateRequiredForm.
 * ═══════════════════════════════════════════════════════════════════════ */

export type ProgramRequiredFormItem = {
  id: string
  name: string
  mandatory: boolean
  notes: string | null
  phase: string | null
  reusable: boolean
  templateId: string | null
  templateName: string | null
  documentTypeId: string | null
  documentTypeName: string | null
  /** Σειρά: τύπος σειράς του δικαιολογητικού (null = ένα έγγραφο) + απαίτηση του προγράμματος. */
  seriesKind: string | null
  seriesCount: number | null
  seriesFrom: string | null
  seriesTo: string | null
}

export async function listProgramRequiredForms(programId: string): Promise<ProgramRequiredFormItem[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.programRequiredForm.findMany({
    where: { programId },
    orderBy: { order: 'asc' },
    include: { template: { select: { name: true, code: true } }, documentType: { select: { name: true, seriesKind: true } } },
  })
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    mandatory: r.mandatory,
    notes: r.notes,
    phase: r.phase,
    reusable: r.reusable,
    templateId: r.templateId,
    templateName: r.template ? `${r.template.name} (${r.template.code})` : null,
    documentTypeId: r.documentTypeId,
    documentTypeName: r.documentType?.name ?? null,
    seriesKind: r.documentType?.seriesKind ?? null,
    seriesCount: r.seriesCount,
    seriesFrom: r.seriesFrom,
    seriesTo: r.seriesTo,
  }))
}

export type ProgramBasics = {
  title: string
  referenceCode: string | null
  totalBudget: number | null
  fundingRate: number | null
  submissionEnd: string | null
  durationMonths: number | null
  extractStatus: string
}

/** Βασικά στοιχεία προγράμματος — για το βήμα «Τα βασικά» του Οδηγού. */
export async function getProgramBasics(programId: string): Promise<ProgramBasics | null> {
  await requirePermission('programs.manage')
  const p = await prisma.program.findUnique({
    where: { id: programId },
    select: { title: true, referenceCode: true, totalBudget: true, fundingRate: true, submissionEnd: true, durationMonths: true, extractStatus: true },
  })
  if (!p) return null
  return {
    title: p.title,
    referenceCode: p.referenceCode,
    totalBudget: p.totalBudget == null ? null : Number(p.totalBudget),
    fundingRate: p.fundingRate == null ? null : Number(p.fundingRate),
    submissionEnd: p.submissionEnd ? p.submissionEnd.toISOString() : null,
    durationMonths: p.durationMonths,
    extractStatus: p.extractStatus,
  }
}

// ── Προτάσεις δικαιολογητικών από την αποδελτίωση (scan προγράμματος) ─────────

export type FormProposal = {
  name: string
  mandatory: boolean
  notes: string | null
  suggestedDocumentTypeId: string | null
  suggestedDocumentTypeName: string | null
  /** true = fuzzy πρόταση (διαφορετική διατύπωση) — χρειάζεται επιβεβαίωση. */
  suggestionFuzzy: boolean
}

/** Τα δικαιολογητικά που πρότεινε η αποδελτίωση (extractedData.requiredForms) και
 * ΔΕΝ έχουν προστεθεί ακόμη (dedup ανά normalized όνομα) — για να τα ΕΠΙΛΕΞΕΙ ο
 * διαχειριστής. Προτείνει και αντιστοίχιση σε υπάρχοντα τύπο δικαιολογητικού. */
export async function listFormProposals(programId: string): Promise<FormProposal[]> {
  await requirePermission('programs.manage')
  const program = await prisma.program.findUnique({ where: { id: programId }, select: { extractedData: true } })
  const raw = (program?.extractedData as { requiredForms?: unknown } | null)?.requiredForms
  if (!Array.isArray(raw)) return []

  const existing = await prisma.programRequiredForm.findMany({ where: { programId }, select: { name: true } })
  const existingNorm = new Set(existing.map(e => normalizeTypeName(e.name)))
  const docTypes = await prisma.documentType.findMany({ where: { active: true }, select: { id: true, name: true } })

  const seen = new Set<string>()
  const out: FormProposal[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim() : ''
    if (!name) continue
    const norm = normalizeTypeName(name)
    if (existingNorm.has(norm) || seen.has(norm)) continue // ήδη προστέθηκε ή διπλότυπο
    seen.add(norm)
    // Exact → fuzzy («πρόταση») αντιστοίχιση τύπου.
    const match = matchDocumentType(name, docTypes)
    out.push({
      name,
      mandatory: (item as { mandatory?: unknown }).mandatory !== false,
      notes: typeof (item as { notes?: unknown }).notes === 'string' ? (item as { notes: string }).notes : null,
      suggestedDocumentTypeId: match?.id ?? null,
      suggestedDocumentTypeName: match?.name ?? null,
      suggestionFuzzy: match?.fuzzy ?? false,
    })
  }
  return out
}

/** Προσθέτει τα ΕΠΙΛΕΓΜΕΝΑ προτεινόμενα δικαιολογητικά ως ProgramRequiredForm
 * (+ διάδοση εκκρεμοτήτων). Idempotent στο normalized όνομα. */
export async function addFormProposals(
  programId: string,
  items: { name: string; mandatory: boolean; notes?: string | null; documentTypeId?: string | null }[],
): Promise<{ added: number }> {
  await requirePermission('programs.manage')
  if (items.length === 0) return { added: 0 }
  const existing = await prisma.programRequiredForm.findMany({ where: { programId }, select: { name: true } })
  const existingNorm = new Set(existing.map(e => normalizeTypeName(e.name)))
  let count = await prisma.programRequiredForm.count({ where: { programId } })
  let added = 0
  for (const it of items) {
    const name = it.name.trim()
    if (!name || existingNorm.has(normalizeTypeName(name))) continue
    const row = await prisma.programRequiredForm.create({
      data: { programId, name, mandatory: it.mandatory, notes: it.notes ?? null, documentTypeId: it.documentTypeId ?? null, order: count++ },
    })
    existingNorm.add(normalizeTypeName(name))
    await propagateRequiredFormObligation(row.id)
    added++
  }
  revalidatePath(`/programs/${programId}`)
  return { added }
}

export async function addRequiredForm(
  programId: string,
  input: { name: string; mandatory?: boolean; notes?: string | null; phase?: string | null; reusable?: boolean; documentTypeId?: string | null },
): Promise<{ id: string }> {
  await requirePermission('programs.manage')
  const count = await prisma.programRequiredForm.count({ where: { programId } })
  const row = await prisma.programRequiredForm.create({
    data: {
      programId,
      name: input.name.trim(),
      mandatory: input.mandatory ?? true,
      notes: input.notes ?? null,
      phase: (input.phase as DeliverablePhase | null | undefined) ?? null,
      reusable: input.reusable ?? false,
      documentTypeId: input.documentTypeId ?? null,
      order: count,
    },
  })
  // Δημιούργησε εκκρεμότητα σε ΟΛΕΣ τις εταιρίες που έχουν ενταχθεί στο πρόγραμμα.
  await propagateRequiredFormObligation(row.id)
  revalidatePath(`/programs/${programId}`)
  return { id: row.id }
}

export type ReusableFormItem = { sourceId: string; name: string; templateId: string | null; templateName: string | null; programTitle: string }

/** Κατάλογος επαναχρησιμοποιήσιμων εντύπων από ΑΛΛΑ προγράμματα (dedupe ανά
 * template/όνομα) — για να τα επιλέξει ο διαχειριστής και σε άλλο πρόγραμμα. */
export async function listReusableFormCatalog(excludeProgramId: string): Promise<ReusableFormItem[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.programRequiredForm.findMany({
    where: { reusable: true, programId: { not: excludeProgramId } },
    include: { program: { select: { title: true } }, template: { select: { name: true, code: true } } },
    orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
  })
  const seen = new Set<string>()
  const out: ReusableFormItem[] = []
  for (const r of rows) {
    const key = r.templateId ?? `name:${r.name.trim().toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ sourceId: r.id, name: r.name, templateId: r.templateId, templateName: r.template ? `${r.template.name} (${r.template.code})` : null, programTitle: r.program.title })
  }
  return out
}

/** Προσθέτει ένα επαναχρησιμοποιήσιμο έντυπο του καταλόγου σε ΑΥΤΟ το πρόγραμμα
 * (αντιγράφει όνομα/template/φάση, reusable+mandatory) + διάδοση εκκρεμοτήτων. */
export async function addReusableFormToProgram(programId: string, sourceFormId: string): Promise<{ id: string }> {
  await requirePermission('programs.manage')
  const src = await prisma.programRequiredForm.findUniqueOrThrow({
    where: { id: sourceFormId },
    select: { name: true, templateId: true, notes: true, phase: true },
  })
  // Μην προσθέτεις διπλότυπο (ίδιο template ή όνομα) στο ίδιο πρόγραμμα.
  const dup = await prisma.programRequiredForm.findFirst({
    where: { programId, OR: [...(src.templateId ? [{ templateId: src.templateId }] : []), { name: src.name }] },
    select: { id: true },
  })
  if (dup) return { id: dup.id }
  const count = await prisma.programRequiredForm.count({ where: { programId } })
  const row = await prisma.programRequiredForm.create({
    data: { programId, name: src.name, templateId: src.templateId, notes: src.notes, phase: src.phase, reusable: true, mandatory: true, order: count },
  })
  await propagateRequiredFormObligation(row.id)
  revalidatePath(`/programs/${programId}`)
  return { id: row.id }
}

export async function updateRequiredForm(
  id: string,
  input: { name?: string; mandatory?: boolean; notes?: string | null; templateId?: string | null; phase?: string | null; reusable?: boolean; documentTypeId?: string | null; seriesCount?: number | null; seriesFrom?: string | null; seriesTo?: string | null },
): Promise<void> {
  await requirePermission('programs.manage')
  const row = await prisma.programRequiredForm.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.mandatory !== undefined ? { mandatory: input.mandatory } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
      ...(input.phase !== undefined ? { phase: (input.phase as DeliverablePhase | null) } : {}),
      ...(input.reusable !== undefined ? { reusable: input.reusable } : {}),
      ...(input.documentTypeId !== undefined ? { documentTypeId: input.documentTypeId } : {}),
      ...(input.seriesCount !== undefined ? { seriesCount: input.seriesCount == null ? null : Math.max(1, Math.min(240, Math.round(input.seriesCount))) } : {}),
      ...(input.seriesFrom !== undefined ? { seriesFrom: input.seriesFrom?.trim() || null } : {}),
      ...(input.seriesTo !== undefined ? { seriesTo: input.seriesTo?.trim() || null } : {}),
    },
  })
  // Συγχρόνισε τις εκκρεμότητες (mandatory toggle → δημιουργία/αφαίρεση· rename → ενημέρωση).
  await propagateRequiredFormObligation(row.id)
  // Σειρά: νέα απαίτηση/τύπος → επανυπολογισμός κάλυψης σε όλα τα έργα του εντύπου.
  if (input.documentTypeId !== undefined || input.seriesCount !== undefined || input.seriesFrom !== undefined || input.seriesTo !== undefined) {
    const { syncSeriesForForm } = await import('@/lib/pm/form-obligations')
    await syncSeriesForForm(row.id)
  }
  revalidatePath(`/programs/${row.programId}`)
}

export async function removeRequiredForm(id: string): Promise<void> {
  await requirePermission('programs.manage')
  await removeFormObligations(id) // καθάρισε ανοιχτές εκκρεμότητες πριν τη διαγραφή
  const row = await prisma.programRequiredForm.delete({ where: { id } })
  revalidatePath(`/programs/${row.programId}`)
}

/** Ορισμός/αφαίρεση δημόσιας εικόνας προγράμματος (για το front-end). */
export async function setProgramImage(programId: string, imageUrl: string | null): Promise<{ ok: boolean }> {
  await requirePermission('programs.manage')
  await prisma.program.update({ where: { id: programId }, data: { imageUrl: imageUrl?.trim() || null } })
  revalidatePath(`/programs/${programId}`)
  return { ok: true }
}

export type TaxTemplateOption = { id: string; code: string; name: string; year: number | null }

/** id+code+name+year λίστα των «Οδηγών Εντύπων» — για το <select> σύνδεσης
 * στο ProgramRequiredForm (βλ. updateRequiredForm). */
export async function listTaxTemplateOptions(): Promise<TaxTemplateOption[]> {
  await requirePermission('programs.manage')
  const rows = await prisma.taxFormTemplate.findMany({
    orderBy: [{ name: 'asc' }],
    select: { id: true, code: true, name: true, year: true },
  })
  return rows
}

/** Αντικατάσταση γραμμών δαπάνης (όπως η προσφορά) — το ποσό γίνεται το άθροισμά τους. */
export async function setExpenseLines(expenseId: string, input: ExpenseLineInput[]): Promise<{ ok: boolean; amount: number; message?: string }> {
  await requirePermission('programs.manage')
  const lines = cleanLines(input)
  if (!lines.length) return { ok: false, amount: 0, message: 'Πρόσθεσε τουλάχιστον μία γραμμή με προϊόν και ποσό.' }
  const amount = Math.round(lines.reduce((a, l) => a + l.lineTotal, 0) * 100) / 100
  await prisma.$transaction([
    prisma.programExpenseLine.deleteMany({ where: { expenseId } }),
    prisma.programExpenseLine.createMany({
      data: lines.map((l, i) => ({ expenseId, order: i, product: l.product, description: l.description?.trim() || null, quantity: l.quantity ?? null, unit: l.unit?.trim() || null, unitPrice: l.unitPrice ?? null, vatPct: l.vatPct ?? null, lineTotal: l.lineTotal })),
    }),
    prisma.programExpense.update({ where: { id: expenseId }, data: { amount } }),
  ])
  revalidatePath('/programs')
  return { ok: true, amount }
}


/** Αποθήκευση/αντικατάσταση του PDF της προκήρυξης (π.χ. στην επαναποδελτίωση) — μένει πάντα διαθέσιμο. */
export async function setProgramPdf(programId: string, input: { pdfBase64: string; fileName: string; mimeType?: string }): Promise<void> {
  await requirePermission('programs.manage')
  const body = Buffer.from(input.pdfBase64, 'base64')
  const storageKey = `programs/${programId}/source.pdf`
  await bunnyUploadPrivate({ key: storageKey, body, contentType: input.mimeType || 'application/pdf' })
  await prisma.program.update({
    where: { id: programId },
    data: { storageKey, sourceFileName: input.fileName, mimeType: input.mimeType || 'application/pdf', size: body.length },
  })
  revalidatePath(`/programs/${programId}`)
}

/** Χειροκίνητη συλλογή νέων προσκλήσεων για επιχειρήσεις από το espa.gr (ίδια με το ημερήσιο tick). */
export async function harvestEspaCallsNow(): Promise<{ ok: boolean; message: string }> {
  await requirePermission('programs.manage')
  try {
    const { harvestEspaCalls } = await import('@/lib/programs/espa-harvest')
    const r = await harvestEspaCalls()
    revalidatePath('/programs')
    return { ok: true, message: r.created.length
      ? `Προστέθηκαν ${r.created.length} νέες προσκλήσεις για επιχειρήσεις ως πρόχειρα — ελέγξτε και ενεργοποιήστε τις.`
      : `Ελέγχθηκαν ${r.checked} προσκλήσεις — καμία νέα για επιχειρήσεις.` }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Η συλλογή απέτυχε.' }
  }
}


/** Τα προγράμματα που εμφανίζονται στο website, στη σημερινή σειρά τους (για το drag & drop). */
/** Αποθήκευση σειράς εμφάνισης στο website (ids με τη νέα σειρά)· `null` = επαναφορά στην αυτόματη σειρά. */
export async function savePublicOrder(ids: string[] | null): Promise<{ ok: boolean }> {
  const session = await requirePermission('programs.manage')
  // Απευθείας SQL: η αλλαγή σειράς ΔΕΝ είναι ενημέρωση περιεχομένου — δεν αγγίζει το updatedAt
  // («Ενημερώθηκε» στη σελίδα, lastmod στο sitemap, IndexNow).
  if (ids === null) {
    await prisma.$executeRaw`UPDATE "Program" SET "publicOrder" = NULL WHERE "publicOrder" IS NOT NULL`
  } else {
    const list = ids.slice(0, 200)
    await prisma.$transaction([
      prisma.$executeRaw`UPDATE "Program" SET "publicOrder" = NULL WHERE "publicOrder" IS NOT NULL`,
      ...list.map((id, i) => prisma.$executeRaw`UPDATE "Program" SET "publicOrder" = ${i + 1} WHERE "id" = ${id}`),
    ])
  }
  await logActivity('program.public_order', { userId: session.user.id, entityType: 'program', entityId: 'public-order', summary: ids ? `Νέα σειρά ${ids.length} προγραμμάτων στο website` : 'Επαναφορά αυτόματης σειράς' })
  revalidatePath('/programs')
  revalidatePath('/', 'layout') // δημόσιο site
  return { ok: true }
}
