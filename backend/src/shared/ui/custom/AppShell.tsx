'use client'

import Image from 'next/image'
import { usePathname } from 'next/navigation'

import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { isOAuthPagePath } from '@/features/mcp-oauth/oauth-paths'
import { isPreviewPagePath } from '@/features/preview-page/preview-link'
import { PageAccessGate } from "@/shared/access/PageAccessGate"
import { ActivityMenu } from "@/shared/ui/custom/ActivityMenu"
import { AppSidebar } from "@/shared/ui/custom/appSidebar"
import { HelpButton } from "@/shared/ui/custom/HelpButton"
import { Navbar } from "@/shared/ui/custom/navbar"

// Public routes that should NOT show the sidebar
const PUBLIC_ROUTES = ['/', '/login', '/register']

interface AppShellProps {
  children: React.ReactNode
}

export function AppShell({ children }: AppShellProps) {
  const pathname = usePathname()

  // A hosted preview page is a plain page for visitors: no menu, header or sign-in links, just the page
  if (isPreviewPagePath(pathname)) {
    return <div className="min-h-screen bg-background font-sans">{children}</div>
  }

  // Check if current route is a public route (no sidebar needed)
  // (the sign-in and consent pages of AI apps signing in are too: a plain page, no menu or access gate)
  const isPublicRoute = PUBLIC_ROUTES.includes(pathname) || isOAuthPagePath(pathname)

  // Show public layout without sidebar for public routes
  if (isPublicRoute) {
    return (
      <div className="min-h-screen flex flex-col">
        <header className="sticky top-0 z-30 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 border-b border-border shadow-sm">
          <div className="flex items-center justify-between px-4 py-3">
            <a href="/" aria-label="Interakt home" className="flex items-center hover:opacity-80 transition-opacity">
              <Image
                src="/logo/interakt_logo_highres.png"
                alt="Interakt"
                width={112}
                height={32}
                priority
                className="h-7 w-auto object-contain dark:hidden"
              />
              <Image
                src="/logo/interakt_logo_highres_dark.png"
                alt="Interakt"
                width={112}
                height={32}
                priority
                className="hidden h-7 w-auto object-contain dark:block"
              />
            </a>
            <Navbar />
          </div>
        </header>
        <main className="flex-1 bg-background font-sans">
          {children}
        </main>
      </div>
    )
  }

  // Show authenticated layout with sidebar for all other routes
  // Middleware handles redirecting unauthenticated users to login
  return (
    <SidebarProvider>
      <div className="flex min-h-screen w-full">
        <AppSidebar variant="inset" />
        <div className="flex-1 flex flex-col relative">
          <header className="sticky top-0 z-30 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 border-b border-border shadow-sm">
            <div className="flex items-center justify-between px-4 py-3">
              <SidebarTrigger />
              <div className="flex items-center gap-1">
                <ActivityMenu />
                <HelpButton />
                <Navbar />
              </div>
            </div>
          </header>
          <main className="flex-1 bg-background font-sans overflow-auto">
            <div id="mainDiv" className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
              <PageAccessGate>{children}</PageAccessGate>
            </div>
          </main>
        </div>
      </div>
    </SidebarProvider>
  )
}
