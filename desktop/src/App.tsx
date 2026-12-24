import { lazy, Suspense, useState, useEffect, useRef } from 'react'
import WebConsoleLogin from './components/WebConsoleLogin'
import AuthPage from './pages/AuthPage'
import DashboardPage from './pages/DashboardPage'
import { hasCachedLangPref, useLanguage } from './contexts/LanguageContext'
import { autoStartServer } from './lib/auto-start-server'
import { isWebConsoleMode } from './lib/runtime-mode'
import {
  AdminAuthError,
  clearStoredAdminKey,
  getStoredAdminKey,
  onWebUnauthorized,
  verifyAdminKey,
  type AdminStatusResponse,
} from './lib/web-api'
import type {
  AuthResult,
  DesktopAuthMode,
  ServerStatus,
} from '../shared/types/ipc'

export type Page = 'auth' | 'dashboard' | 'webLogin'

function BootScreen({ loadingText }: { loadingText: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-6">
      <div className="flex w-full max-w-sm flex-col items-center gap-4 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-brand text-base font-extrabold text-white shadow-[0_10px_30px_rgba(30,41,59,0.20)]">
          CA
        </div>
        <div className="space-y-1">
          <h1 className="text-lg font-bold text-ink">Copilot API</h1>
          <p className="min-h-[20px] text-[13px] text-ink-faint">
            {loadingText}
          </p>
        </div>
        <div className="h-1.5 w-28 overflow-hidden rounded-full bg-sunken">
          <div className="loading-indeterminate-bar h-full w-2/5 rounded-full bg-accent" />
        </div>
      </div>
    </div>
  )
}

const UsageConsole = lazy(() => import('./pages/UsageConsole'))

export default function App() {
  const { t } = useLanguage()
  if (
    isWebConsoleMode()
    && /^\/console\/usage\/?$/u.test(window.location.pathname)
  ) {
    return (
      <Suspense fallback={<BootScreen loadingText={t('dashboard.loading')} />}>
        <UsageConsole />
      </Suspense>
    )
  }
  return <ManagementApp />
}

