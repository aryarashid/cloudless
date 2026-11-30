import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// Inter for the interface, Newsreader (with its optical-size axis) for the editorial voice,
// JetBrains Mono for code. All three ship with the app, so nothing is fetched from the internet.
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/newsreader/opsz.css";
import "@fontsource-variable/newsreader/opsz-italic.css";
import "@fontsource-variable/jetbrains-mono/wght.css";

import { App } from "./App";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("Cloudless could not find its root element.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
