import { useEffect, useState } from 'react';
import { isLarge, sizeText } from '../../../shared/review';
import type { Character, Repo, Session, Ticket, TicketSpend } from '../../../shared/types';
import { spendBy, spendLine } from '../../../shared/spend';
import { prsOf, reposOf } from '../../../shared/repos';
import { swarm } from '../api';
import { ProofStrip } from './Proof';
import type { ProofLink, Verdict } from '../../../shared/types';
import { Markdown } from './Markdown';

type Patch = Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee' | 'needsDesign' | 'needsNative' | 'repoId'>>;

/** One ticket: read it, edit it while planned, merge it when ready, jump to its session. */
export function TicketPanel(p: {
  ticket: Ticket;
  session?: Session;
  /** What the ticket cost so far. */
  spend?: TicketSpend;
  characters: Character[];
  onSave: (patch: Patch) => void;
  onDelete: () => void;
  onMerge: () => void;
  onRetry: (note: string) => void;
  onAbandon: () => void;
  onOpenSession: (id: number) => void;
  /** The repo the ticket is in, and the project's repos (a planned ticket can be moved to another). */
  repo: Repo;
  repos: Repo[];
  onCheckGitHub: () => void;
  onClose: () => void;
}) {
  const t = p.ticket;
  const { githubRepo, testing } = p.repo;
  const several = p.repos.length > 1;
  // A ticket across repos: the repos it changes, in merge order, and its PR in each.
  const mine = reposOf(p, t);
  const prs = prsOf(p, t);
  const fresh = () => ({ title: t.title, spec: t.spec, acceptance: t.acceptance.join('\n'), assignee: t.assignee, needsDesign: t.needsDesign, needsNative: t.needsNative, repoId: p.repo.id });
  const [draft, setDraft] = useState(fresh);
  useEffect(() => setDraft(fresh()), [t, p.repo.id]);
  const devs = p.characters.filter((c) => c.roles.includes('dev') && !c.unsupported);
  const [retryNote, setRetryNote] = useState('');
  const [proof, setProof] = useState<{ folder: string; proofs: ProofLink[] }[]>([]);
  useEffect(() => { swarm.ticketProof(t.id).then(setProof); }, [t.id, t.status, t.verdicts.length]);
  const changed = draft.title !== t.title || draft.spec !== t.spec || draft.acceptance !== t.acceptance.join('\n') || draft.assignee !== t.assignee || draft.needsDesign !== t.needsDesign || draft.needsNative !== t.needsNative || draft.repoId !== p.repo.id;

  return (
    <aside className="ticket-panel">
      <div className="panel-head">
        <span className="tid">#{t.id}</span>
        <span className="note">{t.status.replaceAll('_', ' ')}</span>
        <button className="linkish" onClick={p.onClose} aria-label="Close">Close</button>
      </div>

      {t.status === 'planned' ? (
        <div className="ticket-form">
          <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} aria-label="Title" />
          <label className="field">Assignee
            <select value={draft.assignee} onChange={(e) => setDraft({ ...draft, assignee: e.target.value })}>
              {devs.map((c) => <option key={c.name}>{c.name}</option>)}
            </select>
          </label>
          {mine.length > 1 && <div className="note">Repos: {mine.map((r) => r.name).join(', then ')} (one PR per repo, merged in that order)</div>}
          {several && mine.length === 1 && (
            <label className="field">Repo
              <select value={draft.repoId} onChange={(e) => setDraft({ ...draft, repoId: Number(e.target.value) })}>
                {p.repos.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
          )}
          <label className="field">What to build
            <textarea rows={8} value={draft.spec} onChange={(e) => setDraft({ ...draft, spec: e.target.value })} />
          </label>
          <label className="field">Acceptance criteria (one per line)
            <textarea rows={5} value={draft.acceptance} onChange={(e) => setDraft({ ...draft, acceptance: e.target.value })} />
          </label>
          {p.characters.some((c) => c.roles.includes('designer') && !c.unsupported) && (
            <label className="check">
              <input type="checkbox" checked={draft.needsDesign} onChange={(e) => setDraft({ ...draft, needsDesign: e.target.checked })} />
              <span>Needs design <span className="note">(changes what users see: the designer writes a brief first and checks the result)</span></span>
            </label>
          )}
          {testing && testing !== 'web' && (
            <label className="check">
              <input type="checkbox" checked={draft.needsNative} onChange={(e) => setDraft({ ...draft, needsNative: e.target.checked })} />
              <span>Check on a phone <span className="note">(QA also tries it in {testing === 'ios' ? 'the iPhone Simulator' : 'Android'}: slower; off = web only, faster)</span></span>
            </label>
          )}
          <div className="row-actions">
            <button className="primary" disabled={!changed || !draft.title.trim()} onClick={() => p.onSave({
              title: draft.title.trim(), spec: draft.spec, assignee: draft.assignee, needsDesign: draft.needsDesign, needsNative: draft.needsNative, ...(draft.repoId !== p.repo.id ? { repoId: draft.repoId } : {}),
              acceptance: draft.acceptance.split('\n').map((x) => x.trim()).filter(Boolean),
            })}>Save</button>
            <button onClick={p.onDelete}>Delete ticket</button>
          </div>
        </div>
      ) : (
        <div className="ticket-read">
          <h2>{t.title}</h2>
          <div className="note">{several && mine.map((r) => <span key={r.id} className="chip-num repo">{r.name}</span>)} {t.assignee}{t.branch ? ` · ${t.branch}` : ''}{t.port ? ` · port ${t.port}` : ''}</div>
          {(t.reviewer || t.qa) && <div className="note">Review: {t.reviewer ?? 'nobody'}{t.needsDesign ? ` · Design: ${t.designer ?? 'the designer'}` : ''} · QA: {t.qa ?? 'nobody'}</div>}
          {githubRepo && (t.issue || t.pr) && (
            <div className="row-actions">
              {t.issue ? <button className="linkish" onClick={() => swarm.openExternal(`https://github.com/${githubRepo}/issues/${t.issue}`)}>Issue #{t.issue}</button> : null}
              {prs.map((x) => (
                <button key={x.repo.id} className="linkish" title={x.mergedAt ? 'Merged' : undefined} onClick={() => swarm.openExternal(`https://github.com/${x.repo.githubRepo}/pull/${x.pr}`)}>
                  {prs.length > 1 ? `${x.repo.name} ` : ''}PR #{x.pr}{x.mergedAt && prs.length > 1 ? ' ✓' : ''}
                </button>
              ))}
              {t.pr ? <button className="linkish" onClick={p.onCheckGitHub}>Check GitHub</button> : null}
            </div>
          )}
          {t.verdicts.length > 0 && (
            <div className="verdicts">
              {t.verdicts.map((v) => (
                <div key={v.at} className={`verdict ${v.ok ? 'ok' : 'bad'}`}>
                  <div className="verdict-head">{{ review: '🔍 Review', design: '🎨 Design check', qa: '🧪 QA' }[v.step]} by {v.by}: {v.ok ? '✅ approved' : '❌ changes needed'}{v.scenarios ? ` (${v.scenarios.passed}/${v.scenarios.total} scenarios)` : ''}</div>
                  <VerdictDetail v={v} />
                </div>
              ))}
            </div>
          )}
          {proof.filter((x) => x.folder.endsWith('-dev')).map((x) => (
            <div key={x.folder} className="proof-row"><span className="note">Dev proof, round {x.folder.replace(/^r(\d+)-dev$/, '$1')}</span><ProofStrip proofs={x.proofs} /></div>
          ))}
          {t.notes && <div className={`callout small ${t.status === 'blocked' ? 'bad' : ''}`}><Markdown text={t.notes} /></div>}
          {(t.handin || t.size) && (
            <div className="handin">
              <h3>What {t.assignee} handed in{t.size && <span className={`note ${isLarge(t.size) ? 'warn' : ''}`}> · {sizeText(t.size)}{isLarge(t.size) ? ' · large change' : ''}</span>}</h3>
              {t.handin && (
                <dl>
                  <dt>What changed</dt><dd>{t.handin.what}</dd>
                  {t.handin.why && <><dt>Why</dt><dd>{t.handin.why}</dd></>}
                  <dt>How it was tested</dt><dd>{t.handin.howTested}</dd>
                  {t.handin.checks && <><dt>Checked by Crewroom</dt><dd>{t.handin.checks}</dd></>}
                  {t.handin.check && <><dt>What to check</dt><dd>{t.handin.check}</dd></>}
                  {!!t.handin.decisions?.length && <><dt>Decisions</dt><dd><ul>{t.handin.decisions.map((d, i) => <li key={i}>{d}</li>)}</ul></dd></>}
                  {!!t.packages?.length && <><dt>New packages</dt><dd><ul>{t.packages.map((x) => (
                    <li key={x.name} className={x.flags.length ? 'warn' : ''}>
                      <code>{x.name}</code>{x.downloads != null ? ` · ${x.downloads.toLocaleString()} downloads a week` : ''}{x.flags.length ? ` · ⚠ ${x.flags.join(', ')}` : ''}{x.note ? ` · ${x.note}` : ''}
                    </li>))}</ul></dd></>}
                </dl>
              )}
            </div>
          )}
          {p.spend && (
            <div className="spend">
              <h3>Cost so far <span className="note">· {spendLine(p.spend)}</span></h3>
              <p className="note">{spendBy(p.spend).join(' · ')}</p>
            </div>
          )}
          <Markdown text={t.spec} />
          {t.designBrief && (<><h3>Design brief · {t.designer}</h3><Markdown text={t.designBrief} /></>)}
          <h3>Acceptance criteria</h3>
          <ul className="checklist">{t.acceptance.map((a) => <li key={a}>{a}</li>)}</ul>
          {t.dependsOn.length > 0 && <div className="note">Depends on {t.dependsOn.map((d) => `#${d}`).join(', ')}</div>}
          {t.status === 'blocked' && (
            <label className="field">A note for {t.assignee} (optional)
              <textarea rows={2} value={retryNote} onChange={(e) => setRetryNote(e.target.value)} placeholder="e.g. the answer to what blocked them" />
            </label>
          )}
          {t.status === 'ready_to_merge' && prs.length > 1 && (
            <div className="note">Reviewed and tested. Merge the PRs on GitHub in this order: {prs.map((x) => `${x.repo.name} #${x.pr}`).join(', then ')}. Then click Check GitHub.</div>
          )}
          <div className="row-actions">
            {prs.length < 2 && ((githubRepo && t.status === 'ready_to_merge') || (!githubRepo && t.status === 'in_review')) && <button className="primary" onClick={p.onMerge} title={p.repo.mergingDeploys ? `Merging ${p.repo.name} deploys` : undefined}>{p.repo.mergingDeploys ? 'Merge and deploy' : 'Merge'}</button>}
            {t.status === 'blocked' && <button className="primary" onClick={() => { p.onRetry(retryNote); setRetryNote(''); }}>Retry</button>}
            {p.session && <button onClick={() => p.onOpenSession(p.session!.id)}>Open session</button>}
            {t.status !== 'merged' && <button className="linkish" onClick={p.onAbandon}>Abandon</button>}
          </div>
        </div>
      )}
    </aside>
  );
}

const SEVERITY = { blocking: 'Blocking', should_fix: 'Should fix', nit: 'Nit' } as const;

/** A verdict as the PR shows it: summary, findings or QA results, questions, proof. */
function VerdictDetail({ v }: { v: Verdict }) {
  const failed = v.results?.filter((r) => !r.ok) ?? [];
  const passed = v.results?.filter((r) => r.ok) ?? [];
  return (
    <div className="verdict-detail">
      {(v.summary ?? v.notes) && <Markdown text={v.summary ?? v.notes} />}
      {!!v.criteria?.length && (
        <ul className="criteria">{v.criteria.map((c, i) => (
          <li key={i}><span aria-hidden>{c.met === true ? '✅' : c.met === false ? '❌' : '❔'}</span><span className="sr-only">{c.met === true ? 'Met: ' : c.met === false ? 'Not met: ' : "Couldn't check: "}</span> {c.criterion} <span className="note">{c.proof}</span></li>
        ))}</ul>
      )}
      {!!v.findings?.length && (
        <ul className="findings">
          {v.findings.map((f, i) => (
            <li key={i}><span className={`sev ${f.severity}`}>{SEVERITY[f.severity]}</span>{f.file && <code>{f.file}{f.line ? `:${f.line}` : ''}</code>} {f.text}</li>
          ))}
        </ul>
      )}
      {!!failed.length && <ul className="findings">{failed.map((r) => (
        <li key={r.name}><span className="sev blocking">Failed</span>{r.name}{r.steps ? `: ${r.steps}` : ''}{r.expected || r.actual ? ` → expected ${r.expected ?? '?'} / got ${r.actual ?? '?'}` : ''}</li>
      ))}</ul>}
      {!!passed.length && <div className="note">Passed: {passed.map((r) => r.name).join(' · ')}</div>}
      {!!v.skipped?.length && <div className="note">Skipped: {v.skipped.map((s) => `${s.name} (${s.reason})`).join(' · ')}</div>}
      {!!v.consoleErrors?.length && (
        <ul className="findings">{v.consoleErrors.map((e, i) => {
          const x = typeof e === 'string' ? { errors: [e], after: [] as string[] } : e;
          return <li key={i}><span className="sev blocking">App error</span>{x.errors.join(' · ')}{x.after.length ? <span className="note"> Right after: {x.after.map((s, j) => `${j + 1}) ${s}`).join(' ')}</span> : null}</li>;
        })}</ul>
      )}
      {!!v.questions?.length && <ul className="questions">{v.questions.map((q) => <li key={q}>{q}</li>)}</ul>}
      {!!v.proof?.length && <ProofStrip proofs={v.proof} />}
    </div>
  );
}
