import { FxRateSimulator, ScreeningSimulator, SimulatedRegistry } from '@mnada/simulators';
import type { AdapterRegistry } from '@mnada/adapters';
import type { Config } from './config.js';
import { type KeyProvider, KeyRing } from './crypto.js';
import { keyRingFromKms, SimulatedKms } from './kms.js';
import { HttpRegistry, parseEndpoints } from './partner-registry.js';

/** One place that decides which backends the API and the worker use, so they can never disagree. Everything here is a simulator or a mock; R8 stands. */
export async function buildBackends(config: Config, env: NodeJS.ProcessEnv = process.env): Promise<{ fieldKeys: KeyProvider; adapters: AdapterRegistry; fx: FxRateSimulator; screening: ScreeningSimulator; describe: string[] }> {
  const describe: string[] = [];
  let fieldKeys: KeyProvider;
  if (config.FIELD_ENCRYPTION_KMS === 'simulator') {
    fieldKeys = await keyRingFromKms(new SimulatedKms(config.KMS_SIMULATOR_MASTER_KEY), config.FIELD_ENCRYPTION_KEY_ID, config.FIELD_ENCRYPTION_WRAPPED_KEYS!);
    describe.push('field keys: wrapped keys unwrapped through the MOCK key service');
  } else { fieldKeys = KeyRing.fromConfig({ ...config, FIELD_ENCRYPTION_KEY: config.FIELD_ENCRYPTION_KEY! }); describe.push('field keys: local key from configuration'); }
  let adapters: AdapterRegistry;
  if (config.PARTNER_REGISTRY === 'http') {
    const insecure = (config.PARTNER_INSECURE_HOSTS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const reg = new HttpRegistry(parseEndpoints(config.PARTNER_ENDPOINTS!, env, insecure));
    adapters = reg; describe.push(`partners: reference wire protocol to ${reg.keys().join(', ')}`);
  } else { adapters = new SimulatedRegistry(); describe.push('partners: in-process simulators'); }
  return { fieldKeys, adapters, fx: new FxRateSimulator(), screening: new ScreeningSimulator(), describe };
}
