import type { Metadata, Viewport } from 'next';
import { Inter, Space_Grotesk } from 'next/font/google';
import './globals.css';
import { AppShell } from '@/components/layout/AppShell';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

const spaceGrotesk = Space_Grotesk({
  subsets: ['latin'],
  variable: '--font-space-grotesk',
  display: 'swap',
});

export const metadata: Metadata = {
  title: {
    default: 'PhantomX Mining Pool',
    template: '%s — PhantomX Mining Pool',
  },
  description:
    'PhantomX Mining Pool — Proof of Internet pool with real-time declared-capacity statistics, finalized blocks, and transparent rewards. Part of the PhantomX Ecosystem.',
  icons: {
    icon: '/favicon.svg',
  },
};

export const viewport: Viewport = {
  themeColor: '#070B14',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body
        className={`${inter.variable} ${spaceGrotesk.variable} bg-px-bg text-px-ink antialiased`}
      >
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
