
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { EligibilityCta } from '../../_components/eligibility-cta'
import { Faq } from '../../_components/faq'
import { NotifyBanner } from '../../_components/notify-banner'
import { StatsBand, type StatItem } from '../../_components/stats-band'
import { richNumbers } from '../../_components/rich'
import { getPublicProgramBySlug, PROGRAM_PROCESS_STEPS } from '@/lib/programs/public'
import { JsonLd, breadcrumbJsonLd } from '../../_components/json-ld'
import { absoluteUrl, clampMeta } from '@/lib/site-url'
import { AnswerBox } from '../../_components/program-grid'
import { officialSourceFor } from '@/lib/seo-content/hubs'
import { Pic } from '../../_components/pic'

/**
 * Ειδική σελίδα του «AI SKILLS – Αξιοποίηση της Τεχνητής Νοημοσύνης στις ΜμΕ».
 * Στατικό route που υπερισχύει του /programmata/[slug]: ίδια ζωντανά δεδομένα
 * από το πρόγραμμα (CMS), συν video banner (Remotion), κατηγορίες ενίσχυσης και
 * φόρμα εκδήλωσης ενδιαφέροντος. Τα νούμερα των κατηγοριών προέρχονται από την
 * επίσημη πρόσκληση (ΑΔΑ: Ψ1ΥΝΗ-321, 10/12/2026).
 */

export const revalidate = 3600

const SLUG = 'ai-skills'

const VIDEO = {
  mp4: 'https://damask-1.b-cdn.net/media/videos/Wwa-AiSkills-16x9-720-a15fe05099.mp4',
  webm: 'https://damask-1.b-cdn.net/media/videos/Wwa-AiSkills-16x9-720-98f5edb838.webm',
  poster: 'https://damask-1.b-cdn.net/media/videos/Wwa-AiSkills-16x9-720-poster-350ea65239.jpg',
}

/** Κατηγορίες επιχείρησης κατά την πρόσκληση (ΕΜΕ τελευταίας κλεισμένης χρήσης). */
const CATEGORIES = [
  { cat: 'Κατηγορία Ι', who: 'από 1 έως λιγότερες από 3 ΕΜΕ', py: 'Π/Υ έως €40.000', grant: 'έως €28.000' },
  { cat: 'Κατηγορία ΙΙ', who: 'από 3 έως λιγότερες από 10 ΕΜΕ', py: 'Π/Υ έως €100.000', grant: 'έως €70.000' },
  { cat: 'Κατηγορία ΙΙΙ', who: '10 ΕΜΕ και άνω', py: 'Π/Υ έως €200.000', grant: 'έως €140.000' },
]

const STATS: StatItem[] = [
  { count: 70, suffix: '%', display: '70%', label: 'επιχορήγηση στις περισσότερες δαπάνες', icon: 'rate', fill: 70 },
  { display: '€200.000', label: 'μέγιστος επιχορηγούμενος προϋπολογισμός', icon: 'programs', fill: 85 },
  { count: 18, display: '18', label: 'μήνες διάρκεια υλοποίησης', icon: 'approved', fill: 55 },
  { count: 13, display: '13', label: 'περιφέρειες — όλη η Ελλάδα', icon: 'regions', fill: 100 },
]

/** Μαρκετινιστικές επεξηγήσεις: γιατί αξίζει να κινηθεί κανείς τώρα. */
const WHY_NOW = [
  {
    title: 'Η παραγωγικότητα δεν περιμένει',
    text: 'Εργαλεία Τεχνητής Νοημοσύνης στα χέρια της ομάδας σας: προσφορές, κείμενα, εξυπηρέτηση πελατών, προβλέψεις — με το 70% του κόστους κατάρτισης και εξοπλισμού καλυμμένο από το πρόγραμμα.',
  },
  {
    title: 'Η αξιολόγηση είναι συγκριτική',
    text: 'Δεν εγκρίνονται όλοι — προηγούνται όσοι έχουν ώριμο, μετρήσιμο Στόχο Εφαρμογής ΤΝ (απαιτούνται τουλάχιστον 50 βαθμοί εκεί και 70 συνολικά). Όσο νωρίτερα ξεκινήσει ο σχεδιασμός, τόσο πιο δυνατός ο φάκελος.',
  },
  {
    title: 'Μία αίτηση ανά ΑΦΜ',
    text: 'Μία ευκαιρία ανά επιχείρηση: σωστή κατηγορία, σωστές δαπάνες, ρεαλιστικό πλάνο κατάρτισης. Η προετοιμασία πριν τις 14/01/2027 κάνει τη διαφορά.',
  },
]

