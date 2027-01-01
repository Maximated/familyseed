import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import './i18n'
import './palettes.css'
import './theme'
import App from './App.tsx'
import UpdateAvailableBanner from './UpdateAvailableBanner.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
      <UpdateAvailableBanner />
    </BrowserRouter>
  </StrictMode>,
)
