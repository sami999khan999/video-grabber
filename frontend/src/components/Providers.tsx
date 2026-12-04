"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";

export default function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000,
        retry: 1,
      },
    },
  }));

  // WebKitGTK, the Linux app's browser: see .vg-calm in wall.css
  useEffect(() => {
    const ua = navigator.userAgent;
    document.documentElement.classList.toggle("vg-calm", /Linux/.test(ua) && /AppleWebKit/.test(ua) && !/Chrom|Android/.test(ua));
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      {children}
    </QueryClientProvider>
  );
}
