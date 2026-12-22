import type { Metadata } from 'next'
import { Inter } from 'next/font/google'
import './globals.css'
import AppShell from '@/components/AppShell'

const inter = Inter({ subsets: ['latin'] })

export const metadata: Metadata = {
  title: 'Auden Oversight',
  description: 'Search, replay and read voice and text communications',
  icons: { icon: '/auden-icon.svg' },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* ?theme=dark|light comes from Auden Capture's header link: keep the same theme here, then tidy the address */}
        <script dangerouslySetInnerHTML={{ __html: `try{var u=new URL(location.href),t=u.searchParams.get('theme');if(t==='dark'||t==='light'){localStorage.setItem('auden-color-scheme',t);u.searchParams.delete('theme');history.replaceState(null,'',u.pathname+u.search+u.hash)}}catch(e){}try{var s=localStorage.getItem('auden-color-scheme')||'auto';var d=s==='dark'||(s!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.dataset.theme=d?'dark':'light'}catch(e){}` }} />
      </head>
      <body className={inter.className} suppressHydrationWarning>
        <AppShell>{children}</AppShell>
      </body>
    </html>
  )
}

