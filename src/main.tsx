import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import { initTheme } from './ui/theme';
import './ui/styles.css';

// Apply the saved Flowsify theme (Ivory default) before the first paint to prevent theme flash.
initTheme();

// No web fonts and no other network requests: the interface uses the system fonts (styles.css), figures the bundled
// font subsets (src/render/fonts).

createRoot(document.getElementById('root')!).render(<App />);
