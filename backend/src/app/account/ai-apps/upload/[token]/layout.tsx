// app/account/ai-apps/upload/[token]/layout.tsx

/** The link's secret is in this page's address: no referrer is sent from it, and it is not indexed */
export const metadata = { title: 'Upload a file', referrer: 'no-referrer', robots: { index: false } } as const;

export default function UploadLinkLayout({ children }: { children: React.ReactNode }) {
  return children;
}
