import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { bootstrap, refreshChain } from './state/actions.js';
import { createSocketClient, wsUrlFor } from './state/socket.js';
import { StoreContext, createStore } from './state/store.js';
import './styles.css';

const store = createStore();

const socket = createSocketClient({
  url: wsUrlFor(window.location.origin),
  getChain: () => store.getState().chain,
  onEnvelope: (envelope) => {
    const before = store.getState().chain;
    store.dispatch({ type: 'envelope', envelope });
    if (envelope.type === 'chain_changed' && envelope.payload.chain !== before) {
      // Another client switched the active chain: follow it and refill the view.
      socket.setChain(envelope.payload.chain);
      void refreshChain(store, envelope.payload.chain);
    }
  },
  onStatus: (status) => {
    store.dispatch({ type: 'connection', status });
  },
  onError: (message) => {
    store.dispatch({ type: 'error', source: 'WebSocket', message });
  },
});

const rootEl = document.getElementById('root');
if (rootEl === null) throw new Error('#root element missing');

createRoot(rootEl).render(
  <StrictMode>
    <StoreContext.Provider value={store}>
      <App socket={socket} />
    </StoreContext.Provider>
  </StrictMode>,
);

void bootstrap(store).finally(() => {
  socket.start();
});
