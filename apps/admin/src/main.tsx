import React from 'react'
import { createRoot } from 'react-dom/client'

import '../../../design/contract/tokens.css'
import { AdminThemeProvider } from './AdminThemeProvider'
import App from './App'
import './index.css'

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AdminThemeProvider>
      <App />
    </AdminThemeProvider>
  </React.StrictMode>,
)
