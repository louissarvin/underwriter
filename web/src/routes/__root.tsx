import { Suspense, lazy } from 'react'
import {
  HeadContent,
  Link,
  Outlet,
  Scripts,
  createRootRouteWithContext,
} from '@tanstack/react-router'

import appCss from '../styles.css?url'
import type { QueryClient } from '@tanstack/react-query'
import { Footer } from '@/components/layout/Footer'
import { Nav } from '@/components/layout/Nav'
import { XrayToggle } from '@/components/layout/XrayToggle'
import { WarmingNotice } from '@/components/layout/WarmingNotice'
import { ReplayChip } from '@/components/layout/ReplayChip'
import { MotionProvider } from '@/components/motion/MotionProvider'
import { RouteButton } from '@/components/ui/Button'
import { config } from '@/config'
import { siteMeta } from '@/lib/seo'
import ErrorPage from '@/components/ErrorPage'
import { ThemeProvider } from '@/providers/ThemeProvider'

interface MyRouterContext {
  queryClient: QueryClient
}

// Dev only: the dead branch is removed from production builds
const Devtools = import.meta.env.DEV
  ? lazy(() => import('@/components/Devtools'))
  : null

const themeScript = `try{var t=JSON.parse(localStorage.getItem('uw.theme'));if(t==='dark')document.documentElement.classList.add('dark')}catch(e){}`

export const Route = createRootRouteWithContext<MyRouterContext>()({
  errorComponent: ({ error, reset }) => (
    <ErrorPage
      error={error instanceof Error ? error : new Error(String(error))}
      reset={reset}
    />
  ),
  notFoundComponent: NotFound,
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'theme-color', content: '#F7F6F2' },
      ...siteMeta({
        title: `${config.appName}: ${config.tagline}`,
        description: config.description,
        path: '/',
      }),
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
      { rel: 'manifest', href: '/manifest.json' },
    ],
    scripts: [{ children: themeScript }],
  }),
  shellComponent: RootDocument,
  component: Layout,
})

function Layout() {
  return (
    <ThemeProvider>
      <MotionProvider>
        <a
          href="#main"
          className="fixed left-4 top-4 z-[70] -translate-y-20 rounded-full bg-ink px-5 py-3 text-sm font-medium text-paper focus:translate-y-0"
        >
          Skip to content
        </a>
        <Nav />
        <main id="main" tabIndex={-1} className="relative outline-none">
          <Outlet />
        </main>
        <Footer />
        <ReplayChip />
        <WarmingNotice />
        <XrayToggle />
      </MotionProvider>
    </ThemeProvider>
  )
}

function NotFound() {
  return (
    <section className="flex min-h-[70vh] flex-col items-center justify-center gap-4 rounded-[32px] bg-surface px-6 text-center">
      <h1 className="t-h1">Page not found</h1>
      <p className="text-ink-2">That address does not lead anywhere here.</p>
      <RouteButton to="/">Back to start</RouteButton>
      <Link to="/book" className="text-cobalt">
        Open the book
      </Link>
    </section>
  )
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
        <noscript>
          <style>
            {'[data-reveal]{opacity:1!important;transform:none!important}'}
          </style>
        </noscript>
      </head>
      <body>
        {children}
        {Devtools ? (
          <Suspense fallback={null}>
            <Devtools />
          </Suspense>
        ) : null}
        <Scripts />
      </body>
    </html>
  )
}
