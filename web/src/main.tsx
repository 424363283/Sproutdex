import { createRoot } from 'react-dom/client';
import { App } from './app';
import './style.css';
import './motion.css';
import './mobile-terminal.css';

createRoot(document.getElementById('root')!).render(<App />);