function ManagementApp() {
  const [page, setPage] = useState<Page | null>(null)
  const [authMode, setAuthMode] = useState<DesktopAuthMode>('none')
  const [canReturnFromAuth, setCanReturnFromAuth] = useState(false)
  const [dashboardTab, setDashboardTab] = useState<'dashboard' | 'providers'>(
    'dashboard',
  )
  const [port, setPort] = useState<number>(4141)
  const [host, setHost] = useState<string>('')
  const [initialServerStatus, setInitialServerStatus] = useState<ServerStatus>()
  const [webAuthError, setWebAuthError] = useState('')
  const [adminKeyRotated, setAdminKeyRotated] = useState(false)
  const [languageReady, setLanguageReady] = useState(hasCachedLangPref)
  const mountedRef = useRef(true)
  const { setLangPref, t } = useLanguage()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!isWebConsoleMode()) return
    return onWebUnauthorized((reason) => {
      const rotated = reason === 'adminKeyRotated'
      if (rotated) void window.electronAPI.logout()
      setAdminKeyRotated(rotated)
      setWebAuthError(rotated ? '' : t('webConsole.sessionExpired'))
      setPage('webLogin')
    })
  }, [t])

  useEffect(() => {
    let active = true

    const bootstrapWebConsole = async () => {
      setLanguageReady(true)
      const storedKey = getStoredAdminKey()
      if (!storedKey) {
        if (active) setPage('webLogin')
        return
      }
      try {
        const status = await verifyAdminKey(storedKey)
        const authStatus = await window.electronAPI
          .getAuthStatus()
          .catch((cause: unknown) => {
            if (cause instanceof AdminAuthError) throw cause
            return null
          })
        if (!active || !getStoredAdminKey()) return
        setPort(status.port)
        setHost('')
        setAuthMode(authStatus?.mode ?? 'provider')
        setInitialServerStatus({
          running: status.running,
          port: status.port,
          host: '',
        })
        setWebAuthError('')
        if (authStatus?.mode === 'none') {
          setDashboardTab('dashboard')
          setCanReturnFromAuth(true)
          setPage('auth')
          return
        }
        setPage('dashboard')
      } catch (cause) {
        if (cause instanceof AdminAuthError) {
          clearStoredAdminKey()
        }
        if (active) {
          setWebAuthError(
            cause instanceof AdminAuthError ? ''
            : cause instanceof Error ? cause.message
            : '',
          )
          setPage('webLogin')
        }
      }
    }

    const bootstrap = async () => {
      if (isWebConsoleMode()) {
        await bootstrapWebConsole()
        return
      }

      try {
        const [authResult, settings] = await Promise.all([
          window.electronAPI.getAuthStatus(),
          window.electronAPI.getSettings(),
        ])

        if (!active) return

        setPort(settings.lastPort)
        setHost(settings.host ?? '')
        setLangPref(settings.language ?? 'auto')
        setLanguageReady(true)

        if (authResult.success && authResult.mode !== 'none') {
          const serverStatus = await autoStartServer(
            settings,
            authResult,
            window.electronAPI.startServer,
            window.electronAPI.getServerStatus,
          )
          if (!active) return

          setAuthMode(authResult.mode)
          setInitialServerStatus(serverStatus)
          setCanReturnFromAuth(false)
          setPage('dashboard')
          return
        }

        setCanReturnFromAuth(false)
        setPage('auth')
      } catch {
        if (active) {
          setLanguageReady(true)
          setCanReturnFromAuth(false)
          setPage('auth')
        }
      }
    }

    void bootstrap()

    return () => {
      active = false
    }
  }, [setLangPref])

  const handleAuthSuccess = (result: AuthResult) => {
    setAuthMode(result.mode ?? 'provider')
    setInitialServerStatus(
      isWebConsoleMode() ? { running: true, port, host: '' } : undefined,
    )
    setCanReturnFromAuth(false)
    setPage('dashboard')
  }

  const handleChangeAuth = (returnTab: 'dashboard' | 'providers') => {
    setDashboardTab(returnTab)
    setInitialServerStatus(undefined)
    setCanReturnFromAuth(true)
    setPage('auth')
  }

  const handleBackToDashboard = async () => {
    try {
      setInitialServerStatus(await window.electronAPI.getServerStatus())
    } catch {
      setInitialServerStatus(undefined)
    }
    setCanReturnFromAuth(false)
    setPage('dashboard')
  }

  const handleWebAuthenticated = async (status: AdminStatusResponse) => {
    let authStatus: Awaited<
      ReturnType<typeof window.electronAPI.getAuthStatus>
    > | null = null
    try {
      authStatus = await window.electronAPI.getAuthStatus()
    } catch (cause) {
      if (cause instanceof AdminAuthError) return
      authStatus = null
    }
    if (!mountedRef.current || !getStoredAdminKey()) return
    setPort(status.port)
    setHost('')
    setAuthMode(authStatus?.mode ?? 'provider')
    setInitialServerStatus({
      running: status.running,
      port: status.port,
      host: '',
    })
    setWebAuthError('')
    if (authStatus?.mode === 'none') {
      setDashboardTab('dashboard')
      setCanReturnFromAuth(true)
      setPage('auth')
      return
    }
    setPage('dashboard')
  }

  const handleWebSignOut = () => {
    void window.electronAPI.logout()
    setAdminKeyRotated(false)
    setWebAuthError('')
    setPage('webLogin')
  }

  if (page === null) {
    return <BootScreen loadingText={languageReady ? t('auth.loading') : ''} />
  }

  if (page === 'webLogin') {
    return (
      <WebConsoleLogin
        initialError={webAuthError}
        adminKeyRotated={adminKeyRotated}
        onAuthenticated={(status) => void handleWebAuthenticated(status)}
      />
    )
  }

  if (page === 'auth') {
    return (
      <AuthPage
        backTarget={dashboardTab === 'providers' ? 'providers' : 'home'}
        onBack={
          canReturnFromAuth ? () => void handleBackToDashboard() : undefined
        }
        onSignOut={isWebConsoleMode() ? handleWebSignOut : undefined}
        onSuccess={handleAuthSuccess}
      />
    )
  }

  return (
    <DashboardPage
      authMode={authMode}
      defaultPort={port}
      defaultHost={host}
      initialServerStatus={initialServerStatus}
      initialTab={dashboardTab}
      onChangeAuth={handleChangeAuth}
      onSignOut={isWebConsoleMode() ? handleWebSignOut : undefined}
    />
  )
}
