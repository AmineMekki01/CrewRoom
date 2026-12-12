import { useEffect, useState } from 'react';
import { isLarge, sizeText } from '../../../shared/review';
import type { Character, Repo, Session, Ticket, TicketSpend } from '../../../shared/types';
import { spendBy, spendLine } from '../../../shared/spend';
import { checksLabel, hostName, issueUrl, mergeStep, prsOf, prUrl, prWord, reposOf, waitsForTeammate } from '../../../shared/repos';
import { swarm } from '../api';
import { ProofStrip } from './Proof';
import type { ProofLink, Verdict } from '../../../shared/types';
import { Markdown } from './Markdown';

type Patch = Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee' | 'needsDesign' | 'needsNative' | 'repoId'>> & { repoIds?: number[] };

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
  const fresh = () => ({ title: t.title, spec: t.spec, acceptance: t.acceptance.join('\n'), assignee: t.assignee, needsDesign: t.needsDesign, needsNative: t.needsNative, repoIds: mine.map((r) => r.id) });
  const [draft, setDraft] = useState(fresh);
  const repoKey = mine.map((r) => r.id).join(',');
  useEffect(() => setDraft(fresh()), [t, repoKey]);
  const step = mergeStep(p, t);
  // A ticket across repos opens a PR in each: only repos on GitHub can join one.
  const addable = p.repos.filter((r) => r.githubRepo && !draft.repoIds.includes(r.id) && draft.repoIds.every((id) => p.repos.find((x) => x.id === id)?.githubRepo));
  const devs = p.characters.filter((c) => c.roles.includes('dev') && !c.unsupported);
  const [retryNote, setRetryNote] = useState('');
  const [proof, setProof] = useState<{ folder: string; proofs: ProofLink[] }[]>([]);
  useEffect(() => { swarm.ticketProof(t.id).then(setProof); }, [t.id, t.status, t.verdicts.length]);
  const changed = draft.title !== t.title || draft.spec !== t.spec || draft.acceptance !== t.acceptance.join('\n') || draft.assignee !== t.assignee || draft.needsDesign !== t.needsDesign || draft.needsNative !== t.needsNative || draft.repoIds.join(',') !== repoKey;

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
          {several && draft.repoIds.length === 1 && (
            <label className="field">Repo
              <select value={draft.repoIds[0]} onChange={(e) => setDraft({ ...draft, repoIds: [Number(e.target.value)] })}>
                {p.repos.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
          )}
          {draft.repoIds.length > 1 && (
            <div className="field">Repos <span className="note">(one PR per repo, merged in this order)</span>
              <div className="repo-picks">
                {draft.repoIds.map((id) => {
                  const name = p.repos.find((r) => r.id === id)?.name;
                  return <span key={id} className="chip-num repo">{name} <button type="button" className="linkish" aria-label={`Take ${name} out of this ticket`} onClick={() => setDraft({ ...draft, repoIds: draft.repoIds.filter((x) => x !== id) })}>×</button></span>;
                })}
              </div>
            </div>
          )}
          {several && addable.length > 0 && (
            <select className="add-repo" value="" aria-label="Add a repo to this ticket" onChange={(e) => e.target.value && setDraft({ ...draft, repoIds: [...draft.repoIds, Number(e.target.value)] })}>
              <option value="">Add a repo to this ticket…</option>
              {addable.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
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
              title: draft.title.trim(), spec: draft.spec, assignee: draft.assignee, needsDesign: draft.needsDesign, needsNative: draft.needsNative, ...(draft.repoIds.join(',') !== repoKey ? { repoIds: draft.repoIds } : {}),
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
              {t.issue ? <button className="linkish" onClick={() => swarm.openExternal(issueUrl(p.repo, t.issue!))}>Issue #{t.issue}</button> : null}
              {prs.map((x) => {
                const url = prUrl(x.repo, x.pr);
                // CI on the PR's last commit, as GitHub last said (read every minute and on Check GitHub).
                const part = x.mergedAt ? undefined : t.parts.find((y) => y.repoId === x.repo.id);
                const ci = checksLabel(part?.checks);
                // Teammates' comments the dev was sent to answer.
                const asked = part?.comments ?? [];
                return (
                  <span key={x.repo.id} className="pr-link">
                    <button className="linkish" title={x.mergedAt ? 'Merged' : undefined} onClick={() => swarm.openExternal(url)}>
                      {prs.length > 1 ? `${x.repo.name} ` : ''}{prWord(x.repo)}{x.pr}{x.mergedAt && prs.length > 1 ? ' ✓' : ''}
                    </button>
                    {ci && <button className={`chip-num check ${ci.state}`} title={ci.title} onClick={() => swarm.openExternal(ci.link ?? `${url}/${x.repo.host ? 'pipelines' : 'checks'}`)}>{ci.text}</button>}
                    {part?.approval && <button className={`chip-num check ${{ needed: 'pending', approved: 'pass', changes: 'fail' }[part.approval]}`} title={`What ${hostName(x.repo)} says of the approval this repo asks of teammates`} onClick={() => swarm.openExternal(url)}>{{ needed: 'approval needed', approved: '✓ approved', changes: 'changes requested' }[part.approval]}</button>}
                    {asked.length > 0 && <button className="chip-num check pending" title={`To answer: ${asked.map((c) => `${c.by}: ${c.text}`).join(' · ')}`} onClick={() => swarm.openExternal(url)}>💬 {asked.length} to answer</button>}
                  </span>
                );
              })}
              {t.pr ? <button className="linkish" onClick={p.onCheckGitHub}>Check {hostName(p.repo)}</button> : null}
            </div>
          )}
          {t.verdicts.length > 0 && (
            <div className="verdicts">
              {t.verdicts.map((v) => (
                <div key={v.at} className={`verdict ${v.ok ? 'ok' : 'bad'}`}>
                  <div className="verdict-head">{{ review: '🔍 Review', design: '🎨 Design check', qa: '🧪 QA', checks: '⚙️ Checks', comments: '💬 Comments on the PR' }[v.step]}{v.step === 'checks' ? ` on ${hostName(p.repo)}` : ` by ${v.by}`}{v.step === 'comments' ? '' : `: ${v.ok ? '✅ approved' : v.step === 'checks' ? '❌ failing' : '❌ changes needed'}`}{v.scenarios ? ` (${v.scenarios.passed}/${v.scenarios.total} scenarios)` : ''}</div>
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
          {t.status === 'ready_to_merge' && prs.length > 1 && step.now.length > 0 && (
            <div className="note">
              {step.left.length < prs.length ? `${prs.length - step.left.length} of ${prs.length} merged. ` : 'Reviewed and tested. '}
              {step.now.length > 1 ? `Merge merges the PRs in this order: ${step.now.map((x) => `${x.repo.name} #${x.pr}`).join(', then ')}.` : `Merge merges ${step.now[0].repo.name} #${step.now[0].pr}.`}
              {step.stopsAt && ` It stops before ${step.stopsAt.repo.name} #${step.stopsAt.pr}, whose merge deploys.`}
            </div>
          )}
          {waitsForTeammate(t) && <div className="note">Reviewed and tested here. {hostName(p.repo)} asks for a teammate's approval before this can merge: Merge works once it has it, and the ticket closes by itself if they merge it there.</div>}
          <div className="row-actions">
            {prs.length > 1 && t.status === 'ready_to_merge' && step.now.length > 0 && (
              <button className="primary" disabled={waitsForTeammate(t)} onClick={p.onMerge} title={step.now[0].repo.mergingDeploys ? `Merging ${step.now[0].repo.name} deploys` : undefined}>
                {step.now.length > 1 ? `Merge ${step.now.length} PRs` : `Merge ${step.now[0].repo.name}`}{step.now[0].repo.mergingDeploys ? ' and deploy' : ''}
              </button>
            )}
            {prs.length < 2 && ((githubRepo && t.status === 'ready_to_merge') || (!githubRepo && t.status === 'in_review')) && <button className="primary" disabled={waitsForTeammate(t)} onClick={p.onMerge} title={p.repo.mergingDeploys ? `Merging ${p.repo.name} deploys` : undefined}>{p.repo.mergingDeploys ? 'Merge and deploy' : 'Merge'}</button>}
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
