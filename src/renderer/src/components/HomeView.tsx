import type { ComponentProps } from 'react';
import type { HomeSummary, InboxItem, Project } from '../../../shared/types';
import { usdText } from '../../../shared/spend';
import { Avatar } from './Avatar';
import { Inbox } from './Inbox';

type InboxActions = Pick<ComponentProps<typeof Inbox>, 'onAnswer' | 'onDismiss' | 'onResume' | 'onAlways' | 'onPauseResumed' | 'onPermission' | 'onOpen'>;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Home: what needs you in every project, answered or merged right here, then each project at a glance. */
export function HomeView(p: InboxActions & { home: HomeSummary | null; projects: Project[]; onProject: (id: number) => void; onMerge: (item: InboxItem) => void }) {
  if (!p.home) return <div className="page"><div className="page-head"><h1>Home</h1></div></div>;
  const { home } = p;
  const waiting = home.projects.filter((x) => x.waiting.length);
  const cost = home.projects.reduce((n, x) => n + x.costToday, 0);
  return (
    <div className="page home">
      <div className="page-head">
        <h1 className="grow">Home</h1>
        <span className="badge" title="Tickets with an agent at work, over the most allowed in all projects (Settings › General)">{home.agents.busy} of {home.agents.max} agents working</span>
        {cost > 0 && <span className="badge">{usdText(cost)} today</span>}
      </div>
      <p className="note home-lead">
        {home.waiting
          ? `${plural(home.waiting, 'thing')} ${home.waiting === 1 ? 'is' : 'are'} waiting on you, in ${waiting.length} of your ${plural(home.projects.length, 'project')}.`
          : 'Nothing is waiting on you. Questions, plans to approve and work ready to merge show up here, from every project.'}
      </p>
      {waiting.length > 0 && <h2 className="home-title">Waiting on you</h2>}
      {waiting.map((x) => (
        <section key={x.projectId} className="home-group" aria-label={x.name}>
          <header>
            <h3>{x.name}</h3><span className="badge">{x.waiting.length} waiting</span>
            <button className="linkish" onClick={() => p.onProject(x.projectId)}>Open board</button>
          </header>
          <Inbox bare items={x.waiting} onAnswer={p.onAnswer} onDismiss={p.onDismiss} onResume={p.onResume} onAlways={p.onAlways}
            onPauseResumed={p.onPauseResumed} onPermission={p.onPermission} onOpen={p.onOpen} onMerge={p.onMerge} />
        </section>
      ))}
      <h2 className="home-title">Projects</h2>
      <div className="home-projects">
        {home.projects.map((x) => {
          const busy = [x.inProgress && `${x.inProgress} in progress`, x.inReview && `${x.inReview} in review`, x.waiting.length && `${x.waiting.length} waiting on you`].filter(Boolean);
          const who = [...new Set(x.working.map((w) => w.character))];
          return (
            <button key={x.projectId} className="home-project" onClick={() => p.onProject(x.projectId)}>
              <b>{x.name}</b>
              <span className="note path">{p.projects.find((q) => q.id === x.projectId)?.path.replace(/^\/Users\/[^/]+/, '~')}</span>
              <span>{busy.length ? busy.join(', ') : 'Nothing running'}</span>
              <span className="home-project-foot note">
                {who.length > 0 && <span className="avatars">{who.map((n) => <Avatar key={n} name={n} />)}</span>}
                <span>{who.length ? 'working now' : ''}</span>
                {x.costToday > 0 && <span className="cost">{usdText(x.costToday)} today</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
