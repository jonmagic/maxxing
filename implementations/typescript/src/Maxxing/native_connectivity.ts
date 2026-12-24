import { join } from 'node:path';
import { readLocalState, writeAtomic, type EngineEvents } from './native_events.ts';
import { classifyFailure, EngineFailure, type FailureCategory } from './native_failures.ts';
import type { Provider } from './native_contracts.ts';

type Route = { provider: Provider };
type ProviderCategory = Extract<FailureCategory, 'provider-outage' | 'rate-limit' | 'network'>;
type Health = {
  status: 'ok' | 'degraded' | 'down'; consecutiveFailures: number; backoffUntil: string | null;
  lastCategory: ProviderCategory | null; updatedAt: string;
};
const limit = 10 * 60_000;
const initial = 15_000;
const isProviderFailure = (category: FailureCategory): category is ProviderCategory =>
  category === 'provider-outage' || category === 'rate-limit' || category === 'network';

export function providerFailure(diagnostic: string): ProviderCategory | undefined {
  if (/\b(?:429|rate[_ -]limit(?:ed| exceeded)?|too many requests)\b/i.test(diagnostic)) return 'rate-limit';
  if (/\b(?:econnreset|econnrefused|etimedout|enotfound|eai_again|network (?:error|unreachable)|could not resolve host)\b/i.test(diagnostic)) return 'network';
  if (/\b(?:502|503|504|service unavailable|provider outage|overloaded)\b/i.test(diagnostic)) return 'provider-outage';
}

export function openConnectivity(stateDir: string, events: EngineEvents, now = Date.now) {
  const path = join(stateDir, 'provider-health.json');
  const read = (): Partial<Record<Provider, Health>> => JSON.parse(readLocalState(path) ?? '{"providers":{}}').providers;
  function save(providers: Partial<Record<Provider, Health>>) {
    writeAtomic(path, JSON.stringify({ providers }) + '\n');
  }
  function assertAvailable({ provider }: Route) {
    const until = read()[provider]?.backoffUntil;
    if (until && Date.parse(until) > now()) {
      throw new EngineFailure('provider-outage', `${provider} is cooling down until ${until}`);
    }
  }
  return {
    assertAvailable,
    nextRetry() {
      const time = now();
      const until = Object.values(read()).map(entry => Date.parse(entry?.backoffUntil ?? '')).filter(at => at > time);
      return until.length ? Math.min(...until) : undefined;
    },
    async call<T>(route: Route, work: () => Promise<T>): Promise<T> {
      assertAvailable(route);
      const { provider } = route;
      let result: T;
      try {
        result = await work();
      } catch (error) {
        const category = classifyFailure(error);
        if (isProviderFailure(category)) {
          const providers = read();
          const consecutiveFailures = Math.min((providers[provider]?.consecutiveFailures ?? 0) + 1, 32);
          const time = now();
          const delay = Math.min(initial * 2 ** (consecutiveFailures - 1), limit);
          save({ ...providers, [provider]: { status: consecutiveFailures < 3 ? 'degraded' : 'down',
            consecutiveFailures, backoffUntil: new Date(time + delay).toISOString(), lastCategory: category,
            updatedAt: new Date(time).toISOString() } });
          events.emit({ kind: 'provider.outage', category, summary: `${provider} request failed; backing off` });
        }
        throw error;
      }
      const providers = read();
      if (providers[provider]?.status !== 'ok') {
        save({ ...providers, [provider]: { status: 'ok', consecutiveFailures: 0, backoffUntil: null,
          lastCategory: null, updatedAt: new Date(now()).toISOString() } });
      }
      return result;
    },
  };
}

export type Connectivity = ReturnType<typeof openConnectivity>;
