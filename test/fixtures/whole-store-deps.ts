import type { Store as DatabaseStore } from '../../src/store/store.js';

type NarrowDeps = Pick<DatabaseStore, 'getAgent'>;

interface ProvisionDeps {
  store: DatabaseStore;
}
export type Full = (store?: ProvisionDeps['store']) => void;
export type Narrow = (store: NarrowDeps) => void;
export type Feature = (store: DatabaseStore['usage']) => void;
