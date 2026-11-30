import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// IBM Plex Sans for the interface, Instrument Serif for the display voice, and
// IBM Plex Mono for code and measurements. Latin subsets ship locally for fast offline paint.
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/instrument-serif/latin-400.css";

import { App } from "./App";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("Cloudless could not find its root element.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
