import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import './styles/components.css'
import App from './App.jsx'
import { installDoubleClickGuard } from './utils/doubleClickGuard'
import { captureExamBrowserCode } from './services/SEBService'

installDoubleClickGuard()
captureExamBrowserCode()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
