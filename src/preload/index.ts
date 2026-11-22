import { contextBridge, ipcRenderer } from 'electron';
import type { SwarmApi } from '../shared/types';

const invoke = (name: string) => (...args: unknown[]) => ipcRenderer.invoke(`swarm:${name}`, ...args);
const on = (channel: string) => (cb: (payload: any) => void) => {
  const listener = (_e: unknown, payload: unknown) => cb(payload);
  ipcRenderer.on(`swarm:${channel}`, listener);
  return () => void ipcRenderer.removeListener(`swarm:${channel}`, listener);
};

const api: SwarmApi = {
  listProjects: invoke('listProjects'),
  pickAndAddProject: invoke('pickAndAddProject'),
  removeProject: invoke('removeProject'),
  claudeAccount: invoke('claudeAccount'),
  listCharacters: invoke('listCharacters'),
  openCharactersFolder: invoke('openCharactersFolder'),
  listSessions: invoke('listSessions'),
  listEvents: invoke('listEvents'),
  pendingPermissions: invoke('pendingPermissions'),
  startSession: invoke('startSession'),
  send: invoke('send'),
  stop: invoke('stop'),
  resolvePermission: invoke('resolvePermission'),
  onEvent: on('event'),
  onSession: on('session'),
  onPermission: on('permission'),
  onPermissionResolved: on('permissionResolved'),
  projectGit: invoke('projectGit'),
  setupProject: invoke('setupProject'),
  startPlan: invoke('startPlan'),
  listTickets: invoke('listTickets'),
  approvePlan: invoke('approvePlan'),
  discardPlan: invoke('discardPlan'),
  editTicket: invoke('editTicket'),
  deleteTicket: invoke('deleteTicket'),
  setMaxConcurrent: invoke('setMaxConcurrent'),
  merge: invoke('merge'),
  setDevCommand: invoke('setDevCommand'),
  openExternal: invoke('openExternal'),
  pollGitHub: invoke('pollGitHub'),
  ticketProof: invoke('ticketProof'),
  retryTicket: invoke('retryTicket'),
  abandonTicket: invoke('abandonTicket'),
  onTicket: on('ticket'),
  onTicketDeleted: on('ticketDeleted'),
  onProject: on('project'),
  inbox: invoke('inbox'),
  answer: invoke('answer'),
  dismiss: invoke('dismiss'),
  resume: invoke('resume'),
  listMessages: invoke('listMessages'),
  userMessage: invoke('userMessage'),
  redirect: invoke('redirect'),
  onInbox: on('inbox'),
  onMessage: on('message'),
  onOpen: on('open'),
  startImprove: invoke('startImprove'),
  listProposals: invoke('listProposals'),
  acceptProposal: invoke('acceptProposal'),
  dismissProposal: invoke('dismissProposal'),
  onProposal: on('proposal'),
  takeOver: invoke('takeOver'),
  handBack: invoke('handBack'),
  pty: {
    spawn: invoke('ptySpawn'),
    write: invoke('ptyWrite'),
    resize: invoke('ptyResize'),
    kill: invoke('ptyKill'),
    onData: (cb) => on('ptyData')((p: { id: string; data: string }) => cb(p.id, p.data)),
    onExit: (cb) => on('ptyExit')((p: { id: string; code: number }) => cb(p.id, p.code)),
  },
} as SwarmApi;

contextBridge.exposeInMainWorld('swarm', api);
