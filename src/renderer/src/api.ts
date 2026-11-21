import type { SwarmApi } from '../../shared/types';

declare global {
  interface Window { swarm: SwarmApi }
}

export const swarm: SwarmApi = window.swarm;
