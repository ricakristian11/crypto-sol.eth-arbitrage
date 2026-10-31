import { errorMessage } from '../errors.js';
import { noopLogger, type Logger } from '../types.js';

export type Listener<T> = (payload: T) => void;

/** Minimal typed event emitter; listener errors are logged, never propagated to the emitter. */
export interface TypedEmitter<Events extends object> {
  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void;
  off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): void;
  emit<K extends keyof Events>(event: K, payload: Events[K]): void;
  listenerCount(event: keyof Events): number;
  removeAllListeners(): void;
}

export function createEmitter<Events extends object>(
  logger: Logger = noopLogger,
): TypedEmitter<Events> {
  const listeners = new Map<keyof Events, Set<Listener<never>>>();
  const bucket = (event: keyof Events): Set<Listener<never>> => {
    let set = listeners.get(event);
    if (set === undefined) {
      set = new Set();
      listeners.set(event, set);
    }
    return set;
  };
  return {
    on(event, listener) {
      bucket(event).add(listener as Listener<never>);
      return () => {
        bucket(event).delete(listener as Listener<never>);
      };
    },
    off(event, listener) {
      bucket(event).delete(listener as Listener<never>);
    },
    emit(event, payload) {
      for (const listener of [...bucket(event)]) {
        try {
          (listener as Listener<typeof payload>)(payload);
        } catch (error) {
          logger.error({ event: String(event), err: errorMessage(error) }, 'listener threw');
        }
      }
    },
    listenerCount: (event) => bucket(event).size,
    removeAllListeners: () => {
      listeners.clear();
    },
  };
}
