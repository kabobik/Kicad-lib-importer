/// <reference types="vite/client" />
import React from 'react';
import ReactDOM from 'react-dom/client';
import '@kicad-web-gui/ui/styles';
import { App } from './App';

const rootElement = document.getElementById('root');
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
