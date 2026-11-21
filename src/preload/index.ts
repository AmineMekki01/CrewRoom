import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('swarm', {});