export async function generateMetadata(): Promise<Metadata> {
  const p = await getPublicProgramBySlug(SLUG)
  if (!p) return { title: 'AI SKILLS — World Wide Associates' }
  const description = clampMeta(p.cms?.seoDescription || p.cms?.overview || p.summary || '', 158) || undefined
  return {
    title: clampMeta(p.cms?.seoTitle || p.title, 62),
    description,
    keywords: p.cms?.keywords?.length ? p.cms.keywords : undefined,
    alternates: { canonical: `/programmata/${SLUG}` },
    openGraph: { type: 'article', title: p.cms?.heroTitle || p.title, description, url: `/programmata/${SLUG}`, images: [p.image], modifiedTime: p.updatedIso },
    twitter: { card: 'summary_large_image', images: [p.image] },
  }
}

const tick = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
)

function Ticks({ items }: { items: string[] }) {
  return <ul className="ticks">{items.map((t, i) => <li key={i}>{tick}<span>{richNumbers(t)}</span></li>)}</ul>
}

export default async function AiSkillsPage() {
  const p = await getPublicProgramBySlug(SLUG)
  if (!p) notFound()
  const cms = p.cms
  const official = await officialSourceFor(p.id)
  const name = cms?.cardTitle || p.title
  const submitWindow = p.startDate && p.deadline ? `${p.startDate} – ${p.deadline}` : p.deadline ? `έως ${p.deadline}` : null
  const lead = [
    `Το «AI SKILLS» είναι δράση του ΕΣΠΑ 2021–2027 (Πρόγραμμα «Ανταγωνιστικότητα») που επιχορηγεί με έως 70% την ανάπτυξη δεξιοτήτων Τεχνητής Νοημοσύνης σε πολύ μικρές, μικρές και μεσαίες επιχειρήσεις.`,
    `Καλύπτει κατάρτιση, πιστοποίηση, καθοδήγηση, άδειες και εξοπλισμό ΤΝ, με επιχορηγούμενο προϋπολογισμό €12.000–€200.000 ανάλογα με το μέγεθος.`,
    submitWindow ? `Υποβολές: ${submitWindow}.` : 'Οι ημερομηνίες υποβολής θα ανακοινωθούν.',
  ].join(' ')
  const overviewParas = (cms?.overview || '').split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
  const ld: Record<string, unknown>[] = [
    {
      '@context': 'https://schema.org', '@type': 'MonetaryGrant', name, alternateName: name !== p.title ? p.title : undefined, url: absoluteUrl(`/programmata/${SLUG}`),
      description: (cms?.overview || p.summary || '').replace(/\s+/g, ' ').slice(0, 500) || undefined,
      ...(p.totalBudget ? { amount: { '@type': 'MonetaryAmount', currency: 'EUR', value: p.totalBudget } } : {}),
      funder: [{ '@type': 'GovernmentOrganization', name: 'ΕΣΠΑ 2021–2027 — Πρόγραμμα «Ανταγωνιστικότητα»' }],
      areaServed: { '@type': 'Country', name: 'Ελλάδα' },
      ...(p.deadlineIso ? { validThrough: p.deadlineIso } : {}),
      dateModified: p.updatedIso, inLanguage: 'el-GR',
      ...(official ? { sameAs: official } : {}),
    },
    breadcrumbJsonLd([{ label: 'Προγράμματα', href: '/programmata' }, { label: name }]),
  ]

  return (
    <>
      <JsonLd data={ld} />

      {/* HERO — φωτογραφία· το video παίζει στη δική του ενότητα πιο κάτω, με controls */}
      <section className="sub-banner ais-banner" lang="el">
        <Pic src={p.image} alt={p.title} fetchPriority="high" />
        <div className="wrap"><div className="content anim-in">
          <div className="crumbs"><Link href="/">Αρχική</Link><span aria-hidden>›</span><Link href="/programmata">Προγράμματα</Link><span aria-hidden>›</span><span>AI SKILLS</span></div>
          <h1>{cms?.heroTitle || p.title}{p.amount && p.amount !== '—' ? <> <span className="amount">{p.amount}</span></> : null}</h1>
          {cms?.heroSubtitle && <p style={{ marginTop: 14, fontSize: 17, color: 'rgba(255,255,255,.85)', maxWidth: '54ch' }}>{cms.heroSubtitle}</p>}
          <div className="meta">
            {p.upcoming
              ? <span className="pill pill-open">Αναμένεται{p.startDate ? ` — υποβολές από ${p.startDate}` : ''}</span>
              : p.deadline ? <span className="pill pill-date">Υποβολές έως <time dateTime={p.deadlineIso ?? undefined}>{p.deadline}</time></span> : null}
            {p.region && <span className="pill pill-region">{p.region}</span>}
            {p.fundingRate != null && <span className="pill">Επιχορήγηση έως {p.fundingRate}%</span>}
          </div>
          <div className="actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 26 }}>
            <EligibilityCta size="lg" mode={p.upcoming ? 'notify' : 'check'}>Εκδήλωση ενδιαφέροντος</EligibilityCta>
          </div>
        </div></div>
      </section>

      <section lang="el" className="answer-sec">
        <div className="wrap"><AnswerBox updated={p.updated}>{lead}</AnswerBox></div>
      </section>

      {/* Γιατί τώρα — μαρκετινιστικές επεξηγήσεις */}
      <section lang="el" className="services">
        <div className="wrap">
          <div className="sec-head r"><span className="eyebrow"><span className="idx">01</span>Γιατί τώρα</span><h2>Η Τεχνητή Νοημοσύνη γίνεται επιδοτούμενη δεξιότητα</h2><p>Για πρώτη φορά, το ΕΣΠΑ χρηματοδοτεί συνολικά την εκπαίδευση του προσωπικού σας στην ΤΝ — από την κατάρτιση μέχρι τα εργαλεία και, προαιρετικά, μια νέα θέση εργασίας ΤΝ.</p></div>
          <div className="cards3">
            {WHY_NOW.map(w => (
              <article key={w.title} className="service r"><h3>{w.title}</h3><p>{w.text}</p></article>
            ))}
          </div>
        </div>
      </section>

      <StatsBand items={STATS} eyebrow="Σε αριθμούς" title="Το AI SKILLS με μια ματιά" />

      {/* Κατηγορίες ενίσχυσης */}
      <section lang="el" className="alt">
        <div className="wrap">
          <div className="sec-head r"><span className="eyebrow"><span className="idx">02</span>Ποσά ενίσχυσης</span><h2>Πόσα δικαιούστε, ανάλογα με το μέγεθός σας</h2><p>Η κατηγορία καθορίζεται από τις Ετήσιες Μονάδες Εργασίας (ΕΜΕ) της τελευταίας κλεισμένης χρήσης. Ελάχιστος επιχορηγούμενος προϋπολογισμός: €12.000 για όλες τις κατηγορίες.</p></div>
          <div className="ais-cats">
            {CATEGORIES.map(c => (
              <article key={c.cat} className="ais-cat r">
                <span className="who">{c.who}</span>
                <h3>{c.cat}</h3>
                <div className="amt">{c.grant}<small>μέγιστη δημόσια χρηματοδότηση</small></div>
                <span className="py">{c.py} · επιχορήγηση έως 70%</span>
              </article>
            ))}
          </div>
          <p className="r" style={{ marginTop: 16, fontSize: 14, color: 'var(--fg-3)', maxWidth: '72ch' }}>Για άδειες και εργαλεία ΤΝ, καθώς και για το μισθολογικό κόστος νέας θέσης εργασίας ΤΝ, η ένταση ενίσχυσης είναι 50%. Καθεστώς De Minimis (έως €300.000 σε τριετία).</p>
        </div>
      </section>

      {/* Το πρόγραμμα αναλυτικά + summary */}
      <section lang="el">
        <div className="wrap">
          <div className="prog-layout">
            <div className="prog-body r">
              {overviewParas.length > 0 && (
                <>
                  <h2>Το πρόγραμμα</h2>
                  {overviewParas.map((para, i) => <p key={i}>{richNumbers(para)}</p>)}
                </>
              )}
              {cms?.eligibleExpenses?.length ? (<><h2>Τι επιδοτείται</h2><Ticks items={cms.eligibleExpenses} /></>) : null}
              {cms?.audience?.length ? (<><h2>Σε ποιους απευθύνεται</h2><Ticks items={cms.audience} /></>) : null}
              <h2>Επίσημη πρόσκληση</h2>
              <p>
                Οι όροι ορίζονται στην επίσημη πρόσκληση της Δράσης (ΕΣΠΑ 2021–2027, Πρόγραμμα «Ανταγωνιστικότητα»){official ? <> — <a href={official} target="_blank" rel="noopener">δείτε την επίσημη πηγή</a></> : <>, που δημοσιεύεται στο <a href="https://www.espa.gr/el/Pages/ProclamationsFS.aspx" target="_blank" rel="noopener">espa.gr</a></>}.
                {' '}Τα στοιχεία της σελίδας ενημερώθηκαν στις <time dateTime={p.updatedIso}>{p.updated}</time>.
              </p>
            </div>

            <aside className="prog-summary r">
              <div className="head">
                <div className="amt">{p.amount}{p.amountNote ? <small>{p.amountNote}</small> : null}</div>
              </div>
              <div className="body">
                <dl>
                  <dt>Υποβολές</dt>
                  <dd>{submitWindow ?? <span className="ptag ptag-open">Αναμένεται</span>}</dd>
                  {p.region && <><dt>Περιοχή</dt><dd>{p.region}</dd></>}
                  <dt>Διάρκεια</dt><dd>έως 18 μήνες</dd>
                  <dt>Ένταση</dt><dd>έως 70%</dd>
                </dl>
                <EligibilityCta size="lg" className="btn-block" mode={p.upcoming ? 'notify' : 'check'}>{p.upcoming ? 'Εκδήλωση ενδιαφέροντος' : 'Δείτε αν δικαιούστε'}</EligibilityCta>
                <p className="sum-note">{p.upcoming ? 'Σας ειδοποιούμε μόλις ανοίξουν οι υποβολές και ετοιμάζουμε έγκαιρα τον φάκελό σας.' : 'Δωρεάν έλεγχος — απάντηση σε μία εργάσιμη.'}</p>
              </div>
            </aside>
          </div>
        </div>
      </section>

      {/* Video explainer */}
      <section lang="el" className="alt">
        <div className="wrap">
          <div className="sec-head r"><span className="eyebrow"><span className="idx">03</span>Σε 60 δεύτερα</span><h2>Δείτε το πρόγραμμα σε ένα βίντεο</h2><p>Ποσά, δαπάνες, προθεσμίες και τα βήματα — όσα χρειάζεται να ξέρετε πριν εκδηλώσετε ενδιαφέρον.</p></div>
          <div className="ais-video r">
            <video controls preload="metadata" poster={VIDEO.poster}>
              <source src={VIDEO.webm} type="video/webm" />
              <source src={VIDEO.mp4} type="video/mp4" />
            </video>
          </div>
        </div>
      </section>

      {/* Φόρμα εκδήλωσης ενδιαφέροντος */}
      <NotifyBanner
        title="Εκδήλωση ενδιαφέροντος για το AI SKILLS"
        lead="Αφήστε ΑΦΜ, email και τηλέφωνο. Ελέγχουμε την επιλεξιμότητα της επιχείρησής σας (ΚΑΔ, μέγεθος, περιφέρεια), σας ειδοποιούμε μόλις ανοίξουν οι υποβολές στις 14/01/2027 και ετοιμάζουμε έγκαιρα τον Στόχο Εφαρμογής ΤΝ και τον φάκελό σας."
      />

      {/* Διαδικασία */}
      <section className="alt" lang="el">
        <div className="wrap">
          <div className="sec-head r"><span className="eyebrow"><span className="idx">04</span>Πώς δουλεύουμε</span><h2>Η διαδικασία, βήμα-βήμα</h2></div>
          <div className="prog-steps">
            {PROGRAM_PROCESS_STEPS.map(s => (
              <article key={s.title} className="r"><h3>{s.title}</h3><p>{s.description}</p></article>
            ))}
          </div>
        </div>
      </section>

      {cms?.faq?.length ? (
        <Faq items={cms.faq} idx="05" subtitle="Ό,τι ρωτούν συχνότερα οι επιχειρήσεις για το AI SKILLS." />
      ) : null}
    </>
  )
}
