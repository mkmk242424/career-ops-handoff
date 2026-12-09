import type { Metadata } from 'next';
import './globals.css';
import { Nav } from '@/components/nav';
import { ControlBar } from '@/components/control-bar';
import { openTaskCount } from '@/lib/review-queries';
import { awaitingApprovalCount } from '@/lib/apply-queries';

export const metadata: Metadata = { title: 'career-ops agent console', description: 'Autonomous job agent console' };
export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const [openTasks, awaitingApproval] = await Promise.all([openTaskCount(), awaitingApprovalCount()]);
  return (
    <html lang="en">
      <body>
        <div className="flex min-h-screen flex-col md:flex-row">
          <Nav openTasks={openTasks} awaitingApproval={awaitingApproval} />
          <div className="flex min-w-0 flex-1 flex-col">
            <ControlBar />
            <main className="min-w-0 flex-1 px-4 py-6 md:px-8">{children}</main>
          </div>
        </div>
      </body>
    </html>
  );
}
