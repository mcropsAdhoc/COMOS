import { newWrappedKey, SimulatedKms } from '../kms.js';

// usage: kms-wrap <key id>   -> prints id:wrapped for FIELD_ENCRYPTION_WRAPPED_KEYS. The data key itself is never printed. MOCK key service only.
const id = process.argv[2]; if (!id || !/^[a-z0-9._-]{1,40}$/.test(id)) { console.error('usage: npm run kms-wrap -- <key id: letters, digits, . _ ->'); process.exit(2); }
console.log(await newWrappedKey(new SimulatedKms(process.env.KMS_SIMULATOR_MASTER_KEY), id));
